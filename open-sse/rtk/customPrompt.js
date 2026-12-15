// Custom system prompt injector: appends a user-authored instruction into the
// system message of the final request body, just before dispatch.
//
// Independent of the built-in savers (caveman, ponytail): it has its own toggle
// and text, so it works whether or not those are enabled.

import { injectSystemPrompt } from "./systemInject.js";
import { FORMATS } from "../translator/formats.js";

// Resolve after routing so each selected member uses its own prompt during
// combo fallback. Unconfigured models keep their normal behavior.
export function resolveCustomPrompt(settings, { provider, model }) {
  const override = settings.customPromptsByModel?.[`${provider}/${model}`];
  if (override) {
    return override.enabled === true && typeof override.prompt === "string" && override.prompt.trim()
      ? { customPromptEnabled: true, customPrompt: override.prompt }
      : { customPromptEnabled: false, customPrompt: "" };
  }
  const enabled = !!settings.customPromptEnabled && typeof settings.customPrompt === "string" && !!settings.customPrompt.trim();
  return { customPromptEnabled: enabled, customPrompt: enabled ? settings.customPrompt : "" };
}

export function injectCustomPrompt(body, format, text) {
  if (typeof text !== "string" || !text.trim()) return false;
  // Native Responses accepts string input with no instructions field. Keep the
  // input intact and create the dedicated instruction field for this model.
  if (format === FORMATS.OPENAI_RESPONSES && typeof body?.input === "string" && body.instructions == null) {
    try { body.instructions = ""; } catch { return false; }
  }
  if (format === FORMATS.COMMANDCODE && body?.params) {
    injectSystemPrompt(body.params, FORMATS.CLAUDE, text);
  } else {
    injectSystemPrompt(body, format, text);
  }
  return true;
}
