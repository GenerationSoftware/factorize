import { describe, expect, it } from "vitest";
import { constantTimeText, normalizeRepository, readSetupState, signSetupState } from "../src/integrations/providers/github";

describe("GitHub integration primitives", () => {
  it("signs expiring setup state and rejects tampering", async () => {
    const value = { tenantId: "tenant-1", userId: "owner-1", nonce: "once", exp: Math.floor(Date.now() / 1000) + 60 };
    const signed = await signSetupState(value, "secret");
    await expect(readSetupState(signed, "secret")).resolves.toEqual(value);
    await expect(readSetupState(`${signed}x`, "secret")).resolves.toBeNull();
    expect(constantTimeText("same", "same")).toBe(true);
    expect(constantTimeText("same", "different")).toBe(false);
  });

  it("uses canonical repository metadata", () => {
    expect(normalizeRepository({ id: 123, name: "repo", full_name: "acme/repo", owner: { login: "acme" }, private: true, default_branch: "main" })).toEqual({ id: 123, name: "repo", fullName: "acme/repo", owner: "acme", private: true, defaultBranch: "main" });
  });
});
