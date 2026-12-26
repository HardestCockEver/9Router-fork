// Claude Code appends a bracketed context marker to the model name when the
// 1M-context beta is toggled on: `claude-opus-5` becomes `claude-opus-5[1m]`.
// The marker is a client-side annotation, not part of any model id: it never
// matches a combo name, an alias or a `provider/model` pair, so a request that
// carries it dies at model resolution with "Invalid model format".
//
// The capability itself travels in the `anthropic-beta: context-1m-2025-08-07`
// header, which is forwarded untouched — stripping the marker is enough to let
// the request route normally and still reach the upstream as a 1M request.

const CONTEXT_MARKER = /\[1m\]$/i;
const EXPLICIT_POOL_MARKER = /~[1-9]\d*(?=~*(?:\s*\([^()]+\)~*)?(?:\[1m\]~*)?\s*$)/i;

// A numbered pool may require the explicit ~N form when a model ends in digits.
export function stripModelTildes(modelStr) {
  if (typeof modelStr !== "string" || !modelStr.includes("~")) return modelStr;
  const pool = modelStr.match(EXPLICIT_POOL_MARKER);
  if (pool?.index > 0 && Number.isSafeInteger(Number(pool[0].slice(1)))) {
    const base = modelStr.slice(0, pool.index).replaceAll("~", "").trim();
    if (base && !base.endsWith("/")) {
      return `${base}~${modelStr.slice(pool.index + 1).replaceAll("~", "").trimEnd()}`;
    }
  }
  return modelStr.replaceAll("~", "").trim();
}

// Returns { model, contextMarker } — contextMarker is null when there is none.
export function stripModelContextMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, contextMarker: null };
  const trimmed = modelStr.trim();
  const match = trimmed.match(CONTEXT_MARKER);
  if (!match) return { model: modelStr, contextMarker: null };
  return { model: trimmed.slice(0, -match[0].length), contextMarker: match[0].slice(1, -1).toLowerCase() };
}
