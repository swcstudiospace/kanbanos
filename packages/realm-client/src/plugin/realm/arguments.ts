import type { RealmToolCall } from "../../client.js";
import { validateJsonSchema } from "../contract/json-schema.js";
import { REALM_READ_CAP_BYTES } from "../../ports-base.js";

export const REALM_ADMITTED_TOOL_NAMES = [
  "exec",
  "read",
  "write",
  "list",
  "status",
  "retry",
  "git",
] as const;

/** Live 0.18.51 git tool op set (the discovered schema governs; see STEP 0 divergence 3). */
export const REALM_GIT_OPS = [
  "status",
  "diff",
  "log",
  "branch_list",
  "branch_create",
  "checkout",
  "add",
  "commit",
  "fetch",
  "pull",
  "push",
] as const;
export type RealmGitOp = (typeof REALM_GIT_OPS)[number];

const GIT_ALLOWED_FIELDS: Readonly<Record<RealmGitOp, readonly string[]>> = {
  status: ["op"],
  diff: ["op", "staged", "path"],
  log: ["op", "limit"],
  branch_list: ["op"],
  branch_create: ["op", "name", "from"],
  checkout: ["op", "name"],
  add: ["op", "paths"],
  commit: ["op", "message", "paths"],
  fetch: ["op"],
  pull: ["op"],
  push: ["op"],
};

const GIT_ALL_FIELDS = [
  "op",
  "name",
  "from",
  "message",
  "paths",
  "path",
  "staged",
  "limit",
] as const;

export interface ToolValidationOk {
  readonly ok: true;
  readonly normalized: Record<string, unknown>;
  readonly realmCall?: RealmToolCall;
}
export interface ToolValidationFail {
  readonly ok: false;
  readonly detail: string;
}
export type ToolValidation = ToolValidationOk | ToolValidationFail;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWorkspaceRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/.test(value)) return false;
  if (value.split(/[\\/]/).some((segment) => segment === "..")) return false;
  return true;
}

function fail(detail: string): ToolValidationFail {
  return { ok: false, detail };
}

function validateGitFields(args: Record<string, unknown>): ToolValidationFail | undefined {
  const op = args["op"];
  if (typeof op !== "string" || !(REALM_GIT_OPS as readonly string[]).includes(op)) {
    return fail(`validation: git op must be one of ${REALM_GIT_OPS.join(", ")}`);
  }
  const allowed = GIT_ALLOWED_FIELDS[op as RealmGitOp];
  for (const key of Object.keys(args)) {
    if (!(GIT_ALL_FIELDS as readonly string[]).includes(key) || !allowed.includes(key)) {
      return fail(`validation: git ${op} does not accept field "${key}"`);
    }
  }
  if (
    typeof args["name"] === "string" &&
    (args["name"].length === 0 || args["name"].length > 255)
  ) {
    return fail("validation: git name must be 1..255 characters");
  }
  if (
    typeof args["from"] === "string" &&
    (args["from"].length === 0 || args["from"].length > 255)
  ) {
    return fail("validation: git from must be 1..255 characters");
  }
  if (
    typeof args["message"] === "string" &&
    (args["message"].length === 0 || args["message"].length > 4096)
  ) {
    return fail("validation: git message must be 1..4096 characters");
  }
  if (args["path"] !== undefined && !isWorkspaceRelativePath(args["path"])) {
    return fail("validation: git path must be workspace-relative");
  }
  if (args["staged"] !== undefined && typeof args["staged"] !== "boolean") {
    return fail("validation: git staged must be boolean");
  }
  if (args["limit"] !== undefined) {
    const limit = args["limit"];
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      return fail("validation: git limit must be an integer 1..50");
    }
  }
  if (args["paths"] !== undefined) {
    const paths = args["paths"];
    if (
      !Array.isArray(paths) ||
      paths.length === 0 ||
      paths.length > 100 ||
      !paths.every((entry) => isWorkspaceRelativePath(entry))
    ) {
      return fail("validation: git paths must be 1..100 workspace-relative paths");
    }
  }
  if (op === "branch_create") {
    if (typeof args["name"] !== "string" || args["name"].length === 0) {
      return fail("validation: git branch_create requires name");
    }
  }
  if (op === "checkout") {
    if (typeof args["name"] !== "string" || args["name"].length === 0) {
      return fail("validation: git checkout requires name");
    }
  }
  if (op === "add") {
    if (!Array.isArray(args["paths"]) || args["paths"].length === 0) {
      return fail("validation: git add requires paths");
    }
  }
  if (op === "commit") {
    if (typeof args["message"] !== "string" || args["message"].length === 0) {
      return fail("validation: git commit requires message");
    }
  }
  return undefined;
}

/**
 * Validates arguments against the discovered schema and the surface's own shape rules
 * (brief §4.3): exec takes exactly one of {argv} / {shell,script}; paths are
 * workspace-relative with no leading slash and no .. segment; git takes its per-op field
 * set; read/list default their optional caps. A failure is a pre-call refusal.
 */
