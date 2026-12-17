import { describe, expect, it } from "vitest";
import {
  createPkcePair,
  deriveCodeChallenge,
  generateCodeVerifier,
  isValidCodeVerifier,
} from "#auth/oauth/pkce";
import { buildAuthorizationUrl } from "#auth/oauth/authorize";
import { generateState, statesMatch } from "#auth/oauth/state";

describe("PKCE (RFC 7636)", () => {
  it("matches the appendix B test vector", () => {
    expect(deriveCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("generates valid 43 character verifiers and consistent pairs", () => {
    const verifier = generateCodeVerifier();
    expect(verifier).toHaveLength(43);
    expect(isValidCodeVerifier(verifier)).toBe(true);
    const pair = createPkcePair(() => Buffer.alloc(32, 7));
    expect(pair.method).toBe("S256");
    expect(pair.challenge).toBe(deriveCodeChallenge(pair.verifier.reveal()));
    expect(String(pair.verifier)).toBe("[REDACTED]");
  });

  it("rejects invalid verifiers", () => {
    expect(isValidCodeVerifier("short")).toBe(false);
    expect(isValidCodeVerifier(`${"a".repeat(42)}!`)).toBe(false);
    expect(() => deriveCodeChallenge("short")).toThrow();
  });
});

describe("state", () => {
  it("generates unique base64url values", () => {
    const a = generateState();
    const b = generateState();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("compares in constant-time style without throwing on length mismatch", () => {
    expect(statesMatch("abc", "abc")).toBe(true);
    expect(statesMatch("abc", "abd")).toBe(false);
    expect(statesMatch("abc", "abcd")).toBe(false);
    expect(statesMatch("", "")).toBe(true);
    expect(statesMatch("é", "é")).toBe(true);
  });
});

describe("buildAuthorizationUrl", () => {
  it("includes PKCE S256 parameters", () => {
    const url = new URL(
      buildAuthorizationUrl({
        authorizationEndpoint: "https://idp.test/authorize",
        clientId: "cid",
        redirectUri: "http://127.0.0.1:1234/callback",
        scopes: ["a", "b"],
        state: "st",
        codeChallenge: "ch",
      }),
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("a b");
    expect(url.searchParams.get("state")).toBe("st");
  });
});
