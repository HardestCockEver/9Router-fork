const origin = "https://venice.ai";
const baseUrl = "https://outerface.venice.ai";
export const VENICE_WEB = {
  id: "venice-web",
  origin,
  referer: `${origin}/chat/agent`,
  clerkUrl: "https://clerk.venice.ai/v1/client",
  clerkVersion: "2025-11-10",
  cookieName: "__client",
  profileUrl: `${baseUrl}/api/user/session`,
  attestationUrl: `${baseUrl}/api/app/user/client_attestation/mint`,
  chatUrl: `${baseUrl}/api/inference/chat/agents/venice`,
  middlefaceVersion: "0.1.1264",
  setupTimeoutMs: 20000,
  timeoutMs: 180000,
  minSessionLifeMs: 15000,
  maxCachedSessions: 64,
  maxStreamBytes: 16 * 1024 * 1024,
  maxToolCalls: 32,
};

export const VENICE_WEB_MODEL = {
  id: "deepseek-v4-1-flash-uncensored",
  name: "DeepSeek V4.1 Flash Uncensored",
  supportsReasoning: true,
};

export const VENICE_AGENT_EVENT = {
  ITEM_ADDED: "response.output_item.added",
  ITEM_DONE: "response.output_item.done",
  TEXT_DELTA: "response.output_text.delta",
  REASONING_DELTA: "response.reasoning_text.delta",
  SUMMARY_DELTA: "response.reasoning_summary_text.delta",
  COMPLETED: "response.completed",
  ERRORS: new Set(["error", "response.failed", "response.incomplete", "response.cancelled"]),
};
