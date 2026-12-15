import { afterEach, describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";
import { applyThinking, extractThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import * as transport from "../../open-sse/utils/proxyFetch.js";

const model = "qwen/qwen4-35b-a3b";
afterEach(() => vi.restoreAllMocks());

describe("NVIDIA Qwen4 thinking wire format", () => {
  it.each([
    { reasoning_effort: "low" },
    { reasoning_effort: "medium" },
    { reasoning_effort: "high" },
    { thinking: { type: "enabled", budget_tokens: 8192 } },
    { reasoning: { effort: "medium" } },
  ])("sends the documented template toggle for %j", (intent) => {
    const body = { ...intent, max_tokens: 256 };
    applyThinking(FORMATS.OPENAI, model, body, "nvidia");
    expect(body).toEqual({ max_tokens: 256, chat_template_kwargs: { enable_thinking: true } });
    expect(extractThinking(body)).toEqual({ mode: "auto" });
  });

  it("keeps native disabled thinking and unrelated template options intact", () => {
    const kwargs = { enable_thinking: false, custom_option: "preserve" };
    const body = { chat_template_kwargs: kwargs };
    applyThinking(FORMATS.OPENAI, model, body, "nvidia");
    expect(body.chat_template_kwargs).toEqual(kwargs);
    expect(kwargs).toEqual({ enable_thinking: false, custom_option: "preserve" });
    expect(extractThinking(body)).toEqual({ mode: "none" });
  });

  it.each(["none", "thinking"])("supports the %s picker suffix over a native toggle", (level) => {
    const body = { chat_template_kwargs: { enable_thinking: level === "none" } };
    applyThinking(FORMATS.OPENAI, `${model}(${level})`, body, "nvidia");
    expect(body.chat_template_kwargs.enable_thinking).toBe(level !== "none");
  });

  it("advertises on/off controls rather than unsupported effort budgets", () => {
    expect(getThinkingLevels("nvidia", model)).toEqual(["none", "thinking"]);
  });

  it("keeps other providers on their existing Qwen budget wire", () => {
    const body = { reasoning_effort: "medium" };
    applyThinking(FORMATS.OPENAI, model, body, "openai-compatible-fixture");
    expect(body).toEqual({ enable_thinking: true, thinking_budget: 8192 });
  });

  it.each(["low", "medium", "none"])("preserves instructions, images and tools in the actual outbound %s request", async (effort) => {
    const fetch = vi.spyOn(transport, "proxyAwareFetch").mockResolvedValue(
      Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] })
    );
    const body = {
      model, reasoning_effort: effort, stream: true, max_tokens: 256,
      messages: [
        { role: "system", content: "Client instruction" },
        { role: "user", content: [
          { type: "text", text: "Read this image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
        ] },
        { role: "assistant", content: null, tool_calls: [
          { id: "call_fixture", type: "function", function: { name: "echo", arguments: '{"text":"hello"}' } },
        ] },
        { role: "tool", tool_call_id: "call_fixture", content: "hello" },
      ],
      tools: [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: { text: { type: "string" } } } } }],
    };
    const translated = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI, model, body, true, {}, "nvidia");
    await new DefaultExecutor("nvidia").execute({
      model, body: translated, stream: true, credentials: { apiKey: "fixture" },
    });
    const [url, options] = fetch.mock.calls[0];
    const sent = JSON.parse(options.body);
    expect(url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect(sent.chat_template_kwargs).toEqual({ enable_thinking: effort !== "none" });
    for (const key of ["reasoning_effort", "thinking", "reasoning", "thinking_budget", "enable_thinking"]) {
      expect(sent).not.toHaveProperty(key);
    }
    expect(sent.messages).toEqual(body.messages);
    expect(sent.tools).toEqual(body.tools);
    expect(sent.stream).toBe(true);
  });
});
