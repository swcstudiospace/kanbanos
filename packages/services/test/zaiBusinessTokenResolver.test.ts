import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "@kanbanos/shared";
import { ZaiBusinessTokenResolver } from "../src/providers/zaiBusinessTokenResolver.js";

// Regression tests for PR #11 review fix F4: there is no hardcoded vendor
// business-login fallback. Without an explicitly configured login URL the
// exchange is not configured and no request is made at all.
describe("ZaiBusinessTokenResolver", () => {
  it("rejects as not-configured without a login URL and never calls the API", async () => {
    const request = vi.fn(async () => new Response("{}"));
    const apiClient: ApiClient = { request };
    const resolver = new ZaiBusinessTokenResolver({ apiClient, timeoutMs: 1000 });
    await expect(resolver.resolve("oauth-token")).rejects.toThrow(
      "zai_business_login_not_configured",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects as not-configured for a blank login URL", async () => {
    const request = vi.fn(async () => new Response("{}"));
    const apiClient: ApiClient = { request };
    const resolver = new ZaiBusinessTokenResolver({ apiClient, loginUrl: "  ", timeoutMs: 1000 });
    await expect(resolver.resolve("oauth-token")).rejects.toThrow(
      "zai_business_login_not_configured",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("exchanges against the explicitly configured login URL only", async () => {
    const seen: string[] = [];
    const apiClient: ApiClient = {
      request: async (input) => {
        seen.push(String(input));
        return new Response(
          JSON.stringify({ code: 0, success: true, data: { access_token: "business-token" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    };
    const resolver = new ZaiBusinessTokenResolver({
      apiClient,
      loginUrl: "https://business.example.test/api/auth/z/login",
      timeoutMs: 1000,
    });
    await expect(resolver.resolve("oauth-token")).resolves.toBe("business-token");
    expect(seen).toEqual(["https://business.example.test/api/auth/z/login"]);
  });
});
