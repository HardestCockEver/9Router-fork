import { getModelsByProviderId } from "../config/providerModels.js";
import { stripModelContextMarker } from "../utils/modelMarkers.js";

export const ACCOUNT_POOL_STRATEGIES = ["inherit", "fill-first", "round-robin"];

export function parsePoolNumber(value) {
  if (!/^[1-9]\d*$/.test(String(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function splitAccountPoolModel(provider, id) {
  if (typeof id !== "string") return { model: id };
  const suffix = id.match(/\s*\([^()]+\)\s*$/)?.[0] || "";
  const base = suffix ? id.slice(0, -suffix.length) : id;
  const explicit = base.match(/^(.+)~([1-9]\d*)$/);
  if (explicit) {
    const accountPool = parsePoolNumber(explicit[2]);
    if (accountPool) return { model: explicit[1] + suffix, accountPool };
  }
  const compact = base.match(/^(.+?\D)([1-9]\d*)$/);
  if (!compact) return { model: id };
  const registered = getModelsByProviderId(provider);
  const normalModel = provider === "codex" ? stripModelContextMarker(compact[1]).model : compact[1];
  if (!registered.some((entry) => entry.id === base) &&
      registered.some((entry) => entry.id === compact[1] || entry.id === normalModel)) {
    const accountPool = parsePoolNumber(compact[2]);
    if (accountPool) return { model: compact[1] + suffix, accountPool };
  }
  return { model: id };
}

export function formatAccountPoolModel(provider, model, number, existingIds) {
  const compact = `${model}${number}`;
  const resolved = splitAccountPoolModel(provider, compact);
  return resolved.model === model && resolved.accountPool === number && !existingIds?.has(compact)
    ? compact : `${model}~${number}`;
}

export function accountPoolServesModel(pool, connections, model, alias = pool.provider) {
  return connections.some((connection) => {
    if (connection.provider !== pool.provider || connection.isActive === false ||
        !pool.connectionIds.includes(connection.id)) return false;
    const enabled = connection.providerSpecificData?.enabledModels;
    return !Array.isArray(enabled) || !enabled.length ||
      enabled.includes(model) || enabled.includes(`${alias}/${model}`) || enabled.includes(`${pool.provider}/${model}`);
  });
}
