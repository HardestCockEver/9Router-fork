import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resolveCustomPrompt } from "../../open-sse/rtk/customPrompt.js";

const token = "synthetic-prompt-management-token";
const inferenceToken = "synthetic-existing-inference-key";
const digest = createHash("sha256").update(token).digest("hex");
const endpoint = "/api/integrations/knua/custom-prompt";
let tempDir, repo, route, dashboardRoute, adapter, guard, dashboardToken;

const request = (url, options = {}) => new NextRequest(`http://router.example${url}`, {
  ...options,
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...options.headers },
});
const read = (model) => route.GET(request(`${endpoint}?model=${encodeURIComponent(model)}`));
const patch = (body) => route.PATCH(request(endpoint, { method: "PATCH", body: JSON.stringify(body) }));

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-knua-prompt-"));
  vi.stubEnv("DATA_DIR", tempDir);
  delete global._dbAdapter;
  vi.resetModules();
  repo = await import("@/lib/db/repos/settingsRepo.js");
  route = await import("@/app/api/integrations/knua/custom-prompt/route.js");
  dashboardRoute = await import("@/app/api/settings/model-prompt/route.js");
  guard = (await import("@/dashboardGuard.js")).proxy;
  dashboardToken = await (await import("@/lib/auth/dashboardSession.js")).createDashboardAuthToken();
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  await (await import("@/lib/db/repos/combosRepo.js")).createCombo({ name: "SharedModel", models: ["openai/model-a", "codex/model-a"] });
  adapter.run("INSERT INTO apiKeys(id, key, name, isActive, createdAt) VALUES(?, ?, ?, 1, ?)", ["existing-key", inferenceToken, "Existing key", new Date().toISOString()]);
});

beforeEach(async () => {
  vi.stubEnv("KNUA_CUSTOM_PROMPT_TOKEN_SHA256", digest);
  await repo.updateSettings({
    requireLogin: true, requireApiKey: true,
    customPromptEnabled: true, customPrompt: "GLOBAL",
    customPromptsByModel: { "openai/other-model": { enabled: true, prompt: "OTHER MODEL" } },
    unrelatedSetting: "keep",
  });
});

afterAll(() => {
  adapter?.close?.();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("Knua single-model prompt API", () => {
  it("reads an unconfigured model as disabled and blank", async () => {
    const response = await read("cx/gpt-6.2-sol");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      upstream_model: "cx/gpt-6.2-sol", resolved_model: "codex/gpt-6.2-sol", enabled: false, prompt: "",
    });
  });

  it("saves one resolved entry without changing another model, global settings, or inference credentials", async () => {
    const keysBefore = adapter.all("SELECT * FROM apiKeys");
    const response = await patch({
      model: "cx/gpt-6.2-sol", enabled: true, prompt: "Trả lời bằng tiếng Việt.",
      customPrompt: "must not mass assign", requireApiKey: false,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      upstream_model: "cx/gpt-6.2-sol", resolved_model: "codex/gpt-6.2-sol", enabled: true, prompt: "Trả lời bằng tiếng Việt.",
    });
    const settings = await repo.getSettings();
    expect(settings.customPromptsByModel["openai/other-model"].prompt).toBe("OTHER MODEL");
    expect(settings.customPrompt).toBe("GLOBAL");
    expect(settings.requireApiKey).toBe(true);
    expect(settings.unrelatedSetting).toBe("keep");
    expect(adapter.all("SELECT * FROM apiKeys")).toEqual(keysBefore);
    expect((await (await read("codex/gpt-6.2-sol")).json()).prompt).toBe("Trả lời bằng tiếng Việt.");
  });

  it("clears a prompt and restores the global prompt", async () => {
    await patch({ model: "cx/gpt-6.2-sol", enabled: true, prompt: "EXTRA" });
    const response = await patch({ model: "cx/gpt-6.2-sol", enabled: false, prompt: "" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ enabled: false, prompt: "" });
    expect(await (await read("cx/gpt-6.2-sol")).json()).toMatchObject({ enabled: false, prompt: "" });
    const settings = await repo.getSettings();
    expect(resolveCustomPrompt(settings, { provider: "codex", model: "gpt-6.2-sol" }))
      .toEqual({ customPromptEnabled: true, customPrompt: "GLOBAL" });
    expect(settings.customPromptsByModel["openai/other-model"].prompt).toBe("OTHER MODEL");
  });

  it("disables a model while retaining its editable text", async () => {
    await patch({ model: "openai/test", enabled: false, prompt: "RETAIN TEXT" });
    expect(await (await read("openai/test")).json()).toMatchObject({ enabled: false, prompt: "RETAIN TEXT" });
    expect(resolveCustomPrompt(await repo.getSettings(), { provider: "openai", model: "test" }))
      .toEqual({ customPromptEnabled: false, customPrompt: "" });
  });

  it("requires a concrete member instead of configuring the whole combo", async () => {
    expect((await read("SharedModel")).status).toBe(400);
    expect((await patch({ model: "SharedModel", enabled: true, prompt: "DO NOT APPLY TO WHOLE COMBO" })).status).toBe(400);
    expect((await repo.getSettings()).customPromptsByModel["openai/other-model"].prompt).toBe("OTHER MODEL");
  });

  it("preserves a long Unicode prompt exactly, including whitespace", async () => {
    const prompt = "  Tiếng Việt — 日本語 👋 e\u0301\n".repeat(50000);
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(1_000_000);
    const response = await patch({ model: "openai/long", enabled: true, prompt });
    expect(response.status).toBe(200);
    expect((await response.json()).prompt).toBe(prompt);
    expect((await (await read("openai/long")).json()).prompt).toBe(prompt);
  });

  it("preserves all models under parallel single-model writes", async () => {
    const responses = await Promise.all(Array.from({ length: 25 }, (_, i) =>
      patch({ model: `openai/parallel-${i}`, enabled: true, prompt: `PROMPT ${i}` })
    ));
    expect(responses.every((response) => response.status === 200)).toBe(true);
    const settings = await repo.getSettings();
    expect(Object.keys(settings.customPromptsByModel)).toHaveLength(26);
    for (let i = 0; i < 25; i++) expect(settings.customPromptsByModel[`openai/parallel-${i}`].prompt).toBe(`PROMPT ${i}`);
  });

  it.each([
    { model: "bare-model", enabled: true, prompt: "x" },
    { model: "cx/", enabled: true, prompt: "x" },
    { model: "cx/model", enabled: "true", prompt: "x" },
    { model: "cx/model", enabled: true, prompt: 42 },
  ])("rejects invalid input without changing settings: %j", async (body) => {
    const before = await repo.exportSettings();
    expect((await patch(body)).status).toBe(400);
    expect(await repo.exportSettings()).toEqual(before);
  });
});

