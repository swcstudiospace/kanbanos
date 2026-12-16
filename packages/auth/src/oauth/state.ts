import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RandomBytes } from "#auth/oauth/pkce";

/** Random `state` parameter (128 bits, base64url). */
export function generateState(random: RandomBytes = randomBytes): string {
  return random(16).toString("base64url");
}

/** Constant-time comparison; digests are compared so length differences do not leak or throw. */
export function statesMatch(expected: string, actual: string): boolean {
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(actual, "utf8").digest();
  return timingSafeEqual(a, b);
}
