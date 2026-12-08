import { describe, it, expect, vi, afterEach } from "vitest";
import { AshnaWebExecutor } from "../../open-sse/executors/ashna-web.js";
import { AshnaToolProtocol, ashnaCookie, makeAshnaBody } from "../../open-sse/executors/ashna-web/protocol.js";
import { readAshnaEvents } from "../../open-sse/executors/ashna-web/stream.js";
import { ASHNA_WEB, ASHNA_DEFAULT_MODEL } from "../../open-sse/config/ashnaWeb.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { fetchWebIdentity, hasWebIdentityProbe } from "../../open-sse/services/webIdentity.js";
import { getWebLoginConfig } from "../../open-sse/services/webLoginConfig.js";
import { peekStreamForContent, reconstructStream } from "../../open-sse/services/emptyFailover.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}), trackPendingRequest: vi.fn(),
}));

const enc = new TextEncoder(), dec = new TextDecoder();
const frame = (value) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const finish = { type: "finish", finishReason: "stop" };
const request = () => ({ model: ASHNA_DEFAULT_MODEL.id, stream: true,
  messages: [{ role: "user", content: "Answer directly" }] });
const tools = [{ type: "function", function: { name: "Write", parameters: {
  type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } },
  required: ["file_path", "content"],
} } }];
const credentials = { apiKey: "test-session" };
const events = (...items) => new Response(items.map(frame).join("") + "data: [DONE]\r\n\r\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gate(first) {
  let controller;
  const response = new Response(new ReadableStream({ start(c) { controller = c; c.enqueue(enc.encode(first)); } }));
  return { response, release: (tail) => { controller.enqueue(enc.encode(tail)); controller.close(); } };
}
function executor(chat) {
  const fetchImpl = vi.fn(chat);
  const instance = new AshnaWebExecutor({ fetchImpl });
  instance.catalogUpdatedAt = Date.now();
  return { instance, fetchImpl };
}
function jsonFrames(text) {
  return text.split(/\r?\n/).filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)));
}
function deltas(text) { return jsonFrames(text).flatMap((event) => event.choices || []).map((choice) => choice.delta); }
const call = (instance, body = request(), extra = {}) => instance.execute({ model: body.model, body, credentials, ...extra });

afterEach(() => vi.unstubAllGlobals());

