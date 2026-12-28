/**
 * Fabric Agent registry lookup (specs/phoenix-supervision.md §Steering, "Substrate-side obligations").
 *
 * Challenge, attestation and `GET /agents` run on one pinned connection, so the bearer and the sender
 * keys only ever cross a connection whose responder proved the pinned identity.
 */
import { randomBytes } from "node:crypto";
import { Agent } from "node:http";
import {
  assertLoopbackHttpUrl,
  expectedEndpointOf,
  forbidsReuse,
  headerValue,
  substrateHttpRoundTrip,
  SUBSTRATE_CHALLENGE_HEADER,
  SUBSTRATE_SERVICE_HEADER,
  SUBSTRATE_SERVICE_ID,
  SubstrateUnverifiedResponderError,
  verifyAttestation,
} from "./substrate-attestation.js";

export const SUBSTRATE_FABRIC_TIMEOUT_MS = 3_000;

export interface FabricAgent {
  readonly agentId: string;
  readonly name?: string;
  /** Ed25519 signing key: raw 32 bytes (hex or base64url), SPKI DER or PEM. */
  readonly publicKey: string;
}

export type FetchFabricAgents = (args: {
  readonly url: string;
  readonly token: string;
  readonly fingerprint: string;
}) => Promise<readonly FabricAgent[]>;

export const fetchFabricAgents: FetchFabricAgents = async ({ url, token, fingerprint }) => {
  const parsed = assertLoopbackHttpUrl(url);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const nonce = randomBytes(32).toString("base64url");
    const challenge = await substrateHttpRoundTrip(
      agent,
      parsed,
      { method: "GET", headers: { [SUBSTRATE_CHALLENGE_HEADER]: nonce } },
      SUBSTRATE_FABRIC_TIMEOUT_MS,
    );
    if (
      challenge.socket === undefined ||
      forbidsReuse(challenge.headers) ||
      headerValue(challenge.headers, SUBSTRATE_SERVICE_HEADER).toLowerCase() !==
        SUBSTRATE_SERVICE_ID ||
      !verifyAttestation(challenge.headers, nonce, expectedEndpointOf(parsed), fingerprint)
    ) {
      throw new SubstrateUnverifiedResponderError();
    }
    const response = await substrateHttpRoundTrip(
      agent,
      new URL("agents", parsed),
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
      SUBSTRATE_FABRIC_TIMEOUT_MS,
      challenge.socket,
    );
    if (response.status !== 200) {
      throw new Error(`substrate agent registry answered ${response.status}`);
    }
    const body = JSON.parse(response.body) as { agents?: unknown };
    if (!Array.isArray(body.agents)) throw new Error("substrate agent registry is malformed");
    return body.agents.filter(isFabricAgent);
  } finally {
    agent.destroy();
  }
};

function isFabricAgent(value: unknown): value is FabricAgent {
  const entry = value as { agentId?: unknown; name?: unknown; publicKey?: unknown } | null;
  return (
    typeof entry?.agentId === "string" &&
    entry.agentId !== "" &&
    typeof entry.publicKey === "string" &&
    (entry.name === undefined || typeof entry.name === "string")
  );
}
