import { getModelInfo } from "./model.js";

export function modelCustomPromptResult(settings, target) {
  const entry = settings.customPromptsByModel?.[target.resolved_model];
  return {
    ...target,
    enabled: entry?.enabled === true,
    prompt: typeof entry?.prompt === "string" ? entry.prompt : "",
  };
}

// Resolve the concrete provider/model configured by the caller. A combo keeps
// routing normally; its selected member supplies that attempt's prompt.
export async function resolveCustomPromptTarget(value) {
  if (typeof value !== "string") return null;
  const upstreamModel = value.trim();
  const slash = upstreamModel.indexOf("/");
  if (slash <= 0 || slash === upstreamModel.length - 1) return null;
  const { provider, model } = await getModelInfo(upstreamModel);
  return provider && model
    ? { upstream_model: upstreamModel, resolved_model: `${provider}/${model}` }
    : null;
}
