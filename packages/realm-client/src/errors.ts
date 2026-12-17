/**
 * The one error type this package raises for an isolation refusal. A refusal is never a
 * silent fallback: the caller either surfaces it to the user or drops the session to
 * read-only (see `specs/realm/realm-isolation.md`, rule 2).
 */
export type RealmRefusalCode =
  /** The Realm is not `active` (or the daemon refused with REALM_NOT_ACTIVE and kin). */
  | "realm_not_active"
  /** The daemon/CLI could not be reached or exited without a usable answer. */
  | "realm_unavailable"
  /** A daemon refusal carried a catalogue code this client does not map. */
  | "upstream_refused"
  /** No daemon tool transport was injected (MCP stdio / socket wiring is a boot task). */
  | "tool_transport_unavailable"
  /** The tool transport returned a value that does not match the frozen Realm tool schema. */
  | "malformed_tool_result"
  /** ExecutionPort request asked for a cwd other than the session worktree root. */
  | "unsupported_cwd"
  /** ExecutionPort request asked to set/unset environment variables. */
  | "unsupported_env"
  /** ExecutionPort request carried stdin; Realm exec has no stdin channel. */
  | "unsupported_stdin"
  /** ExecutionPort request asked for a timeout above Realm's hard 30 s cap. */
  | "unsupported_timeout"
  /** Background execution (start/snapshot/cancel) has no Realm equivalent yet. */
  | "unsupported_background"
  /** The request tried to disable or bypass the sandbox. Always refused, in every mode. */
  | "unsupported_sandbox_disable"
  /** The operation has no Realm tool and no safe local equivalent. */
  | "unsupported_operation"
  /** The path is outside the session worktree root. */
  | "path_escape"
  /** The path hits the Realm credential denylist; checked before any tool call. */
  | "credential_path_denied"
  /** The workspace is not inside a git work tree, so no session worktree can be derived. */
  | "non_git_workspace"
  /** `git worktree` derivation/creation failed. */
  | "worktree_failed"
  /** A mutating operation was attempted while the session is read-only. */
  | "read_only_mode";

export interface RealmRefusalDetails {
  readonly code: RealmRefusalCode;
  readonly message: string;
  /** True when retrying after a bounded backoff may succeed (mirrors the Realm catalogue flag). */
  readonly retryable?: boolean;
  /** The agent-realm catalogue code, when the refusal came from the daemon. */
  readonly upstreamCode?: string;
  readonly cause?: unknown;
}

export class RealmRefusal extends Error {
  readonly code: RealmRefusalCode;
  readonly retryable: boolean;
  readonly upstreamCode?: string;
  override readonly cause?: unknown;

  constructor(details: RealmRefusalDetails) {
    super(details.message);
    this.name = "RealmRefusal";
    this.code = details.code;
    this.retryable = details.retryable ?? false;
    this.upstreamCode = details.upstreamCode;
    this.cause = details.cause;
  }
}

export function isRealmRefusal(error: unknown): error is RealmRefusal {
  return error instanceof RealmRefusal;
}
