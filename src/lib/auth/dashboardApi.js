import { getSettings } from "@/lib/localDb";
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";
import { getConsistentMachineId } from "@/shared/utils/machineId";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const CLI_TOKEN_SALT = "9r-cli-auth";
let cachedCliToken;

export async function hasValidCliToken(request) {
  const token = request?.headers?.get(CLI_TOKEN_HEADER);
  if (!token) return false;
  cachedCliToken ??= await getConsistentMachineId(CLI_TOKEN_SALT);
  return token === cachedCliToken;
}

export async function hasValidDashboardSession(request) {
  return await verifyDashboardAuthToken(request?.cookies?.get("auth_token")?.value);
}

export async function loadDashboardSettings() {
  try {
    return await getSettings();
  } catch {
    return null;
  }
}

export async function isAuthenticated(request) {
  if (await hasValidDashboardSession(request)) return true;
  return (await loadDashboardSettings())?.requireLogin === false;
}

// Use the same dashboard policy in API handlers as in the Next proxy.
export async function requireDashboardApiAuth(request, { alwaysRequireLogin = false } = {}) {
  if (await hasValidCliToken(request)) return null;
  const allowed = alwaysRequireLogin ? await hasValidDashboardSession(request) : await isAuthenticated(request);
  return allowed ? null : Response.json({ error: "Unauthorized" }, {
    status: 401,
    headers: { "Cache-Control": "no-store" },
  });
}
