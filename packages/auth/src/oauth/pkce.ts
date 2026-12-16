import { createHash, randomBytes } from "node:crypto";
import { AuthError } from "#auth/errors";
import { Secret } from "#auth/secret";

export type RandomBytes = (size: number) => Buffer;

const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

/** RFC 7636 §4.1: 43..128 chars from the unreserved set. */
export function isValidCodeVerifier(verifier: string): boolean {
  return VERIFIER_PATTERN.test(verifier);
}

/** 32 random bytes → 43 base64url chars. */
export function generateCodeVerifier(random: RandomBytes = randomBytes): string {
  const verifier = random(32).toString("base64url");
  if (!isValidCodeVerifier(verifier)) {
    throw new AuthError("invalid_credential", "random source produced an invalid PKCE verifier");
  }
  return verifier;
}

/** RFC 7636 §4.2 (S256): BASE64URL(SHA256(ASCII(verifier))). */
export function deriveCodeChallenge(verifier: string): string {
  if (!isValidCodeVerifier(verifier)) {
    throw new AuthError("invalid_credential", "invalid PKCE code verifier");
  }
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export interface PkcePair {
  readonly verifier: Secret;
  readonly challenge: string;
  readonly method: "S256";
}

export function createPkcePair(random: RandomBytes = randomBytes): PkcePair {
  const verifier = generateCodeVerifier(random);
  return {
    verifier: new Secret(verifier),
    challenge: deriveCodeChallenge(verifier),
    method: "S256",
  };
}
