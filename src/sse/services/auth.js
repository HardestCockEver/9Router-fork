import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { getAccountPool } from "@/lib/db/repos/accountPoolsRepo.js";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { CODEX_CHATGPT_MODEL_UNSUPPORTED, MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { getModelUpstreamId } from "open-sse/config/providerModels.js";
import { codexQuotaLockKey, codexQuotaLockUntil, isCodexQuotaError, isCodexQuotaLock, isCodexUsageAvailable } from "open-sse/services/codexQuota.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";
import * as log from "../utils/logger.js";
import { setTimeout as delay } from "node:timers/promises";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();
const accountPoolCursor = new Map();

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";
const CODEX_QUOTA_RECOVERY_WAIT_MS = 400;

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional connection selection constraints
 * @param {string} [options.authType] - Require connections of the given authentication type
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const providerId = resolveProviderId(provider);
  const pool = options.accountPool ? await getAccountPool(providerId, options.accountPool) : null;
  if (options.accountPool && (!pool || FREE_PROVIDERS[providerId]?.noAuth)) return null;
  const selection = { ...options, pool };
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, selection);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (!recoverRateLimitLocks || credentials?.modelUnavailable) return credentials;
  const recoveryArgs = pool ? [providerId, model, new Set(pool.connectionIds)] : [providerId, model];

  // A Codex or Claude usage limit can be reset outside 9router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(...recoveryArgs);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  const recovery = recoverRateLimitLocks(...recoveryArgs);
  const recovered = providerId === "codex"
    ? await Promise.race([recovery, delay(CODEX_QUOTA_RECOVERY_WAIT_MS, false, { ref: false })])
    : await recovery;
  if (!recovered) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, selection);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  const requiredAuthType = options?.authType;
  const pool = options.pool;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      const selectedPoolIds = strategy !== "none" && Array.isArray(override.rotateProxyPoolIds)
        ? override.rotateProxyPoolIds : null;
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const activePoolIds = allPools.filter(p => p.proxyUrl?.trim()).map(p => p.id);
        const poolIds = selectedPoolIds
          ? [...new Set(selectedPoolIds)].filter(id => activePoolIds.includes(id))
          : activePoolIds;
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
        if (selectedPoolIds && !pickedId) return null;
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      if (selectedPoolIds && !resolvedProxy.proxyPool) return null;
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    const activeConnections = await getProviderConnections({ provider: providerId, isActive: true });
    let connections = requiredAuthType
      ? activeConnections.filter((connection) => connection.authType === requiredAuthType)
      : activeConnections;
    if (pool) {
      const byId = new Map(connections.map((connection) => [connection.id, connection]));
      connections = pool.connectionIds.map((id) => byId.get(id)).filter(Boolean);
    }
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));
    const allowsRequestedModel = (connection) => {
      const enabled = connection.providerSpecificData?.enabledModels;
      return providerId !== "codex" || !requestedModel || !Array.isArray(enabled) || enabled.length === 0 || enabled.includes(requestedModel);
    };
    const codexQuotaDeadlines = new Map();
    if (providerId === "codex") {
      for (const connection of connections) {
        const until = codexQuotaLockUntil(connection, model);
        if (until) codexQuotaDeadlines.set(connection.id, until);
      }
    }

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (codexQuotaDeadlines.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      if (!allowsRequestedModel(c)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      const codexUpstreamModel = providerId === "codex" && model
        ? getModelUpstreamId("cx", model).replace(/\([^()]+\)\s*$/, "").toLowerCase()
        : null;
      const isCodexModelDenial = (connection) => Number(connection?.errorCode) === 400 &&
        String(connection.lastError || "").toLowerCase().includes(CODEX_CHATGPT_MODEL_UNSUPPORTED);
      const deniesRequestedModel = (connection) => {
        const error = String(connection?.lastError || "").toLowerCase();
        return error.includes(`'${codexUpstreamModel}'`) || error.includes(`"${codexUpstreamModel}"`);
      };
      if (codexUpstreamModel) {
        const eligible = connections.filter(allowsRequestedModel);
        if (eligible.length > 0 && eligible.every(connection => isCodexModelDenial(connection) &&
          isModelLockActive(connection, model) && !isModelLockActive(connection, null) && deniesRequestedModel(connection))) {
          // Keep the per-account model locks so other models still work and
          // denied accounts aren't retried, but don't advertise a quota reset.
          return { modelUnavailable: true };
        }
      }
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c =>
        allowsRequestedModel(c) && (isModelLockActive(c, model) || codexQuotaDeadlines.has(c.id))
      );
      const cooldowns = lockedConns.map(connection => {
        if (providerId !== "codex") return { connection, until: getEarliestModelLockUntil(connection) };
        const deadlines = [
          connection[model ? `${MODEL_LOCK_PREFIX}${model}` : MODEL_LOCK_ALL],
          connection[MODEL_LOCK_ALL],
          codexQuotaDeadlines.get(connection.id),
        ];
        return { connection, until: deadlines.filter(value => Date.parse(value) > Date.now()).sort().at(-1) };
      });
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) cooldowns.push({ connection: c, until: resetAt });
        });
      }
      const earliest = cooldowns.filter(entry => entry.until).sort((a, b) => a.until.localeCompare(b.until))[0];
      if (earliest) {
        const { connection, until } = earliest;
        const unrelatedDenial = codexUpstreamModel && isCodexModelDenial(connection) && !deniesRequestedModel(connection);
        const lastError = unrelatedDenial ? null : connection.lastError || null;
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(until)}) | lastError=${lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: until,
          retryAfterHuman: formatRetryAfter(until),
          lastError,
          lastErrorCode: unrelatedDenial ? null : connection.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = pool && pool.strategy !== "inherit" ? pool.strategy
      : providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (pool && strategy === "round-robin") {
      const key = `${providerId}/${pool.number}`;
      const lastIndex = pool.connectionIds.indexOf(accountPoolCursor.get(key));
      const available = new Map(availableConnections.map((candidate) => [candidate.id, candidate]));
      const order = [...pool.connectionIds.slice(lastIndex + 1), ...pool.connectionIds.slice(0, lastIndex + 1)];
      connection = available.get(order.find((id) => available.has(id)));
      accountPoolCursor.set(key, connection.id);
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, quotaExhausted = false) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);
  const providerId = resolveProviderId(provider);
  const codexQuotaExhausted = providerId === "codex" && Number(status) === 429 &&
    (quotaExhausted || isCodexQuotaError(errorText));

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Antigravity quota API and Anthropic's unified 5h/7d windows provide an
    // exact reset. Do not truncate those to the generic 30-minute cap.
    cooldownMs = providerId === "antigravity" || providerId === "claude" || codexQuotaExhausted
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, providerId));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const codexQuotaKey = codexQuotaExhausted ? codexQuotaLockKey(model) : null;
  if (codexQuotaKey && !resetsAtMs) {
    cooldownMs = Math.max(Date.parse(conn?.[codexQuotaKey]) - Date.now() || 0, cooldownMs);
  }
  const lockUpdate = codexQuotaExhausted
    ? { [codexQuotaKey]: new Date(Date.now() + cooldownMs).toISOString() }
    : buildModelLockUpdate(githubResetAtMs ? null : model, cooldownMs);

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  if (conn.provider === "codex") {
    await updateProviderConnection(connectionId, clearObj, {
      lastErrorAt: conn.lastErrorAt, errorCode: conn.errorCode,
      ...Object.fromEntries(keysToClear.map(k => [k, conn[k]])),
    });
  } else {
    await updateProviderConnection(connectionId, clearObj);
  }
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return isCodexUsageAvailable(usage, lockKey);
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn) return false;
  if (!usage.quotas && conn.provider !== "codex") return false;
  const rateLimited = Number(conn.errorCode) === RATE_LIMIT_STATUS;
  if (!rateLimited && conn.provider !== "codex") return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => Date.parse(conn[k]) > now);
  const released = activeLocks.filter((k) =>
    (rateLimited || isCodexQuotaLock(k)) && isLockReleasedByUsage(conn.provider, usage, k)
  );
  const staleRateLimit = rateLimited && !activeLocks.length && isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL);
  if (!released.length && !staleRateLimit) return false;

  const update = Object.fromEntries(lockKeys.filter((k) =>
    released.includes(k) || (rateLimited && !activeLocks.includes(k))
  ).map((k) => [k, null]));
  if (rateLimited && released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  // Compare with the snapshot inside the database transaction. A newer error
  // can arrive between the quota read and this write.
  const updated = conn.provider === "codex"
    ? await updateProviderConnection(conn.id, update, {
        lastErrorAt: conn.lastErrorAt, errorCode: conn.errorCode,
        ...Object.fromEntries(lockKeys.map(k => [k, conn[k]])),
      })
    : await updateProviderConnection(conn.id, update);
  if (updated === null) return false;
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
