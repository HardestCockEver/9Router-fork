import { describe, expect, it, vi } from "vitest";
import { fetch as directFetch } from "undici";

const mock = vi.hoisted(() => ({
  session: { jwt: "test" },
  backend: { ensure: vi.fn(async () => ({})) },
  createBackend: vi.fn(),
  handle: vi.fn(async () => Response.json({ choices: [{ message: { content: "OK" } }] })),
}));

vi.mock("magpie-aws-quick/lib/oauth.mjs", () => ({
  createSessionStore: () => ({ get: () => mock.session }),
  createDirectBackend: mock.createBackend,
  defaultStoreDir: () => "/tmp",
}));
vi.mock("magpie-aws-quick/lib/sessions.mjs", () => ({ createSessionStore: () => ({}) }));
vi.mock("magpie-aws-quick/lib/handler.mjs", () => ({ handleChatCompletions: mock.handle }));

const { AwsQuickExecutor } = await import("../../open-sse/executors/aws-quick.js");

describe("AwsQuickExecutor", () => {
  it("sends the Quick mode and effort separately, with direct OIDC refresh fetch", async () => {
    mock.createBackend.mockReturnValue(mock.backend);
    const executor = new AwsQuickExecutor();
    const result = await executor.execute({
      model: "aws-quick/fast(none)",
      body: { messages: [{ role: "user", content: "hello" }], reasoning_effort: "none" },
      stream: false,
      credentials: { apiKey: "oauth-test" },
    });
    expect(result.response.status).toBe(200);
    expect(mock.createBackend).toHaveBeenCalledWith(expect.objectContaining({ fetchImpl: directFetch }));
    expect(mock.handle).toHaveBeenCalledWith(expect.objectContaining({
      outpostMgr: mock.backend, effortHeader: "off",
      body: expect.objectContaining({ model: "aws-quick/fast", stream: false }),
    }));
  });
});
