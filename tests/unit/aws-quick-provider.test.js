import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { AwsQuickExecutor } from "../../open-sse/executors/aws-quick.js";
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

describe("Amazon Quick provider", () => {
  it("offers browser OAuth and all four server-routed modes", () => {
    const entry = REGISTRY.find((provider) => provider.id === "aws-quick");
    expect(entry).toMatchObject({ category: "oauth", hasOAuth: true, authModes: ["oauth"] });
    expect(entry.thinkingConfig.options).toEqual(["auto", "none", "low", "medium", "high", "max"]);
    expect(entry.models.map((model) => model.id)).toEqual(["fast", "balanced", "smart", "advanced"]);
    expect(PROVIDERS["aws-quick"].format).toBe("openai");
    expect(getExecutor("aws-quick")).toBeInstanceOf(AwsQuickExecutor);
  });

  it("keeps 9router model IDs distinct from Quick's agent_mode wire IDs", () => {
    for (const mode of ["fast", "balanced", "smart", "advanced"]) {
      expect(getModelUpstreamId("aws-quick", mode)).toBe(`aws-quick/${mode}`);
      expect(getCapabilitiesForModel("aws-quick", mode)).toMatchObject({
        vision: true, tools: true, reasoning: true, thinkingFormat: "openai",
        contextWindow: 1000000, maxOutput: 64000,
      });
    }
  });
});
