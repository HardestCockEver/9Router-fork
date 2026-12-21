import { getAdapter } from "../driver.js";
import { makeKv } from "../helpers/kvStore.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { ACCOUNT_POOL_STRATEGIES, parsePoolNumber } from "open-sse/services/accountPoolModels.js";

const SCOPE = "accountPools";
const pools = makeKv(SCOPE);
const key = (provider, number) => `${provider}/${number}`;

export async function listAccountPools(provider) {
  const rows = Object.values(await pools.getAll());
  return rows.filter((pool) => pool && (!provider || pool.provider === provider))
    .sort((a, b) => a.number - b.number);
}

export function getAccountPool(provider, number) {
  return pools.get(key(provider, number));
}

export async function saveAccountPool(pool, { create = false } = {}) {
  const db = await getAdapter();
  const id = key(pool.provider, pool.number);
  let result;
  db.transaction(() => {
    const existing = db.get("SELECT key FROM kv WHERE scope = ? AND key = ?", [SCOPE, id]);
    if (create === !!existing) {
      result = create ? "exists" : "missing";
      return;
    }
    const connections = new Set(db.all("SELECT id FROM providerConnections WHERE provider = ?", [pool.provider]).map((row) => row.id));
    if (pool.connectionIds.some((connectionId) => !connections.has(connectionId))) {
      result = "invalid_connection";
      return;
    }
    db.run(
      "INSERT INTO kv(scope, key, value) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value",
      [SCOPE, id, stringifyJson(pool)]
    );
    result = "saved";
  });
  return result;
}

export function deleteAccountPool(provider, number) {
  return pools.remove(key(provider, number));
}

export function exportAccountPools(db) {
  return db.all("SELECT value FROM kv WHERE scope = ? ORDER BY key", [SCOPE])
    .map((row) => parseJson(row.value));
}

export function restoreAccountPools(db, entries = []) {
  if (!Array.isArray(entries)) throw new Error("Invalid account pool backup");
  db.run("DELETE FROM kv WHERE scope = ?", [SCOPE]);
  for (const pool of entries) {
    if (!pool || typeof pool.provider !== "string" || !pool.provider ||
        typeof pool.number !== "number" || !parsePoolNumber(pool.number) ||
        typeof pool.name !== "string" || !pool.name.trim() ||
        !ACCOUNT_POOL_STRATEGIES.includes(pool.strategy) ||
        !Array.isArray(pool.connectionIds) || pool.connectionIds.some((id) => typeof id !== "string" || !id)) {
      throw new Error("Invalid account pool in backup");
    }
    db.run("INSERT INTO kv(scope, key, value) VALUES (?, ?, ?)",
      [SCOPE, key(pool.provider, pool.number), stringifyJson(pool)]);
  }
}
