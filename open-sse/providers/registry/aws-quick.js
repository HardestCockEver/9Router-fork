// The magpie-aws-quick library implements Quick's private WebSocket protocol.
// The executor calls it directly after 9router's own browser OAuth flow.

const AWS_QUICK = {
  id: "aws-quick",
  alias: "aws-quick",
  priority: 210,
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  thinkingConfig: { options: ["auto", "none", "low", "medium", "high", "max"], defaultMode: "auto" },
  display: {
    name: "Amazon Quick",
    icon: "cloud",
    color: "#FF9900",
    textIcon: "AQ",
    website: "https://github.com/httpdone/magpie-aws-quick",
    notice: {
      text: "Sign in with your own Amazon Quick account. This integration uses Quick's private protocol and may put your AWS account at risk.",
    },
  },
  transport: {
    // The endpoint is descriptive only; AwsQuickExecutor sends no HTTP here.
    baseUrl: "https://quick.aws.com/magpie-aws-quick/v1/chat/completions",
    format: "openai",
  },
  models: [
    { id: "fast", name: "Fast (Quick mode)", upstreamModelId: "aws-quick/fast", supportsReasoning: true },
    { id: "balanced", name: "Balanced (Quick mode)", upstreamModelId: "aws-quick/balanced", supportsReasoning: true },
    { id: "smart", name: "Smart (Quick mode)", upstreamModelId: "aws-quick/smart", supportsReasoning: true },
    { id: "advanced", name: "Advanced (Quick mode)", upstreamModelId: "aws-quick/advanced", supportsReasoning: true },
  ],
};

export default AWS_QUICK;
