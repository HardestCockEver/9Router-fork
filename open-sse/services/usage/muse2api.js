import { listMuseAccounts, refreshMuseAccountQuota } from "../muse2api.js";
import { parseResetTime, toFiniteNumber } from "./shared.js";

const PAGE_SIZE = 100;
const REFRESH_BATCH_SIZE = 4;

function addQuota(quotas, key, name, usedValue, options = {}) {
  const used = toFiniteNumber(usedValue, null);
  if (used === null || used < 0 || used > 100) return false;
  quotas[key] = {
    name,
    used,
    total: 100,
    remainingPercentage: 100 - used,
    unit: "%",
    ...options,
  };
  return true;
}

export async function getMuse2ApiUsage(apiKey, { force = false } = {}) {
  if (!apiKey) return { message: "Muse Web API key is missing." };
  const accounts = [];
  const listSignal = AbortSignal.timeout(10_000);
  try {
    let offset = 0;
    while (true) {
      const response = await listMuseAccounts(apiKey, offset, PAGE_SIZE, listSignal);
      if (!response.ok) {
        await response.body?.cancel();
        return {
          message: [401, 403].includes(response.status)
            ? "Muse Web API key was rejected by muse2api."
            : `muse2api account list returned HTTP ${response.status}.`,
        };
      }
      const page = await response.json();
      if (!Array.isArray(page.accounts)) return { message: "muse2api returned an invalid account list." };
      accounts.push(...page.accounts.filter((account) => account?.id && account.enabled !== false));
      if (!page.truncated || page.accounts.length === 0) break;
      offset += page.accounts.length;
    }
  } catch {
    return { message: "Could not read the local muse2api account list." };
  }
  if (!accounts.length) return { message: "No enabled Muse accounts. Add an account in the muse2api admin panel." };

  const refreshed = new Map();
  let refreshFailures = 0;
  if (force) {
    const deadline = AbortSignal.timeout(45_000);
    for (let start = 0; start < accounts.length; start += REFRESH_BATCH_SIZE) {
      const batch = accounts.slice(start, start + REFRESH_BATCH_SIZE);
      await Promise.all(batch.map(async (account) => {
        try {
          const response = await refreshMuseAccountQuota(apiKey, account.id, deadline);
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error("Quota refresh failed");
          }
          const quota = await response.json();
          if (quota?.found !== true) throw new Error("No quota returned");
          refreshed.set(account.id, quota);
        } catch {
          refreshFailures++;
        }
      }));
    }
  }

  const quotas = {};
  let missing = 0;
  for (const [index, account] of accounts.entries()) {
    const quota = refreshed.get(account.id) || account.quota;
    if (!quota?.found) {
      missing++;
      continue;
    }
    const name = accounts.length > 1 ? `Account ${index + 1} · ` : "";
    if (!addQuota(quotas, `${account.id}:weekly`, `${name}Weekly quota`, quota.weekly_used_pct, {
      resetAt: parseResetTime(quota.weekly_reset_at),
    })) missing++;
    addQuota(quotas, `${account.id}:extra`, `${name}Extra credits`, quota.extra_used_pct, {
      recurring: false,
      neverExpires: quota.extra_expires === "never",
    });
  }
  const notes = [];
  if (refreshFailures) notes.push(`Live refresh failed for ${refreshFailures} account(s). Showing saved quota where available.`);
  if (missing) notes.push(`Weekly quota unavailable for ${missing} account(s).`);
  return { quotas, ...(notes.length && { message: notes.join(" ") }) };
}
