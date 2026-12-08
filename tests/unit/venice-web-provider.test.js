import { describe, expect, it, vi } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { VENICE_WEB, VENICE_WEB_MODEL } from "../../open-sse/config/veniceWeb.js";
import { VeniceWebExecutor } from "../../open-sse/executors/venice-web.js";
import { VeniceWebSessions, veniceClientCookie } from "../../open-sse/services/veniceWebAuth.js";
import { makeVeniceBody, veniceToolProtocol } from "../../open-sse/executors/venice-web/protocol.js";

const model = VENICE_WEB_MODEL.id;
const startCookie = "header.initial.sig", rotatedCookie = "header.rotated.sig";
const sid = "sess_A42";
const jwt = (expiresIn = 60) => "header." + Buffer.from(JSON.stringify({
  sid, exp: Math.floor(Date.now() / 1000) + expiresIn,
})).toString("base64url") + ".sig";
const frame = (name, data) => `event: ${name}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
const item = (index, value) => frame("response.output_item.added", { output_index: index,
  item: { type: value, ...(value === "message" ? { role: "assistant" } : {}) } });
const delta = (index, value) => frame("response.output_text.delta", { output_index: index, delta: value });
const complete = frame("response.completed", { response: { status: "completed" } });
const upstream = (body) => new Response(body, { headers: { "Content-Type": "text/event-stream" } });
const openai = (text) => text.split("\n").filter((line) => line.startsWith("data: {"))
  .map((line) => JSON.parse(line.slice(6)).choices[0]);
const basic = { model, messages: [{ role: "user", content: "Answer directly" }] };

function setup(chatResponse) {
  const token = jwt();
  const fetchImpl = vi.fn(async (url, options) => {
    if (url.startsWith(VENICE_WEB.clerkUrl)) {
      expect(options.redirect).toBe("error");
      if (options.method === "GET") {
        expect(options.headers.Cookie).toBe("__client=" + startCookie);
        return Response.json({ client: { last_active_session_id: sid, sessions: [
          { id: "sess_B43", status: "active" }, { id: sid, status: "active" },
        ] } }, { headers: { "Set-Cookie": "__client=" + rotatedCookie + "; Secure; HttpOnly" } });
      }
      expect(url).toContain("/sessions/" + sid + "/tokens?");
      expect(options.headers.Cookie).toBe("__client=" + rotatedCookie);
      return Response.json({ jwt: token });
    }
    expect(options.headers.Authorization).toBe("Bearer " + token);
    expect(options.headers.Cookie).toBeUndefined();
    if (url === VENICE_WEB.attestationUrl) return Response.json({ token: "verification" });
    expect(url).toBe(VENICE_WEB.chatUrl + "?agentModelId=" + model);
    expect(options.headers["X-Venice-Client-Attestation"]).toBe("verification");
    return chatResponse(JSON.parse(options.body));
  });
  const executor = new VeniceWebExecutor({ fetchImpl });
  return { fetchImpl, executor, call: (body = basic, extra = {}) => executor.execute({
    model, body, credentials: { apiKey: startCookie }, ...extra,
  }) };
}

describe("Venice Web native provider", () => {
  it("registers Venice Web as a cookie provider separate from Venice AI", () => {
    const entry = REGISTRY.find((candidate) => candidate.id === VENICE_WEB.id);
    expect(entry).toMatchObject({ category: "webCookie", authType: "cookie",
      transport: { reasoningCommitsStream: true }, models: [VENICE_WEB_MODEL] });
    expect(REGISTRY.find((candidate) => candidate.id === "venice").category).toBe("apikey");
    expect(veniceClientCookie("Cookie: __client=" + startCookie + "; other=ignored")).toBe(startCookie);
    expect(veniceClientCookie(JSON.stringify([{ name: "__client", value: startCookie }]))).toBe(startCookie);
    expect(() => veniceClientCookie("__session=" + startCookie)).toThrow();
  });

  it("deduplicates renewals and refetches a stale JWT using the rotated cookie", async () => {
    const token = jwt();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ response: { sessions: [{ id: sid, status: "active" }] } },
        { headers: { "Set-Cookie": "__client=" + rotatedCookie } }))
      .mockResolvedValueOnce(Response.json({ jwt: token }))
      .mockResolvedValueOnce(Response.json({ jwt: token }));
    const sessions = new VeniceWebSessions(fetchImpl);
    const [first, second] = await Promise.all([sessions.get(startCookie), sessions.get(startCookie)]);
    expect(first).toEqual(second);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    sessions.invalidate(rotatedCookie, token);
    expect(await sessions.get(rotatedCookie)).toEqual({ token, cookie: rotatedCookie, changed: false });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[2][1].headers.Cookie).toBe("__client=" + rotatedCookie);
  });

  it("streams reasoning and text before completion and persists rotation without logging credentials", async () => {
    const encoding = new TextEncoder();
    let controller;
    const { call } = setup(() => upstream(new ReadableStream({ start(c) {
      controller = c;
      c.enqueue(encoding.encode(item(0, "reasoning") + delta(0, "thinking")));
    } })));
    const persist = vi.fn();
    const result = await call(basic, { onCredentialsRefreshed: persist });
    expect(persist).toHaveBeenCalledExactlyOnceWith({ apiKey: rotatedCookie });
    expect(result.headers.Authorization).toBeUndefined();
    const reader = result.response.body.getReader(), decoder = new TextDecoder();
    expect(openai(decoder.decode((await reader.read()).value))[0].delta).toEqual({ reasoning_content: "thinking" });
    controller.enqueue(encoding.encode(item(1, "message") + delta(1, "result")));
    expect(openai(decoder.decode((await reader.read()).value))[0].delta).toEqual({ content: "result" });
    controller.enqueue(encoding.encode(complete));
    controller.close();
    expect(openai(decoder.decode((await reader.read()).value))[0].finish_reason).toBe("stop");
    expect(decoder.decode((await reader.read()).value)).toContain("[DONE]");
    expect((await reader.read()).done).toBe(true);
  });

  it("converts only a validated envelope into tool calls while keeping thinking separate", async () => {
    const tools = [{ type: "function", function: { name: "Read" } }];
    const { call } = setup((body) => {
      const tag = body.input.messages[0].content[0].text.match(/<venice_tools_[a-f0-9]+>/)[0].slice(1, -1);
      const tool = `<${tag}>{"calls":[{"name":"Read","arguments":{"path":"hello.txt"}}]}</${tag}>`;
      return upstream(item(0, "reasoning") + delta(0, "plan") + item(1, "message") +
        delta(1, tool.slice(0, 10)) + delta(1, tool.slice(10)) + complete);
    });
    const result = await call({ ...basic, tools });
    const frames = openai(await result.response.text());
    expect(frames[0].delta.reasoning_content).toBe("plan");
    expect(frames[1].delta.tool_calls[0].function).toEqual({ name: "Read", arguments: '{"path":"hello.txt"}' });
    expect(frames.at(-1).finish_reason).toBe("tool_calls");
    expect(frames.some((f) => f.delta.content)).toBe(false);
  });

  it("preserves the caller tool history and links the result to its ID", () => {
    const messages = [{ role: "user", content: "remember the clue" },
      { role: "assistant", tool_calls: [{ id: "call_42", function: { name: "Read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_42", content: "receipt42" }];
    const { input } = makeVeniceBody({ messages }, veniceToolProtocol({}));
    expect(input.messages.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
    expect(input.messages[1].content[0].text).toContain("call_42");
    expect(input.messages[2].content[0].text).toContain('"tool_call_id":"call_42","content":"receipt42"');
  });

  it("returns quota errors without repeating a generation", async () => {
    const { call, fetchImpl } = setup(() => new Response("Upstream detail", {
      status: 429, headers: { "Retry-After": "600" },
    }));
    const { response } = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("600");
    expect((await response.json()).error.code).toBe("rate_limit_exceeded");
    expect(fetchImpl.mock.calls.filter(([url]) => url.startsWith(VENICE_WEB.chatUrl))).toHaveLength(1);
  });

  it("errors the response body if the stream is truncated after visible output", async () => {
    const { call } = setup(() => upstream(item(0, "message") + delta(0, "partial")));
    const { response } = await call();
    const reader = response.body.getReader();
    expect(openai(new TextDecoder().decode((await reader.read()).value))[0].delta.content).toBe("partial");
    await expect(reader.read()).rejects.toMatchObject({ code: "incomplete_stream" });
  });
});
