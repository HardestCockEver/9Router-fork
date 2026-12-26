import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getAccountPool: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/db/repos/accountPoolsRepo.js", () => ({ getAccountPool: mocks.getAccountPool }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

const MODEL = "gpt-6.2-sol";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

function lockedConnection(overrides = {}) {
  return {
    id: "codex-1",
    provider: "codex",
    authType: "oauth",
    accessToken: "token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "[429]: The usage limit has been reached",
    lastErrorAt: "2026-11-30T12:07:11.717Z",
    providerSpecificData: {},
    [`modelLock_${MODEL}`]: LOCK_UNTIL,
    ...overrides,
  };
}

function clearedConnection(connection) {
  return {
    ...connection,
    testStatus: "active",
    errorCode: null,
    lastError: null,
    [`modelLock_${MODEL}`]: null,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.getProviderConnectionById.mockImplementation(async (id) =>
    (await mocks.getProviderConnections()).find((connection) => connection.id === id)
  );
  mocks.updateProviderConnection.mockResolvedValue(undefined);
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
});

describe("Codex usage lock recovery", () => {
  it("clears a stale lock when upstream reports the limit is gone", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false, quotas: { session: { used: 10 } } });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expect.objectContaining({ strictProxy: false }), expect.any(AbortSignal));
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
      [`modelLock_${MODEL}`]: null,
    }), expect.objectContaining({ errorCode: 429 }));
  });

  it("keeps the lock while upstream still reports the limit", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when the usage endpoint cannot answer", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ message: "Codex connected. Usage API temporarily unavailable (503)." });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not probe the same connection more than once per minute", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await recoverCodexRateLimitLocks("codex", MODEL);
    await recoverCodexRateLimitLocks("codex", MODEL);

    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
  });

  it("fails open when the probe throws", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockRejectedValue(new Error("network down"));

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("ignores providers other than Codex", async () => {
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("retries account selection after clearing the stale lock", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])            // first selection: all locked
      .mockResolvedValueOnce([locked])            // recovery reads the lock
      .mockResolvedValue([clearedConnection(locked)]); // second selection: unlocked
    mocks.getProviderConnectionById.mockResolvedValue(locked);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false });

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const credentials = await getProviderCredentials("codex", null, MODEL);

    expect(credentials).toMatchObject({ connectionId: "codex-1", availableAccountCount: 1 });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
    }), expect.objectContaining({ errorCode: 429 }));
  });

  it("skips a known quota-exhausted account for another model within the same pool", async () => {
    const now = Date.now();
    const locked = lockedConnection({
      lastErrorAt: new Date(now - 1_000).toISOString(),
      [`modelLock_${MODEL}`]: new Date(now + 60_000).toISOString(),
    });
    mocks.getProviderConnections.mockResolvedValue([locked, { id: "outside" }, { id: "pooled" }]);
    mocks.getAccountPool.mockResolvedValue({ number: 1, connectionIds: [locked.id, "pooled"], strategy: "fill-first" });
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });
    const { getProviderCredentials } = await import("@/sse/services/auth.js");

    await expect(getProviderCredentials("codex", null, "gpt-6.3-astra", { accountPool: 1 })).resolves.toMatchObject({
      connectionId: "pooled", availableAccountCount: 1,
    });
  });

  it("uses the full upstream quota deadline, while model overloads stay model-scoped", async () => {
    const { markAccountUnavailable } = await import("@/sse/services/auth.js");
    const { codexQuotaLockKey } = await import("open-sse/services/codexQuota.js");
    mocks.getProviderConnections.mockResolvedValue([{ id: "codex-1" }]);
    const resetAt = Date.now() + 6 * 60 * 60 * 1000;

    await markAccountUnavailable("codex-1", 429, "Try again later", "codex", MODEL, resetAt, true);
    const update = mocks.updateProviderConnection.mock.calls[0][1];
    const key = codexQuotaLockKey(MODEL);
    expect(Math.abs(Date.parse(update[key]) - resetAt)).toBeLessThan(100);
    expect(key).toBe(codexQuotaLockKey("gpt-6.3-astra(xhigh)"));
    expect(key).not.toBe(codexQuotaLockKey("codex-auto-review"));

    await markAccountUnavailable("codex-1", 429, "Rate limit exceeded for this model", "codex", MODEL);
    expect(mocks.updateProviderConnection.mock.calls[1][1]).toHaveProperty(`modelLock_${MODEL}`);
    expect(mocks.updateProviderConnection.mock.calls[1][1]).not.toHaveProperty(key);
  });

  it("returns promptly when all accounts are locked and a usage probe stalls", async () => {
    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const { codexQuotaLockKey } = await import("open-sse/services/codexQuota.js");
    const locked = lockedConnection({ [codexQuotaLockKey(MODEL)]: LOCK_UNTIL });
    mocks.getProviderConnections.mockResolvedValue([locked, { ...locked, id: "codex-2" }]);
    let finishProbe;
    const pending = new Promise((resolve) => { finishProbe = resolve; });
    mocks.getCodexUsage.mockReturnValue(pending);

    try {
      await expect(getProviderCredentials("codex", null, MODEL)).resolves.toMatchObject({
        allRateLimited: true, retryAfter: LOCK_UNTIL,
      });
      expect(mocks.getCodexUsage).toHaveBeenCalledTimes(2);
    } finally {
      finishProbe({ limitReached: true });
    }
  });
});

describe("Codex ChatGPT model access", () => {
  const astra = "gpt-6.3-astra";
  const noAccess = () => lockedConnection({
    errorCode: 400,
    lastError: `[400]: {"detail":"The '${astra}' model is not supported when using Codex with a ChatGPT account."}`,
    [`modelLock_${astra}`]: LOCK_UNTIL,
  });

  it("reports an unavailable model if every eligible connection was denied", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      noAccess(),
      { ...noAccess(), id: "codex-2" },
      { id: "codex-opted-out", providerSpecificData: { enabledModels: [MODEL] } },
    ]);
    const { getProviderCredentials } = await import("@/sse/services/auth.js");

    await expect(getProviderCredentials("codex", null, astra)).resolves.toEqual({ modelUnavailable: true });
    expect(mocks.getCodexUsage).not.toHaveBeenCalled();
  });

  it("keeps another eligible account in rotation", async () => {
    mocks.getProviderConnections.mockResolvedValue([noAccess(), { id: "codex-2" }]);
    const { getProviderCredentials } = await import("@/sse/services/auth.js");

    await expect(getProviderCredentials("codex", null, astra)).resolves.toMatchObject({
      connectionId: "codex-2",
      availableAccountCount: 1,
    });
  });

  it("keeps the retry signal when another eligible account is rate limited", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      noAccess(),
      lockedConnection({ id: "codex-2", [`modelLock_${astra}`]: LOCK_UNTIL }),
    ]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });
    const { getProviderCredentials } = await import("@/sse/services/auth.js");

    await expect(getProviderCredentials("codex", null, astra)).resolves.toMatchObject({
      allRateLimited: true,
      retryAfter: LOCK_UNTIL,
    });
  });

  it("does not report a different model's cached entitlement denial", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedConnection({
        lastError: "The 'gpt-6.1-sol[1m]2' model is not supported when using Codex with a ChatGPT account.",
        errorCode: 400,
      }),
    ]);
    const { getProviderCredentials } = await import("@/sse/services/auth.js");

    await expect(getProviderCredentials("codex", null, MODEL)).resolves.toMatchObject({
      allRateLimited: true, retryAfter: LOCK_UNTIL, lastError: null, lastErrorCode: null,
    });
  });
});
