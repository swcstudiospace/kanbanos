import { createPkcePair, Secret } from "#auth/index";

/** Smallest end-to-end usage: a PKCE pair for an authorization-code flow and a redacted secret. */
export function startSignIn(apiKey: string): {
  readonly challenge: string;
  readonly shown: string;
} {
  const pkce = createPkcePair();
  const secret = new Secret(apiKey);
  return { challenge: pkce.challenge, shown: String(secret) };
}
