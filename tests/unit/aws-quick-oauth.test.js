import { describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  start: vi.fn(),
  takeDiscovery: vi.fn(),
  saveConnection: vi.fn(async () => ({})),
  setSession: vi.fn(),
}));

vi.mock("@/models", () => ({ createProviderConnection: mock.saveConnection }));
vi.mock("magpie-aws-quick/lib/oauth.mjs", () => {
  class OAuthError extends Error {
    constructor(message, { kind } = {}) { super(message); this.kind = kind; }
  }
  return {
    OAuthError,
    createSessionStore: () => ({ set: mock.setSession, get: () => null, list: () => [] }),
    keyForSession: () => "oauth-test-key",
    startOAuthLogin: mock.start,
    takeDiscovery: mock.takeDiscovery,
  };
});

const { OAuthError } = await import("magpie-aws-quick/lib/oauth.mjs");
const { startAwsQuickLogin, finishAwsQuickLogin, awsQuickLoginStatus, cancelAwsQuickLogin } =
  await import("../../src/lib/oauth/services/aws-quick.js");

describe("Amazon Quick browser sign-in", () => {
  it("turns a remote browser's discovery callback into a second link and saves its account", async () => {
    const session = { jwt: "test-jwt", email: "person@example.test", account_name: "Quick" };
    const cancelFirst = vi.fn();
    mock.start.mockImplementationOnce(async () => ({
      url: "https://quick.aws.com/sn?first", done: new Promise(() => {}), cancel: cancelFirst,
      submit: async () => { throw new OAuthError("discovery", { kind: "discovery-saved" }); },
    })).mockImplementationOnce(async () => ({
      url: "https://oidc.us-east-1.amazonaws.com/authorize?second",
      done: new Promise(() => {}), cancel: vi.fn(), submit: async () => session,
    }));
    mock.takeDiscovery.mockReturnValue({ issuer_url: "https://identitycenter.amazonaws.com/example" });

    const first = await startAwsQuickLogin();
    expect(first.authUrl).toContain("quick.aws.com/sn");
    await expect(finishAwsQuickLogin(first.attemptId, "https://evil.example/callback?nonce=one"))
      .rejects.toThrow("localhost");
    const callback = new URL("http://localhost/callback");
    callback.searchParams.set("nonce", "one");
    callback.searchParams.set("issuerUrl", "https://identitycenter.amazonaws.com/ssoins-example");
    callback.searchParams.set("tenantUrl", "https://qbs-cell-example.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev");
    callback.searchParams.set("idcRegion", "us-east-1");
    const next = await finishAwsQuickLogin(first.attemptId, callback.toString());
    expect(next).toMatchObject({ status: "continue", authUrl: "https://oidc.us-east-1.amazonaws.com/authorize?second" });
    expect(cancelFirst).toHaveBeenCalledOnce();
    expect(mock.start.mock.calls[1][0].discovery.issuer_url).toContain("identitycenter");

    const done = await finishAwsQuickLogin(first.attemptId, "http://127.0.0.1/?code=two&state=state");
    expect(done).toEqual({ status: "done", name: "person@example.test" });
    expect(mock.setSession).toHaveBeenCalledWith("oauth-test-key", session);
    expect(mock.saveConnection).toHaveBeenCalledWith(expect.objectContaining({
      provider: "aws-quick", authType: "oauth", apiKey: "oauth-test-key",
      email: "person@example.test", defaultModel: "smart",
    }));
    expect(awsQuickLoginStatus(first.attemptId).status).toBe("done");
    cancelAwsQuickLogin(first.attemptId);
  });
});
