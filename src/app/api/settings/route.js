import { requireDashboardApiAuth } from "@/lib/auth/dashboardApi";
import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import { resolveCustomPromptTarget } from "@/sse/services/customPrompt.js";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted"];

export async function GET(request) {
  const denied = await requireDashboardApiAuth(request);
  if (denied) return denied;
  try {
    const settings = await getSettings();
    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    
    return NextResponse.json({ 
      ...safeSettings, 
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(request) {
  const denied = await requireDashboardApiAuth(request);
  if (denied) return denied;
  try {
    const body = await request.json();
    if ((body.customPromptEnabled !== undefined && typeof body.customPromptEnabled !== "boolean") ||
        (body.customPrompt !== undefined && typeof body.customPrompt !== "string")) {
      return NextResponse.json({ error: "Invalid custom prompt settings" }, { status: 400 });
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    if (Object.hasOwn(body, "reaAllowModels") && body.reaAllowModels !== null) {
      if (!Array.isArray(body.reaAllowModels)) {
        return NextResponse.json({ error: "REA Allow models must be an array or null" }, { status: 400 });
      }
      const models = new Set();
      for (const target of body.reaAllowModels) {
        const resolved = await resolveCustomPromptTarget(target);
        if (!resolved || resolved.resolved_model.endsWith("/*")) {
          return NextResponse.json({ error: "Select a concrete provider/model for REA Allow" }, { status: 400 });
        }
        models.add(resolved.resolved_model);
      }
      body.reaAllowModels = [...models];
    }

    if (Object.prototype.hasOwnProperty.call(body, "customPromptsByModel")) {
      const prompts = body.customPromptsByModel;
      if (!prompts || typeof prompts !== "object" || Array.isArray(prompts)) {
        return NextResponse.json({ error: "customPromptsByModel must be an object" }, { status: 400 });
      }
      const normalized = {};
      for (const [target, config] of Object.entries(prompts)) {
        if (target !== target.trim() ||
            !config || typeof config !== "object" || Array.isArray(config) ||
            typeof config.enabled !== "boolean" || typeof config.prompt !== "string") {
          return NextResponse.json({
            error: "Each prompt needs a provider/model key, enabled (boolean), and prompt (string)",
          }, { status: 400 });
        }
        // The picker uses provider aliases and custom-node prefixes. Persist the
        // resolved identity so all aliases for the same target share one prompt.
        const resolved = await resolveCustomPromptTarget(target);
        if (!resolved) return NextResponse.json({ error: "Invalid model prompt target" }, { status: 400 });
        const key = resolved.resolved_model;
        if (Object.prototype.hasOwnProperty.call(normalized, key)) {
          return NextResponse.json({ error: `Duplicate model prompt: ${key}` }, { status: 400 });
        }
        normalized[key] = { enabled: config.enabled, prompt: config.prompt };
      }
      body.customPromptsByModel = normalized;
    }

    // If updating password, hash it
    if (body.newPassword) {
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (body.currentPassword && body.currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      delete body.newPassword;
      delete body.currentPassword;
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    const settings = await updateSettings(body);

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
