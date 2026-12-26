/**
 * Recover Codex model locks invalidated by a usage reset outside 9router.
 *
 * A Codex usage_limit_reached response carries resets_at, and the local model
 * lock keeps that deadline. A reset credit consumed in the Codex app (or any
 * other out-of-band reset) frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the usage endpoint whether the limit is still in
 * force and clear the stale lock when it is not.
 */

import { getProviderConnections } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { codexQuotaLockUntil } from "open-sse/services/codexQuota.js";
import { getCodexUsage } from "open-sse/services/usage.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { releaseRateLimitFromUsage } from "./auth.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 3 min instead of adding one GET per request.
const PROBE_TTL_MS = 180_000;
const MAX_ACTIVE_PROBES = 4;
const USAGE_TIMEOUT_MS = 4_000;
const probeTimes = new Map();
const activeProbes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: false,
  };
}

async function probeConnection(conn) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `codex | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const readStartedAt = Date.now();
    const usage = await getCodexUsage(connection.accessToken, proxyOptions, AbortSignal.timeout(USAGE_TIMEOUT_MS));
    return await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Codex connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverCodexRateLimitLocks(providerId, model, allowedAccounts = null) {
  if (providerId !== "codex") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const probes = [];
    for (const conn of connections) {
      if (allowedAccounts && !allowedAccounts.has(conn.id)) continue;
      if (!codexQuotaLockUntil(conn, model, now) && !(Number(conn.errorCode) === 429 && isModelLockActive(conn, model))) continue;
      const active = activeProbes.get(conn.id);
      if (active) {
        probes.push(active);
        continue;
      }
      if (activeProbes.size >= MAX_ACTIVE_PROBES) continue;
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      probeTimes.set(conn.id, now);
      const probe = probeConnection(conn).finally(() => activeProbes.delete(conn.id));
      activeProbes.set(conn.id, probe);
      probes.push(probe);
    }
    if (!probes.length) return false;
    return await Promise.any(probes.map(async (probe) => {
      if (await probe) return true;
      throw new Error("Codex quota still unavailable");
    })).catch(() => false);
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery failed: ${error.message}`);
    return false;
  }
}
