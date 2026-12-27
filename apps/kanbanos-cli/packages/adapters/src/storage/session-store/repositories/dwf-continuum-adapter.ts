/**
 * Continuum adapter for KanbanOS Dynamic Workflow (dwf) — Graph Phase
 * Continuum upgrade, Wave 6. Mirrors dwf journal transitions
 * (`dwf-journal.ts`: `dwf_run` / `dwf_node` on SQLite) into the estate
 * continuum: one kernel node per dwf node (`<run_id>/<site_id>-<ordinal>`,
 * sanitised) plus one run node per run (`<run_id>/run`), driven with the
 * kernel driver discipline (SPEC §6, following the Wave 5 Realm adapter,
 * which is this file's structural template): send the event to the node's
 * XState actor -> if the machine's history did not grow it is a refusal
 * (returned, never mirrored) -> for LAND, resolve the evidence ref against
 * `continuum_receipts` BEFORE touching the actor -> insert one
 * `continuum_transitions` row (seq = history length) -> publish to
 * JetStream subject `continuum.machine.<node_id>` (stream
 * CONTINUUM_MACHINES) -> persist the `continuum_snapshots` row
 * (DELETE + INSERT).
 *
 * The KanbanOS -> kernel mapping is `kernel/adapters/kanbanos.md` (kernel
 * spec 1.0.0, phase machine 1.1.0). dwf is K2, the strangler's first
 * target:
 *   - run `pending` -> proposed (createRun); `pending`->`running`
 *     ACTIVATE; `running`->`completed` LAND behind seeded receipt
 *     `rcpt-kanbanos-<runId>-run` (detail cites the run's script_hash);
 *     `running`->`errored` (physical `failed`) HOLD with `; kind=failure`
 *     appended to the reason; `running`->`stopped` (physical `cancelled`)
 *     HOLD with `; kind=cancelled` — cancellation is a hold, never a
 *     silent terminal; closing it out is REPROPOSE + a cancellation
 *     receipt at the adapter level. Held exits: ->`running` RESUME (to
 *     the recorded origin); ->`pending` REPROPOSE.
 *   - node: first-seen `running` ACTIVATE; `running`->`completed` LAND
 *     behind seeded receipt `rcpt-kanbanos-<runId>-<siteId>-<ordinal>`
 *     (detail cites the node's input_hash — adapter spec: the input_hash
 *     is receipt detail and a receipts row must exist);
 *     `running`->`failed` HOLD kind=failure; `failed`->`running` RESUME;
 *     first-seen `completed` ACTIVATE then LAND; first-seen `failed`
 *     ACTIVATE then HOLD. Same-status rewrites (the driver's getNode +
 *     putNode backfill shape) are documented no-ops.
 *   - `ask` nodes: kind=ask + status `running` maps to kernel `active`
 *     (an ask node is `running` while it waits today — census fact). The
 *     adapter ADDS the gated status at the kernel level: the planner and
 *     `driveEvent` support GATE / GATE_APPROVE / GATE_REJECT shapes, but
 *     dwf's own vocabulary cannot mint them — the same honest label as
 *     Realm's gates in Wave 5.
 *   - The mapping table below also covers, as documented mapping entries
 *     only (no hooks wired into those surfaces this wave — strangler
 *     order is dwf first, per spec): K1 session states
 *     (unloaded->proposed; starting/ready->active; stopping/faulted->
 *     held), K7 target (active->active; paused/budget_limited->held;
 *     complete->landed), session_input (admitted->proposed;
 *     promoted->active).
 *
 * Strangler seam: everything is inert unless env
 * `KANBANOS_CONTINUUM_ADAPTER` is exactly "1" (see {@link isEnabled}).
 * Mirror failures NEVER throw into the journal store: they are appended
 * to the store-and-forward outbox (env `CONTINUUM_OUTBOX`, or a temp-dir
 * default) and warned on the console; `flushOutbox()` retries them.
 *
 * The adapter dual-writes NEW transitions only. Existing journal rows are
 * never backfilled or migrated by this module.
 */

import { execFileSync } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type {
  NodeKind,
  NodeRecord,
  NodeRecordStatus,
  RunRecord,
  RunStatus,
} from "@kanbanos/dynamic-workflow";

/** Kernel event vocabulary (SPEC §3). */
export type ContinuumEvent =
  | { type: "ACTIVATE"; at: string }
  | { type: "GATE"; at: string; question: string }
  | { type: "GATE_APPROVE"; at: string; note?: string }
  | { type: "GATE_REJECT"; at: string; reason: string }
  | { type: "LAND"; at: string; evidenceRef: string }
  | { type: "HOLD"; at: string; reason: string }
  | { type: "BLOCK"; at: string; reason: string }
  | { type: "RESUME"; at: string }
  | { type: "REPROPOSE"; at: string; note?: string };

export interface MirrorResult {
  nodeId: string;
  event: string;
  refused: boolean;
  /** Why a refusal happened (machine refusal, unresolved evidence, disabled). */
  why?: string;
  /** Ledger seq (= machine history length) when the transition mirrored. */
  seq?: number;
  toState?: string;
  /** True for a documented kernel-granularity no-op (same-status rewrite, create-as-proposed). */
  noop?: boolean;
}

interface HistoryRecord {
  from: string;
  to: string;
  event: string;
  at: string;
  note?: string;
  origin?: string;
}

interface ActorLike {
  send(event: ContinuumEvent): void;
  getSnapshot(): {
    value: unknown;
    context: {
      history: HistoryRecord[];
      gateQuestion?: string;
      holdReason?: string;
      holdOrigin?: string;
    };
  };
  getPersistedSnapshot(): unknown;
}

interface KernelModule {
  phaseStateMachine: unknown;
  KERNEL_VERSION: string;
  PHASE_MACHINE_VERSION: string;
  createActor: (
    machine: unknown,
    options: { input?: unknown; snapshot?: unknown },
  ) => ActorLike & { start(): ActorLike };
}

/** Every logical dwf run status (engine/types.ts RunStatus). */
export const RUN_STATUSES: readonly RunStatus[] = [
  "pending",
  "running",
  "completed",
  "errored",
  "stopped",
];

