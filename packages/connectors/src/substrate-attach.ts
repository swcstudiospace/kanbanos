/**
 * Substrate attach decision (pure). Every session attaches to the Substrate memory fabric so it can register as
 * an Agent; the decision never blocks the session: a missing credential or an unreachable server leaves the
 * session usable and unattached (specs/five-tools-boot-runtime.md, Substrate).
 */

export type SubstrateAttachState = "attaching" | "attached" | "needs-credentials" | "offline" | "detached";

export interface SubstrateAttachInput {
  /** Whether the Substrate connector is enabled (user toggle). */
  readonly enabled: boolean;
  /** Bring-your-own bearer; only its presence matters here and it is never returned. */
  readonly hasCredential: boolean;
  /** Result of the last reachability probe; `undefined` while no probe finished. */
  readonly reachable: boolean | undefined;
  /** Whether the session's registration call already succeeded (idempotent re-attach reuses it). */
  readonly registered: boolean;
}

export function decideSubstrateAttachState(input: SubstrateAttachInput): SubstrateAttachState {
  if (!input.enabled) return "detached";
  if (!input.hasCredential) return "needs-credentials";
  if (input.reachable === false) return "offline";
  if (input.reachable === undefined) return "attaching";
  return input.registered ? "attached" : "attaching";
}

export interface SubstrateMcpEntry {
  readonly type: "http";
  readonly url: string;
  /** Name of the environment variable holding the bearer; the token itself never enters the config.
   *  Optional: the auto-merged built-in entry omits it (F-31) so no long-lived token is sent to an
   *  unverified loopback responder; only an explicit user-defined entry may opt into a bearer. */
  readonly bearerTokenEnvVar?: string;
}

/** Loopback-only guard: Substrate is attached on loopback (specs), never a remote host by default. */
export function buildSubstrateMcpEntry(url: string, bearerTokenEnvVar?: string): SubstrateMcpEntry {
  const parsed = new URL(url);
  // Loopback aliases (127.0.0.1 / localhost / [::1]) are valid 7410 targets
  // throughout substrate code (evicted as built-in elsewhere); only
  // non-loopback hosts reject.
  // F-8: canonical loopback spellings (127.1, integer/hex 127.0.0.1,
  // ::ffff:127.0.0.1, trailing-dot/*.localhost) accepted here exactly as
  // the eviction predicates classify them elsewhere.
  // F-12 (round2): canonical loopback spellings only (127.0.0.1/localhost/[::1]) — *.localhost, 127.1, integer/hex and mapped forms are rejected by this public builder so it cannot mint non-canonical direct-7410 entries.
  // F-9: bearerTokenEnvVar is OPTIONAL (proxy-shaped bearer-less entries are
  // refused by mergeSubstrateMcpEntry for direct 7410) — requiring it broke
  // callers/tests minting bearer-less entries per the optional type.
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol !== "http:" || !loopback) {
    throw new Error("substrate MCP entry must be an http loopback URL");
  }
  if (bearerTokenEnvVar === undefined) throw new Error("bearerTokenEnvVar is required: a bearer-less direct http://127.0.0.1:7410 entry is non-conforming");
  if (!/^[A-Z][A-Z0-9_]*$/.test(bearerTokenEnvVar)) throw new Error("bearerTokenEnvVar must be an environment variable name");
  return { type: "http", url: parsed.toString(), bearerTokenEnvVar };
}
