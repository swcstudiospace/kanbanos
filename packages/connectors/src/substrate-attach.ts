/**
 * Substrate attach decision (pure). Every session attaches to the Substrate memory fabric so it can register as
 * an Agent; the decision never blocks the session: a missing credential or an unreachable server leaves the
 * session usable and unattached (specs/five-tools-boot-runtime.md, Substrate).
 */

import { parseSubstrateProxyUrl } from "@kanbanos/shared/substrate-mcp-entry";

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

/** §7 session entry: points at Main's local-socket proxy and carries no credential of any kind. */
export interface SubstrateMcpEntry {
  readonly type: "http";
  readonly url: string;
}

/** `socketPath` is the session client's Unix-domain socket; never a TCP URL. */
export function buildSubstrateMcpEntry(socketPath: string, proxyId: string): SubstrateMcpEntry {
  const url = `http://unix:${socketPath}/substrate-mcp/${proxyId}`;
  if (parseSubstrateProxyUrl(url) === undefined) {
    throw new Error("substrate MCP entry needs a local socket path and a proxy id");
  }
  return { type: "http", url };
}
