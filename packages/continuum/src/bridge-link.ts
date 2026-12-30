import { defineMachine } from "#continuum/kernel";
import type { Machine } from "#continuum/kernel";

/**
 * The Muse bridge link, as one explicit FSM on the kernel (kernel.ts).
 *
 * Census §3.5 found this machine implicit and split across three
 * codebases. This machine joins the two halves that have written state
 * lists, exactly as they stand (sequencing rule R3: the dual-harness
 * bridge remainders — endpoint/client completion, forced-drop and
 * kill-switch drills — are still open, so the machine is written against
 * the landed in-repo port and the pinned submodule listener; no bridge
 * service or endpoint file is edited by the wave that introduces it):
 *
 * - The in-app token lifecycle (specs/muse-bridge.md, implemented by
 *   `createMuseBridgePort` in bootstrap/src/muse-bridge-port.ts):
 *   `absent → supplied → validating → valid | token_rejected |
 *   unreachable | timeout | unexpected_response`. Persisted state is
 *   `connected` only after a successful active verification. A later
 *   verification returning 401/403 clears the saved token — here,
 *   `valid --token_cleared--> absent` (the spec's `not_connected`
 *   report); a later network/timeout failure keeps the saved state and
 *   is a fresh pass through `validating` (`reverify`), whose failure
 *   outcomes are the same four states.
 * - The listener lifecycle (substrate submodule standby.py):
 *   `unbound → greeted → live → dropped → redialling`, on the ~26 s
 *   link.ping cadence once live. `BRIDGE_KILL_SWITCH` is a global refuse
 *   state on the listener: here it is a guard, not a state — only an
 *   context that explicitly reports the kill switch engaged (`true`)
 *   refuses `hello_accepted` with GuardRefusedError from both
 *   `unbound` and `redialling`, and nothing about the snapshot changes.
 *   Omitted/unknown defaults to not engaged (the listener's own default:
 *   the switch is off unless `BRIDGE_KILL_SWITCH` is set), so a caller
 *   passing `{}` does not brick the link; callers that do read the env
 *   should use `bridgeKillSwitchContextFromEnv`.
 *
 * The halves join at `valid`: a valid token is what lets the dialer bind
 * a listener (`listener_bind`). The machine has no terminal state — the
 * link is a standing cycle for the life of the app.
 */

export const BRIDGE_LINK_STATES = [
  "absent",
  "supplied",
  "validating",
  "valid",
  "token_rejected",
  "unreachable",
  "timeout",
  "unexpected_response",
  "unbound",
  "greeted",
  "live",
  "dropped",
  "redialling",
] as const;
export type BridgeLinkState = (typeof BRIDGE_LINK_STATES)[number];

export const BRIDGE_LINK_EVENTS = [
  "supply_token",
  "begin_validation",
  "validation_valid",
  "validation_token_rejected",
  "validation_unreachable",
  "validation_timeout",
  "validation_unexpected_response",
  "retry_validation",
  "clear_token",
  "reverify",
  "token_cleared",
  "listener_bind",
  "hello_accepted",
  "sync_received",
  "link_dropped",
  "redial",
  "bind_lost",
] as const;
export type BridgeLinkEvent = (typeof BRIDGE_LINK_EVENTS)[number];

/** The validation outcomes the spec reports as failure reasons. */
export const BRIDGE_LINK_FAILURE_STATES: readonly BridgeLinkState[] = [
  "token_rejected",
  "unreachable",
  "timeout",
  "unexpected_response",
];

export interface BridgeLinkData {
  /** Failure detail carried by the port (e.g. `HTTP <status>`). */
  readonly detail?: string;
  /** Epoch milliseconds of the last successful verification. */
  readonly verifiedAt?: number;
}

export interface BridgeLinkContext {
  /**
   * Whether the listener's BRIDGE_KILL_SWITCH is engaged. The switch
   * refuses every hello, so it guards `hello_accepted` globally; only
   * an explicit `true` refuses. Omitted/unknown defaults to `false`
   * (not engaged), matching the listener env default — see
   * `bridgeKillSwitchContextFromEnv` for env-sourced wiring.
   */
  readonly killSwitchEngaged?: boolean;
  /** Epoch milliseconds of the successful verification, at `validation_valid`. */
  readonly verifiedAt?: number;
}

