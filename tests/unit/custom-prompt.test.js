import { describe, it, expect } from "vitest";
import { injectCustomPrompt, resolveCustomPrompt } from "../../open-sse/rtk/customPrompt.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { ROLE } from "../../open-sse/translator/schema/roles.js";

const SEP = "\n\n";

describe("resolveCustomPrompt", () => {
  const modelInfo = { provider: "openai", model: "model-a" };
  const global = { customPromptEnabled: true, customPrompt: "GLOBAL" };
  const unchanged = { customPromptEnabled: false, customPrompt: "" };

  it("uses the global prompt for models without an explicit override", () => {
    const expected = { customPromptEnabled: true, customPrompt: "GLOBAL" };
    expect(resolveCustomPrompt(global, modelInfo)).toEqual(expected);
    expect(resolveCustomPrompt({ ...global, customPromptsByModel: {} }, modelInfo)).toEqual(expected);
    expect(resolveCustomPrompt({ ...global, customPromptEnabled: false }, modelInfo)).toEqual(unchanged);
  });

  it("uses the model prompt instead of the global prompt, with the global toggle on or off", () => {
    for (const customPromptEnabled of [true, false]) {
      expect(resolveCustomPrompt({
        ...global, customPromptEnabled,
        customPromptsByModel: { "openai/model-a": { enabled: true, prompt: "MODEL" } },
      }, modelInfo)).toEqual({ customPromptEnabled: true, customPrompt: "MODEL" });
    }
  });

  it("keeps model prompts isolated by provider and model, including model ids with slashes", () => {
    const settings = {
      ...global,
      customPromptsByModel: {
        "openai/model-a": { enabled: true, prompt: "A" },
        "openrouter/org/model-b": { enabled: true, prompt: "B" },
      },
    };
    expect(resolveCustomPrompt(settings, { provider: "codex", model: "model-a" })).toEqual({ customPromptEnabled: true, customPrompt: "GLOBAL" });
    expect(resolveCustomPrompt(settings, { provider: "openai", model: "model-b" })).toEqual({ customPromptEnabled: true, customPrompt: "GLOBAL" });
    expect(resolveCustomPrompt(settings, { provider: "openrouter", model: "org/model-b" }))
      .toEqual({ customPromptEnabled: true, customPrompt: "B" });
  });

  it.each([{ enabled: false, prompt: "MODEL" }, { enabled: true, prompt: " \n" }])(
    "injects nothing for a disabled or blank override even when the global prompt is on: %j", (override) => {
      const resolved = resolveCustomPrompt({
        ...global, customPromptsByModel: { "openai/model-a": override },
      }, modelInfo);
      const body = { messages: [{ role: ROLE.USER, content: "hello" }] };
      if (resolved.customPromptEnabled) injectCustomPrompt(body, FORMATS.OPENAI, resolved.customPrompt);
      expect(body.messages).toEqual([{ role: ROLE.USER, content: "hello" }]);
    }
  );

  it("ignores a malformed override from an imported settings file", () => {
    expect(resolveCustomPrompt({
      ...global, customPromptsByModel: { "openai/model-a": { enabled: true, prompt: 42 } },
    }, modelInfo)).toEqual(unchanged);
  });
});

describe("injectCustomPrompt", () => {
  it("does nothing when the prompt is empty or blank", () => {
    const body = { messages: [{ role: ROLE.USER, content: "hi" }] };
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "")).toBe(false);
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "   \n\t")).toBe(false);
    expect(injectCustomPrompt(body, FORMATS.OPENAI, undefined)).toBe(false);
    expect(body.messages).toEqual([{ role: ROLE.USER, content: "hi" }]);
  });

  it("appends the prompt to an existing system message", () => {
    const body = {
      messages: [
        { role: ROLE.SYSTEM, content: "hello" },
        { role: ROLE.USER, content: "hi" },
      ],
    };
    expect(injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT")).toBe(true);
    expect(body.messages[0].content).toBe(`hello${SEP}MY PROMPT`);
  });

  it("creates a system message when none exists", () => {
    const body = { messages: [{ role: ROLE.USER, content: "hi" }] };
    injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT");
    expect(body.messages[0]).toEqual({ role: ROLE.SYSTEM, content: "MY PROMPT" });
  });

  it("is idempotent for the same prompt", () => {
    const body = { messages: [{ role: ROLE.SYSTEM, content: "hello" }] };
    injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT");
    injectCustomPrompt(body, FORMATS.OPENAI, "MY PROMPT");
    expect(body.messages[0].content).toBe(`hello${SEP}MY PROMPT`);
  });

  it("lands in the Claude system field, not messages[]", () => {
    const body = {
      system: "hello",
      messages: [{ role: ROLE.USER, content: "hi" }],
    };
    injectCustomPrompt(body, FORMATS.CLAUDE, "MY PROMPT");
    expect(body.system).toBe(`hello${SEP}MY PROMPT`);
    expect(body.messages).toEqual([{ role: ROLE.USER, content: "hi" }]);
  });

  it("lands in the Gemini systemInstruction field", () => {
    const body = { contents: [{ role: ROLE.USER, parts: [{ text: "hi" }] }] };
    injectCustomPrompt(body, FORMATS.GEMINI, "MY PROMPT");
    expect(body.systemInstruction).toEqual({ parts: [{ text: "MY PROMPT" }] });
  });

  it("lands in the Responses instructions field", () => {
    const body = { instructions: "hello", input: [] };
    injectCustomPrompt(body, FORMATS.OPENAI_RESPONSES, "MY PROMPT");
    expect(body.instructions).toBe(`hello${SEP}MY PROMPT`);
  });

  it("uses the wrapped CommandCode system without changing tool history", () => {
    const messages = [{ role: ROLE.USER, content: [
      { type: "tool_result", tool_use_id: "call-1", content: "previous result" },
    ] }];
    const body = { params: { system: "client instruction", messages } };
    injectCustomPrompt(body, FORMATS.COMMANDCODE, "MY PROMPT");
    injectCustomPrompt(body, FORMATS.COMMANDCODE, "MY PROMPT");
    expect(body.params.system).toBe(`client instruction${SEP}MY PROMPT`);
    expect(body.params.messages).toBe(messages);
    expect(body).not.toHaveProperty("system");
  });

  it("adds instructions to native Responses string input without changing the input", () => {
    const body = { input: "hello" };
    expect(injectCustomPrompt(body, FORMATS.OPENAI_RESPONSES, "MY PROMPT")).toBe(true);
    expect(body).toEqual({ input: "hello", instructions: "MY PROMPT" });
  });
});
