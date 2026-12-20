// Scripted fake Realm MCP server (NDJSON JSON-RPC over stdio) used by the transport and
// plugin tests. It exercises the real spawn/initialize/settle/tools-list/tools-call paths
// of HeldRealmMcpTransport; it is a UNIT-TEST fixture, never the §6 live proof.
//
// Behaviour is controlled by FAKE_REALM_* env vars:
//   FAKE_REALM_BOOT_FAIL=SCHEMA_INVALID|POLICY_DENIED  exit 1 before the protocol, printing CODE
//   FAKE_REALM_STATUS_REFUSALS=N   refuse the first N status calls with REALM_NOT_ACTIVE
//   FAKE_REALM_DRIFT_FILE=<path>   tools/list reads {serverVersion?, tools} from this JSON
//   FAKE_REALM_DIE_ON_TOOL=<name>  exit 1 without replying when tools/call names it
//   FAKE_REALM_MALFORMED_TOOL=<name> reply with non-JSON content (no structuredContent)
//   FAKE_REALM_PARKED_TOOL=<name>  reply with outcome:"parked"
//   FAKE_REALM_LOG=<path>          append one JSON line per spawn/request (argv, method, params)
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const env = process.env;
const argv = process.argv.slice(2);
const logPath = env.FAKE_REALM_LOG;
function log(entry) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  } catch {
    // best effort
  }
}
log({ kind: "spawn", argv });

const bootFail = env.FAKE_REALM_BOOT_FAIL;
if (bootFail === "SCHEMA_INVALID" || bootFail === "POLICY_DENIED") {
  process.stderr.write(
    `${bootFail}: ${bootFail === "SCHEMA_INVALID" ? "The input does not match its published schema." : "The active policy denies this operation."}\n`,
  );
  process.stderr.write(
    "realm: the daemon's startup output is in /root/.local/state/realm/daemon.log\n",
  );
  process.exit(1);
}

