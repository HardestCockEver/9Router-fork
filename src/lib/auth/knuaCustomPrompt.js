import { createHash, timingSafeEqual } from "node:crypto";

export const KNUA_CUSTOM_PROMPT_PATH = "/api/integrations/knua/custom-prompt";

// This credential authorizes only the dedicated prompt endpoint. It is not an
// inference API key or a dashboard session and is never stored in public settings.
export function authenticateKnuaCustomPrompt(request) {
  const expected = process.env.KNUA_CUSTOM_PROMPT_TOKEN_SHA256;
  if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) {
    return { status: 503, error: "Custom prompt management is not configured" };
  }
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const suppliedHash = createHash("sha256").update(token).digest();
  if (!token || !timingSafeEqual(suppliedHash, Buffer.from(expected, "hex"))) {
    return { status: 401, error: "Invalid custom prompt management token" };
  }
  return null;
}
