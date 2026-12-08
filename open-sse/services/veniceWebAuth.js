import { createHash } from "node:crypto";
import { VENICE_WEB as config } from "../config/veniceWeb.js";
import { normalizeSessionCookieHeader } from "../utils/webCookieAuth.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

export class VeniceWebError extends Error {
  constructor(status, message, code = "upstream_error", retryAfter = null) {
    super(message);
    Object.assign(this, { status, code, retryAfter });
  }
}

const jwtPattern = /^(?:[\w-]+\.){2}[\w-]+$/;
const sidPattern = /^sess_[a-zA-Z0-9]+$/;

export function veniceClientCookie(input) {
  try {
    const cookie = normalizeSessionCookieHeader(String(input || ""), config.cookieName)
      .split(";").map((part) => part.trim())
      .find((part) => part.startsWith(config.cookieName + "="))?.slice(config.cookieName.length + 1);
    if (jwtPattern.test(cookie || "")) return cookie;
  } catch { /* Never echo the supplied credentials. */ }
  throw new VeniceWebError(401, "Paste a valid Clerk __client cookie from clerk.venice.ai", "authentication_error");
}

function jwtPayload(token) {
  if (!jwtPattern.test(token || "")) return null;
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

const hash = (value) => createHash("sha256").update(value).digest("hex");
const setupSignal = (signal) => AbortSignal.any([signal, AbortSignal.timeout(config.setupTimeoutMs)].filter(Boolean));

export async function veniceJson(response, stage) {
  try { return await response.json(); } catch {
    throw new VeniceWebError(502, `${stage} returned an invalid response`, "upstream_protocol_error");
  }
}

export async function veniceResponseError(response, stage) {
  await response.body?.cancel().catch(() => {});
  const status = response.status;
  const authStatuses = stage === "Clerk" ? [400, 401, 403, 404, 422] : [401];
  if (authStatuses.includes(status)) {
    return new VeniceWebError(401, "Venice login expired or was revoked; update the Clerk __client cookie", "authentication_error");
  }
  if (status === 429) {
    const header = response.headers.get("retry-after") || "";
    const reset = response.headers.get("x-ratelimit-resets") || "";
    const retryAfter = /^\d{1,7}$/.test(header) ? header
      : /^\d{10,13}$/.test(reset) ? String(Math.max(1, Math.ceil(Number(reset) / (reset.length === 13 ? 1000 : 1) - Date.now() / 1000)))
        : null;
    return new VeniceWebError(429, "Venice chat quota or rate limit reached", "rate_limit_exceeded", retryAfter);
  }
  if (status === 402) return new VeniceWebError(status, "Venice requires credits or plan access", "payment_required");
  if (status === 403) return new VeniceWebError(status, "Venice denied access", "access_denied");
  return new VeniceWebError(status >= 400 && status < 500 ? status : 502, `${stage} returned HTTP ${status}`);
}

export function veniceHeaders(token, accept = "application/json") {
  return {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    Origin: config.origin,
    Referer: config.referer,
    "Content-Type": "application/json",
    "User-Agent": `venice-middleface/${config.middlefaceVersion}`,
    "X-Venice-Middleface-Version": config.middlefaceVersion,
    "X-Venice-Request-Timestamp-ms": String(Date.now()),
  };
}

export class VeniceWebSessions {
  constructor(fetchImpl = proxyAwareFetch) {
    this.fetchImpl = fetchImpl;
    this.states = new Map();
  }

  state(raw) {
    const cookie = veniceClientCookie(raw);
    const key = hash(cookie);
    let state = this.states.get(key);
    if (!state) {
      state = { cookie, sid: null, token: null, expiresAt: 0 };
      this.remember(key, state);
    }
    return state;
  }

  remember(key, state) {
    this.states.delete(key);
    this.states.set(key, state);
    if (this.states.size > config.maxCachedSessions) this.states.delete(this.states.keys().next().value);
  }

  async clerk(state, path, { method = "GET", signal, proxyOptions } = {}) {
    const response = await this.fetchImpl(`${config.clerkUrl}${path}?__clerk_api_version=${config.clerkVersion}`, {
      method, redirect: "error", signal: setupSignal(signal),
      headers: { Cookie: `${config.cookieName}=${state.cookie}`, Origin: config.origin, Referer: config.origin + "/",
        "User-Agent": "Mozilla/5.0", Accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      ...(method === "POST" ? { body: "" } : {}),
    }, proxyOptions);
    const prefix = config.cookieName + "=";
    for (const line of response.headers.getSetCookie()) {
      if (!line.startsWith(prefix)) continue;
      const value = line.slice(prefix.length).split(";", 1)[0];
      if (jwtPattern.test(value)) {
        state.cookie = value;
        this.remember(hash(value), state);
      }
    }
    return response;
  }

  async mint(state, options) {
    const post = (sid) => this.clerk(state, `/sessions/${sid}/tokens`, { ...options, method: "POST" });
    let response = sidPattern.test(state.sid || "") ? await post(state.sid) : null;
    if (!response || response.status === 404) {
      await response?.body?.cancel().catch(() => {});
      const list = await this.clerk(state, "", options);
      if (!list.ok) throw await veniceResponseError(list, "Clerk");
      const data = await veniceJson(list, "Clerk");
      const client = data?.response || data?.client;
      const active = (Array.isArray(client?.sessions) ? client.sessions : [])
        .filter((session) => session?.status === "active" && sidPattern.test(session.id || ""));
      state.sid = active.find((session) => session.id === client.last_active_session_id)?.id
        || (active.length === 1 ? active[0].id : null);
      if (!state.sid) throw new VeniceWebError(401, "No active Venice session for this cookie", "authentication_error");
      response = await post(state.sid);
    }
    if (!response.ok) throw await veniceResponseError(response, "Clerk");
    const data = await veniceJson(response, "Clerk");
    const token = data?.jwt || data?.response?.jwt;
    const payload = jwtPayload(token);
    if (payload?.sid !== state.sid || !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now()) {
      throw new VeniceWebError(502, "Clerk returned no valid Venice session token", "upstream_protocol_error");
    }
    state.token = token;
    state.expiresAt = payload.exp * 1000;
  }

  async get(raw, options = {}) {
    const input = veniceClientCookie(raw);
    const state = this.state(input);
    if (state.expiresAt <= Date.now() + config.minSessionLifeMs) {
      // One renewal per credential; a cancelled chat must not cancel other callers' renewal.
      state.pending ??= this.mint(state, { proxyOptions: options.proxyOptions }).finally(() => { state.pending = null; });
      await state.pending;
    }
    options.signal?.throwIfAborted();
    return { token: state.token, cookie: state.cookie, changed: state.cookie !== input };
  }

  invalidate(raw, token) {
    const state = this.state(raw);
    if (state.token === token) state.expiresAt = 0;
  }
}

export const veniceWebSessions = new VeniceWebSessions();

export async function probeVeniceWeb(credential) {
  const signal = AbortSignal.timeout(config.setupTimeoutMs);
  const { token } = await veniceWebSessions.get(credential, { signal });
  const response = await proxyAwareFetch(config.profileUrl, { headers: veniceHeaders(token), redirect: "error", signal });
  if (!response.ok) throw await veniceResponseError(response, "Venice");
  const result = await veniceJson(response, "Venice");
  const profile = jwtPayload(result?.token);
  if (!profile?.userType) throw new VeniceWebError(401, "Venice session is not signed in", "authentication_error");
  return { email: typeof profile.email === "string" ? profile.email : "" };
}
