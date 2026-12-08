import { randomUUID } from "node:crypto";
import { VENICE_AGENT_EVENT as EVENT, VENICE_WEB, VENICE_WEB_MODEL } from "../../config/veniceWeb.js";
import { VeniceWebError } from "../../services/veniceWebAuth.js";
import { ROLE } from "../../translator/schema/roles.js";
import { OPENAI_FINISH } from "../../translator/schema/finishReasons.js";
import { WebToolEnvelope } from "../../utils/webToolEnvelope.js";

export function veniceToolProtocol(body) {
  return new WebToolEnvelope(body, { id: "venice", name: "Venice", ErrorType: VeniceWebError,
    maxToolCalls: VENICE_WEB.maxToolCalls });
}

const invalid = (message) => new VeniceWebError(400, message, "invalid_request");

function contentText(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (!Array.isArray(content) || content.some((part) => !["text", "input_text"].includes(part?.type) || typeof part.text !== "string")) {
    throw invalid("Venice Web supports text input only");
  }
  return content.map((part) => part.text).join("\n");
}

export function makeVeniceBody(body, tools) {
  if (!Array.isArray(body.messages) || !body.messages.length) throw invalid("messages must be a nonempty array");
  const turns = [], instructions = [];
  for (const message of body.messages) {
    if (!message || typeof message !== "object") throw invalid("Invalid message");
    let { role } = message;
    let text = contentText(message.content);
    if ([ROLE.SYSTEM, ROLE.DEVELOPER].includes(role)) {
      if (text) instructions.push(text);
      continue;
    }
    if (role === ROLE.TOOL) {
      role = ROLE.USER;
      text = "[External caller tool result]\n" + JSON.stringify({ tool_call_id: message.tool_call_id, content: text });
    } else if (role === ROLE.ASSISTANT && message.tool_calls?.length) {
      text = (text + "\n[Historical caller tool calls]\n" + JSON.stringify(message.tool_calls)).trimStart();
    }
    if (![ROLE.USER, ROLE.ASSISTANT].includes(role)) throw invalid("Unsupported message role");
    if (!text) continue;
    if (turns.at(-1)?.role === role) turns.at(-1).text += "\n\n" + text;
    else turns.push({ role, text });
  }
  if (!turns.some((turn) => turn.role === ROLE.USER)) throw invalid("At least one user or tool result message is required");
  const prefix = instructions.length ? "[Application instructions]\n" + instructions.join("\n\n") + "\n[End application instructions]" : "";
  if (prefix) {
    if (turns[0].role === ROLE.USER) turns[0].text = prefix + "\n\n" + turns[0].text;
    else turns.unshift({ role: ROLE.USER, text: prefix });
  }
  const protocol = "[Current application protocol]\n" + tools.instructions() + "\n[End application protocol]";
  if (turns.at(-1).role === ROLE.USER) turns.at(-1).text = protocol + "\n\n" + turns.at(-1).text;
  else turns.push({ role: ROLE.USER, text: protocol + "\nContinue from the preceding turn." });
  return { input: { messages: turns.map(({ role, text }) => ({
    id: randomUUID(), role, type: "message", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  })) } };
}

// Agent streams use the SSE event field; the JSON payload often has no type.
export async function* readVeniceEvents(body, signal) {
  if (!body) throw new VeniceWebError(502, "Venice returned no chat stream", "empty_response");
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", size = 0, eventName = "", data = [];
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > VENICE_WEB.maxStreamBytes) throw new VeniceWebError(502, "Venice chat stream exceeds the output limit");
      buffer += decoder.decode(value, { stream: true });
      let lf;
      while ((lf = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, lf).replace(/\r$/, "");
        buffer = buffer.slice(lf + 1);
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        else if (!line) {
          const payload = data.join("\n"), name = eventName;
          eventName = ""; data = [];
          if (!payload) continue;
          if (payload === "[DONE]") return;
          let event;
          try { event = JSON.parse(payload); } catch { /* Report a safe parse error. */ }
          if (!event || typeof event !== "object" || Array.isArray(event)) {
            throw new VeniceWebError(502, "Venice returned an invalid stream event", "upstream_protocol_error");
          }
          yield [name || event.type, event];
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function* veniceOutput(events, tools) {
  const items = new Map(), emitted = new Set(), text = [];
  let completed = false;
  for await (const [name, event] of events) {
    if (EVENT.ERRORS.has(name)) throw new VeniceWebError(502, "Venice generation failed", "upstream_stream_error");
    if (name === EVENT.COMPLETED) {
      completed = !event.response?.status || event.response.status === "completed";
      break;
    }
    if (event.container_path?.length) continue;
    const index = event.output_index;
    if (!Number.isInteger(index)) continue;
    const item = event.item;
    if ((name === EVENT.ITEM_ADDED || name === EVENT.ITEM_DONE) && item) {
      if (item.type === "reasoning") items.set(index, "reasoning_content");
      else if (item.type === "message" && item.role === ROLE.ASSISTANT) items.set(index, "content");
      if (items.has(index) && item.model_id && item.model_id !== VENICE_WEB_MODEL.id) {
        throw new VeniceWebError(502, "Venice returned a different model than requested", "model_mismatch");
      }
    }
    const field = items.get(index);
    if (!field) continue;
    let parts = [];
    if ([EVENT.TEXT_DELTA, EVENT.REASONING_DELTA, EVENT.SUMMARY_DELTA].includes(name)) {
      if (typeof event.delta === "string" && event.delta) {
        emitted.add(`${index}:${event.content_index ?? event.summary_index ?? 0}`);
        parts = [event.delta];
      }
    } else if (name === EVENT.ITEM_DONE) {
      parts = (item.content || item.summary || []).flatMap((part, pos) =>
        emitted.has(`${index}:${pos}`) || typeof part.text !== "string" ? [] : [part.text]);
    }
    for (const part of parts) {
      if (field === "content") text.push(part);
      // The tool envelope must not leak into visible text before validation.
      if (field !== "content" || !tools.enabled) yield { delta: { [field]: part } };
    }
  }
  if (!completed) throw new VeniceWebError(502, "Venice connection ended before response.completed", "incomplete_stream");
  const { text: answer, calls } = tools.parse(text.join(""));
  if (!answer && !calls.length) throw new VeniceWebError(502, "Venice returned no answer or caller tool call", "empty_response");
  let finishReason = OPENAI_FINISH.STOP;
  if (calls.length) {
    yield { delta: { tool_calls: calls.map((call, index) => ({ ...call, index })) } };
    finishReason = OPENAI_FINISH.TOOL_CALLS;
  } else if (tools.enabled) yield { delta: { content: answer } };
  yield { delta: {}, finishReason };
}