/**
 * BridgeLinkContext sourced from a `BRIDGE_KILL_SWITCH` env value, as
 * the listener itself reads it: engaged only when set to `1`/`true`
 * (case-insensitive); unset/empty/`0`/`false` is not engaged.
 */
export function bridgeKillSwitchContextFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): BridgeLinkContext {
  const raw = env?.["BRIDGE_KILL_SWITCH"]?.trim().toLowerCase();
  return { killSwitchEngaged: raw === "1" || raw === "true" };
}

export const BRIDGE_LINK_STATE_DESCRIPTIONS: Readonly<Record<BridgeLinkState, string>> = {
  absent: "No bridge token is configured or saved.",
  supplied: "A token has been supplied and is awaiting validation.",
  validating: "The token is being actively verified against the endpoint.",
  valid: "The token verified; the connected state may be persisted.",
  token_rejected: "The endpoint rejected the token (401/403 / AUTH_TOKEN_MISMATCH).",
  unreachable: "The endpoint could not be reached (network/TLS failure).",
  timeout: "The endpoint did not answer within the probe bound.",
  unexpected_response:
    "The endpoint answered outside the expected protocol (e.g. another HTTP status).",
  unbound: "No listener session is bound for the link.",
  greeted: "link.hello was accepted; the link is awaiting its first sync.",
  live: "The link is live (link.sync received; link.ping keepalives flow).",
  dropped: "The live link dropped.",
  redialling: "The dialer is rotating targets to re-establish the link.",
};

const helloGuard = (
  _snapshot: { readonly state: BridgeLinkState; readonly data: BridgeLinkData },
  ctx: BridgeLinkContext,
): boolean | string =>
  ctx.killSwitchEngaged === true
    ? "bridge kill switch engaged (BRIDGE_KILL_SWITCH refuses all hellos)"
    : true;

export const bridgeLinkMachine: Machine<
  BridgeLinkState,
  BridgeLinkEvent,
  BridgeLinkData,
  BridgeLinkContext
> = defineMachine({
  states: BRIDGE_LINK_STATES,
  events: BRIDGE_LINK_EVENTS,
  transitions: [
    { from: "absent", event: "supply_token", to: "supplied" },
    { from: "supplied", event: "begin_validation", to: "validating" },
    {
      from: "validating",
      event: "validation_valid",
      to: "valid",
      updateData: (snapshot, ctx) => ({
        ...snapshot.data,
        ...(ctx.verifiedAt === undefined ? {} : { verifiedAt: ctx.verifiedAt }),
      }),
    },
    { from: "validating", event: "validation_token_rejected", to: "token_rejected" },
    { from: "validating", event: "validation_unreachable", to: "unreachable" },
    { from: "validating", event: "validation_timeout", to: "timeout" },
    {
      from: "validating",
      event: "validation_unexpected_response",
      to: "unexpected_response",
    },
    { from: "token_rejected", event: "supply_token", to: "supplied" },
    { from: "token_rejected", event: "clear_token", to: "absent" },
    { from: "unreachable", event: "retry_validation", to: "validating" },
    { from: "timeout", event: "retry_validation", to: "validating" },
    { from: "unexpected_response", event: "supply_token", to: "supplied" },
    // Transient unexpected responses (e.g. a proxy 502) retry in place
    // with the same token, like unreachable/timeout; supply_token remains
    // for replacing the token outright.
    { from: "unexpected_response", event: "retry_validation", to: "validating" },
    { from: "valid", event: "reverify", to: "validating" },
    { from: "valid", event: "token_cleared", to: "absent" },
    { from: "valid", event: "listener_bind", to: "unbound" },
    { from: "unbound", event: "hello_accepted", to: "greeted", guard: helloGuard },
    { from: "greeted", event: "sync_received", to: "live" },
    { from: "greeted", event: "link_dropped", to: "dropped" },
    { from: "live", event: "link_dropped", to: "dropped" },
    { from: "dropped", event: "redial", to: "redialling" },
    { from: "redialling", event: "hello_accepted", to: "greeted", guard: helloGuard },
    { from: "redialling", event: "bind_lost", to: "unbound" },
  ],
});
