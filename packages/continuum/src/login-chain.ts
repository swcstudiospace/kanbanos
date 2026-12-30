import { defineMachine } from "#continuum/kernel";
import type { Machine } from "#continuum/kernel";

/**
 * The provider login chain, as one explicit FSM on the kernel (kernel.ts).
 *
 * Census §3.2 found this machine implicit and scattered: credential entry,
 * the RFC 8628 device-code poll (`packages/auth/src/oauth/device.ts`), the
 * authorization-code waits (`oauth-interactive.ts`'s follower loop,
 * `mcp.ts`'s snapshot wait), probe/validate, and materialization (a
 * `personal` provider appearing in the registry), with the per-provider
 * flows as variations. This machine is the chain's whole law: the wait
 * states are the census's W4-BOUND waits, and the consumers named below
 * drive their loops by firing its events. Anything not listed is an
 * illegal transition and is refused.
 *
 * Consumers wired to this machine:
 * - `pollDeviceToken` (auth/oauth/device.ts): starts in
 *   `device_code_pending`; each `DevicePollOutcome` is an event
 *   (`pending` stays, `slow_down` stays and widens the cadence carried in
 *   the machine data, `complete`/`denied`/`expired` terminate); the poll
 *   deadline is the `deadline_reached` event (the code itself expires);
 *   an abort is `abort`. The credential itself never rides in machine
 *   data — the kernel deep-clones data on every transition and
 *   credentials hold `Secret`s, whose values live in a WeakMap and would
 *   not survive the clone. The driver returns the outcome's credential
 *   directly.
 * - `followAuthorization` (adapters/mcp/oauth-interactive.ts): the
 *   follower starts in `following_authorization`; a changed pending URL
 *   is `url_projected` (the URL is carried in the machine data); newer
 *   canonical credentials are `credentials_materialized` (captured, and
 *   the wait ends on the resulting `materialized` snapshot). The
 *   follower's deadline/abort stop waiting by firing `cancel` on this
 *   local chain — the authorization itself is still pending elsewhere;
 *   only this waiter's chain is cancelled.
 * - `waitForOAuthAuthorizationSnapshot` (bootstrap/kanbanos-protocol/
 *   mcp.ts): starts in `authorization_code_pending`; the connect promise
 *   settling is `flow_completed` / `flow_failed`; a pending-authorization
 *   snapshot surfacing is `snapshot_surfaced`, after which the flow is
 *   being followed (by the UI) to completion. Its 5 s deadline fires
 *   `cancel` on this local chain when the waiter gives up — the flow
 *   continues elsewhere, but the waiter's own chain terminates.
 * - The UI polling outcome handling (`useRootOAuthEffects.ts` via
 *   `oauthLoginAttemptGuard.ts`): `shouldApplyOAuthPollingFailure` is a
 *   projection of this machine's states — a late failure applies only
 *   while the chain is still `following_authorization`, not once it is
 *   `validating` (a success handler is in flight) or `materialized`.
 *
 * Not rewritten: the `ProviderLoginEngine` session lifecycle (auth/
 * provider-login.ts) — its begin/poll/cancel outcomes map onto these
 * states as data (begin → one of the `begin_*` events by flow kind; a
 * completed poll → `poll_complete` from `device_code_pending`, or
 * `credentials_materialized` from `following_authorization`; cancel →
 * `abort` from `device_code_pending`, or `cancel` from the other wait
 * states), per census §3.1's pattern-donor discipline. The auth lifecycle
 * FSM (auth/state-machine.ts) sits below this chain and is untouched.
 */

export const LOGIN_CHAIN_STATES = [
  "idle",
  "credential_entry",
  "device_code_pending",
  "authorization_code_pending",
  "following_authorization",
  "validating",
  "materialized",
  "failed",
  "expired",
  "denied",
  "cancelled",
] as const;
export type LoginChainState = (typeof LOGIN_CHAIN_STATES)[number];

export const LOGIN_CHAIN_EVENTS = [
  "begin_credential_entry",
  "begin_device_flow",
  "begin_authorization_flow",
  "begin_following",
  "credentials_submitted",
  "poll_pending",
  "poll_slow_down",
  "poll_complete",
  "poll_denied",
  "poll_expired",
  "deadline_reached",
  "abort",
  "authorization_completed",
  "snapshot_surfaced",
  "flow_completed",
  "flow_failed",
  "credentials_materialized",
  "url_projected",
  "validation_started",
  "validation_succeeded",
  "validation_failed",
  "cancel",
] as const;
export type LoginChainEvent = (typeof LOGIN_CHAIN_EVENTS)[number];

/** RFC 8628 §3.5: on `slow_down` the polling interval widens by 5 s. */
export const LOGIN_CHAIN_SLOW_DOWN_STEP_MS = 5000;
/** RFC 8628 default polling interval when a flow states none (5 s). */
export const LOGIN_CHAIN_DEFAULT_INTERVAL_MS = 5000;

export type LoginChainFlow =
  | "credential_entry"
  | "device_code"
  | "authorization_code"
  | "follower"
  | "polling";

