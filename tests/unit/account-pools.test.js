import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { formatAccountPoolModel, splitAccountPoolModel } from "../../open-sse/services/accountPoolModels.js";
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";

const fx = vi.hoisted(() => ({ core: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: fx.core }));

const model = "gpt-6.2-sol";
const base = `cx/${model}`;
const endpoint = "/api/account-pools";
const request = (url, body, key) => new NextRequest(`http://router.example${url}`, {
  method: body ? "POST" : "GET",
  headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const pool = (number, connectionIds, strategy = "fill-first", provider = "codex") =>
  ({ provider, number, connectionIds, strategy, name: `Fixture pool ${number}` });
let dir, db, api, chat, models, guard, connections;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-account-pools-"));
  vi.stubEnv("DATA_DIR", dir);
  delete global._dbAdapter;
  vi.resetModules();
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  api = await import("@/app/api/account-pools/route.js");
  chat = (await import("@/sse/handlers/chat.js")).handleChat;
  models = (await import("@/app/api/v1/models/route.js")).GET;
  guard = (await import("@/dashboardGuard.js")).proxy;
  connections = await import("@/lib/db/repos/connectionsRepo.js");
});

beforeEach(async () => {
  db.run("DELETE FROM kv WHERE scope = 'accountPools'");
  db.run("DELETE FROM kv WHERE scope = 'customModels'");
  db.run("DELETE FROM combos");
  db.run("DELETE FROM apiKeys");
  db.run("DELETE FROM providerConnections");
  const now = new Date().toISOString();
  for (const [id, provider, priority, active] of [
    ["outside", "codex", 1, 1], ["second", "codex", 2, 1], ["first", "codex", 3, 1],
    ["paused", "codex", 4, 0], ["another-provider", "openai", 1, 1],
  ]) {
    db.run(
      "INSERT INTO providerConnections(id,provider,authType,name,priority,isActive,data,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)",
      [id, provider, provider === "codex" ? "oauth" : "apikey", id, priority, active,
        JSON.stringify({ accessToken: "synthetic", expiresAt: "2099-01-01T00:00:00Z" }), now, now]
    );
  }
  db.run("INSERT INTO apiKeys(id,key,name,isActive,createdAt) VALUES(?,?,?,?,?)", ["unrestricted", "unrestricted-key", "Fixture key", 1, now]);
  db.run("INSERT INTO apiKeys(id,key,name,isActive,createdAt,accessRestricted,accessAllow) VALUES(?,?,?,?,?,1,?)",
    ["restricted", "pool-key", "Fixture pool key", 1, now, JSON.stringify([`${base}1`])]);
  await (await import("@/lib/db/repos/settingsRepo.js")).updateSettings({
    requireLogin: true, requireApiKey: true,
    customPromptsByModel: { [`codex/${model}`]: { enabled: true, prompt: "Model instructions" } },
  });
  fx.core.mockReset();
  fx.core.mockResolvedValue({ success: true, response: Response.json({ choices: [{ message: { content: "OK" } }] }) });
});

