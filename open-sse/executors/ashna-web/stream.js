import { ASHNA_WEB, ASHNA_EVENT } from "../../config/ashnaWeb.js";
import { OPENAI_FINISH } from "../../translator/schema/finishReasons.js";
import { AshnaError } from "./protocol.js";

// Read browser SSE incrementally, including split UTF-8, CRLF and multiline data.
// A partial answer is never labelled successful unless Ashna sent a finish event.
export async function* readAshnaEvents(body, signal) {
  if (!body) throw new AshnaError(502, "Ashna returned no response stream", "empty_response");
  const reader = body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", lines = [], size = 0, finished = false;
  function parseFrame() {
    if (!lines.length) return null;
    const data = lines.join("\n");
    lines = [];
    if (data === "[DONE]") {
      if (!finished) throw new AshnaError(502, "Ashna stream ended before finish", "incomplete_stream");
      return "done";
    }
    let event;
    try { event = JSON.parse(data); } catch {
      throw new AshnaError(502, "Invalid Ashna stream JSON", "upstream_error");
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new AshnaError(502, "Invalid Ashna stream event", "upstream_error");
    }
    if ([ASHNA_EVENT.ERROR, ASHNA_EVENT.ABORT].includes(event.type)) {
      const status = [401, 402, 403, 408, 429, 500, 502, 503, 504].includes(event.status) ? event.status
        : /quota|credit|rate.?limit/i.test(`${event.code || ""} ${event.errorText || event.message || ""}`) ? 429 : 502;
      throw new AshnaError(status, "Ashna generation failed", "upstream_stream_error");
    }
    if (event.type === ASHNA_EVENT.FINISH) {
      if (event.finishReason === "error") throw new AshnaError(502, "Ashna generation failed", "upstream_stream_error");
      finished = true;
    }
    return event;
  }
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > ASHNA_WEB.maxOutputBytes) throw new AshnaError(502, "Ashna stream exceeds the output limit", "upstream_error");
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ +/, ""));
        else if (!line) {
          const event = parseFrame();
          if (event === "done") return;
          if (event) yield event;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer || lines.length || !finished) {
      throw new AshnaError(502, "Ashna connection ended before a complete stream", "incomplete_stream");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Sniff only the opening prefix. Ordinary answers stream even when the caller
// offers tools; tool JSON stays private until the whole call is validated.
export async function* ashnaOutput(events, protocol) {
  const parts = [];
  let pending = "", finishReason = OPENAI_FINISH.STOP;
  let mode = protocol.enabled ? (protocol.named || protocol.choice === "required" ? "tool" : "detect") : "text";
  for await (const event of events) {
    const delta = event.delta;
    if (event.type === ASHNA_EVENT.REASONING && typeof delta === "string" && delta) {
      yield { delta: { reasoning_content: delta } };
    } else if (event.type === ASHNA_EVENT.TEXT && typeof delta === "string" && delta) {
      parts.push(delta);
      if (mode === "text") yield { delta: { content: delta } };
      else if (mode === "detect") {
        pending += delta;
        const prefix = pending.trimStart();
        if (prefix.startsWith(protocol.opening)) { mode = "tool"; pending = ""; }
        else if (prefix && !protocol.opening.startsWith(prefix)) {
          mode = "text";
          yield { delta: { content: pending } };
          pending = "";
        }
      }
    } else if (event.type === ASHNA_EVENT.FINISH && event.finishReason === OPENAI_FINISH.LENGTH) {
      finishReason = OPENAI_FINISH.LENGTH;
    }
  }
  const { text, calls } = protocol.parse(parts.join(""));
  if (!text && !calls.length) throw new AshnaError(502, "Ashna returned no answer or function call", "empty_response");
  if (calls.length) {
    yield { delta: { tool_calls: calls.map((call, index) => ({ ...call, index })) } };
    finishReason = OPENAI_FINISH.TOOL_CALLS;
  } else if (mode !== "text") yield { delta: { content: text } };
  yield { delta: {}, finishReason };
}
