/** Machine-readable failure categories. Messages never contain secret values. */
export type AuthErrorCode =
  | "reauth_required"
  | "rate_limited"
  | "offline"
  | "invalid_credential"
  | "store_unavailable"
  | "store_corrupt"
  | "store_insecure_permissions"
  | "illegal_state"
  | "state_mismatch"
  | "access_denied"
  | "device_expired"
  | "timeout"
  | "aborted"
  | "lock_timeout"
  | "protocol_error"
  | "server_error";

export interface AuthErrorOptions {
  readonly retryAfterMs?: number;
}

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly retryAfterMs?: number;

  constructor(code: AuthErrorCode, message: string, options: AuthErrorOptions = {}) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
  }
}
