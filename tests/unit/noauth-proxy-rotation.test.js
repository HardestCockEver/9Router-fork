import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

let directory, db, proxyPools, settings, getProviderCredentials, patch, guard, cliToken;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "9router-proxy-rotation-"));
  vi.stubEnv("DATA_DIR", directory);
  delete global._dbAdapter;
  vi.resetModules();
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  proxyPools = await import("@/lib/db/repos/proxyPoolsRepo.js");
  settings = await import("@/lib/db/repos/settingsRepo.js");
  ({ getProviderCredentials } = await import("@/sse/services/auth.js"));
  ({ PATCH: patch } = await import("@/app/api/settings/provider-proxy/[provider]/route.js"));
  ({ proxy: guard } = await import("@/dashboardGuard.js"));
  cliToken = await (await import("@/shared/utils/machineId.js")).getConsistentMachineId("9r-cli-auth");
});

afterAll(() => {
  db?.close?.();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

const provider = "opencode";
const endpoint = `http://router.example/api/settings/provider-proxy/${provider}`;
const params = { provider };
const config = (ids) => ({ proxyPoolId: null, rotateStrategy: "round-robin", rotateProxyPoolIds: ids });
const request = (body, authenticate = true) => new NextRequest(endpoint, {
  method: "PATCH",
  headers: { "Content-Type": "application/json", ...(authenticate && { "x-9r-cli-token": cliToken }) },
  body: JSON.stringify(body),
});

describe("selected proxy pools for OpenCode Free", () => {
  it("rotates only through the configured ordered list and skips inactive members", async () => {
    for (const id of ["a", "b", "other"]) {
      await proxyPools.createProxyPool({ id, name: id, proxyUrl: `http://${id}.example:8888` });
    }
    await settings.updateSettings({ providerStrategies: {
      [provider]: { fallbackStrategy: "fill-first" },
      codex: { fallbackStrategy: "round-robin" },
    } });

    expect((await guard(request(config(["b", "a"]), false))).status).toBe(401);
    expect((await patch(request(config(["b", "a"]), false), { params })).status).toBe(401);
    expect((await patch(request(config(["b", "a"])), { params })).status).toBe(200);
    const selected = (await settings.getSettings()).providerStrategies;
    expect(selected).toEqual({
      [provider]: { fallbackStrategy: "fill-first", rotateStrategy: "round-robin", rotateProxyPoolIds: ["b", "a"] },
      codex: { fallbackStrategy: "round-robin" },
    });

    const picked = async () => (await getProviderCredentials("oc", null, "fixture"))?.providerSpecificData?.connectionProxyPoolId;
    const sequence = [];
    for (let attempt = 0; attempt < 4; attempt++) sequence.push(await picked());
    expect(sequence).toEqual(["b", "a", "b", "a"]);

    expect((await patch(request(config(["a", "b"])), { params })).status).toBe(200);
    expect(await picked()).toBe("a");
    expect(await picked()).toBe("b");

    await proxyPools.updateProxyPool("a", { isActive: false });
    expect(await picked()).toBe("b");
    await proxyPools.updateProxyPool("b", { isActive: false });
    expect(await getProviderCredentials("oc", null, "fixture")).toBeNull();

    expect((await patch(request(config(["other", "b"])), { params })).status).toBe(400);
    expect((await patch(request(config(["other", "other"])), { params })).status).toBe(400);
    expect((await patch(request(config(null)), { params })).status).toBe(200);
    expect(await picked()).toBe("other");
  });
});
