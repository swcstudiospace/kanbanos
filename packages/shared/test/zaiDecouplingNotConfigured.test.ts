import { describe, expect, it } from "vitest";
import {
  buildRuntimeZaiOAuthUrl,
  buildZaiOAuthUrl,
  resolveZaiOAuthOrigin,
  ZaiOAuthNotConfiguredError,
} from "../src/kanbanosEndpoint.js";
import { buildRewardsUrl, resolveRewardsOrigin } from "../src/rewardsEmbedded.js";

// Regression tests for PR #11 review fixes F3 and F5: "not configured" is an
// explicit, typed state — never an implicit vendor or localhost fallback.
describe("Z.AI OAuth origin not-configured (F5)", () => {
  it("resolves to the empty not-configured value when nothing is set", () => {
    expect(resolveZaiOAuthOrigin({})).toBe("");
  });

  it("buildRuntimeZaiOAuthUrl throws the typed not-configured error", () => {
    expect(() => buildRuntimeZaiOAuthUrl({}, "/api/oauth/authorize")).toThrow(
      ZaiOAuthNotConfiguredError,
    );
    expect(() => buildRuntimeZaiOAuthUrl({}, "/api/oauth/authorize")).toThrow(
      "Z.AI OAuth origin is not configured",
    );
  });

  it("buildZaiOAuthUrl refuses an empty origin with the typed error", () => {
    expect(() => buildZaiOAuthUrl("", "/api/oauth/authorize")).toThrow(ZaiOAuthNotConfiguredError);
    expect(() => buildZaiOAuthUrl("   ", "/api/oauth/authorize")).toThrow(
      ZaiOAuthNotConfiguredError,
    );
  });

  it("builds URLs from an explicitly configured origin", () => {
    expect(
      buildRuntimeZaiOAuthUrl(
        { ZAI_OAUTH_ORIGIN: "https://oauth.example.test" },
        "/api/oauth/authorize",
      ),
    ).toBe("https://oauth.example.test/api/oauth/authorize");
    expect(buildZaiOAuthUrl("https://oauth.example.test", "api/oauth/userinfo")).toBe(
      "https://oauth.example.test/api/oauth/userinfo",
    );
  });
});

describe("rewards origin not-configured (F3)", () => {
  it("returns null instead of an implicit localhost fallback in production", () => {
    expect(resolveRewardsOrigin({ env: "production" })).toBeNull();
    expect(resolveRewardsOrigin({ env: "test" })).toBeNull();
  });

  it("returns null for an untrusted override", () => {
    expect(
      resolveRewardsOrigin({ env: "production", override: "https://evil.example.test" }),
    ).toBeNull();
  });

  it("still resolves a trusted dev override", () => {
    const origin = resolveRewardsOrigin({
      env: "test",
      dev: true,
      override: "http://localhost:3000",
    });
    expect(origin).toBe("http://localhost:3000");
    expect(buildRewardsUrl(origin!, "en-US", "zai-dark")).toContain(
      "http://localhost:3000/en/rewards",
    );
  });
});
