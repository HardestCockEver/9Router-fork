import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetch as directFetch } from "undici";
import { createProviderConnection } from "@/models";
import {
  createSessionStore, keyForSession, OAuthError, startOAuthLogin, takeDiscovery,
} from "magpie-aws-quick/lib/oauth.mjs";

const attempts = new Map();
const accountStore = createSessionStore();
const ATTEMPT_TTL_MS = 15 * 60 * 1000;

function validateCallbackUrl(value) {
  if (typeof value !== "string" || value.length > 8192) throw new Error("Invalid callback URL");
  let url;
  try { url = new URL(value); } catch { throw new Error("Paste the full localhost callback URL"); }
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("The callback URL must point to localhost");
  }
  if (url.searchParams.has("nonce")) {
    if (url.pathname !== "/callback") throw new Error("Invalid Amazon Quick discovery callback");
    const issuer = new URL(url.searchParams.get("issuerUrl") || "");
    const tenant = new URL(url.searchParams.get("tenantUrl") || "");
    const region = url.searchParams.get("idcRegion") || "";
    if (issuer.protocol !== "https:" || issuer.hostname !== "identitycenter.amazonaws.com" || issuer.port
      || tenant.protocol !== "https:" || tenant.port
      || !/^[a-z0-9-]+\.dp\.appintegrations\.[a-z0-9-]+\.prod\.plato\.ai\.aws\.dev$/.test(tenant.hostname)
      || !/^[a-z]{2}-[a-z]+-\d+$/.test(region)) {
      throw new Error("Amazon Quick discovery returned an unexpected issuer or tenant");
    }
  } else if (!url.searchParams.has("code") || !url.searchParams.has("state") || url.pathname !== "/") {
    throw new Error("The callback URL has no authorization code");
  }
  return value;
}

function cleanExpired() {
  for (const [id, attempt] of attempts) {
    if (Date.now() - attempt.createdAt < ATTEMPT_TTL_MS) continue;
    attempt.generation++;
    attempt.started?.cancel();
    rmSync(attempt.discoveryDir, { recursive: true, force: true });
    attempts.delete(id);
  }
}

async function saveAccount(session) {
  const key = keyForSession(session);
  accountStore.set(key, session);
  const name = session.email || session.display_name || session.aws_account_id || "Amazon Quick";
  await createProviderConnection({
    provider: "aws-quick",
    authType: "oauth",
    apiKey: key,
    email: session.email || undefined,
    name,
    defaultModel: "smart",
    providerSpecificData: { accountName: session.account_name || "" },
    isActive: true,
  });
  return { name };
}

async function launch(attempt, discovery) {
  const started = await startOAuthLogin({ dir: attempt.discoveryDir, discovery, fetchImpl: directFetch });
  const generation = ++attempt.generation;
  attempt.started = started;
  attempt.status = "waiting";
  attempt.error = null;
  attempt.url = started.url;
  attempt.finalize = (session) => {
    if (generation !== attempt.generation) return Promise.resolve(null);
    attempt.saving ??= saveAccount(session).then((result) => {
      attempt.status = "done";
      attempt.name = result.name;
      rmSync(attempt.discoveryDir, { recursive: true, force: true });
      return result;
    }).catch((error) => {
      attempt.status = "error";
      attempt.error = error.message;
      throw error;
    });
    return attempt.saving;
  };
  started.done.then(attempt.finalize).catch((error) => {
    if (generation !== attempt.generation || attempt.status === "done") return;
    attempt.status = "error";
    attempt.error = error.message;
  });
  return started.url;
}

export async function startAwsQuickLogin() {
  cleanExpired();
  if ([...attempts.values()].filter((attempt) => attempt.status === "waiting").length >= 4) {
    throw new Error("Too many Amazon Quick sign-ins in progress");
  }
  const id = randomUUID();
  const attempt = {
    id, createdAt: Date.now(), generation: 0,
    discoveryDir: mkdtempSync(path.join(os.tmpdir(), "9router-aws-quick-")),
  };
  attempts.set(id, attempt);
  try {
    const authUrl = await launch(attempt);
    return { attemptId: id, authUrl };
  } catch (error) {
    attempts.delete(id);
    rmSync(attempt.discoveryDir, { recursive: true, force: true });
    throw error;
  }
}

export function awsQuickLoginStatus(id) {
  cleanExpired();
  const attempt = attempts.get(id);
  if (!attempt) return { status: "missing" };
  return { status: attempt.status, ...(attempt.name ? { name: attempt.name } : {}), ...(attempt.error ? { error: attempt.error } : {}) };
}

export async function finishAwsQuickLogin(id, callbackUrl) {
  cleanExpired();
  const attempt = attempts.get(id);
  if (!attempt || attempt.status !== "waiting") throw new Error("Login attempt expired; start again");
  validateCallbackUrl(callbackUrl);
  try {
    const session = await attempt.started.submit(callbackUrl);
    const result = await attempt.finalize(session);
    return { status: "done", name: result.name };
  } catch (error) {
    if (!(error instanceof OAuthError) || error.kind !== "discovery-saved") throw error;
    const discovery = takeDiscovery(attempt.discoveryDir);
    if (!discovery) throw new Error("Amazon Quick account discovery expired; start again");
    attempt.generation++;
    attempt.started.cancel();
    attempt.saving = null;
    const authUrl = await launch(attempt, discovery);
    return { status: "continue", authUrl };
  }
}

export function cancelAwsQuickLogin(id) {
  const attempt = attempts.get(id);
  if (!attempt) return;
  attempt.generation++;
  attempt.started?.cancel();
  rmSync(attempt.discoveryDir, { recursive: true, force: true });
  attempts.delete(id);
}

export async function importLocalAwsQuickSessions() {
  const imported = [];
  for (const key of accountStore.list()) {
    const session = accountStore.get(key);
    if (!session?.jwt) continue;
    imported.push(await saveAccount(session));
  }
  return { imported: imported.length, accounts: imported.map(({ name }) => name) };
}
