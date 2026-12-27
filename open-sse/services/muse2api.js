import { Agent, fetch } from "undici";
import { PROVIDERS } from "../providers/index.js";
import { MUSE2API_ID, MUSE2API_ORIGIN } from "../providers/registry/muse2api.js";
import { parseUpstreamError } from "../utils/error.js";

const dispatcher = new Agent();
const accountsUrl = `${MUSE2API_ORIGIN}/admin/accounts`;

function fetchLocal(target, options) {
  return fetch(target, { ...options, dispatcher, redirect: "error" });
}

// The sidecar key grants access to its admin API. Keep it on the local inference endpoints.
export function fetchMuse2Api(url, options) {
  const target = new URL(url);
  if (target.origin !== MUSE2API_ORIGIN || !target.pathname.startsWith("/v1/")) {
    throw new Error("Invalid muse2api inference endpoint");
  }
  return fetchLocal(target, options);
}

export function muse2ApiAuth(apiKey) {
  return { Authorization: `Bearer ${apiKey}` };
}

export function listMuseAccounts(apiKey, offset, limit, signal) {
  const url = new URL(accountsUrl);
  url.search = new URLSearchParams({ offset, limit });
  return fetchLocal(url, { headers: muse2ApiAuth(apiKey), signal });
}

export function refreshMuseAccountQuota(apiKey, accountId, signal) {
  if (typeof accountId !== "string" || !/^[a-z\d_-]+$/i.test(accountId)) {
    throw new Error("Invalid Muse account ID");
  }
  const url = `${accountsUrl}/${accountId}/quota`;
  return fetchLocal(url, { method: "POST", headers: muse2ApiAuth(apiKey), signal });
}

export async function testMuse2ApiKey(apiKey) {
  try {
    const response = await fetchMuse2Api(PROVIDERS[MUSE2API_ID].validateUrl, {
      headers: muse2ApiAuth(apiKey),
      signal: AbortSignal.timeout(8_000),
    });
    await response.body?.cancel();
    if (response.ok) return { valid: true, error: null };
    if (response.status === 401 || response.status === 403) {
      return { valid: false, error: "Invalid muse2api API key" };
    }
    return { valid: false, error: `muse2api model list returned HTTP ${response.status}` };
  } catch {
    return { valid: false, error: "Cannot reach the local muse2api service" };
  }
}

export function muse2ApiErrorMessage(text) {
  try {
    const detail = JSON.parse(text).detail;
    if (typeof detail === "string") return detail;
  } catch {}
  return text;
}

export async function readMuse2ApiJson(response) {
  if (response.ok) return response.json();
  const { statusCode, message } = await parseUpstreamError(response);
  throw Object.assign(new Error(muse2ApiErrorMessage(message)), { status: statusCode });
}