export function validateToolArguments(
  tool: string,
  raw: Readonly<Record<string, unknown>> | undefined,
  discoveredSchema: Record<string, unknown> | undefined,
): ToolValidation {
  const args: Record<string, unknown> = raw === undefined ? {} : { ...raw };
  if (!isRecord(args)) return fail("validation: arguments must be an object");
  if (discoveredSchema !== undefined) {
    const schemaErrors = validateJsonSchema(args, discoveredSchema);
    if (schemaErrors.length > 0) {
      return fail(`validation against discovered schema failed: ${schemaErrors.join("; ")}`);
    }
  }
  const keys = Object.keys(args);
  switch (tool) {
    case "status":
    case "retry":
      if (keys.length > 0) return fail(`validation: ${tool} takes no arguments`);
      return { ok: true, normalized: {} };
    case "exec": {
      for (const key of keys) {
        if (key !== "argv" && key !== "shell" && key !== "script") {
          return fail(`validation: exec does not accept field "${key}"`);
        }
      }
      const hasShell = "shell" in args;
      const hasScript = "script" in args;
      const hasArgv = "argv" in args;
      if (hasShell || hasScript) {
        if (args["shell"] !== true) return fail("validation: exec shell must be true when present");
        if (typeof args["script"] !== "string" || args["script"].length === 0) {
          return fail("validation: exec shell form requires a non-empty script");
        }
        if (hasArgv) return fail("validation: exec takes exactly one of argv or {shell,script}");
        const input = { shell: true as const, script: args["script"] as string };
        return { ok: true, normalized: { ...input }, realmCall: { tool: "exec", input } };
      }
      if (!hasArgv) return fail("validation: exec requires argv or {shell,script}");
      const argv = args["argv"];
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        !argv.every((entry) => typeof entry === "string")
      ) {
        return fail("validation: exec argv must be a non-empty array of strings");
      }
      const input = { argv: [...(argv as string[])] };
      return { ok: true, normalized: { ...input }, realmCall: { tool: "exec", input } };
    }
    case "read": {
      for (const key of keys) {
        if (key !== "path" && key !== "maxBytes")
          return fail(`validation: read does not accept field "${key}"`);
      }
      if (!isWorkspaceRelativePath(args["path"])) {
        return fail("validation: read path must be workspace-relative (no leading slash, no ..)");
      }
      const maxBytes = args["maxBytes"] === undefined ? REALM_READ_CAP_BYTES : args["maxBytes"];
      if (
        typeof maxBytes !== "number" ||
        !Number.isInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > REALM_READ_CAP_BYTES
      ) {
        return fail(`validation: read maxBytes must be an integer 1..${REALM_READ_CAP_BYTES}`);
      }
      const input = { path: args["path"] as string, maxBytes };
      return { ok: true, normalized: { ...input }, realmCall: { tool: "read", input } };
    }
    case "write": {
      for (const key of keys) {
        if (key !== "path" && key !== "content" && key !== "ifMatchSha256") {
          return fail(`validation: write does not accept field "${key}"`);
        }
      }
      if (!isWorkspaceRelativePath(args["path"])) {
        return fail("validation: write path must be workspace-relative (no leading slash, no ..)");
      }
      if (typeof args["content"] !== "string") {
        return fail("validation: write content must be a string");
      }
      const ifMatch = args["ifMatchSha256"];
      if (
        ifMatch !== undefined &&
        (typeof ifMatch !== "string" || !/^[0-9a-f]{64}$/.test(ifMatch))
      ) {
        return fail("validation: write ifMatchSha256 must be 64 lowercase hex characters");
      }
      const input = {
        path: args["path"] as string,
        content: args["content"] as string,
        ...(ifMatch === undefined ? {} : { ifMatchSha256: ifMatch as string }),
      };
      return { ok: true, normalized: { ...input }, realmCall: { tool: "write", input } };
    }
    case "list": {
      for (const key of keys) {
        if (key !== "path" && key !== "depth")
          return fail(`validation: list does not accept field "${key}"`);
      }
      if (!isWorkspaceRelativePath(args["path"])) {
        return fail("validation: list path must be workspace-relative (no leading slash, no ..)");
      }
      const depth = args["depth"] === undefined ? 1 : args["depth"];
      if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 0) {
        return fail("validation: list depth must be a non-negative integer");
      }
      const input = { path: args["path"] as string, depth };
      return { ok: true, normalized: { ...input }, realmCall: { tool: "list", input } };
    }
    case "git": {
      const failure = validateGitFields(args);
      if (failure !== undefined) return failure;
      return { ok: true, normalized: args };
    }
    default:
      return fail(`validation: tool "${tool}" has no argument validator`);
  }
}

/** Read-class tools may be retried on retryable refusals within the caller's deadline. */
export function isReadClassTool(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "read" || tool === "list" || tool === "status") return true;
  if (tool === "git") {
    const op = args["op"];
    return op === "status" || op === "diff" || op === "log" || op === "branch_list";
  }
  return false;
}
