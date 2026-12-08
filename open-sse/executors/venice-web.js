import { randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { VENICE_WEB, VENICE_WEB_MODEL } from "../config/veniceWeb.js";
import { VeniceWebError, VeniceWebSessions, veniceWebSessions, veniceHeaders,
  veniceJson, veniceResponseError } from "../services/veniceWebAuth.js";
import { FORMATS } from "../translator/formats.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { chatChunkSse } from "../utils/sse.js";
import { SSE_DONE, SSE_HEADERS_NO_BUFFER } from "../utils/sseConstants.js";
import { makeVeniceBody, readVeniceEvents, veniceOutput, veniceToolProtocol } from "./venice-web/protocol.js";

export class VeniceWebExecutor extends BaseExecutor {
  constructor({ fetchImpl = proxyAwareFetch, sessions } = {}) {
    super(VENICE_WEB.id, PROVIDERS[VENICE_WEB.id]);
    this.fetchImpl = fetchImpl;
    this.sessions = sessions || (fetchImpl === proxyAwareFetch ? veniceWebSessions : new VeniceWebSessions(fetchImpl));
  }

  async execute({ model, body, credentials, signal, proxyOptions, onCredentialsRefreshed }) {
    const abort = new AbortController();
    const timeout = AbortSignal.timeout(VENICE_WEB.timeoutMs);
    const requestSignal = AbortSignal.any([signal, abort.signal, timeout].filter(Boolean));
    const url = `${VENICE_WEB.chatUrl}?${new URLSearchParams({ agentModelId: model })}`;
    const headers = { "Content-Type": "application/json", Accept: "text/event-stream" };
    let iterator, transformedBody;
    const result = (response) => ({ response, url, headers, transformedBody, responseFormat: FORMATS.OPENAI });
    try {
      if (model !== VENICE_WEB_MODEL.id) throw new VeniceWebError(404, "Model is not enabled in Venice Web", "model_not_found");
      const tools = veniceToolProtocol(body);
      transformedBody = makeVeniceBody(body, tools);
      const raw = credentials?.apiKey;
      const { token, cookie, changed } = await this.sessions.get(raw, { signal: requestSignal, proxyOptions });
      if (changed && onCredentialsRefreshed) await onCredentialsRefreshed({ apiKey: cookie });
      const attestationResponse = await this.fetchImpl(VENICE_WEB.attestationUrl, {
        method: "POST", redirect: "error", signal: requestSignal,
        headers: veniceHeaders(token), body: JSON.stringify({ env: {} }),
      }, proxyOptions);
      if (!attestationResponse.ok) {
        if (attestationResponse.status === 401) this.sessions.invalidate(raw, token);
        throw await veniceResponseError(attestationResponse, "Venice");
      }
      const attestation = await veniceJson(attestationResponse, "Venice");
      const verification = attestation?.token || attestation?.tokens?.[0]?.token;
      if (typeof verification !== "string" || !verification) throw new VeniceWebError(502, "Venice did not issue a verification token");

      const upstream = await this.fetchImpl(url, { method: "POST", redirect: "error", signal: requestSignal,
        body: JSON.stringify(transformedBody),
        headers: { ...veniceHeaders(token, "text/event-stream"), "X-Venice-Client-Attestation": verification },
      }, proxyOptions);
      if (!upstream.ok) {
        if (upstream.status === 401) this.sessions.invalidate(raw, token);
        throw await veniceResponseError(upstream, "Venice");
      }
      if (!upstream.headers.get("content-type")?.includes("text/event-stream")) {
        await upstream.body?.cancel().catch(() => {});
        throw new VeniceWebError(502, "Venice did not return a chat stream", "upstream_protocol_error");
      }
      iterator = veniceOutput(readVeniceEvents(upstream.body, requestSignal), tools);
      // Only actual thinking/answer can commit the route. Pre-output status errors
      // remain HTTP errors so 9router can apply its normal account/combo handling.
      let next = await iterator.next();
      const encoder = new TextEncoder();
      const metadata = { id: `chatcmpl-venice-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model };
      const responseBody = new ReadableStream({
        async pull(controller) {
          try {
            requestSignal.throwIfAborted();
            next ??= await iterator.next();
            if (next.done) {
              controller.enqueue(encoder.encode(SSE_DONE));
              controller.close();
              abort.abort();
              return;
            }
            controller.enqueue(encoder.encode(chatChunkSse({ ...metadata, ...next.value })));
            next = null;
          } catch (error) {
            abort.abort();
            controller.error(error instanceof VeniceWebError ? error
              : new VeniceWebError(502, "Venice chat stream interrupted", "incomplete_stream"));
          }
        },
        async cancel() {
          abort.abort();
          await iterator.return().catch(() => {});
        },
      });
      return result(new Response(responseBody, { headers: SSE_HEADERS_NO_BUFFER }));
    } catch (error) {
      abort.abort();
      await iterator?.return().catch(() => {});
      if (signal?.aborted) throw signal.reason || error;
      const timedOut = timeout.aborted || error.name === "TimeoutError";
      const safe = error instanceof VeniceWebError ? error : timedOut
        ? new VeniceWebError(504, "Venice request timed out", "upstream_timeout")
        : new VeniceWebError(502, "Venice connection failed", "upstream_connection_error");
      return result(Response.json({ error: { message: safe.message, type: safe.code, code: safe.code } }, {
        status: safe.status, headers: safe.retryAfter ? { "Retry-After": safe.retryAfter } : undefined,
      }));
    }
  }
}