/** Every dwf node status (engine/types.ts NodeRecordStatus). */
export const NODE_STATUSES: readonly NodeRecordStatus[] = ["running", "completed", "failed"];

/**
 * Normalise a run status spelling to the logical vocabulary: the physical
 * SQLite column still carries the old five values, so `failed` decodes to
 * logical `errored` and `cancelled` to logical `stopped` (see
 * dwf-journal-codecs.ts). The planner accepts either spelling.
 */
export function normaliseRunStatus(status: string): RunStatus {
  if (status === "failed") return "errored";
  if (status === "cancelled") return "stopped";
  return status as RunStatus;
}

/** The adapter-spec state map for runs (kernel/adapters/kanbanos.md). */
export const RUN_STATE_MAP: Readonly<Record<RunStatus, string>> = Object.freeze({
  pending: "proposed",
  running: "active",
  completed: "landed",
  errored: "held",
  stopped: "held",
});

/** The adapter-spec state map for nodes. */
export const NODE_STATE_MAP: Readonly<Record<NodeRecordStatus, string>> = Object.freeze({
  running: "active",
  completed: "landed",
  failed: "held",
});

/** Kernel state for a logical dwf run status. */
export function kernelStateForRun(status: string): string {
  return RUN_STATE_MAP[normaliseRunStatus(status)];
}

/** Kernel state for a dwf node status. */
export function kernelStateForNode(status: NodeRecordStatus): string {
  return NODE_STATE_MAP[status];
}

// ---------------------------------------------------------------------------
// Documented mapping entries for the not-yet-wired surfaces (K1 / K7 /
// session_input). Table + state maps only this wave: no hooks are wired
// into the lifecycle controller or the target store (strangler order).
// ---------------------------------------------------------------------------

/** K1 session lifecycle states (bootstrap session-lifecycle/controller.ts). */
export type SessionState = "unloaded" | "starting" | "ready" | "stopping" | "faulted";

export const SESSION_STATE_MAP: Readonly<Record<SessionState, string>> = Object.freeze({
  unloaded: "proposed",
  starting: "active",
  ready: "active",
  stopping: "held",
  faulted: "held",
});

/** K7 session target statuses (session_target status CHECK). */
export type TargetStatus = "active" | "paused" | "budget_limited" | "complete";

export const TARGET_STATE_MAP: Readonly<Record<TargetStatus, string>> = Object.freeze({
  active: "active",
  paused: "held",
  // budget_limited becomes `gated` when a ruling is what it waits on
  // (adapter spec); the plain map entry is `held`.
  budget_limited: "held",
  complete: "landed",
});

/** session_input statuses (schema.baseline.sql). Only admitted/promoted map. */
export type SessionInputStatus = "admitted" | "promoted" | "cancelled" | "discarded" | "failed";

export const SESSION_INPUT_STATE_MAP: Readonly<Partial<Record<SessionInputStatus, string>>> =
  Object.freeze({
    admitted: "proposed",
    promoted: "active",
  });

/** One documented mapping-table entry (dwf + the unwired surfaces). */
export interface MappingEntry {
  surface: "dwf-run" | "dwf-node" | "k1-session" | "k7-target" | "session-input";
  from: string;
  to: string;
  /** Kernel state the `to` status maps onto. */
  kernelState: string;
  /** Kernel events the transition drives, or "noop" / "refused". */
  events: string;
  wired: boolean;
}

/** The full documented mapping table (kernel/adapters/kanbanos.md). */
export const MAPPING_TABLE: readonly MappingEntry[] = Object.freeze([
  { surface: "dwf-run", from: "(create)", to: "pending", kernelState: "proposed", events: "none (node created in proposed)", wired: true },
  { surface: "dwf-run", from: "pending", to: "running", kernelState: "active", events: "ACTIVATE", wired: true },
  { surface: "dwf-run", from: "running", to: "completed", kernelState: "landed", events: "LAND (receipt rcpt-kanbanos-<runId>-run, detail cites script_hash)", wired: true },
  { surface: "dwf-run", from: "running", to: "errored", kernelState: "held", events: "HOLD (reason appends '; kind=failure'; physical spelling 'failed')", wired: true },
  { surface: "dwf-run", from: "running", to: "stopped", kernelState: "held", events: "HOLD (reason appends '; kind=cancelled'; physical spelling 'cancelled')", wired: true },
  { surface: "dwf-run", from: "errored", to: "running", kernelState: "active", events: "RESUME", wired: true },
  { surface: "dwf-run", from: "stopped", to: "running", kernelState: "active", events: "RESUME", wired: true },
  { surface: "dwf-run", from: "errored", to: "pending", kernelState: "proposed", events: "REPROPOSE", wired: true },
  { surface: "dwf-run", from: "stopped", to: "pending", kernelState: "proposed", events: "REPROPOSE", wired: true },
  { surface: "dwf-node", from: "(first seen)", to: "running", kernelState: "active", events: "ACTIVATE", wired: true },
  { surface: "dwf-node", from: "running", to: "completed", kernelState: "landed", events: "LAND (receipt rcpt-kanbanos-<runId>-<siteId>-<ordinal>, detail cites input_hash)", wired: true },
  { surface: "dwf-node", from: "running", to: "failed", kernelState: "held", events: "HOLD (reason appends '; kind=failure')", wired: true },
  { surface: "dwf-node", from: "failed", to: "running", kernelState: "active", events: "RESUME", wired: true },
  { surface: "dwf-node", from: "(first seen)", to: "completed", kernelState: "landed", events: "ACTIVATE then LAND", wired: true },
  { surface: "dwf-node", from: "(first seen)", to: "failed", kernelState: "held", events: "ACTIVATE then HOLD (kind=failure)", wired: true },
  { surface: "k1-session", from: "(any)", to: "unloaded", kernelState: "proposed", events: "state map only — not wired this wave", wired: false },
  { surface: "k1-session", from: "(any)", to: "starting", kernelState: "active", events: "state map only — not wired this wave", wired: false },
  { surface: "k1-session", from: "(any)", to: "ready", kernelState: "active", events: "state map only — not wired this wave", wired: false },
  { surface: "k1-session", from: "(any)", to: "stopping", kernelState: "held", events: "state map only — not wired this wave", wired: false },
  { surface: "k1-session", from: "(any)", to: "faulted", kernelState: "held", events: "state map only — not wired this wave", wired: false },
  { surface: "k7-target", from: "(any)", to: "active", kernelState: "active", events: "state map only — not wired this wave", wired: false },
  { surface: "k7-target", from: "(any)", to: "paused", kernelState: "held", events: "state map only — not wired this wave", wired: false },
  { surface: "k7-target", from: "(any)", to: "budget_limited", kernelState: "held", events: "state map only — not wired this wave (gated when a ruling is what it waits on)", wired: false },
  { surface: "k7-target", from: "(any)", to: "complete", kernelState: "landed", events: "state map only — not wired this wave", wired: false },
  { surface: "session-input", from: "(any)", to: "admitted", kernelState: "proposed", events: "state map only — not wired this wave", wired: false },
  { surface: "session-input", from: "(any)", to: "promoted", kernelState: "active", events: "state map only — not wired this wave", wired: false },
]);