describe("Ashna Web native provider", () => {
  it("registers a cookie provider, executor, default model, and text-only thinking capabilities", () => {
    expect(PROVIDERS[ASHNA_WEB.id].baseUrl).toBe(ASHNA_WEB.chatUrl);
    expect(getExecutor(ASHNA_WEB.id)).toBeInstanceOf(AshnaWebExecutor);
    expect(PROVIDER_MODELS[ASHNA_WEB.id].map((m) => m.id)).toEqual([ASHNA_DEFAULT_MODEL.id]);
    expect(getCapabilitiesForModel(ASHNA_WEB.id, ASHNA_DEFAULT_MODEL.id)).toMatchObject({
      vision: false, tools: true, reasoning: true, thinkingCanDisable: false, contextWindow: 1048576,
    });
    expect(hasWebIdentityProbe(ASHNA_WEB.id)).toBe(true);
    expect(getWebLoginConfig(ASHNA_WEB.id).tokenSources[0].name).toBe("ashna-web");
  });

  it("accepts a bare session, a full Cookie header, and Cookie Editor JSON", () => {
    expect(ashnaCookie("session")).toBe("ashna-web=session");
    expect(ashnaCookie("Cookie: ashna-web=session; authjs.csrf-token=csrf")).toBe("ashna-web=session; authjs.csrf-token=csrf");
    expect(ashnaCookie(JSON.stringify([{ name: "ashna-web", value: "session" }]))).toBe("ashna-web=session");
    for (const raw of ["", "other=value", "ashna-web=session\r\nInjected: bad"]) expect(() => ashnaCookie(raw)).toThrow();
  });

  it("streams ordinary text with tools offered before upstream finishes", async () => {
    const upstream = gate(frame({ type: "text-delta", delta: "  Hello" }));
    const { instance } = executor(async () => upstream.response);
    const { response } = await call(instance, { ...request(), tools });
    const reader = response.body.getReader();
    const first = dec.decode((await reader.read()).value);
    expect(deltas(first)).toEqual([{ content: "  Hello" }]);
    upstream.release(frame({ type: "text-delta", delta: " world" }) + frame(finish) + "data: [DONE]\n\n");
    const rest = await new Response(new ReadableStream({ async pull(c) {
      const next = await reader.read(); if (next.done) c.close(); else c.enqueue(next.value);
    } })).text();
    expect(deltas(first + rest).map((d) => d.content || "").join("")).toBe("  Hello world");
    expect(jsonFrames(rest).at(-1).choices[0].finish_reason).toBe("stop");
  });

  it("streams thinking immediately but hides split tool JSON until finish and validation", async () => {
    let upstream;
    const { instance } = executor(async (_url, options) => {
      const tag = JSON.stringify(JSON.parse(options.body).messages).match(/ashna_tools_[a-f0-9]+/)[0];
      const envelope = `<${tag}>` + JSON.stringify({ calls: [{ name: "Write",
        arguments: { file_path: "hello.py", content: "print('xin chào')\n" } }] }) + `</${tag}>`;
      upstream = gate(frame({ type: "reasoning-delta", delta: "Planning the file" })
        + frame({ type: "text-delta", delta: "  <ashna_" }));
      upstream.tail = frame({ type: "text-delta", delta: envelope.slice("<ashna_".length) })
        + frame(finish) + "data: [DONE]\n\n";
      return upstream.response;
    });
    const { response, headers } = await call(instance, { ...request(), tools });
    const reader = response.body.getReader();
    expect(deltas(dec.decode((await reader.read()).value))).toEqual([{ reasoning_content: "Planning the file" }]);
    let resolved = false;
    const next = reader.read().then((value) => { resolved = true; return value; });
    await sleep(15);
    expect(resolved).toBe(false);
    upstream.release(upstream.tail);
    const wire = dec.decode((await next).value);
    const calls = deltas(wire)[0].tool_calls;
    expect(calls).toHaveLength(1);
    expect(calls[0].function.name).toBe("Write");
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ file_path: "hello.py", content: "print('xin chào')\n" });
    expect(wire).not.toContain("ashna_tools_");
    expect(headers.Cookie).toBe("[redacted]");
    await reader.cancel();
  });

  it("does not expose a caller tool when upstream errors after its complete envelope", async () => {
    const { instance } = executor(async (_url, options) => {
      const tag = options.body.match(/ashna_tools_[a-f0-9]+/)[0];
      return events({ type: "text-delta", delta: `<${tag}>{"calls":[{"name":"Write","arguments":{}}]}</${tag}>` },
        { type: "error", errorText: "connection lost" });
    });
    const { response } = await call(instance, { ...request(), tools });
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("tool_calls");
  });

  it("preserves quota HTTP status and Retry-After for connection fallback", async () => {
    const { instance, fetchImpl } = executor(async () => new Response("do not expose this upstream body", {
      status: 429, headers: { "Retry-After": "37" },
    }));
    const { response } = await call(instance);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("37");
    expect(await response.text()).not.toContain("do not expose");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("turns an early upstream SSE quota error into HTTP 429 for account fallback", async () => {
    const { instance } = executor(async () => events({ type: "start" }, { type: "error", errorText: "quota exhausted" }));
    expect((await call(instance)).response.status).toBe(429);
  });

  it("reports interruption after visible thinking without finish or a second account request", async () => {
    const upstream = gate(frame({ type: "reasoning-delta", delta: "Real thinking" }));
    const { instance, fetchImpl } = executor(async () => upstream.response);
    const { response } = await call(instance);
    const reader = response.body.getReader();
    expect(deltas(dec.decode((await reader.read()).value))[0].reasoning_content).toBe("Real thinking");
    upstream.release(frame({ type: "error", errorText: "interrupted" }));
    await expect(reader.read()).rejects.toThrow("Ashna generation failed");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects EOF without upstream finish instead of producing a successful tool call", async () => {
    const { instance } = executor(async () => new Response(frame({ type: "start" })));
    const { response } = await call(instance);
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("incomplete_stream");
  });

  it("cancels the upstream fetch when the downstream client disconnects", async () => {
    let fetchSignal;
    const upstream = gate(frame({ type: "text-delta", delta: "First" }));
    const { instance } = executor(async (_url, options) => {
      fetchSignal = options.signal;
      return upstream.response;
    });
    const { response } = await call(instance);
    const reader = response.body.getReader();
    await reader.read();
    const cancelled = reader.cancel();
    expect(fetchSignal.aborted).toBe(true);
    // Mock stream does not implement fetch's abort handling; finish its pending read.
    upstream.release(frame(finish) + "data: [DONE]\n\n");
    await cancelled;
  });

  it("replays all messages and tool results into fresh chats without mutating the caller", () => {
    const body = { ...request(), tools, messages: [
      { role: "system", content: "Keep marker X42" }, { role: "user", content: "Create file" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function",
        function: { name: "Write", arguments: '{"file_path":"x.py"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "Receipt Y24" },
    ] };
    const before = structuredClone(body);
    const firstProtocol = new AshnaToolProtocol(body), secondProtocol = new AshnaToolProtocol(body);
    const first = makeAshnaBody(body, ASHNA_DEFAULT_MODEL, firstProtocol);
    const second = makeAshnaBody(body, ASHNA_DEFAULT_MODEL, secondProtocol);
    expect(first.chatId).not.toBe(second.chatId);
    expect(firstProtocol.tag).not.toBe(secondProtocol.tag);
    for (const [result, protocol] of [[first, firstProtocol], [second, secondProtocol]]) {
      const serialized = JSON.stringify(result);
      expect(serialized).toContain("X42"); expect(serialized).toContain("Y24"); expect(serialized).toContain("call_1");
      const historical = result.messages.find((m) => m.role === "assistant").parts[0].text;
      expect(protocol.parse(historical).calls[0].function.name).toBe("Write");
    }
    expect(body).toEqual(before);
  });

  it("honors forced tool choice, parallel restrictions, and rejects unknown caller functions", () => {
    const protocol = new AshnaToolProtocol({ tools, tool_choice: "required", parallel_tool_calls: false });
    const wrap = (calls) => protocol.opening + JSON.stringify({ calls }) + protocol.closing;
    expect(() => protocol.parse("No tool")).toThrow();
    expect(() => protocol.parse(wrap([{ name: "browser", arguments: {} }]))).toThrow();
    expect(() => protocol.parse(wrap([{ name: "Write", arguments: "invalid" }]))).toThrow();
    expect(() => protocol.parse(wrap([{ name: "Write", arguments: {} }, { name: "Write", arguments: {} }]))).toThrow();
    expect(() => protocol.parse("Example: " + wrap([{ name: "Write", arguments: {} }]))).toThrow();
  });

  it("applies supported effort without disabling required reasoning or altering shared metadata", () => {
    const body = request(), protocol = new AshnaToolProtocol(body);
    expect(makeAshnaBody({ ...body, reasoning_effort: "max" }, ASHNA_DEFAULT_MODEL, protocol)
      .currentlySelectedBotModel.reasoningEffort).toBe("max");
    expect(makeAshnaBody({ ...body, reasoning_effort: "none" }, ASHNA_DEFAULT_MODEL, protocol)
      .currentlySelectedBotModel.reasoningEnabled).toBe(true);
    expect(ASHNA_DEFAULT_MODEL.reasoningEffort).toBe("high");
  });

  it("resolves a user-added model through the public catalog and rejects invented IDs", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ foundationModels: [{ id: "user-added-model", reasoningCapability: {} }] }));
    const instance = new AshnaWebExecutor({ fetchImpl });
    expect((await instance.resolveModel("user-added-model")).id).toBe("user-added-model");
    await expect(instance.resolveModel("invented-model")).rejects.toThrow("Unknown Ashna model");
  });

  it("uses default model metadata during a catalog outage", async () => {
    const instance = new AshnaWebExecutor({ fetchImpl: async () => { throw new Error("offline"); } });
    expect((await instance.resolveModel(ASHNA_DEFAULT_MODEL.id)).id).toBe(ASHNA_DEFAULT_MODEL.id);
  });

  it("parses split UTF-8, CRLF, comments and multiline SSE data", async () => {
    const text = ': heartbeat\r\ndata: {"type":"text-delta",\r\ndata: "delta":"xin chào"}\r\n\r\n'
      + frame(finish) + "data: [DONE]\r\n\r\n";
    const bytes = enc.encode(text);
    let index = 0;
    const body = new ReadableStream({ pull(c) {
      if (index === bytes.length) c.close(); else c.enqueue(bytes.slice(index, ++index));
    } });
    const parsed = [];
    for await (const item of readAshnaEvents(body)) parsed.push(item);
    expect(parsed[0].delta).toBe("xin chào");
  });

  it("validates a signed-in session and rejects an anonymous HTTP 200 session", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ user: { email: "account@example.invalid" } })));
    expect((await fetchWebIdentity(ASHNA_WEB.id, "session")).status).toBe("valid");
    global.fetch.mockResolvedValueOnce(Response.json({}));
    expect((await fetchWebIdentity(ASHNA_WEB.id, "session")).status).toBe("invalid");
  });
});

