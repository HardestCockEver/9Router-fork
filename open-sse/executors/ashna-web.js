import { randomBytes } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { ASHNA_WEB, ASHNA_DEFAULT_MODEL } from "../config/ashnaWeb.js";
import { PROVIDERS } from "../config/providers.js";
import { FORMATS } from "../translator/formats.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { chatChunkSse } from "../utils/sse.js";
import { SSE_DONE, SSE_HEADERS_NO_BUFFER } from "../utils/sseConstants.js";
import { AshnaError, AshnaToolProtocol, ashnaCookie, makeAshnaBody } from "./ashna-web/protocol.js";
import { ashnaOutput, readAshnaEvents } from "./ashna-web/stream.js";

export class AshnaWebExecutor extends BaseExecutor {
  constructor({ fetchImpl = proxyAwareFetch } = {}) {
    super(ASHNA_WEB.id, PROVIDERS[ASHNA_WEB.id]);
    this.fetchImpl = fetchImpl;
    this.models = new Map([[ASHNA_DEFAULT_MODEL.id, ASHNA_DEFAULT_MODEL]]);
    this.catalogUpdatedAt = 0;
    this.catalogPending = null;
  }

  async resolveModel(modelId, signal, proxyOptions) {
    if (!this.models.has(modelId) || Date.now() - this.catalogUpdatedAt > ASHNA_WEB.catalogTtlMs) {
      this.catalogPending ??= this.fetchImpl(ASHNA_WEB.catalogUrl, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(ASHNA_WEB.catalogTimeoutMs)].filter(Boolean)),
      }, proxyOptions).then(async (res) => {
        if (!res.ok) throw new Error("Catalog unavailable");
        const data = await res.json();
        if (!Array.isArray(data.foundationModels)) throw new Error("Invalid catalog");
        this.models = new Map(data.foundationModels.filter((model) => typeof model?.id === "string").map((model) => [model.id, model]));
        this.catalogUpdatedAt = Date.now();
      }).finally(() => { this.catalogPending = null; });
      try { await this.catalogPending; } catch {
        signal?.throwIfAborted();
        // Keep saved metadata for known models; never invent an unknown model.
        if (!this.models.has(modelId)) throw new AshnaError(502, "Ashna model catalog is unavailable", "catalog_unavailable");
      }
    }
    if (!this.models.has(modelId)) throw new AshnaError(400, "Unknown Ashna model", "model_not_found");
    return this.models.get(modelId);
  }

  async execute({ model, body, credentials, signal, proxyOptions }) {
    const abort = new AbortController();
    const timeoutSignal = AbortSignal.timeout(ASHNA_WEB.timeoutMs);
    const requestSignal = AbortSignal.any([signal, abort.signal, timeoutSignal].filter(Boolean));
    let iterator, upstream, transformedBody = body;
    // Returned headers are request-log metadata, never the actual browser cookie.
    const safeHeaders = { "Content-Type": "text/plain", Accept: "text/event-stream", Cookie: "[redacted]" };
    const result = (response) => ({ response, url: ASHNA_WEB.chatUrl, headers: safeHeaders,
      transformedBody, responseFormat: FORMATS.OPENAI });
    try {
      const cookie = ashnaCookie(credentials?.apiKey || credentials?.cookie || credentials?.providerSpecificData?.cookie);
      const protocol = new AshnaToolProtocol(body);
      transformedBody = makeAshnaBody(body, await this.resolveModel(model, requestSignal, proxyOptions), protocol);
      upstream = await this.fetchImpl(ASHNA_WEB.chatUrl, {
        method: "POST", signal: requestSignal, body: JSON.stringify(transformedBody),
        headers: { ...safeHeaders, Cookie: cookie, Origin: ASHNA_WEB.origin,
          Referer: ASHNA_WEB.origin + "/", "User-Agent": "Mozilla/5.0" },
      }, proxyOptions);
      if (!upstream.ok) {
        const status = upstream.status;
        const headers = { "Content-Type": "application/json" };
        if (upstream.headers.get("retry-after")) headers["Retry-After"] = upstream.headers.get("retry-after");
        await upstream.body?.cancel().catch(() => {});
        abort.abort();
        const message = status === 401 ? "Ashna session cookie expired or invalid" : `Ashna returned HTTP ${status}`;
        return result(new Response(JSON.stringify({ error: { message, type: "upstream_error", code: "upstream_error" } }), { status, headers }));
      }
      iterator = ashnaOutput(readAshnaEvents(upstream.body, requestSignal), protocol);
      // Pre-read actual output so auth/quota/early stream errors still reach
      // 9router's built-in connection fallback before this account is committed.
      const first = await iterator.next();
      const encoder = new TextEncoder();
      const metadata = { id: `chatcmpl-ashna-${randomBytes(12).toString("hex")}`, created: Math.floor(Date.now() / 1000), model };
      let next = first, finished = false;
      const responseBody = new ReadableStream({
        async pull(controller) {
          try {
            requestSignal.throwIfAborted();
            if (!next) next = await iterator.next();
            if (next.done) {
              controller.enqueue(encoder.encode(SSE_DONE));
              controller.close();
              finished = true;
              abort.abort();
              return;
            }
            controller.enqueue(encoder.encode(chatChunkSse({ ...metadata, ...next.value })));
            next = null;
          } catch (error) {
            finished = true;
            // Let the shared stream handler emit the client's error format.
            // There is no success finish frame or account retry after output.
            controller.error(error instanceof AshnaError ? error : new AshnaError(502, "Ashna stream interrupted", "incomplete_stream"));
            abort.abort();
          }
        },
        async cancel() {
          if (finished) return;
          finished = true;
          abort.abort();
          await iterator.return().catch(() => {});
        },
      });
      return result(new Response(responseBody, { headers: SSE_HEADERS_NO_BUFFER }));
    } catch (error) {
      abort.abort();
      await iterator?.return().catch(() => {});
      if (signal?.aborted) throw signal.reason || error;
      const status = error instanceof AshnaError ? error.status : timeoutSignal.aborted ? 504 : 502;
      const code = error instanceof AshnaError ? error.code : "upstream_connection_error";
      const message = error instanceof AshnaError ? error.message : status === 504 ? "Ashna request timed out" : "Ashna connection failed";
      return result(new Response(JSON.stringify({ error: { message, code, type: code } }), {
        status, headers: { "Content-Type": "application/json" },
      }));
    }
  }
}
