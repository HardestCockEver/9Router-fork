import { beforeEach, describe, expect, it, vi } from "vitest";

const { listMuseAccounts, refreshMuseAccountQuota } = vi.hoisted(() => ({
  listMuseAccounts: vi.fn(),
  refreshMuseAccountQuota: vi.fn(),
}));
vi.mock("../../open-sse/services/muse2api.js", () => ({ listMuseAccounts, refreshMuseAccountQuota }));

import { getMuse2ApiUsage } from "../../open-sse/services/usage/muse2api.js";

const key = "fixture-key";
const reset = 1_900_000_000;
const quota = {
  found: true,
  weekly_used_pct: 0,
  weekly_reset_at: reset,
  extra_used_pct: 25,
  extra_expires: "never",
};

describe("Muse Web quota", () => {
  beforeEach(() => vi.resetAllMocks());

  it("reads all pages, excludes disabled accounts, and reports percentages without account labels", async () => {
    listMuseAccounts
      .mockResolvedValueOnce(Response.json({ accounts: [{ id: "disabled", enabled: false, quota }], truncated: true }))
      .mockResolvedValueOnce(Response.json({ accounts: [{ id: "enabled", label: "private@example.test", quota }] }));
    const usage = await getMuse2ApiUsage(key);
    expect(listMuseAccounts.mock.calls.map((args) => args[1])).toEqual([0, 1]);
    expect(usage.quotas["enabled:weekly"]).toMatchObject({
      name: "Weekly quota", used: 0, total: 100, remainingPercentage: 100,
      resetAt: new Date(reset * 1000).toISOString(),
    });
    expect(usage.quotas["enabled:extra"]).toMatchObject({ remainingPercentage: 75, neverExpires: true });
    expect(JSON.stringify(usage)).not.toContain("private@example.test");
    expect(refreshMuseAccountQuota).not.toHaveBeenCalled();
  });

  it("keeps saved data if a manual refresh fails and shows the new data for other accounts", async () => {
    listMuseAccounts.mockResolvedValueOnce(Response.json({
      accounts: [{ id: "old", quota }, { id: "live" }],
    }));
    refreshMuseAccountQuota.mockResolvedValueOnce(Response.json({ detail: "redacted" }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ found: true, weekly_used_pct: 68 }));
    const usage = await getMuse2ApiUsage(key, { force: true });
    expect(usage.quotas["old:weekly"].remainingPercentage).toBe(100);
    expect(usage.quotas["live:weekly"].remainingPercentage).toBe(32);
    expect(usage.message).toMatch(/Live refresh failed/);
    expect(usage.message).not.toContain("redacted");
  });

  it("provides an explicit state when no account is enabled", async () => {
    listMuseAccounts.mockResolvedValueOnce(Response.json({ accounts: [] }));
    await expect(getMuse2ApiUsage(key)).resolves.toMatchObject({ message: expect.stringContaining("No enabled Muse accounts") });
  });
});