export interface LoginChainData {
  /** The flow that owns the current wait, recorded at its `begin_*` event. */
  readonly flow?: LoginChainFlow;
  /**
   * Device-poll cadence in milliseconds. Set at `begin_device_flow` (from
   * the device authorization's stated interval) and widened by
   * LOGIN_CHAIN_SLOW_DOWN_STEP_MS on every `poll_slow_down`. Scalars only:
   * credentials never ride in machine data (see the header note).
   */
  readonly intervalMs?: number;
  /** Last authorization URL the follower projected to its own state. */
  readonly projectedUrl?: string;
}

export interface LoginChainContext {
  /** Device authorization interval, supplied at `begin_device_flow`. */
  readonly initialIntervalMs?: number;
  /** The follower's newly projected authorization URL, at `url_projected`. */
  readonly projectedUrl?: string;
  /** Cadence step override at `poll_slow_down` (defaults to the RFC step). */
  readonly slowDownStepMs?: number;
}

export const LOGIN_CHAIN_STATE_DESCRIPTIONS: Readonly<Record<LoginChainState, string>> = {
  idle: "No login flow has begun.",
  credential_entry: "The user is entering credentials for a provider login.",
  device_code_pending:
    "A device code has been issued and the token endpoint is being polled (RFC 8628).",
  authorization_code_pending:
    "An authorization-code flow is in progress elsewhere; the chain is waiting on its outcome or on a pending-authorization snapshot surfacing.",
  following_authorization:
    "Another party owns the authorization; this side is following its progress (projecting its URL, watching for materialized credentials).",
  validating:
    "Submitted material (credentials, an authorization code, a session result) is being probed/validated.",
  materialized: "Login completed: a provider credential has materialized in the registry.",
  failed: "The login flow failed (transport, protocol, or validation failure).",
  expired: "The device code expired before sign-in completed.",
  denied: "The user denied the sign-in request.",
  cancelled: "The login flow was cancelled/aborted by its owner.",
};

export const loginChainMachine: Machine<
  LoginChainState,
  LoginChainEvent,
  LoginChainData,
  LoginChainContext
> = defineMachine({
  states: LOGIN_CHAIN_STATES,
  events: LOGIN_CHAIN_EVENTS,
  terminal: ["materialized", "failed", "expired", "denied", "cancelled"],
  transitions: [
    {
      from: "idle",
      event: "begin_credential_entry",
      to: "credential_entry",
      updateData: (snapshot) => ({ ...snapshot.data, flow: "credential_entry" }),
    },
    {
      from: "idle",
      event: "begin_device_flow",
      to: "device_code_pending",
      updateData: (snapshot, ctx) => ({
        ...snapshot.data,
        flow: "device_code",
        ...(ctx.initialIntervalMs === undefined ? {} : { intervalMs: ctx.initialIntervalMs }),
      }),
    },
    {
      from: "idle",
      event: "begin_authorization_flow",
      to: "authorization_code_pending",
      updateData: (snapshot) => ({ ...snapshot.data, flow: "authorization_code" }),
    },
    {
      from: "idle",
      event: "begin_following",
      to: "following_authorization",
      updateData: (snapshot) => ({ ...snapshot.data, flow: "follower" }),
    },
    { from: "credential_entry", event: "credentials_submitted", to: "validating" },
    { from: "credential_entry", event: "cancel", to: "cancelled" },
    { from: "device_code_pending", event: "poll_pending", to: "device_code_pending" },
    {
      from: "device_code_pending",
      event: "poll_slow_down",
      to: "device_code_pending",
      updateData: (snapshot, ctx) => ({
        ...snapshot.data,
        intervalMs:
          (snapshot.data.intervalMs ?? LOGIN_CHAIN_DEFAULT_INTERVAL_MS) +
          (ctx.slowDownStepMs ?? LOGIN_CHAIN_SLOW_DOWN_STEP_MS),
      }),
    },
    { from: "device_code_pending", event: "poll_complete", to: "materialized" },
    { from: "device_code_pending", event: "poll_denied", to: "denied" },
    { from: "device_code_pending", event: "poll_expired", to: "expired" },
    { from: "device_code_pending", event: "deadline_reached", to: "expired" },
    { from: "device_code_pending", event: "abort", to: "cancelled" },
    { from: "authorization_code_pending", event: "authorization_completed", to: "validating" },
    {
      from: "authorization_code_pending",
      event: "snapshot_surfaced",
      to: "following_authorization",
    },
    { from: "authorization_code_pending", event: "flow_completed", to: "materialized" },
    { from: "authorization_code_pending", event: "flow_failed", to: "failed" },
    { from: "authorization_code_pending", event: "cancel", to: "cancelled" },
    { from: "following_authorization", event: "credentials_materialized", to: "materialized" },
    {
      from: "following_authorization",
      event: "url_projected",
      to: "following_authorization",
      updateData: (snapshot, ctx) => ({
        ...snapshot.data,
        ...(ctx.projectedUrl === undefined ? {} : { projectedUrl: ctx.projectedUrl }),
      }),
    },
    { from: "following_authorization", event: "validation_started", to: "validating" },
    { from: "following_authorization", event: "cancel", to: "cancelled" },
    { from: "validating", event: "validation_succeeded", to: "materialized" },
    { from: "validating", event: "validation_failed", to: "failed" },
    { from: "validating", event: "cancel", to: "cancelled" },
  ],
});
