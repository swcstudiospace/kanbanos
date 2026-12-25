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

/** Loopback-only guard: Substrate is attached on 127.0.0.1 (specs), never a remote host by default. */
export function buildSubstrateMcpEntry(url: string, bearerTokenEnvVar: string): SubstrateMcpEntry {
  const parsed = new URL(url);
  // F-7 (round 2): one literal loopback definition shared with
  // assertLoopbackHttpUrl/expectedEndpointOf in substrate-session: only
  // 127.0.0.1 (the normative signed endpoint). localhost/[::1]/*.localhost
  // and mapped IPv6 may be classified loopback for eviction elsewhere, but
  // an entry built for them could never pass attestation.
  const loopback = parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "http:" || !loopback) {
    throw new Error("substrate MCP entry must be an http loopback URL");
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(bearerTokenEnvVar)) throw new Error("bearerTokenEnvVar must be an environment variable name");
  return { type: "http", url: parsed.toString(), bearerTokenEnvVar };
}
