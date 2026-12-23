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
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  return segment.replace(/[.\s]+/g, "-");
}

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
const esc = (value: string): string => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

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
const actors = new Map<string, ActorLike>();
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

function dsn(cfg: AdapterConfig): string {
  const pass = readFileSync(cfg.passFile, "utf8").trim();
  return `databend://omega_prime:${pass}@127.0.0.1:18000/default?sslmode=disable`;
}

// The DSN carries the password, so it goes in the environment: an argv is readable by every local user.
// A failed bendsql call can echo connection details on stderr, so rethrow a
// fixed message: raw child-process error text never reaches logs or the outbox.
function sql(cfg: AdapterConfig, query: string): string {
  try {
    return execFileSync(cfg.bendsql, [`--query=SET ROLE omega_plane; USE kanbanos_bridge; ${query}`], {
      encoding: "utf8",
      env: { ...process.env, BENDSQL_DSN: dsn(cfg) },
    });
  } catch {
    throw new Error("bendsql query failed");
  }
}

function sqlRows(cfg: AdapterConfig, query: string): string[][] {
  const out = sql(cfg, query).trim();
  return out ? out.split("\n").map((line) => line.split("\t")) : [];
}

/** bendsql CSV-unquoting for a single raw field (kernel driver DF-064 shape). */
function unquoteField(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
}