/** Sanitise one node-identity segment: no dots or whitespace. */
export function sanitiseSegment(segment: string): string {
  // Node ids carry no dots, whitespace or "/": every other character is written as "~" and its hex, so distinct
  // segments stay distinct and none can move the graph/node boundary or reach the ledger unescaped.
  return segment.replace(/[^A-Za-z0-9_#-]/gu, (c) => `~${Buffer.from(c, "utf8").toString("hex")}`);
}

const NODE_ID = /^[A-Za-z0-9_#~-]+\/[A-Za-z0-9_#~-]+$/;

/** Full kernel node id for a dwf node: `<run_id>/<site_id>-<ordinal>`. */
export function deriveNodeId(runId: string, siteId: string, ordinal: number): string {
  return `${sanitiseSegment(runId)}/${sanitiseSegment(siteId)}-${ordinal}`;
}

/** Full kernel node id for a dwf run itself: `<run_id>/run`. */
export function deriveRunNodeId(runId: string): string {
  return `${sanitiseSegment(runId)}/run`;
}

/** Receipt id seeded for a run's completion LAND. */
export function runReceiptId(runId: string): string {
  return `rcpt-kanbanos-${sanitiseSegment(runId)}-run`;
}

/** Receipt id seeded for a node's completion LAND. */
export function nodeReceiptId(runId: string, siteId: string, ordinal: number): string {
  return `rcpt-kanbanos-${sanitiseSegment(runId)}-${sanitiseSegment(siteId)}-${ordinal}`;
}

const now = (): string => new Date().toISOString();
// Backslashes first, then quotes; a NUL (which no argv may carry) is written as its escape.
const esc = (value: string): string => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replaceAll("\0", "\\0");

/** Whether the adapter is switched on by env (strangler seam): exactly "1". */
export function isEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.KANBANOS_CONTINUUM_ADAPTER === "1";
}

// ---------------------------------------------------------------------------
// Pure mapping (adapter-spec event rules). No I/O: unit-tested directly.
// ---------------------------------------------------------------------------

export type MappingPlan =
  | { kind: "events"; events: ContinuumEvent[] }
  | { kind: "noop"; why: string }
  | { kind: "refused"; event: string; why: string };

const HELD_RUN: ReadonlySet<RunStatus> = new Set(["errored", "stopped"]);

/**
 * Decide the kernel events for one dwf run transition. `from` is null for
 * the createRun write (the run node's first sighting). LAND is planned
 * with an empty evidenceRef placeholder: the mirror seeds the receipt and
 * fills the ref in at mirror time (the pure planner never invents a ref).
 */
export function planRunEvents(
  input: { from: string | null; to: string; reason?: string },
  at: string = now(),
): MappingPlan {
  const to = normaliseRunStatus(input.to);
  const reason = input.reason ?? `dwf run ${input.from ?? "(create)"}->${to}`;

  // First sighting (createRun).
  if (input.from === null) {
    switch (to) {
      case "pending":
        return {
          kind: "noop",
          why: "run created as pending: the kernel node is created in proposed; no transition is driven",
        };
      case "running":
        return { kind: "events", events: [{ type: "ACTIVATE", at }] };
      case "completed":
        return {
          kind: "events",
          events: [
            { type: "ACTIVATE", at },
            { type: "LAND", at, evidenceRef: "" },
          ],
        };
      case "errored":
        return {
          kind: "events",
          events: [
            { type: "ACTIVATE", at },
            { type: "HOLD", at, reason: `${reason}; kind=failure` },
          ],
        };
      case "stopped":
        return {
          kind: "events",
          events: [
            { type: "ACTIVATE", at },
            { type: "HOLD", at, reason: `${reason}; kind=cancelled` },
          ],
        };
    }
  }

  const from = normaliseRunStatus(input.from as string);
  if (from === to) {
    return {
      kind: "noop",
      why: `run status rewrite ${from} -> ${to}: documented no-op at kernel granularity; the local journal row keeps the write`,
    };
  }
  if (from === "pending" && to === "running") {
    return { kind: "events", events: [{ type: "ACTIVATE", at }] };
  }
  if (from === "pending") {
    // A run settled straight out of pending still passed through active at
    // kernel granularity: activate, then apply the terminal mapping.
    const inner = planRunEvents({ from: "running", to, reason: input.reason }, at);
    if (inner.kind === "events") {
      return { kind: "events", events: [{ type: "ACTIVATE", at }, ...inner.events] };
    }
    return inner;
  }
  if (from === "running" && to === "completed") {
    return { kind: "events", events: [{ type: "LAND", at, evidenceRef: "" }] };
  }
  if (from === "running" && to === "errored") {
    return { kind: "events", events: [{ type: "HOLD", at, reason: `${reason}; kind=failure` }] };
  }
  if (from === "running" && to === "stopped") {
    return { kind: "events", events: [{ type: "HOLD", at, reason: `${reason}; kind=cancelled` }] };
  }
  // Held exits: RESUME returns to the recorded origin; REPROPOSE is the
  // only backward edge.
  if (HELD_RUN.has(from) && to === "running") {
    return { kind: "events", events: [{ type: "RESUME", at }] };
  }
  if (HELD_RUN.has(from) && to === "pending") {
    return { kind: "events", events: [{ type: "REPROPOSE", at, note: `dwf run ${from}->${to}` }] };
  }
  return {
    kind: "refused",
    event: "UNKNOWN",
    why: `no kernel mapping for dwf run ${from} (${RUN_STATE_MAP[from]}) -> ${to} (${RUN_STATE_MAP[to]}) in kernel/adapters/kanbanos.md`,
  };
}

/**
 * Decide the kernel events for one dwf node transition. `from` is null
 * when the node row is first seen (putNode is an upsert; the journal hook
 * reads the previous row first). An `ask` node in `running` is kernel
 * `active` — it is `running` while it waits today; the gated status exists
 * only at the kernel level (see the module header).
 */
export function planNodeEvents(
  input: { from: NodeRecordStatus | null; to: NodeRecordStatus; kind?: NodeKind; reason?: string },
  at: string = now(),
): MappingPlan {
  const { from, to } = input;
  const reason = input.reason ?? `dwf node ${from ?? "(first seen)"}->${to}`;

  if (from === null) {
    switch (to) {
      case "running":
        return { kind: "events", events: [{ type: "ACTIVATE", at }] };
      case "completed":
        return {
          kind: "events",
          events: [
            { type: "ACTIVATE", at },
            { type: "LAND", at, evidenceRef: "" },
          ],
        };
      case "failed":
        return {
          kind: "events",
          events: [
            { type: "ACTIVATE", at },
            { type: "HOLD", at, reason: `${reason}; kind=failure` },
          ],
        };
    }
  }
  if (from === to) {
    return {
      kind: "noop",
      why: `node status rewrite ${from} -> ${to}: documented no-op at kernel granularity (putNode upserts rewrite the row, e.g. driver backfills); the local journal row keeps the write`,
    };
  }
  if (from === "running" && to === "completed") {
    return { kind: "events", events: [{ type: "LAND", at, evidenceRef: "" }] };
  }
  if (from === "running" && to === "failed") {
    return { kind: "events", events: [{ type: "HOLD", at, reason: `${reason}; kind=failure` }] };
  }
  if (from === "failed" && to === "running") {
    return { kind: "events", events: [{ type: "RESUME", at }] };
  }
  return {
    kind: "refused",
    event: "UNKNOWN",
    why: `no kernel mapping for dwf node ${from} (${NODE_STATE_MAP[from]}) -> ${to} (${NODE_STATE_MAP[to]}) in kernel/adapters/kanbanos.md`,
  };
}

// ---------------------------------------------------------------------------
// Plane plumbing (Databend via bendsql, JetStream via the sibling publisher).
// ---------------------------------------------------------------------------

interface AdapterConfig {
  outboxPath: string;
  bendsql: string;
  passFile: string;
  python: string;
  natsUrl: string;
  publishScript: string;
  schemaFile: string;
}

let config: AdapterConfig | undefined;
let kernel: KernelModule | undefined;
let kernelLoadError: string | undefined;
let schemaApplied = false;
const registeredGraphs = new Set<string>();

/**
 * Resolve a sibling artefact (publisher script, vendored schema). Under
 * ts source the file sits beside this module; under the compiled `dist/`
 * tree tsc does not copy .py/.sql files, so fall back to the source-tree
 * location (`dist/storage/session-store/repositories` ->
 * `<pkg>/src/storage/session-store/repositories`).
 */
function siblingFile(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const direct = join(here, name);
  if (existsSync(direct)) return direct;
  const fromSource = join(
    here,
    "..",
    "..",
    "..",
    "..",
    "src",
    "storage",
    "session-store",
    "repositories",
    name,
  );
  return existsSync(fromSource) ? fromSource : direct;
}

function defaultConfig(): AdapterConfig {
  const env = process.env;
  const home = homedir();
  return {
    // Under the user's own directory: a fixed name in the shared temp directory could be pre-planted by another user.
    outboxPath: env.CONTINUUM_OUTBOX ?? join(home, ".continuum", "kanbanos-continuum-outbox.jsonl"),
    bendsql: env.CONTINUUM_BENDSQL ?? "bendsql",
    passFile: env.CONTINUUM_PASS_FILE ?? join(home, ".continuum/databend-omega.pass"),
    python: env.CONTINUUM_PYTHON ?? "python3",
    natsUrl: env.CONTINUUM_NATS_URL ?? "nats://127.0.0.1:4422",
    publishScript: siblingFile("dwf-continuum-publish.py"),
    schemaFile: siblingFile("dwf-continuum-schema.sql"),
  };
}

/**
 * Initialise the adapter (idempotent). Safe to call when disabled: it then
 * stays a no-op. Applies the vendored ledger schema idempotently on first
 * successful init.
 */
export function initContinuumAdapter(): boolean {
  if (!isEnabled()) return false;
  config = defaultConfig();
  guarded("ensureSchema", {}, () => ensureSchema(config as AdapterConfig));
  return true;
}

/** Whether init has run with the adapter enabled. */
export function continuumReady(): boolean {
  return config !== undefined && isEnabled();
}

function loadKernel(): KernelModule {
  if (kernel) return kernel;
  if (kernelLoadError) throw new Error(kernelLoadError);
  // Loaded only when the mirror is on: xstate is an optional dependency and the adapter is off by default.
  try {
    const req = createRequire(import.meta.url);
    const machine = req(siblingFile("continuum/phase-state.machine.mjs")) as {
      phaseStateMachine: unknown;
      PHASE_MACHINE_VERSION: string;
    };
    const xstate = req("xstate") as {
      createActor: KernelModule["createActor"];
    };
    kernel = { ...machine, KERNEL_VERSION: "1.0.0", createActor: xstate.createActor };
    return kernel;
  } catch (error) {
    kernelLoadError = `continuum kernel load failed: ${error instanceof Error ? error.message : String(error)}`;
    throw new Error(kernelLoadError);
  }
}

// The password goes in the environment (an argv is readable by every local user), and in its own variable so no
// character of it has to survive URL parsing. A DSN inherited from the caller would override the flags.
// The journal calls the mirror synchronously: a stalled plane must not hang its writes; the step goes to the outbox.
const PLANE_TIMEOUT_MS = 10_000;
const CONNECTION = ["--host", "127.0.0.1", "--port", "18000", "--user", "omega_prime", "--database", "default", "--tls", "false"];

const password = (cfg: AdapterConfig): string => readFileSync(cfg.passFile, "utf8").trim();

function sql(cfg: AdapterConfig, query: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, BENDSQL_PASSWORD: password(cfg) };
  delete env.BENDSQL_DSN;
  return execFileSync(cfg.bendsql, [...CONNECTION, `--query=SET ROLE omega_plane; USE kanbanos_bridge; ${query}`], {
    encoding: "utf8",
    timeout: PLANE_TIMEOUT_MS,
    env,
  });
}

/** Rows as tab-separated columns. Free text is selected as base64, so no value can hold a tab or newline. */
function sqlRows(cfg: AdapterConfig, query: string): string[][] {
  const out = sql(cfg, query).replace(/\n$/, "");
  return out ? out.split("\n").map((line) => line.split("\t")) : [];
}

const unbase64 = (value: string | undefined): string => Buffer.from(value ?? "", "base64").toString("utf8");

const PUBLISH_ENV = ["PATH", "HOME", "PYTHONPATH", "CONTINUUM_NATS_TOKEN_FILE"];

function publish(cfg: AdapterConfig, subject: string, payload: unknown, msgId: string): string {
  const dir = mkdtempSync(join(tmpdir(), "continuum-kanbanos-pub-"));
  try {
    const file = join(dir, "payload.json");
    writeFileSync(file, JSON.stringify(payload));
    const inherited = PUBLISH_ENV.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key] as string]]));
    const env: Record<string, string> = { ...Object.fromEntries(inherited), CONTINUUM_NATS_URL: cfg.natsUrl };
    return execFileSync(cfg.python, [cfg.publishScript, subject, file, msgId], { encoding: "utf8", env, timeout: PLANE_TIMEOUT_MS }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Outbox entries are signed with a key derived from the plane password: only a process that may write the ledger can
// queue a replay for it.
function outboxMac(cfg: AdapterConfig, body: string): Buffer {
  return createHmac("sha256", createHmac("sha256", password(cfg)).update("kanbanos-continuum-outbox").digest()).update(body).digest();
}

function toOutbox(cfg: AdapterConfig, op: string, args: unknown, error: unknown): void {
  const entry = { at: now(), op, args, error: error instanceof Error ? error.message : String(error) };
  const line = JSON.stringify(entry);
  try {
    const signed = JSON.stringify({ ...entry, mac: outboxMac(cfg, line).toString("hex") });
    mkdirSync(dirname(cfg.outboxPath), { recursive: true, mode: 0o700 });
    appendFileSync(cfg.outboxPath, `${signed}\n`);
  } catch {
    // The outbox itself is best-effort; the warning below still fires.
  }
  console.warn(`[dwf-continuum-adapter] ${op} failed, queued to outbox: ${line}`);
}

/** Whether the outbox still holds a step for this node. */
function hasQueued(cfg: AdapterConfig, nodeId: string): boolean {
  return existsSync(cfg.outboxPath) && readFileSync(cfg.outboxPath, "utf8").includes(`"nodeId":${JSON.stringify(nodeId)}`);
}

/** A read-only plane query: a failure is warned, never queued, as there would be nothing to replay. */
function readPlane<T>(op: string, fallback: T, run: () => T): T {
  try {
    return run();
  } catch (error) {
    console.warn(`[dwf-continuum-adapter] ${op} failed: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/** Run one mirror op; on failure queue it in the outbox instead of throwing. */
function guarded<T>(op: string, args: unknown, run: () => T): T | undefined {
  const cfg = config ?? defaultConfig();
  try {
    return run();
  } catch (error) {
    toOutbox(cfg, op, args, error);
    return undefined;
  }
}

/** Apply the vendored ledger schema (idempotent; CREATE TABLE IF NOT EXISTS). */
export function ensureSchema(cfg: AdapterConfig = config ?? defaultConfig()): void {
  if (schemaApplied) return;
  const raw = readFileSync(cfg.schemaFile, "utf8");
  const stmts = raw
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("CREATE TABLE"));
  for (const stmt of stmts) sql(cfg, stmt);
  schemaApplied = true;
}

function ensureGraph(cfg: AdapterConfig, graphId: string, title?: string, owner?: string): void {
  if (registeredGraphs.has(graphId)) return;
  const k = loadKernel();
  const existing = sqlRows(cfg, `SELECT graph_id FROM continuum_graphs WHERE graph_id = '${esc(graphId)}'`);
  if (!existing.length) {
    sql(
      cfg,
      `INSERT INTO continuum_graphs (graph_id, title, owner, kernel_version, machine_version, created_at) VALUES ('${esc(graphId)}', '${esc(title ?? `kanbanos dwf ${graphId}`)}', '${esc(owner ?? "kanbanos")}', '${esc(k.KERNEL_VERSION)}', '${esc(k.PHASE_MACHINE_VERSION)}', '${now()}')`,
    );
  }
  registeredGraphs.add(graphId);
}

interface LedgerRow {
  seq: number;
  to: string;
  event: string;
  at: string;
  note: string;
  evidenceRef: string;
}

/**
 * The node's actor, rebuilt from the append-only ledger (the truth; the snapshot is only a read cache), with the last
 * recorded transition so a retried step can be recognised.
 */
function restoreActor(cfg: AdapterConfig, nodeId: string, title?: string, owner?: string): { actor: ActorLike; last: LedgerRow | undefined } {
  const k = loadKernel();
  const actor = k
    .createActor(k.phaseStateMachine, { input: { nodeId, title: title ?? nodeId, owner: owner ?? "kanbanos" } })
    .start();
  const rows: LedgerRow[] = sqlRows(
    cfg,
    `SELECT seq, to_state, event, at, to_base64(coalesce(note, '')), to_base64(coalesce(evidence_ref, '')) FROM continuum_transitions WHERE node_id = '${esc(nodeId)}' ORDER BY seq`,
  ).map(([seq, to = "", event = "", at = "", note, ref]) => ({ seq: Number(seq), to, event, at, note: unbase64(note), evidenceRef: unbase64(ref) }));
  for (const row of rows) {
    // Each event's note column holds its reason, question or note, so one shape replays every kind.
    const { event: type, at, note, evidenceRef } = row;
    actor.send({ type, at, reason: note, question: note, note: note || undefined, evidenceRef } as unknown as ContinuumEvent);
    const { context, value } = actor.getSnapshot();
    if (context.history.length !== row.seq || String(value) !== row.to) {
      throw new Error(`ledger of ${nodeId} does not replay at seq ${row.seq}`);
    }
  }
  return { actor, last: rows.at(-1) };
}

function persistSnapshot(cfg: AdapterConfig, actor: ActorLike, nodeId: string): void {
  const k = loadKernel();
  const snap = actor.getSnapshot();
  const ctx = snap.context;
  // One statement, so a failure can never leave the node without its snapshot.
  sql(
    cfg,
    `REPLACE INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) ON (node_id) VALUES ('${esc(nodeId)}', '${esc(nodeId.split("/")[0] as string)}', '${esc(String(snap.value))}', '${esc(ctx.gateQuestion ?? "")}', '${esc(ctx.holdReason ?? "")}', '${esc(ctx.holdOrigin ?? "")}', '${esc(JSON.stringify(actor.getPersistedSnapshot()))}', '${esc(`${k.KERNEL_VERSION}/${k.PHASE_MACHINE_VERSION}`)}', '${now()}')`,
  );
}

/** Guard §4.1: a LAND ref resolves only against a real continuum_receipts row. */
function resolveEvidence(cfg: AdapterConfig, ref: string | undefined): boolean {
  const id = /^ledger:\/\/receipts\/(.+)$/.exec(ref ?? "")?.[1];
  return !!id && sqlRows(cfg, `SELECT receipt_id FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`).length > 0;
}

function writeReceipt(cfg: AdapterConfig, id: string, tool: string, outcome: string, detail: string, correlationId: string): void {
  sql(cfg, `DELETE FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`);
  sql(
    cfg,
    `INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES ('${esc(id)}', '${now()}', '${esc(correlationId)}', 'kanbanos-continuum-adapter', '${esc(tool)}', '${esc(outcome)}', '${esc(detail)}')`,
  );
}

/** Seed (replace) one evidence receipt row; false when it was queued instead. Exported for scenario/proof drivers. */
export function seedReceipt(id: string, tool: string, outcome: string, detail: string, correlationId = ""): boolean {
  if (!continuumReady()) return false;
  const cfg = config as AdapterConfig;
  const write = () => (writeReceipt(cfg, id, tool, outcome, detail, correlationId), true);
  return guarded("seedReceipt", { id, tool, outcome, detail, correlationId }, write) ?? false;
}

/** Register a node at proposed (createRun), so state and board views see it before its first transition. */
function createNode(cfg: AdapterConfig, nodeId: string, title?: string, owner?: string): void {
  ensureGraph(cfg, nodeId.split("/")[0] as string, title, owner);
  if (sqlRows(cfg, `SELECT node_id FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`).length) return;
  persistSnapshot(cfg, restoreActor(cfg, nodeId, title, owner).actor, nodeId);
}

/** One driver step. Throws on infrastructure failure; a machine refusal or unresolved evidence is a result. */
function driveNode(cfg: AdapterConfig, nodeId: string, event: ContinuumEvent, title?: string, owner?: string): MirrorResult {
  const base: MirrorResult = { nodeId, event: event.type, refused: true };
  ensureGraph(cfg, nodeId.split("/")[0] as string, title, owner);
  // LAND evidence resolves BEFORE the actor is touched (guard §4.1).
  if (event.type === "LAND" && !resolveEvidence(cfg, event.evidenceRef)) {
    return { ...base, why: `evidence ref does not resolve: ${event.evidenceRef || "(empty)"}` };
  }
  const { actor, last } = restoreActor(cfg, nodeId, title, owner);
  // A retried step already in the ledger only has its publish and snapshot left to finish.
  if (!(last && last.event === event.type && last.at === event.at)) {
    const before = actor.getSnapshot().context.history.length;
    actor.send(event);
    const history = actor.getSnapshot().context.history;
    if (history.length === before) {
      return { ...base, why: `machine refused ${event.type} in state ${String(actor.getSnapshot().value)}` };
    }
    const added = history[history.length - 1] as HistoryRecord;
    const origin = added.origin ?? "";
    const evidenceRef = added.event === "LAND" && event.type === "LAND" ? event.evidenceRef : "";
    const node = esc(nodeId);
    sql(cfg, `DELETE FROM continuum_transitions WHERE node_id = '${node}' AND seq = ${history.length}`);
    sql(
      cfg,
      `INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES ('${node}', '${esc(nodeId.split("/")[0] as string)}', ${history.length}, '${esc(added.from)}', '${esc(added.to)}', '${esc(added.event)}', ${origin ? `'${esc(origin)}'` : "NULL"}, ${evidenceRef ? `'${esc(evidenceRef)}'` : "NULL"}, '${esc(added.at)}', '${esc(added.note ?? "")}')`,
    );
  }
  const history = actor.getSnapshot().context.history;
  const rec = history[history.length - 1] as HistoryRecord;
  publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: history.length, ...rec }, `${nodeId}:${history.length}`);
  persistSnapshot(cfg, actor, nodeId);
  return { nodeId, event: event.type, refused: false, seq: history.length, toState: rec.to };
}

/**
 * The driver discipline for one node (SPEC §6). Never throws: a machine
 * refusal or an unresolved LAND ref returns `{ refused: true, why }` and
 * mirrors nothing; an infrastructure failure is queued to the outbox and
 * reported as a refusal with the error as its reason.
 */
export function mirrorEvent(nodeId: string, event: ContinuumEvent, title?: string, owner?: string): MirrorResult {
  const base: MirrorResult = { nodeId, event: event.type, refused: true };
  if (!continuumReady()) return { ...base, why: "kanbanos continuum adapter disabled or not initialised" };
  if (!NODE_ID.test(nodeId)) return { ...base, why: `invalid node id: ${nodeId}` };
  const cfg = config as AdapterConfig;
  const args = { nodeId, event, title, owner };
  // Behind an earlier queued step the machine would refuse this one and it would be lost: it queues after.
  if (hasQueued(cfg, nodeId)) {
    toOutbox(cfg, "mirrorEvent", args, new Error("earlier steps of this node are queued"));
    return { ...base, why: "queued to outbox behind earlier steps of this node" };
  }
  const result = guarded("mirrorEvent", args, () => driveNode(cfg, nodeId, event, title, owner));
  return result ?? { ...base, why: "mirror failed; queued to outbox" };
}

// ---------------------------------------------------------------------------
// Journal mirror seams (called by the dwf-journal.ts hooks). Each returns
// one result per kernel event driven, a single no-op result for documented
// kernel-granularity no-ops, or a single refusal result. None ever throws.
// ---------------------------------------------------------------------------

function readyOrRefusal(nodeId: string, event: string): MirrorResult[] | undefined {
  if (!isEnabled()) {
    return [{ nodeId, event, refused: true, why: "kanbanos continuum adapter disabled" }];
  }
  if (!continuumReady()) initContinuumAdapter();
  if (!continuumReady()) {
    return [{ nodeId, event, refused: true, why: "kanbanos continuum adapter not initialised" }];
  }
  return undefined;
}

function drivePlan(
  nodeId: string,
  plan: MappingPlan,
  land: { receiptId: string; tool: string; outcome: string; detail: string; correlationId: string } | undefined,
  title?: string,
  owner?: string,
): MirrorResult[] {
  if (plan.kind === "refused") {
    return [{ nodeId, event: plan.event, refused: true, why: plan.why }];
  }
  if (plan.kind === "noop") {
    return [{ nodeId, event: "NOOP", refused: false, noop: true, why: plan.why }];
  }
  const results: MirrorResult[] = [];
  for (const kernelEvent of plan.events) {
    if (kernelEvent.type === "LAND" && land) {
      // Guard §4.1: seed the receipt citing the local evidence BEFORE the
      // LAND, then land behind it. A queued receipt queues the LAND after it.
      const landing = { ...kernelEvent, evidenceRef: `ledger://receipts/${land.receiptId}` };
      if (!seedReceipt(land.receiptId, land.tool, land.outcome, land.detail, land.correlationId)) {
        toOutbox(config as AdapterConfig, "mirrorEvent", { nodeId, event: landing, title, owner }, new Error("receipt not written yet"));
        results.push({ nodeId, event: "LAND", refused: true, why: "receipt and landing queued to outbox" });
        continue;
      }
      results.push(mirrorEvent(nodeId, landing, title, owner));
    } else {
      results.push(mirrorEvent(nodeId, kernelEvent, title, owner));
    }
  }
  return results;
}

