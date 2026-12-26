import { getModelQuotaFamily } from "../config/providerModels.js";
import { CODEX_REVIEW_SUFFIX } from "../providers/models/helpers.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "../config/errorConfig.js";
import { MODEL_LOCK_ALL, MODEL_LOCK_PREFIX } from "./accountFallback.js";

export const CODEX_USAGE_LIMIT = "usage_limit_reached";
const QUOTA_LOCK_PREFIX = `${MODEL_LOCK_PREFIX}__codex_quota_`;

export function isCodexQuotaError(message) {
  return /usage_limit_reached|the usage limit has been reached/i.test(String(message || ""));
}

function quotaFamily(model) {
  const base = String(model || "").replace(/\([^()]+\)\s*$/, "").trim();
  if (base.endsWith(CODEX_REVIEW_SUFFIX)) return "review";
  return getModelQuotaFamily("cx", base);
}

export function codexQuotaLockKey(model) {
  return QUOTA_LOCK_PREFIX + quotaFamily(model);
}

export function isCodexQuotaLock(key) {
  return key.startsWith(QUOTA_LOCK_PREFIX);
}

export function codexQuotaLockUntil(connection, model, now = Date.now()) {
  const key = codexQuotaLockKey(model);
  if (Object.hasOwn(connection, key)) {
    return Date.parse(connection[key]) > now ? connection[key] : null;
  }

  // Older releases only saved the requested model. Reuse a known 429 if its
  // active model locks point to one quota family. Old deadlines were capped.
  if (Number(connection.errorCode) !== 429 || !isCodexQuotaError(connection.lastError)) return null;
  const errorAt = Date.parse(connection.lastErrorAt);
  if (!Number.isFinite(errorAt)) return null;
  const active = Object.entries(connection).filter(([field, until]) =>
    field.startsWith(MODEL_LOCK_PREFIX) && field !== MODEL_LOCK_ALL && !isCodexQuotaLock(field) &&
    Date.parse(until) > now && Date.parse(until) <= errorAt + MAX_RATE_LIMIT_COOLDOWN_MS
  );
  if (active.some(([field]) => codexQuotaLockKey(field.slice(MODEL_LOCK_PREFIX.length)) !== key)) return null;
  return active.map(([, until]) => until).sort()[0] || null;
}

export function isCodexUsageAvailable(usage, lockKey) {
  const family = isCodexQuotaLock(lockKey) ? lockKey.slice(QUOTA_LOCK_PREFIX.length) :
    quotaFamily(lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length));
  const prefix = family === "normal" ? "" : `${family}_`;
  const limited = family === "review" ? usage.reviewLimitReached :
    family === "spark" ? usage.sparkLimitReached : usage.limitReached;
  const windows = [usage.quotas?.[prefix + "session"], usage.quotas?.[prefix + "weekly"]].filter(Boolean);
  return limited === false && !windows.some((window) => window.remaining === 0 || window.used >= 100);
}
