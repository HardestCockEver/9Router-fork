import { NextResponse } from "next/server";
import { getSettings, setModelCustomPrompt } from "@/lib/db/repos/settingsRepo.js";
import { modelCustomPromptResult, resolveCustomPromptTarget } from "@/sse/services/customPrompt.js";

export const dynamic = "force-dynamic";

const json = (body, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

// Dashboard session authentication is enforced by dashboardGuard for /api/settings/*.
// The Knua management credential stays on the server.
export async function GET(request) {
  try {
    const target = await resolveCustomPromptTarget(new URL(request.url).searchParams.get("model"));
    if (!target) return json({ error: "model must use provider/model format" }, 400);
    return json(modelCustomPromptResult(await getSettings(), target));
  } catch {
    return json({ error: "Unable to read model custom prompt" }, 500);
  }
}

export async function PATCH(request) {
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
    const settings = await setModelCustomPrompt(target.resolved_model, body);
    return json(modelCustomPromptResult(settings, target));
  } catch {
    return json({ error: "Unable to save model custom prompt" }, 500);
  }
}
