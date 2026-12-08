import path from "node:path";
import { fetch as directFetch } from "undici";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { handleChatCompletions } from "magpie-aws-quick/lib/handler.mjs";
import { createDirectBackend, createSessionStore as createOAuthStore, defaultStoreDir } from "magpie-aws-quick/lib/oauth.mjs";
import { createSessionStore as createThreadStore } from "magpie-aws-quick/lib/sessions.mjs";
import { modeFor } from "magpie-aws-quick/lib/translate.mjs";
import { observeQuickResponse } from "./awsQuickUsage.js";

const oauthStore = createOAuthStore();
const threadStore = createThreadStore({ file: path.join(defaultStoreDir(), "9router-thread-sessions.json") });
const backends = new Map();

function backendFor(key) {
  if (!backends.has(key)) {
    backends.set(key, createDirectBackend({
      load: () => oauthStore.get(key),
      persist: (session) => oauthStore.set(key, session),
      // 9router patches global fetch for provider proxies; Quick's OIDC
      // refresh must use a direct fetch, as its standalone plugin does.
      fetchImpl: directFetch,
    }));
  }
  return backends.get(key);
}

export class AwsQuickExecutor extends BaseExecutor {
  constructor() {
    super("aws-quick", PROVIDERS["aws-quick"]);
  }

  async execute({ model, body, stream, credentials, signal, log }) {
    const key = credentials?.apiKey;
    if (!key || !oauthStore.get(key)) {
      return {
        response: new Response(JSON.stringify({ error: { message: "Amazon Quick session missing; sign in again", type: "authentication_error" } }), {
          status: 401, headers: { "content-type": "application/json" },
        }),
        url: this.config.baseUrl,
        headers: {},
        transformedBody: body,
      };
    }

    // 9router's public thinking suffix is not part of Quick's agent_mode.
    const requestedModel = String(model || body?.model || "smart");
    const suffix = requestedModel.match(/\(([^()]*)\)\s*$/);
    const wireModel = suffix ? requestedModel.slice(0, suffix.index).trim() : requestedModel;
    const effort = String(suffix?.[1] || body?.reasoning_effort || "").toLowerCase();
    const effortHeader = effort === "none" ? "off" : effort === "xhigh" ? "max" : effort;
    const clientIncludesUsage = body?.stream_options?.include_usage === true;
    const transformedBody = {
      ...body,
      model: wireModel,
      stream: stream === true,
      ...(stream === true ? { stream_options: { ...(body.stream_options || {}), include_usage: true } } : {}),
    };
    const backend = backendFor(key);
    const rawResponse = await handleChatCompletions({
      body: transformedBody,
      outpostMgr: backend,
      sessions: threadStore,
      options: { identity: `9router:${key}` },
      effortHeader,
      signal,
    });
    const response = await observeQuickResponse(rawResponse, {
      log, mode: modeFor(wireModel), stream: stream === true, clientIncludesUsage,
    });
    return { response, url: this.config.baseUrl, headers: {}, transformedBody };
  }
}
