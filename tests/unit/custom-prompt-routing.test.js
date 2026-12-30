import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/dashboardApi", () => ({ requireDashboardApiAuth: async () => null }));
import { injectCustomPrompt } from "../../open-sse/rtk/customPrompt.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const fx = vi.hoisted(() => ({ settings: {}, core: vi.fn(), updateSettings: vi.fn() }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => fx.settings,
  updateSettings: fx.updateSettings,
  getModelAliases: async () => ({ assistant: "openai/model-a" }),
  getComboByName: async (name) => name === "fallback" ? {
    name, models: ["openai/model-a", "openai/model-b"],
  } : name === "nested" ? { name, models: ["fallback"] } : null,
  getProviderNodes: async ({ type }) => type === "openai-compatible" ? [
    { id: "openai-compatible-local", prefix: "local" },
  ] : [],
}));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(), appendRequestLog: vi.fn(), trackPendingRequest: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async () => null,
  filterAdapterModels: async (_context, models) => models,
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: async () => ({ connectionId: "test", connectionName: "test" }),
  markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: vi.fn(), extractApiKey: () => null, isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: fx.core }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { PATCH } = await import("../../src/app/api/settings/route.js");

const jsonRequest = (path, body) => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const chat = (model) => handleChat(jsonRequest("/v1/chat/completions", {
  model, stream: false, messages: [{ role: "user", content: "hello" }],
}));
const patch = (body) => PATCH(jsonRequest("/api/settings", body));

beforeEach(() => {
  vi.clearAllMocks();
  fx.settings = {
    requireApiKey: false, customPromptEnabled: false, customPrompt: "GLOBAL",
    customPromptsByModel: {
      "openai/model-a": { enabled: true, prompt: "PROMPT A" },
      "openai/model-b": { enabled: true, prompt: "PROMPT B" },
    },
  };
  fx.core.mockImplementation(async ({ modelInfo }) => modelInfo.model === "model-a" ? {
    success: false, status: 500, error: "retry", response: new Response("retry", { status: 500 }),
  } : {
    success: true, response: Response.json({ choices: [{ message: { content: "OK" } }] }),
  });
  fx.updateSettings.mockImplementation(async (patch) => {
    fx.settings = { ...fx.settings, ...patch };
    return fx.settings;
  });
});

describe("model prompts through chat routing", () => {
  it.each(["openai/model-a", "assistant"])("resolves %s to its model prompt with the global toggle off", async (model) => {
    await chat(model);
    expect(fx.core).toHaveBeenCalledWith(expect.objectContaining({
      customPromptEnabled: true, customPrompt: "PROMPT A",
    }));
  });

  it("uses each member's own prompt across combo fallbacks without stacking", async () => {
    fx.core.mockImplementationOnce(async (options) => {
      injectCustomPrompt(options.body, FORMATS.OPENAI, options.customPrompt);
      return {
        success: false, status: 500, error: "retry", response: new Response("retry", { status: 500 }),
      };
    });
    const response = await chat("fallback");
    expect(response.status).toBe(200);
    expect(fx.core.mock.calls.map(([options]) => options.customPrompt)).toEqual(["PROMPT A", "PROMPT B"]);
    expect(fx.core.mock.calls[1][0].body.messages).toEqual([{ role: "user", content: "hello" }]);
  });

  it("leaves an unconfigured member alone when the combo falls back to it", async () => {
    delete fx.settings.customPromptsByModel["openai/model-b"];
    await chat("fallback");
    expect(fx.core.mock.calls.map(([options]) => [options.customPromptEnabled, options.customPrompt]))
      .toEqual([[true, "PROMPT A"], [false, ""]]);
  });

  it("uses each concrete member's own prompt through nested combos", async () => {
    await chat("nested");
    expect(fx.core.mock.calls.map(([options]) => options.customPrompt)).toEqual(["PROMPT A", "PROMPT B"]);
  });

  it("uses the global prompt for unconfigured models", async () => {
    fx.settings.customPromptEnabled = true;
    await chat("openai/unconfigured");
    expect(fx.core).toHaveBeenCalledWith(expect.objectContaining({
      customPromptEnabled: true, customPrompt: "GLOBAL",
    }));
  });
});