const DEFAULT_TOOLS = [
  {
    name: "exec",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        argv: { type: "array", minItems: 1, items: { type: "string" } },
        shell: { const: true },
        script: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "run_code",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { language: { type: "string" } },
    },
  },
  {
    name: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1 },
        maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
      },
    },
  },
  {
    name: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", minLength: 1 },
        content: { type: "string" },
        ifMatchSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
  },
  {
    name: "edit",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "find", "replace"],
      properties: {
        path: { type: "string" },
        find: { type: "string" },
        replace: { type: "string" },
      },
    },
  },
  {
    name: "list",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: { type: "string" }, depth: { type: "integer", minimum: 0 } },
    },
  },
  { name: "status", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "retry", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  {
    name: "git",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["op"],
      properties: {
        op: {
          type: "string",
          enum: [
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
          ],
        },
        name: { type: "string" },
        from: { type: "string" },
        message: { type: "string" },
        paths: { type: "array", items: { type: "string" } },
        path: { type: "string" },
        staged: { type: "boolean" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "mystery_tool",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];

let statusRefusalsLeft = Number(env.FAKE_REALM_STATUS_REFUSALS ?? "0");
let serverInfo = { name: "agent-realm", version: "0.18.51" };
let tools = DEFAULT_TOOLS;

function loadDrift() {
  const file = env.FAKE_REALM_DRIFT_FILE;
  if (!file) return;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed.serverVersion === "string")
      serverInfo = { name: "agent-realm", version: parsed.serverVersion };
    if (Array.isArray(parsed.tools)) tools = parsed.tools;
  } catch {
    // keep previous
  }
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}
function toolResult(id, payload, isError = false) {
  reply(id, {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  });
}
function refused(id, tool, code, reason, retryable = false) {
  toolResult(id, { outcome: "refused", tool, code, retryable, reason }, true);
}

function handleToolCall(id, name, args) {
  log({ kind: "tool_call", name, arguments: args });
  if (env.FAKE_REALM_DIE_ON_TOOL === name) {
    process.stderr.write("fake realm: transport died mid-call\n");
    process.exit(1);
  }
  if (env.FAKE_REALM_MALFORMED_TOOL === name) {
    reply(id, { content: [{ type: "text", text: "not json at all" }], isError: false });
    return;
  }
  if (env.FAKE_REALM_PARKED_TOOL === name) {
    toolResult(id, { outcome: "parked", tool: name, detail: "awaiting human" }, false);
    return;
  }
  if (name === "status") {
    if (statusRefusalsLeft > 0) {
      statusRefusalsLeft -= 1;
      refused(
        id,
        "status",
        "REALM_NOT_ACTIVE",
        "The realm is not active; the request can run once the session reaches active.",
        true,
      );
      return;
    }
    toolResult(id, {
      outcome: "done",
      tool: "status",
      value: {
        snapshot: { state: "active", reason: "container running" },
        display: { label: "realm active" },
      },
    });
    return;
  }
  if (name === "retry") {
    toolResult(id, { outcome: "done", tool: "retry", value: { state: "connecting" } });
    return;
  }
  if (name === "exec") {
    if (args && args.shell === true) {
      refused(id, "exec", "SHELL_NOT_ALLOWED", "The active policy does not allow shell-form exec.");
      return;
    }
    const argv = Array.isArray(args?.argv) ? args.argv : [];
    const command = argv.join(" ");
    toolResult(id, {
      outcome: "done",
      tool: "exec",
      value: {
        exitCode: 0,
        stdout: command === "pwd" ? "/workspace\n" : `ran: ${command}`,
        stderr: "",
        truncated: false,
      },
    });
    return;
  }
  if (name === "read") {
    if (typeof args?.path === "string" && (args.path === ".env" || args.path.startsWith(".env."))) {
      refused(id, "read", "CREDENTIAL_PATH_DENIED", "The credential denylist denies this path.");
      return;
    }
    if (typeof args?.path === "string" && args.path.includes("..")) {
      refused(id, "read", "PATH_ESCAPE", "Path escape refused.");
      return;
    }
    toolResult(id, {
      outcome: "done",
      tool: "read",
      value: { status: "found", content: [104, 105], sha256: "00", truncated: false },
    });
    return;
  }
  if (name === "write") {
    const content = typeof args?.content === "string" ? args.content : "";
    toolResult(id, {
      outcome: "done",
      tool: "write",
      value: { sha256: "0".repeat(64), bytes: content.length, warning: null },
    });
    return;
  }
  if (name === "list") {
    toolResult(id, {
      outcome: "done",
      tool: "list",
      value: { entries: [{ name: "seed.txt", kind: "file" }], truncated: false },
    });
    return;
  }
  if (name === "git") {
    if (args?.op === "commit" && args?.message === undefined) {
      refused(id, "git", "SCHEMA_INVALID", "git commit requires message", false);
      return;
    }
    toolResult(id, {
      outcome: "done",
      tool: "git",
      value: { op: args?.op ?? "status", exitCode: 0, output: "", truncated: false },
    });
    return;
  }
  if (name === "edit") {
    toolResult(id, {
      outcome: "done",
      tool: "edit",
      value: { sha256: "0".repeat(64), bytes: 0, warning: null },
    });
    return;
  }
  refused(id, name, "POLICY_DENIED", "fake: no handler");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    replyError(null, -32700, "Parse error");
    return;
  }
  log({ kind: "request", method: message.method, id: message.id, params: message.params });
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo,
    });
    return;
  }
  if (message.method === "tools/list") {
    loadDrift();
    reply(message.id, { tools });
    return;
  }
  if (message.method === "tools/call") {
    const params = message.params ?? {};
    handleToolCall(message.id, params.name, params.arguments ?? {});
    return;
  }
  replyError(message.id, -32601, "Method not found");
});
rl.on("close", () => {
  process.exit(0);
});
