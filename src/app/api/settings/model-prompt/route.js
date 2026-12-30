import { requireDashboardApiAuth } from "@/lib/auth/dashboardApi";
import { NextResponse } from "next/server";
import { getSettings, setModelCustomPrompt } from "@/lib/db/repos/settingsRepo.js";
import { modelCustomPromptResult, resolveCustomPromptTarget } from "@/sse/services/customPrompt.js";

export const dynamic = "force-dynamic";

const json = (body, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

// The Knua management credential stays on the server.
export async function GET(request) {
  const denied = await requireDashboardApiAuth(request);
  if (denied) return denied;
  try {
    const target = await resolveCustomPromptTarget(new URL(request.url).searchParams.get("model"));
    if (!target) return json({ error: "model must use provider/model format" }, 400);
    return json(modelCustomPromptResult(await getSettings(), target));
  } catch {
    return json({ error: "Unable to read model custom prompt" }, 500);
  }
}

export async function PATCH(request) {
  const denied = await requireDashboardApiAuth(request);
  if (denied) return denied;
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
