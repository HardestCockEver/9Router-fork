// Ashna's browser protocol. Keep endpoints, limits and fallback metadata together.
export const ASHNA_WEB = {
  id: "ashna-web",
  origin: "https://app.ashna.ai",
  chatUrl: "https://api.ashna.ai/api/chat",
  catalogUrl: "https://app.ashna.ai/api/model-catalog",
  sessionUrl: "https://app.ashna.ai/api/auth/session",
  cookieName: "ashna-web",
  timeoutMs: 180000,
  catalogTimeoutMs: 10000,
  catalogTtlMs: 3600000,
  maxOutputBytes: 8 * 1024 * 1024,
  maxToolCalls: 64,
};

export const ASHNA_EVENT = {
  TEXT: "text-delta",
  REASONING: "reasoning-delta",
  FINISH: "finish",
  ERROR: "error",
  ABORT: "abort",
};

// Allows the default model to work while the public model catalog is unavailable.
// Other model IDs are resolved dynamically when users add them to the provider.
export const ASHNA_DEFAULT_MODEL = {
  id: "claude-opus-5",
  label: "Opus 5",
  creatorName: "Anthropic",
  toolCallAllowed: true,
  webSearchAllowed: true,
  imageQueryAllowed: false,
  deepThinkAllowed: true,
  reasoningEnabled: true,
  reasoningEffort: "high",
  contextLimit: 1048576,
  chatApi: "/api/chat",
  reasoningCapability: {
    mode: "optional", supportedEfforts: ["low", "high", "max"],
    canDisable: false, defaultEnabled: true, defaultEffort: "high",
  },
};