function publish(cfg: AdapterConfig, subject: string, payload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "continuum-kanbanos-pub-"));
  try {
    const file = join(dir, "payload.json");
    writeFileSync(file, JSON.stringify(payload));
    try {
      return execFileSync(cfg.python, [cfg.publishScript, subject, file], {
        encoding: "utf8",
        env: { ...process.env, CONTINUUM_NATS_URL: cfg.natsUrl },
      }).trim();
    } catch {
      throw new Error("continuum publish failed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function toOutbox(cfg: AdapterConfig, op: string, args: unknown, error: unknown): void {
  // Never persist raw child-process error text: it can embed credentials or
  // connection details. Only the error class is recorded.
  const line = JSON.stringify({
    at: now(),
    op,
    args,
    error: error instanceof Error ? error.name || "Error" : "Error",
  });
  try {
    mkdirSync(dirname(cfg.outboxPath), { recursive: true, mode: 0o700 });
    // mkdir's mode applies only on creation, and appendFileSync's mode only
    // on first open: explicitly tighten a pre-existing dir/file to owner-only.
    try {
      chmodSync(dirname(cfg.outboxPath), 0o700);
    } catch {
      // Best-effort: the file mode below still applies.
    }
    appendFileSync(cfg.outboxPath, `${line}\n`, { mode: 0o600 });
    try {
      chmodSync(cfg.outboxPath, 0o600);
    } catch {
      // Best-effort tightening of a pre-existing file.
    }
  } catch {
    // The outbox itself is best-effort; the warning below still fires.
  }
  console.warn(`[dwf-continuum-adapter] ${op} failed, queued to outbox`);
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
  // One batched bendsql invocation for the whole schema (F7: fewer spawns).
  if (stmts.length) sql(cfg, stmts.join(";\n"));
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

interface RestoredActor {
  actor: ActorLike;
  /** True when the actor came from persisted state (snapshot and/or ledger), not a fresh in-process creation. */
  restored: boolean;
}

function ledgerRows(cfg: AdapterConfig, nodeId: string): string[][] {
  return sqlRows(
    cfg,
    `SELECT seq, event, at, origin_state, evidence_ref, note, to_state, from_state FROM continuum_transitions WHERE node_id = '${esc(nodeId)}' ORDER BY seq`,
  );
}

function ledgerEvent(row: string[], fallbackAt: string): ContinuumEvent {
  const clean = (v: string | undefined): string => (!v || v === "\\N" ? "" : v);
  const [, type, at, , evidenceRef, note] = row.map(clean) as string[];
  const when = at || fallbackAt;
  switch (type) {
    case "LAND":
      return { type, at: when, evidenceRef: clean(evidenceRef) || clean(note) };
    case "GATE":
      return { type, at: when, question: clean(note) };
    case "GATE_REJECT":
    case "HOLD":
    case "BLOCK":
      return { type, at: when, reason: clean(note) };
    case "GATE_APPROVE":
      return { type, at: when, ...(clean(note) ? { note: clean(note) } : {}) };
    case "REPROPOSE":
      return { type, at: when, ...(clean(note) ? { note: clean(note) } : {}) };
    default:
      return { type: type as ContinuumEvent["type"], at: when } as ContinuumEvent;
  }
}

/**
 * Restore from the snapshot cache, but never behind the ledger: when the
 * snapshot row is absent — or its history lags `continuum_transitions`
 * (crash between transition insert and snapshot persist) — rebuild by
 * replaying the ledger rows into a fresh actor so state/seq resume from
 * the already-inserted transitions instead of resetting to proposed.
 */
function restoreOrCreateActor(cfg: AdapterConfig, nodeId: string, title?: string, owner?: string): RestoredActor {
  const cached = actors.get(nodeId);
  if (cached) return { actor: cached, restored: false };
  const k = loadKernel();
  const fresh = (): ActorLike =>
    k
      .createActor(k.phaseStateMachine, { input: { nodeId, title: title ?? nodeId, owner: owner ?? "kanbanos" } })
      .start();
  const rows = sqlRows(cfg, `SELECT snapshot FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`);
  const ledger = ledgerRows(cfg, nodeId);
  let actor: ActorLike | undefined;
  let restored = false;
  if (rows.length) {
    const raw = unquoteField(ledger.length ? (rows[0] as string[]).join("\t") : (rows[0] as string[]).join("\t"));
    const snapActor = k.createActor(k.phaseStateMachine, { snapshot: JSON.parse(raw) }).start();
    if (ledger.length > snapActor.getSnapshot().context.history.length) {
      actor = fresh();
      for (const row of ledger) actor.send(ledgerEvent(row, now()));
    } else {
      actor = snapActor;
    }
    restored = true;
  } else if (ledger.length) {
    actor = fresh();
    for (const row of ledger) actor.send(ledgerEvent(row, now()));
    restored = true;
  } else {
    actor = fresh();
  }
  actors.set(nodeId, actor);
  return { actor, restored };
}

function snapshotStatements(cfg: AdapterConfig, actor: ActorLike, nodeId: string): string {
  void cfg;
  const k = loadKernel();
  const snap = actor.getSnapshot();
  const ctx = snap.context;
  const del = `DELETE FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`;
  const ins = `INSERT INTO continuum_snapshots (node_id, graph_id, state, gate_question, hold_reason, hold_origin, snapshot, kernel_version, saved_at) VALUES ('${esc(nodeId)}', '${esc(nodeId.split("/")[0] as string)}', '${esc(String(snap.value))}', '${esc(ctx.gateQuestion ?? "")}', '${esc(ctx.holdReason ?? "")}', '${esc(ctx.holdOrigin ?? "")}', '${esc(JSON.stringify(actor.getPersistedSnapshot()))}', '${esc(`${k.KERNEL_VERSION}/${k.PHASE_MACHINE_VERSION}`)}', '${now()}')`;
  return `${del}; ${ins}`;
}

function persistSnapshot(cfg: AdapterConfig, actor: ActorLike, nodeId: string): void {
  // DELETE + INSERT in ONE bendsql call: a crash between two calls would
  // otherwise leave no snapshot row at all.
  sql(cfg, snapshotStatements(cfg, actor, nodeId));
}

/** Guard §4.1: a LAND ref resolves only against a real continuum_receipts row. */
function resolveEvidence(cfg: AdapterConfig, ref: string | undefined): boolean {
  if (!ref) return false;
  const match = /^ledger:\/\/receipts\/(.+)$/.exec(ref);
  if (!match) return false;
  const rows = sqlRows(cfg, `SELECT receipt_id FROM continuum_receipts WHERE receipt_id = '${esc(match[1] as string)}'`);
  return rows.length > 0;
}

/** Seed (replace) one evidence receipt row. Exported for scenario/proof drivers. Returns false when the seed failed (queued to outbox) so callers such as flushOutbox do not count it as applied. */
export function seedReceipt(id: string, tool: string, outcome: string, detail: string, correlationId = ""): boolean {
  if (!continuumReady()) return false;
  const cfg = config as AdapterConfig;
  const result = guarded("seedReceipt", { id, tool, outcome, detail }, () => {
    sql(
      cfg,
      `DELETE FROM continuum_receipts WHERE receipt_id = '${esc(id)}'; INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES ('${esc(id)}', '${now()}', '${esc(correlationId)}', 'kanbanos-continuum-adapter', '${esc(tool)}', '${esc(outcome)}', '${esc(detail)}')`,
    );
    return true;
  });
  return result === true;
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
  const cfg = config as AdapterConfig;
  const result = guarded("mirrorEvent", { nodeId, event }, (): MirrorResult => {
    ensureGraph(cfg, nodeId.split("/")[0] as string, title, owner);
    // LAND evidence resolves BEFORE the actor is touched (guard §4.1).
    if (event.type === "LAND" && !resolveEvidence(cfg, event.evidenceRef)) {
      return { ...base, why: `evidence ref does not resolve: ${event.evidenceRef || "(empty)"}` };
    }
    const { actor, restored } = restoreOrCreateActor(cfg, nodeId, title, owner);
    const beforeHistory = actor.getSnapshot().context.history;
    const lastApplied = beforeHistory[beforeHistory.length - 1];
    // Idempotent replay: an actor restored from the ledger whose last
    // record is exactly this event means a prior attempt already inserted
    // the transition (seq = history length, UNIQUE(node_id, seq)) but
    // failed before publish/persist finished. Resume from that seq:
    // publish once, persist the snapshot, and do not re-drive, re-insert,
    // or re-publish a duplicate transition.
    if (
      restored &&
      lastApplied &&
      lastApplied.event === event.type &&
      lastApplied.at === event.at &&
      (event.type !== "LAND" || !event.evidenceRef || lastApplied.note === event.evidenceRef)
    ) {
      publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: beforeHistory.length, ...lastApplied });
      persistSnapshot(cfg, actor, nodeId);
      return { nodeId, event: event.type, refused: false, seq: beforeHistory.length, toState: lastApplied.to };
    }
    const before = beforeHistory.length;
    actor.send(event);
    const history = actor.getSnapshot().context.history;
    if (history.length === before) {
      return {
        ...base,
        why: `machine refused ${event.type} in state ${String(actor.getSnapshot().value)}`,
      };
    }
    const rec = history[history.length - 1] as HistoryRecord;
    const origin = rec.origin ?? "";
    const evidenceRef = rec.event === "LAND" && event.type === "LAND" ? event.evidenceRef : "";
    // One batched bendsql call for transition INSERT + snapshot replace:
    // the ledger row and its snapshot land together, never one without
    // the other. Mirroring stays synchronous (the journal port is sync)
    // but now costs a single SQL spawn per transition; publish is last so
    // a crash before it is resumed idempotently by the shortcut above.
    sql(
      cfg,
      `INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES ('${esc(nodeId)}', '${esc(nodeId.split("/")[0] as string)}', ${history.length}, '${esc(rec.from)}', '${esc(rec.to)}', '${esc(rec.event)}', ${origin ? `'${esc(origin)}'` : "NULL"}, ${evidenceRef ? `'${esc(evidenceRef)}'` : "NULL"}, '${esc(rec.at)}', '${esc(rec.note ?? "")}'); ${snapshotStatements(cfg, actor, nodeId)}`,
    );
    publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: history.length, ...rec });
    return { nodeId, event: event.type, refused: false, seq: history.length, toState: rec.to };
  });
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
      // LAND, then land behind it.
      seedReceipt(land.receiptId, land.tool, land.outcome, land.detail, land.correlationId);
      results.push(
        mirrorEvent(nodeId, { ...kernelEvent, evidenceRef: `ledger://receipts/${land.receiptId}` }, title, owner),
      );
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
    return drivePlan(
      nodeId,
      plan,
      {
        receiptId: runReceiptId(record.runId),
        tool: "kanbanos-dwf-journal",
        outcome: "completed",
        detail: `kanbanos dwf run completion runId ${record.runId} script_hash ${record.scriptHash ?? ""}`,
        correlationId: record.runId,
      },
      `kanbanos dwf run ${record.runId}`,
      "kanbanos",
    );
  } catch (error) {
    console.warn(
      `[dwf-continuum-adapter] mirrorRunCreate failed for ${nodeId}`,
    );
    return [{ nodeId, event: "MIRROR", refused: true, why: "mirror failed; see console warning" }];
  }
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
    return drivePlan(
      nodeId,
      plan,
      {
        receiptId: runReceiptId(runId),
        tool: "kanbanos-dwf-journal",
        outcome: "completed",
        detail: `kanbanos dwf run completion runId ${runId} script_hash ${detail?.scriptHash ?? ""}`,
        correlationId: runId,
      },
      `kanbanos dwf run ${runId}`,
      "kanbanos",
    );
  } catch (error) {
    console.warn(
      `[dwf-continuum-adapter] mirrorRunStatus failed for ${nodeId}`,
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
    return drivePlan(
      nodeId,
      plan,
      {
        receiptId: nodeReceiptId(record.runId, record.siteId, record.ordinal),
        tool: "kanbanos-dwf-journal",
        outcome: "completed",
        detail: `kanbanos dwf node completion runId ${record.runId} siteId ${record.siteId} ordinal ${record.ordinal} kind ${record.kind} input_hash ${record.inputHash}`,
        correlationId: record.runId,
      },
      `kanbanos dwf run ${record.runId}`,
      "kanbanos",
    );
  } catch (error) {
    console.warn(
      `[dwf-continuum-adapter] mirrorNodeTransition failed for ${nodeId}`,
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
  const result = guarded("nodeState", { nodeId }, (): Record<string, unknown> => {
    const rows = sqlRows(
      cfg,
      `SELECT state, gate_question, hold_reason, hold_origin, kernel_version, saved_at FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`,
    );
    if (!rows.length) return { exists: false, node_id: nodeId };
    const [state, gate_question, hold_reason, hold_origin, kernel_version, saved_at] = rows[0] as string[];
    const count = Number(sqlRows(cfg, `SELECT count() FROM continuum_transitions WHERE node_id = '${esc(nodeId)}'`)[0]?.[0] ?? 0);
    return { exists: true, node_id: nodeId, state, gate_question, hold_reason, hold_origin, kernel_version, saved_at, transitions: count };
  });
  return result ?? { exists: false, node_id: nodeId, why: "nodeState failed; queued to outbox" };
}

/** Held + gated nodes under a node-id prefix (the board view). */
export function board(prefix: string): Array<Record<string, string>> {
  if (!continuumReady()) return [];
  const cfg = config as AdapterConfig;
  const result = guarded("board", { prefix }, (): Array<Record<string, string>> => {
    // Escape LIKE metacharacters so %/_ in the prefix match literally.
    const likePrefix = prefix.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
    const rows = sqlRows(
      cfg,
      `SELECT node_id, state, gate_question, hold_reason, hold_origin FROM continuum_snapshots WHERE node_id LIKE '${esc(likePrefix)}%' ESCAPE '\\\\' AND state IN ('held', 'gated') ORDER BY node_id`,
    );
    return rows.map(([node_id, state, gate_question, hold_reason, hold_origin]) => ({
      node_id: node_id as string,
      state: state as string,
      gate_question: gate_question as string,
      hold_reason: hold_reason as string,
      hold_origin: hold_origin as string,
    }));
  });
  return result ?? [];
}

/**
 * Retry every queued outbox entry (mirrorEvent ops are replayed through
 * the driver; seedReceipt ops re-seed). Entries that fail again stay in
 * the outbox. Returns how many flushed and how many remain.
 */
export function flushOutbox(): { flushed: number; remaining: number } {
  if (!config) return { flushed: 0, remaining: 0 };
  const cfg = config;
  let lines: string[] = [];
  try {
    lines = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((line) => line.trim());
  } catch {
    return { flushed: 0, remaining: 0 };
  }
  const remaining: string[] = [];
  let flushed = 0;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as {
        op: string;
        args: { nodeId?: string; event?: ContinuumEvent; id?: string; tool?: string; outcome?: string; detail?: string };
      };
      if (entry.op === "mirrorEvent" && entry.args.nodeId && entry.args.event) {
        // Only a confirmed success drops the entry: a refusal (infra
        // failure queued again, receipt still missing, machine refusal)
        // keeps it instead of silently losing the transition.
        const res = mirrorEvent(entry.args.nodeId, entry.args.event);
        if (!res.refused) flushed++;
        else remaining.push(line);
      } else if (entry.op === "seedReceipt" && entry.args.id) {
        if (seedReceipt(entry.args.id, entry.args.tool ?? "", entry.args.outcome ?? "", entry.args.detail ?? "")) flushed++;
        else remaining.push(line);
      } else {
        remaining.push(line);
      }
    } catch {
      remaining.push(line);
    }
  }
  // Retries above may have appended fresh entries (guarded/toOutbox).
  // Preserve those queued during the flush instead of truncating the
  // file to only the pre-flush remainder; appended re-queues of entries
  // already retained are dropped to avoid duplicates.
  let appended: string[] = [];
  try {
    const current = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((l) => l.trim());
    const initialCounts = new Map<string, number>();
    for (const l of lines) initialCounts.set(l, (initialCounts.get(l) ?? 0) + 1);
    for (const l of current) {
      const n = initialCounts.get(l) ?? 0;
      if (n > 0) initialCounts.set(l, n - 1);
      else appended.push(l);
    }
  } catch {
    appended = [];
  }
  const retainedKeys = new Map<string, number>();
  const keyOf = (l: string): string => {
    try {
      const e = JSON.parse(l) as { op?: string; args?: unknown };
      return `${e.op}:${JSON.stringify(e.args ?? null)}`;
    } catch {
      return l;
    }
  };
  for (const l of remaining) retainedKeys.set(keyOf(l), (retainedKeys.get(keyOf(l)) ?? 0) + 1);
  const freshAppended = appended.filter((l) => {
    const k = keyOf(l);
    const n = retainedKeys.get(k) ?? 0;
    if (n > 0) {
      retainedKeys.set(k, n - 1);
      return false;
    }
    return true;
  });
  const finalLines = [...remaining, ...freshAppended];
  writeFileSync(cfg.outboxPath, finalLines.length ? `${finalLines.join("\n")}\n` : "", { mode: 0o600 });
  try {
    chmodSync(cfg.outboxPath, 0o600);
  } catch {
    // Best-effort tightening of a pre-existing file.
  }
  return { flushed, remaining: finalLines.length };
}