afterAll(() => {
  db?.close?.();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const create = (entry) => api.POST(request(endpoint, entry));
const inference = (target, key = "unrestricted-key", format = "chat/completions") =>
  chat(request(`/v1/${format}`, {
    model: target, stream: false,
    ...(format === "responses" ? { input: "Hello" } : { messages: [{ role: "user", content: "Hello" }] }),
  }, key));

describe("provider account pools", () => {
  it("keeps provider aliases, model names ending in digits and effort suffixes distinct", () => {
    expect(splitAccountPoolModel("codex", `${model}1(low)`)).toEqual({ model: `${model}(low)`, accountPool: 1 });
    expect(splitAccountPoolModel("openai", "gpt-4.1")).toEqual({ model: "gpt-4.1" });
    expect(formatAccountPoolModel("openai", "gpt-4.1", 2)).toBe("gpt-4.1~2");
    expect(splitAccountPoolModel("openai", "org/dynamic-name~3")).toEqual({ model: "org/dynamic-name", accountPool: 3 });
  });

  it("protects management and rejects a different provider's account", async () => {
    expect((await guard(request(endpoint))).status).toBe(401);
    expect((await create(pool(1, ["another-provider"]))).status).toBe(400);
    expect((await create(pool(1, ["first"]))).status).toBe(201);
    expect((await create(pool(1, ["second"]))).status).toBe(409);
    expect((await create(pool(1, ["another-provider"], "inherit", "openai"))).status).toBe(201);
    expect((await (await api.GET(request(endpoint + "?provider=codex"))).json()).pools).toEqual([pool(1, ["first"])]);
  });

  it("routes Responses and combo fallback within the selected pool using the base model and prompt", async () => {
    await create(pool(1, ["first", "second", "paused"]));
    await create(pool(2, ["outside"]));
    await (await import("@/lib/db/repos/combosRepo.js")).createCombo({ name: "pooled-combo", models: [`${base}1`] });
    fx.core.mockResolvedValueOnce({ success: false, status: 503, error: "synthetic unavailable", response: new Response(null, { status: 503 }) });
    expect((await inference("pooled-combo")).status).toBe(200);
    expect(fx.core.mock.calls.map(([call]) => call.connectionId)).toEqual(["first", "second"]);
    expect(fx.core.mock.calls[1][0]).toMatchObject({
      modelInfo: { provider: "codex", model },
      body: { model: `codex/${model}` },
      customPrompt: "Model instructions",
    });
    fx.core.mockClear();
    expect((await inference(`${base}2`, "unrestricted-key", "responses")).status).toBe(200);
    expect(fx.core.mock.calls[0][0]).toMatchObject({ connectionId: "outside", sourceFormatOverride: "openai-responses" });
  });

  it("rotates pool members independently and fails closed when they are gone", async () => {
    await create(pool(21, ["first", "second"], "round-robin"));
    await create(pool(22, ["second", "first"], "round-robin"));
    for (const number of [21, 22, 21, 22]) expect((await inference(`${base}${number}`)).status).toBe(200);
    expect(fx.core.mock.calls.map(([call]) => call.connectionId)).toEqual(["first", "second", "second", "first"]);
    await connections.updateProviderConnection("first", { isActive: false });
    await connections.updateProviderConnection("second", { isActive: false });
    expect((await inference(`${base}21`)).status).toBe(404);
    await api.DELETE(request(endpoint + "?provider=codex&number=22"));
    expect((await inference(`${base}22`)).status).toBe(404);
    expect(fx.core).toHaveBeenCalledTimes(4);
  });

  it("includes pool configuration in database exports and restores it", async () => {
    const { exportDb, importDb } = await import("@/lib/db/index.js");
    const saved = pool(1, ["first", "second"], "round-robin");
    await create(saved);
    const backup = await exportDb();
    expect(backup.accountPools).toEqual([saved]);
    await api.DELETE(request(endpoint + "?provider=codex&number=1"));
    expect((await inference(`${base}1`)).status).toBe(404);
    await importDb(backup);
    expect((await (await api.GET(request(endpoint + "?provider=codex"))).json()).pools).toEqual([saved]);
    expect((await inference(`${base}1`)).status).toBe(200);
  });

  it("treats compact and explicit forms of one pool as the same restricted route", async () => {
    await create(pool(1, ["first"]));
    await create(pool(2, ["second"]));
    expect((await inference(`codex/${model}~1`, "pool-key")).status).toBe(200);
    expect((await inference(base, "pool-key")).status).toBe(403);
    expect((await inference(`${base}2`, "pool-key")).status).toBe(403);
    expect(fx.core).toHaveBeenCalledTimes(1);
    const catalog = (key) => models(new NextRequest("http://router.example/v1/models", {
      headers: { Authorization: `Bearer ${key}`, "x-9r-internal-models-fetch": "1" },
    })).then((response) => response.json());
    const original = (await catalog("unrestricted-key")).data.find((entry) => entry.id === base);
    expect(original?.context_length).toBeGreaterThan(0);
    expect((await catalog("pool-key")).data).toEqual([{ ...original, id: `${base}1`, account_pool: 1 }]);
  });

  it("uses the normalized model for pool routing and key permissions", async () => {
    await create(pool(1, ["first"]));
    await create(pool(2, ["second"]));
    expect((await inference(`~cx/${model}~~1~`, "pool-key", "responses")).status).toBe(200);
    expect((await inference(`~cx/${model}~`, "pool-key")).status).toBe(403);
    expect((await inference(`~cx/${model}~2~`, "pool-key")).status).toBe(403);
    expect((await inference("~~")).status).toBe(400);
    expect(fx.core.mock.calls).toHaveLength(1);
    expect(fx.core.mock.calls[0][0]).toMatchObject({
      connectionId: "first", body: { model: `codex/${model}` }, customPrompt: "Model instructions",
    });
  });

  it("normalizes a combo name before access checks and dispatch", async () => {
    const { createCombo } = await import("@/lib/db/repos/combosRepo.js");
    await createCombo({ name: "main-combo", models: [base] });
    db.run("UPDATE apiKeys SET accessAllow=? WHERE id=?", [JSON.stringify(["main-combo"]), "restricted"]);
    expect((await inference("~main-~combo~", "pool-key")).status).toBe(200);
    expect((await inference(`${base}~`, "pool-key")).status).toBe(403);
    expect(fx.core.mock.calls).toHaveLength(1);
    expect(fx.core.mock.calls[0][0].modelInfo).toEqual({ provider: "codex", model });
  });

  it("advertises and routes custom Codex context models in both pools", async () => {
    const { addCustomModel } = await import("@/lib/localDb");
    const sol = "gpt-6.1-sol[1m]";
    const terra = "gpt-6.1-terra[1m]";
    await addCustomModel({ providerAlias: "cx", id: sol, type: "llm" });
    await addCustomModel({ providerAlias: "cx", id: terra, type: "llm" });
    await create(pool(1, ["first"]));
    await create(pool(2, ["second"]));
    db.run("UPDATE apiKeys SET accessAllow=? WHERE id=?", [JSON.stringify([`cx/${terra}~2`]), "restricted"]);
    const lock = new Date(Date.now() + 60000).toISOString();
    for (const id of ["first", "second"]) {
      await connections.updateProviderConnection(id, {
        [`modelLock_${terra}`]: lock, [`modelLock_${terra}1`]: lock, [`modelLock_${terra}2`]: lock,
        [`modelLock_${sol}`]: lock, [`modelLock_${sol}1`]: lock, [`modelLock_${sol}2`]: lock,
        lastError: "The 'gpt-6.1-sol[1m]2' model is not supported when using Codex with a ChatGPT account.",
        errorCode: 400,
      });
    }
    const catalog = await models(new NextRequest("http://router.example/v1/models", {
      headers: { "x-9r-internal-models-fetch": "1" },
    })).then(response => response.json());
    for (const variant of [sol, terra]) {
      for (const number of [1, 2]) {
        expect(catalog.data.find(entry => entry.id === `cx/${variant}${number}`)?.account_pool).toBe(number);
        expect(catalog.data.some(entry => entry.id === `cx/${variant}~${number}`)).toBe(false);
        expect((await inference(`cx/${variant}${number}`, "unrestricted-key", "responses")).status).toBe(200);
        const [call] = fx.core.mock.lastCall;
        expect(call.connectionId).toBe(number === 1 ? "first" : "second");
        expect(call.modelInfo.model).toBe(variant);
        expect(getModelUpstreamId("cx", call.modelInfo.model)).toBe(variant.replace("[1m]", ""));
      }
    }
    expect((await inference(`cx/${terra}2`, "pool-key", "responses")).status).toBe(200);
    expect((await inference(`cx/${terra}~2`, "pool-key", "responses")).status).toBe(200);
    expect((await inference(`cx/${sol}2`, "pool-key", "responses")).status).toBe(403);
    expect((await inference(`cx/${terra}1`, "pool-key", "responses")).status).toBe(403);
  });

  it("keeps the separate account lock for a registered context model", async () => {
    await create(pool(1, ["first"]));
    await connections.updateProviderConnection("first", {
      [`modelLock_${model}`]: new Date(Date.now() + 60000).toISOString(),
      lastError: "Fixture cooldown for the base variant",
      errorCode: 503,
    });
    expect((await inference(`${base}[1m]1`, "unrestricted-key", "responses")).status).toBe(200);
    expect(fx.core.mock.lastCall[0].connectionId).toBe("first");
  });
});