/** Mirror a createRun write: the run node is created in proposed. */
export function mirrorRunCreate(record: RunRecord): MirrorResult[] {
  const nodeId = deriveRunNodeId(record.runId);
  const gate = readyOrRefusal(nodeId, "MIRROR");
  if (gate) return gate;
  try {
    const plan = planRunEvents({ from: null, to: record.status });
    const title = `kanbanos dwf run ${record.runId}`;
    if (plan.kind === "noop" && record.status === "pending") {
      const cfg = config as AdapterConfig;
      guarded("createNode", { nodeId, title, owner: "kanbanos" }, () => createNode(cfg, nodeId, title, "kanbanos"));
    }
    return drivePlan(nodeId, plan, runEvidence(record.runId, record.scriptHash), title, "kanbanos");
  } catch (error) {
    console.warn(
      `[dwf-continuum-adapter] mirrorRunCreate failed for ${nodeId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [{ nodeId, event: "MIRROR", refused: true, why: "mirror failed; see console warning" }];
  }
}

/** Landing evidence for a run: its script hash. Without one there is nothing to cite, so the LAND is refused. */
function runEvidence(runId: string, scriptHash: string | undefined) {
  if (!scriptHash) return undefined;
  return {
    receiptId: runReceiptId(runId),
    tool: "kanbanos-dwf-journal",
    outcome: "completed",
    detail: `kanbanos dwf run completion runId ${runId} script_hash ${scriptHash}`,
    correlationId: runId,
  };
}

/**
 * Mirror an updateRunStatus write. `from` is the run's status read BEFORE
 * the write (undefined when the run did not exist — the store throws in
 * that case before the hook runs, so this is defensive only).
 */
export function mirrorRunStatus(
  runId: string,
  from: RunStatus | string | undefined,
  to: RunStatus | string,
  detail?: { scriptHash?: string; reason?: string },
): MirrorResult[] {
  const nodeId = deriveRunNodeId(runId);
  const gate = readyOrRefusal(nodeId, "MIRROR");
  if (gate) return gate;
  try {
    const plan = planRunEvents({
      from: from === undefined ? null : from,
      to,
      ...(detail?.reason === undefined ? {} : { reason: detail.reason }),
    });
    return drivePlan(nodeId, plan, runEvidence(runId, detail?.scriptHash), `kanbanos dwf run ${runId}`, "kanbanos");
  } catch (error) {
    console.warn(
      `[dwf-continuum-adapter] mirrorRunStatus failed for ${nodeId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [{ nodeId, event: "MIRROR", refused: true, why: "mirror failed; see console warning" }];
  }
}

/**
 * Mirror a putNode write. `previous` is the node row read BEFORE the
 * upsert (undefined on first sighting).
 */
export function mirrorNodeTransition(record: NodeRecord, previous?: NodeRecord): MirrorResult[] {
  const nodeId = deriveNodeId(record.runId, record.siteId, record.ordinal);
  const gate = readyOrRefusal(nodeId, "MIRROR");
  if (gate) return gate;
  try {
    const plan = planNodeEvents({
      from: previous?.status ?? null,
      to: record.status,
      kind: record.kind,
      ...(record.error?.message === undefined
        ? {}
        : { reason: `dwf node failed: ${record.error.message}` }),
    });
    // The evidence a landing cites: the node's input hash, and its recorded result when it has one.
    const result =
      record.result === undefined ? "" : ` result_sha256 ${createHash("sha256").update(JSON.stringify(record.result)).digest("hex")}`;
    return drivePlan(
      nodeId,
      plan,
      record.inputHash
        ? {
            receiptId: nodeReceiptId(record.runId, record.siteId, record.ordinal),
            tool: "kanbanos-dwf-journal",
            outcome: "completed",
            detail: `kanbanos dwf node completion runId ${record.runId} siteId ${record.siteId} ordinal ${record.ordinal} kind ${record.kind} input_hash ${record.inputHash}${result}`,
            correlationId: record.runId,
          }
        : undefined,
      `kanbanos dwf run ${record.runId}`,
      "kanbanos",
    );
  } catch (error) {
    console.warn(
      `[dwf-continuum-adapter] mirrorNodeTransition failed for ${nodeId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [{ nodeId, event: "MIRROR", refused: true, why: "mirror failed; see console warning" }];
  }
}

/**
 * Drive one raw kernel event on a node (scenario/proof use: fabricated-ref
 * LAND attempts, gate shapes dwf's vocabulary cannot mint, post-land
 * attempts). `nodeId` is the full `<graph>/<node>` id. Returns the driver
 * result/refusal.
 */
export function driveEvent(nodeId: string, title: string, owner: string, event: ContinuumEvent): MirrorResult {
  return mirrorEvent(nodeId, event, title, owner);
}

/** Current snapshot summary for one node, or `{ exists: false }`. */
export function nodeState(nodeId: string): Record<string, unknown> {
  if (!continuumReady()) return { exists: false, node_id: nodeId, why: "adapter disabled or not initialised" };
  const cfg = config as AdapterConfig;
  return readPlane<Record<string, unknown>>("nodeState", { exists: false, node_id: nodeId, why: "nodeState failed" }, () => {
    const rows = sqlRows(
      cfg,
      `SELECT state, to_base64(coalesce(gate_question, '')), to_base64(coalesce(hold_reason, '')), coalesce(hold_origin, ''), coalesce(kernel_version, ''), coalesce(saved_at, '') FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`,
    );
    if (!rows.length) return { exists: false, node_id: nodeId };
    const [state, question, reason, hold_origin, kernel_version, saved_at] = rows[0] as string[];
    const [gate_question, hold_reason] = [unbase64(question), unbase64(reason)];
    const count = Number(sqlRows(cfg, `SELECT count() FROM continuum_transitions WHERE node_id = '${esc(nodeId)}'`)[0]?.[0] ?? 0);
    return { exists: true, node_id: nodeId, state, gate_question, hold_reason, hold_origin, kernel_version, saved_at, transitions: count };
  });
}

/** Held + gated nodes under a node-id prefix (the board view). */
export function board(prefix: string): Array<Record<string, string>> {
  if (!continuumReady()) return [];
  const cfg = config as AdapterConfig;
  return readPlane<Array<Record<string, string>>>("board", [], () => {
    const rows = sqlRows(
      cfg,
      `SELECT node_id, state, to_base64(coalesce(gate_question, '')), to_base64(coalesce(hold_reason, '')), coalesce(hold_origin, '') FROM continuum_snapshots WHERE node_id LIKE '${esc(prefix)}%' AND state IN ('held', 'gated') ORDER BY node_id`,
    );
    return rows.map(([node_id, state, gate_question, hold_reason, hold_origin]) => ({
      node_id: node_id as string,
      state: state as string,
      gate_question: unbase64(gate_question),
      hold_reason: unbase64(hold_reason),
      hold_origin: hold_origin as string,
    }));
  });
}

/**
 * Retry every queued outbox entry (driven without re-queueing, so one that fails again stays exactly once). Entries
 * this adapter did not sign are never replayed; they are set aside in `<outbox>.rejected`.
 */
export function flushOutbox(): { flushed: number; remaining: number; rejected: number } {
  if (!config) return { flushed: 0, remaining: 0, rejected: 0 };
  const cfg = config;
  let lines: string[] = [];
  try {
    lines = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((line) => line.trim());
  } catch {
    return { flushed: 0, remaining: 0, rejected: 0 };
  }
  try {
    password(cfg);
  } catch {
    return { flushed: 0, remaining: lines.length, rejected: 0 };
  }
  const remaining: string[] = [];
  const rejected: string[] = [];
  // A node or receipt whose entry has to stay holds back its later entries, so they apply in order.
  const blocked = new Set<string>();
  let flushed = 0;
  for (const line of lines) {
    let entry: OutboxEntry;
    try {
      const { mac, ...body } = JSON.parse(line) as OutboxEntry & { mac?: string };
      const expected = outboxMac(cfg, JSON.stringify(body));
      const given = Buffer.from(mac ?? "", "hex");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("bad signature");
      entry = body;
    } catch {
      rejected.push(line);
      continue;
    }
    const { nodeId, id, event } = entry.args;
    const keys = [nodeId, id, event?.type === "LAND" ? event.evidenceRef.replace("ledger://receipts/", "") : ""].filter(Boolean) as string[];
    if (keys.some((key) => blocked.has(key))) {
      remaining.push(line);
      continue;
    }
    try {
      replay(cfg, entry);
      flushed++;
    } catch {
      remaining.push(line);
      for (const key of keys) blocked.add(key);
    }
  }
  if (rejected.length) appendFileSync(`${cfg.outboxPath}.rejected`, `${rejected.join("\n")}\n`);
  writeFileSync(cfg.outboxPath, remaining.length ? `${remaining.join("\n")}\n` : "");
  return { flushed, remaining: remaining.length, rejected: rejected.length };
}

interface OutboxEntry {
  at: string;
  op: string;
  args: { nodeId?: string; event?: ContinuumEvent; title?: string; owner?: string } &
    { id?: string; tool?: string; outcome?: string; detail?: string; correlationId?: string };
  error: string;
}

/** Apply one verified entry; throws when it has to stay queued. A machine refusal means it has done its work. */
function replay(cfg: AdapterConfig, { op, args }: OutboxEntry): void {
  if (op === "mirrorEvent" && args.nodeId && args.event) {
    driveNode(cfg, args.nodeId, args.event, args.title, args.owner);
  } else if (op === "seedReceipt" && args.id) {
    writeReceipt(cfg, args.id, args.tool ?? "", args.outcome ?? "", args.detail ?? "", args.correlationId ?? "");
  } else if (op === "createNode" && args.nodeId) {
    createNode(cfg, args.nodeId, args.title, args.owner);
  } else if (op === "ensureSchema") {
    ensureSchema(cfg);
  } else {
    throw new Error(`unknown outbox op ${op}`);
  }
}
