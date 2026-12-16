import { AuthError } from "#auth/errors";

export const AUTH_STATES = [
  "signed_out",
  "signing_in",
  "signed_in",
  "refreshing",
  "refresh_failed",
  "reauth_required",
  "revoked",
  "offline",
  "rate_limited",
] as const;
export type AuthState = (typeof AUTH_STATES)[number];

export const AUTH_EVENTS = [
  "begin_sign_in",
  "sign_in_succeeded",
  "sign_in_failed",
  "token_expiring",
  "refresh_succeeded",
  "refresh_failed_transient",
  "refresh_failed_invalid_grant",
  "revoke",
  "network_lost",
  "network_restored",
  "rate_limited",
  "rate_limit_cleared",
  "sign_out",
] as const;
export type AuthEvent = (typeof AUTH_EVENTS)[number];

export type TransitionTable = Readonly<
  Record<AuthState, Readonly<Partial<Record<AuthEvent, AuthState>>>>
>;

/** Explicit transition table. Anything not listed is an illegal transition. */
export const TRANSITIONS: TransitionTable = {
  signed_out: {
    begin_sign_in: "signing_in",
    sign_out: "signed_out",
  },
  signing_in: {
    sign_in_succeeded: "signed_in",
    sign_in_failed: "signed_out",
    sign_out: "signed_out",
  },
  signed_in: {
    begin_sign_in: "signing_in",
    token_expiring: "refreshing",
    revoke: "revoked",
    network_lost: "offline",
    rate_limited: "rate_limited",
    sign_out: "signed_out",
  },
  refreshing: {
    refresh_succeeded: "signed_in",
    refresh_failed_transient: "refresh_failed",
    refresh_failed_invalid_grant: "reauth_required",
    network_lost: "offline",
    rate_limited: "rate_limited",
    revoke: "revoked",
    sign_out: "signed_out",
  },
  refresh_failed: {
    begin_sign_in: "signing_in",
    token_expiring: "refreshing",
    refresh_failed_invalid_grant: "reauth_required",
    network_lost: "offline",
    rate_limited: "rate_limited",
    revoke: "revoked",
    sign_out: "signed_out",
  },
  reauth_required: {
    begin_sign_in: "signing_in",
    revoke: "revoked",
    sign_out: "signed_out",
  },
  revoked: {
    begin_sign_in: "signing_in",
    sign_out: "signed_out",
  },
  offline: {
    begin_sign_in: "signing_in",
    network_restored: "signed_in",
    token_expiring: "refreshing",
    revoke: "revoked",
    sign_out: "signed_out",
  },
  rate_limited: {
    begin_sign_in: "signing_in",
    rate_limit_cleared: "signed_in",
    network_lost: "offline",
    revoke: "revoked",
    sign_out: "signed_out",
  },
};

function echoState(state: AuthState): string {
  return (AUTH_STATES as readonly string[]).includes(state) ? state : "<invalid>";
}

function echoEvent(event: AuthEvent): string {
  return (AUTH_EVENTS as readonly string[]).includes(event) ? event : "<invalid>";
}

export class IllegalTransitionError extends AuthError {
  readonly state: AuthState;
  readonly event: AuthEvent;

  constructor(state: AuthState, event: AuthEvent) {
    // Only allow-listed values are echoed: a runtime caller can pass arbitrary
    // (secret-shaped) strings, and error messages end up in logs.
    super(
      "illegal_state",
      `illegal auth transition: event "${echoEvent(event)}" is not allowed in state "${echoState(state)}"`,
    );
    this.name = "IllegalTransitionError";
    this.state = state;
    this.event = event;
  }
}

export function transition(state: AuthState, event: AuthEvent): AuthState {
  // Own-property check on the state as well as the event: an untrusted runtime
  // value such as "__proto__" must not resolve through the prototype chain.
  if (!Object.hasOwn(TRANSITIONS, state)) {
    throw new IllegalTransitionError(state, event);
  }
  const row = TRANSITIONS[state];
  if (row === undefined || !Object.hasOwn(row, event)) {
    throw new IllegalTransitionError(state, event);
  }
  const next = row[event];
  if (next === undefined) {
    throw new IllegalTransitionError(state, event);
  }
  return next;
}

export type RecoveryAction = "none" | "sign_in" | "retry" | "wait" | "check_network";

export interface AuthStateDescription {
  readonly userMessage: string;
  readonly recoveryAction: RecoveryAction;
}

const DESCRIPTIONS: Readonly<Record<AuthState, AuthStateDescription>> = {
  signed_out: { userMessage: "You are signed out.", recoveryAction: "sign_in" },
  signing_in: { userMessage: "Signing in…", recoveryAction: "wait" },
  signed_in: { userMessage: "You are signed in.", recoveryAction: "none" },
  refreshing: { userMessage: "Renewing your session…", recoveryAction: "wait" },
  refresh_failed: {
    userMessage: "Renewing your session failed. It will be retried.",
    recoveryAction: "retry",
  },
  reauth_required: {
    userMessage: "Your session has ended. Please sign in again.",
    recoveryAction: "sign_in",
  },
  revoked: {
    userMessage: "Access was revoked by the provider. Please sign in again.",
    recoveryAction: "sign_in",
  },
  offline: {
    userMessage: "You appear to be offline. Reconnect to continue.",
    recoveryAction: "check_network",
  },
  rate_limited: {
    userMessage: "The provider is rate limiting requests. Please wait a moment.",
    recoveryAction: "wait",
  },
};

export function describe(state: AuthState): AuthStateDescription {
  if (!Object.hasOwn(DESCRIPTIONS, state)) {
    throw new AuthError("illegal_state", `unknown auth state: ${echoState(state)}`);
  }
  return DESCRIPTIONS[state];
}