describe("Ashna combo thinking streaming", () => {
  for (const [format, thinking] of [
    ["openai", { choices: [{ delta: { reasoning_content: "thinking now" } }] }],
    ["claude", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "thinking now" } }],
    ["responses", { type: "response.reasoning_summary_text.delta", delta: "thinking now" }],
  ]) {
    it(`commits actual ${format} reasoning before text, with an explicit provider opt-in`, async () => {
      const upstream = gate(frame(thinking));
      const peek = await peekStreamForContent(upstream.response.body, { includeReasoning: true, deadlineMs: 500 });
      expect(peek.timedOut).toBe(false);
      expect(peek.outcome).toBe("content");
      upstream.release("data: [DONE]\n\n");
      const replay = await new Response(reconstructStream(peek.head, peek.reader)).text();
      expect(replay).toContain("thinking now");
    });
  }

  it("does not wait for answer text in the user's native Ashna combo", async () => {
    const upstream = gate(frame({ type: "content_block_delta", index: 0,
      delta: { type: "thinking_delta", thinking: "Live planning" } }));
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let settled = false;
    const pending = handleComboChat({ body: { model: "claude-opus-5", messages: request().messages },
      models: ["ashna-web/claude-opus-5"], handleSingleModel: async () => new Response(upstream.response.body,
        { headers: { "Content-Type": "text/event-stream" } }), log,
    }).then((response) => { settled = true; return response; });
    await sleep(25);
    const committedBeforeText = settled;
    upstream.release("data: [DONE]\n\n");
    const response = await pending;
    expect(committedBeforeText).toBe(true);
    expect(await response.text()).toContain("Live planning");
    expect(log.info.mock.calls.some((args) => String(args).includes("succeeded"))).toBe(true);
  });
});
