import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const stubs = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  updateSettings: vi.fn(),
  verifyPassword: vi.fn(),
  exportDb: vi.fn(),
  importDb: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: stubs.getSettings,
  getApiKeys: stubs.getApiKeys,
  createApiKey: stubs.createApiKey,
  updateSettings: stubs.updateSettings,
  exportDb: stubs.exportDb,
  importDb: stubs.importDb,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: async (token) => token === "session-fixture",
  verifyDashboardPassword: stubs.verifyPassword,
}));
vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: async () => "cli-fixture",
}));

import { requireDashboardApiAuth } from "@/lib/auth/dashboardApi";
import { GET, POST } from "@/app/api/settings/database/route.js";
import { GET as listKeys, POST as createKey } from "@/app/api/keys/route.js";
import { GET as readSettings, PATCH as updateSettings } from "@/app/api/settings/route.js";

function request(headers = {}, body) {
  return new NextRequest("http://localhost/api/settings/database", {
    headers,
    ...(body !== undefined && { method: "POST", body }),
  });
}

describe("route-level dashboard authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubs.getSettings.mockResolvedValue({ requireLogin: true });
    stubs.verifyPassword.mockResolvedValue(false);
  });

  it("requires a session or the actual CLI credential when dashboard login is enabled", async () => {
    expect((await requireDashboardApiAuth(request())).status).toBe(401);
    expect((await requireDashboardApiAuth(request({ "x-9r-cli-token": "wrong" }))).status).toBe(401);
    expect(await requireDashboardApiAuth(request({ Cookie: "auth_token=session-fixture" }))).toBeNull();
    expect(await requireDashboardApiAuth(request({ "x-9r-cli-token": "cli-fixture" }))).toBeNull();
  });

  it("blocks unauthenticated API handlers before listing keys or processing writes", async () => {
    for (const handler of [listKeys, createKey, readSettings, updateSettings]) {
      expect((await handler(request())).status).toBe(401);
    }
    expect(stubs.getSettings).toHaveBeenCalledTimes(4);
    expect(stubs.getApiKeys).not.toHaveBeenCalled();
    expect(stubs.createApiKey).not.toHaveBeenCalled();
    expect(stubs.updateSettings).not.toHaveBeenCalled();
  });

  it("honors disabled dashboard login for ordinary routes, while protecting database export and import", async () => {
    stubs.getSettings.mockResolvedValue({ requireLogin: false });
    expect(await requireDashboardApiAuth(request())).toBeNull();
    expect((await GET(request())).status).toBe(401);
    expect((await POST(request({}, "{}"))).status).toBe(401);
    expect(stubs.exportDb).not.toHaveBeenCalled();
    expect(stubs.importDb).not.toHaveBeenCalled();
  });

  it("still requires password confirmation for a dashboard session with an invalid CLI header", async () => {
    const headers = { Cookie: "auth_token=session-fixture", "x-9r-cli-token": "wrong" };
    expect((await GET(request(headers))).status).toBe(401);
    expect(stubs.verifyPassword).toHaveBeenCalledOnce();
    expect(stubs.exportDb).not.toHaveBeenCalled();

    stubs.exportDb.mockResolvedValue({ backup: "fixture" });
    expect((await GET(request({ "x-9r-cli-token": "cli-fixture" }))).status).toBe(200);
  });
});