describe("model prompts settings API", () => {
  it.each(["cx/test-model", "local/org/model"])("saves and routes a prompt for %s under the resolved provider id", async (target) => {
    const provider = target.startsWith("cx/") ? "codex" : "openai-compatible-local";
    const model = target.slice(target.indexOf("/") + 1);
    const override = { enabled: true, prompt: "SPECIFIC" };
    const response = await patch({ customPromptsByModel: { [target]: override } });
    expect(response.status).toBe(200);
    expect((await response.json()).customPromptsByModel).toEqual({ [`${provider}/${model}`]: override });
    await chat(target);
    expect(fx.core).toHaveBeenCalledWith(expect.objectContaining({
      modelInfo: { provider, model }, customPromptEnabled: true, customPrompt: "SPECIFIC",
    }));
  });

  it.each([
    null, [], "invalid",
    { "bare-model": { enabled: true, prompt: "x" } },
    { "openai/": { enabled: true, prompt: "x" } },
    { "openai/model": { enabled: "yes", prompt: "x" } },
    { "openai/model": { enabled: true, prompt: 42 } },
    { "cx/model": { enabled: true, prompt: "a" }, "codex/model": { enabled: true, prompt: "b" } },
  ])("rejects invalid or duplicate model overrides without saving: %j", async (customPromptsByModel) => {
    expect((await patch({ customPromptsByModel })).status).toBe(400);
    expect(fx.updateSettings).not.toHaveBeenCalled();
  });

  it("removes overrides and restores the global prompt", async () => {
    fx.settings.customPromptEnabled = true;
    expect((await patch({ customPromptsByModel: {} })).status).toBe(200);
    await chat("assistant");
    expect(fx.core).toHaveBeenCalledWith(expect.objectContaining({ customPromptEnabled: true, customPrompt: "GLOBAL" }));
  });

  it("clears one model's prompt without changing another model's prompt", async () => {
    const customPromptsByModel = {
      ...fx.settings.customPromptsByModel,
      "openai/model-a": { enabled: true, prompt: "" },
    };
    expect((await patch({ customPromptsByModel })).status).toBe(200);
    await chat("openai/model-a");
    await chat("openai/model-b");
    expect(fx.core.mock.calls.map(([options]) => [options.customPromptEnabled, options.customPrompt]))
      .toEqual([[false, ""], [true, "PROMPT B"]]);
  });
});

describe("REA Allow model scope", () => {
  it("uses the resolved model and keeps other models outside the scope", async () => {
    expect((await patch({ reaAllowEnabled: true, reaAllowModels: ["cx/sample", "codex/sample"] })).status).toBe(200);
    expect(fx.settings.reaAllowModels).toEqual(["codex/sample"]);
    await chat("cx/sample");
    await chat("openai/sample");
    expect(fx.core.mock.calls.map(([options]) => options.reaAllowEnabled)).toEqual([true, false]);
  });

  it("leaves fallback members' messages intact when only the first member is selected", async () => {
    fx.settings.customPromptsByModel = {};
    fx.settings.reaAllowEnabled = true;
    fx.settings.reaAllowModels = ["openai/model-a"];
    fx.core.mockImplementation(async ({ body, reaAllowEnabled }) => {
      if (reaAllowEnabled) {
        body.messages[0].content = "changed on first attempt only";
        return { success: false, status: 500, error: "retry", response: new Response("retry", { status: 500 }) };
      }
      return { success: true, response: Response.json({ choices: [{ message: { content: "OK" } }] }) };
    });
    await chat("nested");
    expect(fx.core.mock.calls.map(([options]) => options.reaAllowEnabled)).toEqual([true, false]);
    expect(fx.core.mock.calls[1][0].body.messages[0].content).toBe("hello");
  });

  it.each([[true, [], false], [false, ["openai/model-b"], false], [true, null, true]])(
    "honors the switch (%s), scope (%j) and legacy global mode", async (enabled, models, expected) => {
      await patch({ reaAllowEnabled: enabled, reaAllowModels: models });
      await chat("openai/model-b");
      expect(fx.core.mock.calls[0][0].reaAllowEnabled).toBe(expected);
    },
  );

  it.each([["all"], [["fallback"]], [["openai/*"]], [[null]]])("rejects invalid scopes: %j", async (reaAllowModels) => {
    expect((await patch({ reaAllowModels })).status).toBe(400);
    expect(fx.updateSettings).not.toHaveBeenCalled();
  });
});
