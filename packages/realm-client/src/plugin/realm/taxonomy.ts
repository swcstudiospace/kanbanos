import type { PluginErrorCode, PluginHealth } from "../contract/types.js";

/**
 * Realm taxonomy mapping (CONTRACT §6/§9; brief §4.5). Every outcome resolves to exactly one
 * §9 code; the verbatim client/daemon code is preserved in `detail`.
 */
export interface RefusalMapping {
  readonly code: PluginErrorCode;
  readonly health: PluginHealth | null;
  readonly detail: string;
}

const CLIENT_PRE_CALL_CODES: ReadonlySet<string> = new Set([
  "path_escape",
  "credential_path_denied",
  "unsupported_sandbox_disable",
  "unsupported_cwd",
  "unsupported_env",
  "unsupported_stdin",
  "unsupported_timeout",
  "unsupported_background",
  "unsupported_operation",
  "non_git_workspace",
  "worktree_failed",
  "read_only_mode",
]);

const DAEMON_GATE_CODES: ReadonlySet<string> = new Set([
  "PATH_ESCAPE",
  "CREDENTIAL_PATH_DENIED",
  "SHELL_NOT_ALLOWED",
  "LOCK_CONFLICT",
  "EGRESS_DENIED",
  "BUDGET_EXCEEDED",
  "REALM_SANDBOX_OFF",
  "WRITE_NOT_ATOMIC",
]);

function verbatim(code: string, reason: string | undefined): string {
  return reason === undefined || reason.length === 0 ? code : `${code}: ${reason}`;
}

export function mapClientRefusal(input: {
  readonly code: string;
  readonly upstreamCode?: string;
  readonly message?: string;
}): RefusalMapping {
  const message = input.message;
  switch (input.code) {
    case "realm_not_active":
      return {
        code: "BINDING_REQUIRED",
        health: "SESSION_REQUIRED",
        detail: verbatim("realm_not_active", message),
      };
    case "realm_unavailable":
      return {
        code: "SURFACE_UNREACHABLE",
        health: "SURFACE_DOWN",
        detail: verbatim("realm_unavailable", message),
      };
    case "tool_transport_unavailable":
      return {
        code: "SURFACE_UNREACHABLE",
        health: "SURFACE_DOWN",
        detail: `transport not wired (build/boot defect): ${verbatim("tool_transport_unavailable", message)}`,
      };
    case "malformed_tool_result":
      return {
        code: "MALFORMED_RESULT",
        health: null,
        detail: verbatim("malformed_tool_result", message),
      };
    case "upstream_refused": {
      const upstream = input.upstreamCode ?? "UPSTREAM_REFUSED";
      if (upstream === "REALM_NOT_ACTIVE") {
        return {
          code: "BINDING_REQUIRED",
          health: "SESSION_REQUIRED",
          detail: verbatim(upstream, message),
        };
      }
      if (upstream === "POLICY_DENIED") {
        return {
          code: "BINDING_REQUIRED",
          health: "SESSION_REQUIRED",
          detail: `label problem — ${verbatim(upstream, message)}`,
        };
      }
      if (upstream === "malformed_tool_result" || upstream === "MALFORMED_RESULT") {
        return {
          code: "MALFORMED_RESULT",
          health: null,
          detail: verbatim(upstream, message),
        };
      }
      if (DAEMON_GATE_CODES.has(upstream)) {
        return {
          code: "GATE_REFUSAL",
          health: null,
          detail: verbatim(upstream, message),
        };
      }
      if (upstream === "SCHEMA_INVALID") {
        return {
          code: "GATE_REFUSAL",
          health: null,
          detail: verbatim(upstream, message),
        };
      }
      return {
        code: "UPSTREAM_ERROR",
        health: null,
        detail: verbatim(upstream, message),
      };
    }
    default:
      if (CLIENT_PRE_CALL_CODES.has(input.code)) {
        return {
          code: "GATE_REFUSAL",
          health: null,
          detail: verbatim(input.code, message),
        };
      }
      return {
        code: "UPSTREAM_ERROR",
        health: null,
        detail: verbatim(input.code, message),
      };
  }
}

export function mapSurfaceRefusal(input: {
  readonly code: string;
  readonly reason?: string;
  readonly phase: "boot" | "invoke";
  readonly hostLabel?: string;
}): RefusalMapping {
  const { code, reason, phase } = input;
  if (code === "REALM_NOT_ACTIVE") {
    return {
      code: "BINDING_REQUIRED",
      health: "SESSION_REQUIRED",
      detail: verbatim(code, reason),
    };
  }
  if (code === "POLICY_DENIED") {
    return {
      code: "BINDING_REQUIRED",
      health: "SESSION_REQUIRED",
      detail: `label problem (host ${input.hostLabel ?? "unknown"}) — ${verbatim(code, reason)}`,
    };
  }
  if (code === "SCHEMA_INVALID") {
    if (phase === "boot") {
      return {
        code: "BINDING_REQUIRED",
        health: "SESSION_REQUIRED",
        detail: `broker absent (no live designated session held) — ${verbatim(code, reason)}`,
      };
    }
    return {
      code: "GATE_REFUSAL",
      health: null,
      detail: verbatim(code, reason),
    };
  }
  if (code === "REALM_UNBOUND") {
    return {
      code: "BINDING_REQUIRED",
      health: "SESSION_REQUIRED",
      detail: verbatim(code, reason),
    };
  }
  if (code === "malformed_tool_result" || code === "MALFORMED_RESULT") {
    return {
      code: "MALFORMED_RESULT",
      health: null,
      detail: verbatim(code, reason),
    };
  }
  if (DAEMON_GATE_CODES.has(code)) {
    return {
      code: "GATE_REFUSAL",
      health: null,
      detail: verbatim(code, reason),
    };
  }
  return {
    code: "UPSTREAM_ERROR",
    health: null,
    detail: verbatim(code, reason),
  };
}
