import { NextResponse } from "next/server";
import { getSettings, setModelCustomPrompt } from "@/lib/db/repos/settingsRepo.js";
import { authenticateKnuaCustomPrompt } from "@/lib/auth/knuaCustomPrompt.js";
import { resolveCustomPromptTarget } from "@/sse/services/customPrompt.js";

export const dynamic = "force-dynamic";

function json(body, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function result(settings, target) {
  const entry = settings.customPromptsByModel?.[target.resolved_model];
  return {
    ...target,
    enabled: entry?.enabled === true,
    prompt: typeof entry?.prompt === "string" ? entry.prompt : "",
  };
}

export async function GET(request) {
  const auth = authenticateKnuaCustomPrompt(request);
  if (auth) return json({ error: auth.error }, auth.status);
  try {
    const target = await resolveCustomPromptTarget(new URL(request.url).searchParams.get("model"));
    if (!target) return json({ error: "model must use provider/model format" }, 400);
    return json(result(await getSettings(), target));
  } catch {
    return json({ error: "Unable to read model custom prompt" }, 500);
  }
}

export async function PATCH(request) {
  const auth = authenticateKnuaCustomPrompt(request);
  if (auth) return json({ error: auth.error }, auth.status);
  let body;
  try { body = await request.json(); } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (!body || typeof body.enabled !== "boolean" || typeof body.prompt !== "string") {
    return json({ error: "model, enabled (boolean), and prompt (string) are required" }, 400);
  }
  try {
    const target = await resolveCustomPromptTarget(body.model);
    if (!target) return json({ error: "model must use provider/model format" }, 400);
    const settings = await setModelCustomPrompt(target.resolved_model, {
      enabled: body.enabled, prompt: body.prompt,
    });
    return json(result(settings, target));
  } catch {
    return json({ error: "Unable to save model custom prompt" }, 500);
  }
}
