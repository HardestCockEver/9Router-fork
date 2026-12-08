import { describe, expect, it } from "vitest";
import { hasNewerUpstreamVersion } from "../../src/lib/version/updateStatus.js";

describe("fork update status", () => {
  it("does not offer a release already incorporated into the fork", () => {
    expect(hasNewerUpstreamVersion("0.5.123", "0.1.0", "0.5.123")).toBe(false);
  });

  it("offers a newer upstream release", () => {
    expect(hasNewerUpstreamVersion("0.5.124", "0.1.0", "0.5.123")).toBe(true);
    expect(hasNewerUpstreamVersion(null, "0.1.0", "0.5.123")).toBe(false);
  });
});