describe("Dashboard single-model prompt API", () => {
  const dashboardEndpoint = "/api/settings/model-prompt";
  const dashboardHeaders = () => ({ Cookie: `auth_token=${dashboardToken}` });
  const saveDashboard = (body) => dashboardRoute.PATCH(request(dashboardEndpoint, {
    method: "PATCH", body: JSON.stringify(body), headers: dashboardHeaders(),
  }));

  it("shares the Knua configuration and merges only the selected model", async () => {
    await patch({ model: "cx/model-a", enabled: true, prompt: "KNUA A" });
    // A dashboard page opened before Knua added model A must not replace the map.
    const response = await saveDashboard({ model: "cx/model-b", enabled: true, prompt: "DASHBOARD B" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resolved_model: "codex/model-b", prompt: "DASHBOARD B" });
    expect((await (await read("cx/model-a")).json()).prompt).toBe("KNUA A");
    expect((await (await read("cx/model-b")).json()).prompt).toBe("DASHBOARD B");
    expect((await repo.getSettings()).customPrompt).toBe("GLOBAL");
    const loaded = await dashboardRoute.GET(request(dashboardEndpoint + "?model=cx%2Fmodel-b", { headers: dashboardHeaders() }));
    expect((await loaded.json()).prompt).toBe("DASHBOARD B");
  });

  it("preserves long Unicode text, disables without erasing, and clears only that model", async () => {
    const prompt = "  Tiếng Việt 😀 日本語\n".repeat(60000);
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(1_000_000);
    const response = await saveDashboard({ model: "cx/long", enabled: false, prompt });
    expect(response.status).toBe(200);
    expect((await response.json()).prompt).toBe(prompt);
    expect(await (await read("cx/long")).json()).toMatchObject({ enabled: false, prompt });
    expect((await saveDashboard({ model: "cx/long", enabled: false, prompt: "" })).status).toBe(200);
    expect((await repo.getSettings()).customPromptsByModel).not.toHaveProperty("codex/long");
    expect((await repo.getSettings()).customPromptsByModel["openai/other-model"].prompt).toBe("OTHER MODEL");
  });

  it("requires dashboard authentication instead of an inference or Knua key", async () => {
    for (const authorization of ["", `Bearer ${token}`, `Bearer ${inferenceToken}`]) {
      const result = await guard(request(dashboardEndpoint + "?model=cx%2Fmodel-a", { headers: { Authorization: authorization } }));
      expect(result.status).toBe(401);
    }
  });

  it("rejects invalid input without changing existing prompts", async () => {
    const before = await repo.exportSettings();
    for (const model of ["combo-name", "cx/"]) {
      expect((await saveDashboard({ model, enabled: true, prompt: "unchanged" })).status).toBe(400);
    }
    expect((await saveDashboard({ model: "cx/model", enabled: "true", prompt: "unchanged" })).status).toBe(400);
    expect(await repo.exportSettings()).toEqual(before);
  });
});

describe("prompt-only authentication", () => {
  it("rejects missing/wrong tokens and existing inference keys", async () => {
    for (const authorization of ["", "Bearer wrong", `Bearer ${inferenceToken}`]) {
      const response = await route.GET(request(`${endpoint}?model=cx%2Ftest`, { headers: { Authorization: authorization } }));
      expect(response.status).toBe(401);
    }
  });

  it("fails closed when the management credential is not configured", async () => {
    vi.stubEnv("KNUA_CUSTOM_PROMPT_TOKEN_SHA256", "");
    expect((await read("cx/test")).status).toBe(503);
  });

  it("allows the dedicated route through middleware but grants no dashboard or inference access", async () => {
    expect((await guard(request(`${endpoint}?model=cx%2Ftest`))).status).toBe(200);
    expect((await guard(request("/api/settings"))).status).toBe(401);
    expect((await guard(request("/v1/chat/completions"))).status).toBe(401);
    // The previously issued user credential continues to authorize inference.
    expect((await guard(request("/v1/chat/completions", { headers: { Authorization: `Bearer ${inferenceToken}` } }))).status).toBe(200);
  });
});
