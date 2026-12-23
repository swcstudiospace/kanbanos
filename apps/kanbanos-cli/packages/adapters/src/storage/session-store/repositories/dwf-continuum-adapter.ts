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
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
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
  /** True when an infrastructure failure was queued to the outbox (multi-event plans must stop here). */
  queued?: boolean;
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

/**
 * Sanitise one node-identity segment injectively: alphanumerics pass through,
 * every other UTF-8 byte becomes `_XX` (fixed-width hex). The output alphabet
 * is `[A-Za-z0-9_]`, so `/`, `-` and `_` in the source can never be confused
 * with the `/` and `-` separators in derived ids — distinct (runId, siteId)
 * pairs cannot collide.
 */
export function sanitiseSegment(segment: string): string {
  let out = "";
  for (const byte of Buffer.from(segment, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9]/.test(ch) ? ch : `_${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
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
// Escape for Databend/ClickHouse-derived string literals: backslashes
// MUST be doubled first, because `\'` is an escaped quote there — a value
// containing `\'` would otherwise terminate the literal early and let the
// remainder execute as SQL (multi-statement bendsql batches). Doubling
// `\` before `'` (then doubling quotes) makes both sequences inert while
// preserving the stored value. NUL is dropped.
const esc = (value: string): string =>
  value.replace(/\0/g, "").replace(/\\/g, "\\\\").replace(/'/g, "''");

/** Replace tabs/newlines so free-text notes survive TSV ledger round-trips. */
const stripTabsNewlines = (value: string): string => value.replace(/[\t\r\n]+/g, " ");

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
  // Provenance keeps the caller's original spellings (physical `failed` /
  // `cancelled`, raw `from`) instead of the normalised pair, so a terminal
  // HOLD reason/note recorded in the ledger attributes its true origin.
  const reason = input.reason ?? `dwf run ${input.from ?? "(create)"}->${input.to}`;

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
    // Inlined (no recursion via `running`) so the terminal HOLD carries the
    // original pending-origin reason above, and an unmapped target is
    // refused with the caller's pending->to provenance (physical spelling
    // included) instead of a rebuilt running-origin verdict.
    switch (to) {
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
      default:
        return {
          kind: "refused",
          event: "UNKNOWN",
          why: `no kernel mapping for dwf run ${input.from} (${RUN_STATE_MAP[from]}) -> ${input.to} (${RUN_STATE_MAP[to]}) in kernel/adapters/kanbanos.md`,
        };
    }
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
const MAX_REGISTERED_GRAPHS = 512;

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

/**
 * Resolve a privileged subprocess binary without trusting PATH: an explicit
 * env override must be an absolute path; defaults are searched only in
 * trusted system/user locations, never a bare PATH name (a planted earlier
 * PATH entry would otherwise receive the Databend password DSN).
 */
function resolveExecutable(value: string | undefined, trustedDirs: string[], label: string): string {
  // The resolved binary receives the bendsql DSN password / NATS token
  // env, so every path — trusted-dir override, user override, or default
  // search hit — must pass the same file checks: regular file, not
  // group/world-writable (group members cannot replace it to harvest
  // credentials), owned by root or this user in system dirs, by this
  // user elsewhere. lstatSync never follows a symlink for overrides.
  const checkExecutable = (path: string, followSymlink: boolean, trusted: boolean): boolean => {
    let st;
    try {
      st = followSymlink ? statSync(path) : lstatSync(path);
    } catch {
      return false;
    }
    if (!followSymlink && st.isSymbolicLink()) return false;
    if (!st.isFile()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    const uid = currentUid();
    if (uid !== undefined && st.uid !== uid && !(trusted && st.uid === 0)) return false;
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return false;
    }
    return true;
  };
  if (value !== undefined) {
    if (!value.startsWith("/")) {
      throw new Error(`${label} override must be an absolute path: ${value}`);
    }
    const inTrustedDir = trustedDirs.includes(dirname(value));
    if (!checkExecutable(value, false, inTrustedDir)) {
      throw new Error(`${label} override is not a trusted executable file: ${value}`);
    }
    return value;
  }
  for (const dir of trustedDirs) {
    const candidate = join(dir, label);
    // Default hits may be symlinks (e.g. /usr/bin/python3 -> python3.11):
    // follow them, but only accept when the target passes the same
    // owner/writability checks (never a group-writable target).
    if (checkExecutable(candidate, true, true)) return candidate;
  }
  throw new Error(`${label} not found in trusted locations; set an absolute-path override`);
}

/**
 * The plane token extracted by the publisher must never be presented over
 * plaintext or to a non-loopback host: CONTINUUM_NATS_URL is
 * env/config-influenceable, and a plaintext `nats://` CONNECT leaks the
 * token to whatever local process binds the port while the real server
 * is down — loopback host alone is no server authentication. Only
 * `tls://` loopback URLs are accepted (TLS authenticates the server and
 * encrypts the CONNECT); anything else fails closed at config
 * resolution, before any credential is read or sent.
 */
function assertLoopbackNatsUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`CONTINUUM_NATS_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "tls:") {
    throw new Error(`CONTINUUM_NATS_URL scheme must be tls (plaintext nats:// would expose the plane token): ${raw}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!isLoopback) {
    throw new Error(`CONTINUUM_NATS_URL must name a loopback host: ${raw}`);
  }
  return raw;
}

function defaultConfig(): AdapterConfig {
  const env = process.env;
  const home = homedir();
  const trustedDirs = ["/usr/local/bin", "/usr/bin", "/bin", join(home, ".local", "bin")];
  return {
    // Under the user's own directory: a fixed name in the shared temp directory could be pre-planted by another user.
    outboxPath: env.CONTINUUM_OUTBOX ?? join(home, ".continuum", "kanbanos-continuum-outbox.jsonl"),
    bendsql: resolveExecutable(env.CONTINUUM_BENDSQL, trustedDirs, "bendsql"),
    passFile: env.CONTINUUM_PASS_FILE ?? join(home, ".continuum/databend-omega.pass"),
    python: resolveExecutable(env.CONTINUUM_PYTHON, trustedDirs, "python3"),
    natsUrl: assertLoopbackNatsUrl(env.CONTINUUM_NATS_URL ?? "tls://127.0.0.1:4422"),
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
  try {
    config = defaultConfig();
  } catch {
    // Missing bendsql/python3 or a relative override must never throw into
    // direct callers: stay uninitialised so callers return a refusal.
    config = undefined;
    return false;
  }
  // Apply directly, never via guarded(): queueing each failed attempt as
  // an ensureSchema outbox entry duplicates entries on every init retry,
  // and flushOutbox cannot replay them until the schema they exist to
  // apply has landed (the liveness deadlock). The next init/flush simply
  // retries ensureSchema itself.
  if (config !== undefined && !schemaApplied) {
    try {
      ensureSchema(config);
    } catch {
      // Transient plane failure: schemaApplied stays false; the next
      // initContinuumAdapter/flushOutbox attempt retries.
    }
  }
  // Ready only once the schema is actually applied; a failed ensureSchema
  // is queued and retried by the next init attempt instead of pretending
  // the tables exist.
  // Replay durable mirror intents left by a crashed/exited prior process.
  if (continuumReady()) {
    try {
      flushOutbox();
    } catch {
      // Entries stay queued for the next flush.
    }
  }
  return continuumReady();
}

/** Whether init has run with the adapter enabled and the schema applied. */
export function continuumReady(): boolean {
  return config !== undefined && isEnabled() && schemaApplied;
}

// ---------------------------------------------------------------------------
// Deferred mirror queue (hot-path decoupling): journal hooks enqueue work
// here instead of synchronously spawning bendsql/python on every write;
// the queue drains on setImmediate (or synchronously via flushPendingMirrors).
// ---------------------------------------------------------------------------

const pendingMirrors: Array<() => void> = [];
let mirroringScheduled = false;
let shutdownHookRegistered = false;
let flushingOutbox = false;

/** Serializable mirror intent, appended durably (signed outbox + fsync) at journal-commit time so a crash before drain cannot lose it. */
export type MirrorIntent =
  | { op: "mirrorRunCreate"; args: { record: RunRecord } }
  | { op: "mirrorRunStatus"; args: { runId: string; from?: string; to: string; scriptHash?: string; reason?: string } }
  | { op: "mirrorNodeTransition"; args: { record: NodeRecord; previous?: NodeRecord } };

/** Execute one durable mirror intent directly (in-memory fallback dispatch). */
function applyMirrorIntent(intent: MirrorIntent): void {
  switch (intent.op) {
    case "mirrorRunCreate":
      mirrorRunCreate(intent.args.record);
      return;
    case "mirrorRunStatus":
      mirrorRunStatus(intent.args.runId, intent.args.from, intent.args.to, {
        scriptHash: intent.args.scriptHash,
        reason: intent.args.reason,
      });
      return;
    case "mirrorNodeTransition":
      mirrorNodeTransition(intent.args.record, intent.args.previous);
      return;
  }
}

/** Enqueue one mirror for deferred execution (never throws). Intent form is durable before returning; the deferred drain (setImmediate, beforeExit, next init/flushOutbox) replays it in order. */
export function enqueueMirror(intent: MirrorIntent | (() => unknown)): void {
  try {
    if (typeof intent === "function") {
      const run = intent;
      pendingMirrors.push(() => {
        try {
          run();
        } catch {
          // Mirror failures never throw into the journal store.
        }
      });
    } else {
      // Not quiet: if the outbox HMAC key is invalid/uncreatable the
      // entry cannot be signed/persisted and must warn observably
      // rather than dropping the durable intent silently. When the
      // signed write does not land, retain the intent in memory as a
      // pendingMirrors fallback (drained by flushPendingMirrors /
      // beforeExit) instead of losing it on a crash after the journal
      // commit; the fallback retries the durable write first, then
      // dispatches the intent live.
      // mutePersisted: success is the normal journal path, so it must
      // not log a failure-style "queued to outbox" warning per write;
      // only a non-persisted intent warns (inside toOutbox).
      const persisted = toOutbox(outboxConfig(), intent.op, intent.args, new Error("mirror enqueued"), {
        mutePersisted: true,
      });
      if (!persisted) {
        const fallback = intent;
        pendingMirrors.push(() => {
          let retryPersisted = false;
          try {
            retryPersisted = toOutbox(outboxConfig(), fallback.op, fallback.args, new Error("mirror enqueued"), {
              quiet: true,
            });
          } catch {
            // Fall through to the live dispatch below.
          }
          if (retryPersisted) return;
          // Durability is lost if the process exits now: say so loudly
          // instead of letting the in-memory fallback look durable.
          console.warn(
            `[dwf-continuum-adapter] ${fallback.op} retained in memory only (NOT persisted to durable outbox; lost on crash)`,
          );
          try {
            applyMirrorIntent(fallback);
          } catch {
            // Mirror failures never throw into the journal store.
          }
        });
      }
    }
  } catch {
    return;
  }
  if (!shutdownHookRegistered) {
    shutdownHookRegistered = true;
    try {
      process.once("beforeExit", () => {
        try {
          flushPendingMirrors();
        } catch {
          // Durable intents survive exit regardless; next init replays them.
        }
      });
    } catch {
      // Best-effort drain-on-shutdown registration.
    }
  }
  if (!mirroringScheduled) {
    mirroringScheduled = true;
    setImmediate(() => {
      flushPendingMirrors();
    });
  }
}

/** Drain queued mirrors synchronously (legacy thunks, then durable outbox intents). Returns how many ran/flushed. */
export function flushPendingMirrors(): number {
  mirroringScheduled = false;
  let ran = 0;
  while (pendingMirrors.length) {
    (pendingMirrors.shift() as () => void)();
    ran++;
  }
  try {
    ran += flushOutbox().flushed;
  } catch {
    // Durable intents remain in the outbox for the next flush/init.
  }
  return ran;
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

/** Upper bound for the Databend password file: a larger target is untrusted (symlink/FIFO/huge file must never be read unbounded). */
const PASS_FILE_MAX_BYTES = 8192;

/** Read the password file only if it is a regular, owner-only (no group/other bits: 0600, 0400, …), non-symlink file owned by this user and within a sane size bound (mirrors readValidOutboxKey). Opened with O_NOFOLLOW and re-checked via fstat so a swapped-in symlink/FIFO cannot be trusted. */
function readValidPassFile(passFile: string): string {
  let stat;
  try {
    stat = lstatSync(passFile);
  } catch {
    throw new Error("continuum pass file unavailable");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("untrusted continuum pass file");
  const uid = currentUid();
  if (uid !== undefined && stat.uid !== uid) throw new Error("untrusted continuum pass file");
  if ((stat.mode & 0o077) !== 0) throw new Error("untrusted continuum pass file");
  if (stat.size === 0 || stat.size > PASS_FILE_MAX_BYTES) throw new Error("untrusted continuum pass file");
  let fd: number;
  try {
    fd = openSync(passFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new Error("untrusted continuum pass file");
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || (uid !== undefined && fst.uid !== uid) || (fst.mode & 0o077) !== 0) {
      throw new Error("untrusted continuum pass file");
    }
    if (fst.size === 0 || fst.size > PASS_FILE_MAX_BYTES) throw new Error("untrusted continuum pass file");
    const buf = Buffer.alloc(PASS_FILE_MAX_BYTES + 1);
    let offset = 0;
    for (;;) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
      if (offset > PASS_FILE_MAX_BYTES) throw new Error("untrusted continuum pass file");
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function dsn(cfg: AdapterConfig): string {
  const pass = readValidPassFile(cfg.passFile).trim();
  // URL-encode the password: reserved characters (@ : / ? # % ...) would
  // otherwise break authority parsing or change the parsed user/host.
  // sslmode=verify-full (never disable): the password must not go over
  // plaintext to whatever local process binds the loopback port while
  // the real plane is down — TLS with server verification, mirroring
  // the NATS path's tls-only rule. An optional CA bundle may be pinned
  // via CONTINUUM_DATABEND_SSLROOTCERT (absolute path); otherwise the
  // system trust store verifies the server certificate.
  const sslRootCert = process.env.CONTINUUM_DATABEND_SSLROOTCERT;
  if (sslRootCert !== undefined && !sslRootCert.startsWith("/")) {
    throw new Error("CONTINUUM_DATABEND_SSLROOTCERT must be an absolute path");
  }
  return `databend://omega_prime:${encodeURIComponent(pass)}@127.0.0.1:18000/default?sslmode=verify-full${sslRootCert ? `&sslrootcert=${encodeURIComponent(sslRootCert)}` : ""}`;
}

// The DSN carries the password, so it goes in the (owner-only) environment,
// and the query itself goes on stdin: argv is world-readable via /proc, so
// neither the password nor query text (error messages, hold reasons,
// snapshot JSON) may appear there. The child gets a minimal env, not the
// parent's full environment. A failed call can echo connection details on
// stderr, so rethrow a fixed message: raw error text never reaches logs.
function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL"] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/** Hard bound on bendsql/publisher subprocesses: expiry throws like any
 * other subprocess failure, so guarded ops queue it instead of stalling
 * the event loop forever on a hung child. */
const SUBPROCESS_TIMEOUT_MS = 30_000;

function sql(cfg: AdapterConfig, query: string): string {
  try {
    return execFileSync(cfg.bendsql, [], {
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
      input: `SET ROLE omega_plane; USE kanbanos_bridge; ${query}`,
      env: childEnv({ BENDSQL_DSN: dsn(cfg) }),
    });
  } catch {
    throw new Error("bendsql query failed");
  }
}

function sqlRows(cfg: AdapterConfig, query: string): string[][] {
  const out = sql(cfg, query);
  if (!out.trim()) return [];
  // bendsql TSV output CSV-quotes fields containing special characters
  // (kernel driver DF-064 shape): a quoted field may contain tabs/newlines
  // and doubles its internal quotes. Parse character by character and
  // unquote EVERY field — free-text notes/details otherwise stay in
  // quoted/doubled form, failing equality checks and corrupting replay.
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldQuoted = false;
  const endField = (): void => {
    row.push(field);
    field = "";
    fieldQuoted = false;
  };
  const endRow = (): void => {
    endField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < out.length; i++) {
    const ch = out[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (out[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "" && !fieldQuoted) {
      inQuotes = true;
      fieldQuoted = true;
      continue;
    }
    if (ch === "\t") {
      endField();
      continue;
    }
    if (ch === "\n") {
      endRow();
      continue;
    }
    if (ch === "\r") continue;
    field += ch;
  }
  if (field !== "" || row.length || fieldQuoted) endRow();
  return rows;
}

/** bendsql CSV-unquoting for a single raw field (kernel driver DF-064 shape). */
function unquoteField(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw;
}

function publish(cfg: AdapterConfig, subject: string, payload: unknown): string {
  assertLoopbackNatsUrl(cfg.natsUrl);
  // A set-but-relative CONTINUUM_NATS_CONF / CONTINUUM_NATS_TOKEN_FILE is
  // a misconfiguration, not an absence: fail loudly (the caller queues
  // the transition) instead of silently falling back to the publisher's
  // default conf/token file, which would mask the broken deployment.
  for (const key of ["CONTINUUM_NATS_CONF", "CONTINUUM_NATS_TOKEN_FILE"] as const) {
    const value = process.env[key];
    if (value !== undefined && !value.startsWith("/")) {
      throw new Error(`${key} must be an absolute path: ${value}`);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "continuum-kanbanos-pub-"));
  try {
    const file = join(dir, "payload.json");
    writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
    try {
      return execFileSync(cfg.python, [cfg.publishScript, subject, file], {
        encoding: "utf8",
        timeout: SUBPROCESS_TIMEOUT_MS,
        env: childEnv({
          CONTINUUM_NATS_URL: cfg.natsUrl,
          ...(process.env.CONTINUUM_NATS_CONF !== undefined
            ? { CONTINUUM_NATS_CONF: process.env.CONTINUUM_NATS_CONF }
            : {}),
          ...(process.env.CONTINUUM_NATS_TOKEN_FILE !== undefined
            ? { CONTINUUM_NATS_TOKEN_FILE: process.env.CONTINUUM_NATS_TOKEN_FILE }
            : {}),
        }),
      }).trim();
    } catch {
      throw new Error("continuum publish failed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Minimum accepted length for a pre-existing outbox HMAC key. */
const OUTBOX_KEY_MIN_LENGTH = 32;

/**
 * Read and validate a pre-existing key file: it must be a regular file,
 * owned by this user, mode exactly 0600, and at least
 * {@link OUTBOX_KEY_MIN_LENGTH} chars. Anything else is "invalid":
 * the key bytes may have been readable by others (or planted), so they
 * must never be trusted — and never silently overwritten either (that
 * would orphan entries signed with the winner's key under a race).
 */
function currentUid(): number | undefined {
  try {
    return typeof process.getuid === "function" ? process.getuid() : undefined;
  } catch {
    return undefined;
  }
}

/** The outbox directory must be a real, user-owned, non-group/world-writable directory (never a symlink): a pre-planted known key in a shared directory is not trusted. */
function trustedOutboxDir(dir: string): boolean {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const uid = currentUid();
  if (uid !== undefined && st.uid !== uid) return false;
  return (st.mode & 0o022) === 0;
}

function readValidOutboxKey(keyPath: string): { status: "valid"; key: string } | { status: "invalid" } | { status: "missing" } {
  let stat;
  try {
    stat = lstatSync(keyPath);
  } catch {
    return { status: "missing" };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { status: "invalid" };
  if (!trustedOutboxDir(dirname(keyPath))) return { status: "invalid" };
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && stat.uid !== uid) return { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
  if ((stat.mode & 0o777) !== 0o600) return { status: "invalid" };
  let key: string;
  try {
    key = readFileSync(keyPath, "utf8").trim();
  } catch {
    return { status: "missing" };
  }
  if (key.length < OUTBOX_KEY_MIN_LENGTH) return { status: "invalid" };
  return { status: "valid", key };
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Backoff is best-effort; the retry bound still applies.
  }
}

/**
 * True when keyPath looks like a concurrently-created key whose writer
 * has created the owner-only file but not finished writing it yet (all
 * trust checks pass, only the contents are short). Such a file must be
 * waited on, not rejected outright; any other invalidity fails closed.
 */
function isTransientInvalidOutboxKey(keyPath: string): boolean {
  let stat;
  try {
    stat = lstatSync(keyPath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  if (!trustedOutboxDir(dirname(keyPath))) return false;
  const uid = currentUid();
  if (uid !== undefined && stat.uid !== uid) return false;
  return (stat.mode & 0o777) === 0o600;
}

/**
 * Reclaim a torn key file: a creator that crashed between the O_EXCL
 * create and writeSync leaves an empty/short owner-only file that no
 * later process can ever validate (nothing was ever signed with it, so
 * replacing it orphans nothing). Only an aged short file (past a grace
 * window a live creator writes within) is moved aside + deleted;
 * anything else fails closed as before.
 */
function reclaimTornOutboxKey(keyPath: string): boolean {
  try {
    const stat = lstatSync(keyPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if (!trustedOutboxDir(dirname(keyPath))) return false;
    const uid = currentUid();
    if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o777) !== 0o600) return false;
    if (stat.size >= OUTBOX_KEY_MIN_LENGTH) return false;
    if (Date.now() - stat.mtimeMs < 2000) return false;
    // Re-check through an fd so a late write by the creator is not raced.
    const fd = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.size >= OUTBOX_KEY_MIN_LENGTH) return false;
      if (Date.now() - fst.mtimeMs < 2000) return false;
    } finally {
      closeSync(fd);
    }
    const trash = `${keyPath}.torn-${process.pid}-${randomBytes(4).toString("hex")}`;
    renameSync(keyPath, trash);
    rmSync(trash, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** HMAC key for outbox entries, stored owner-only beside the outbox. */
function outboxKey(cfg: AdapterConfig): string {
  const keyPath = `${cfg.outboxPath}.key`;
  const existing = readValidOutboxKey(keyPath);
  if (existing.status === "valid") return existing.key;
  if (existing.status === "invalid" && !isTransientInvalidOutboxKey(keyPath)) return "";
  // Invalid-but-transient (a concurrent creator is still writing the
  // key): fall through to the retry loop, which backs off until the
  // winner's key validates instead of failing signing outright.
  const outboxDir = dirname(cfg.outboxPath);
  try {
    let existingDir;
    try {
      existingDir = lstatSync(outboxDir);
    } catch {
      existingDir = undefined;
    }
    if (existingDir) {
      if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) return "";
      const uid = currentUid();
      if ((uid !== undefined && existingDir.uid !== uid) || (existingDir.mode & 0o022) !== 0) return "";
    } else {
      mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(outboxDir, 0o700);
      } catch {
        // Best-effort: mkdir's creation mode already applied.
      }
      if (!trustedOutboxDir(outboxDir)) return "";
    }
  } catch {
    return "";
  }
  // A short key file older than the grace window is a torn create (its
  // creator crashed before writeSync): reclaim it so signing can recover
  // instead of failing closed forever.
  reclaimTornOutboxKey(keyPath);
  const key = randomBytes(32).toString("hex");
  // Exclusive create: the first writer's key wins. A loser backs off and
  // retries the exclusive create / validated re-read, and fails closed
  // rather than ever overwriting an existing (even empty/partial) file.
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const kfd = openSync(keyPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        writeSync(kfd, key);
        fsyncSync(kfd);
      } finally {
        closeSync(kfd);
      }
      try {
        const dfd = openSync(dirname(keyPath), constants.O_RDONLY);
        try {
          fsyncSync(dfd);
        } finally {
          closeSync(dfd);
        }
      } catch {
        // Directory fsync is best-effort on platforms that reject it.
      }
      return key;
    } catch {
      const now = readValidOutboxKey(keyPath);
      if (now.status === "valid") return now.key;
      if (now.status === "invalid" && !isTransientInvalidOutboxKey(keyPath)) return "";
      if (reclaimTornOutboxKey(keyPath)) continue;
      sleepSyncMs(Math.min(5 * 2 ** attempt, 100));
    }
  }
  return "";
}

function signOutboxEntry(cfg: AdapterConfig, entry: Record<string, unknown>): string {
  const key = outboxKey(cfg);
  if (!key) return "";
  return createHmac("sha256", key).update(JSON.stringify(entry)).digest("hex");
}

function verifyOutboxEntry(cfg: AdapterConfig, entry: Record<string, unknown>, sig: unknown): boolean {
  if (typeof sig !== "string" || !sig) return false;
  const { sig: _ignored, ...unsigned } = entry;
  const expected = signOutboxEntry(cfg, unsigned);
  if (!expected || expected.length !== sig.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(sig, "utf8"));
}

const outboxLockHolders = new Map<string, { fd: number; count: number }>();
/** Lines appended by THIS process while a flush replays (set per flush). */
let flushAppendLog: { outboxPath: string; lines: string[] } | null = null;
/** Deterministic event ids for the journal intent currently replaying in flushOutboxImpl (see drivePlan). */
let replayEventIdsForFlush: readonly string[] | undefined;
function acquireOutboxLock(outboxPath: string): boolean {
  const held = outboxLockHolders.get(outboxPath);
  if (held) { held.count++; return true; }
  const lockPath = `${outboxPath}.lock`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try { writeSync(fd, String(process.pid)); fsyncSync(fd); } catch { /* owner marker is best-effort */ }
      outboxLockHolders.set(outboxPath, { fd, count: 1 });
      return true;
    } catch {
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 30000) { rmSync(lockPath, { force: true }); continue; }
      } catch { /* lock vanished; retry */ }
      sleepSyncMs(10);
    }
  }
  return false;
}
function releaseOutboxLock(outboxPath: string): void {
  const held = outboxLockHolders.get(outboxPath);
  if (!held) return;
  held.count--;
  if (held.count > 0) return;
  outboxLockHolders.delete(outboxPath);
  try { closeSync(held.fd); } catch { /* already closed */ }
  try { rmSync(`${outboxPath}.lock`, { force: true }); } catch { /* best-effort */ }
}

function toOutbox(
  cfg: AdapterConfig,
  op: string,
  args: unknown,
  error: unknown,
  opts: { quiet?: boolean; mutePersisted?: boolean } = {},
): boolean {
  // quiet: never warn. mutePersisted: a proactive durable enqueue whose
  // success is the normal path (not a failure) — warn only when the
  // entry was NOT persisted. Default failure-path callers warn on both.
  const quiet = opts.quiet ?? false;
  const quietOnPersisted = opts.mutePersisted ?? false;
  // Never persist raw child-process error text: it can embed credentials or
  // connection details. Only the error class is recorded. Entries are HMAC
  // signed so flushOutbox never executes unsigned/forged JSONL: anyone who
  // can merely write the outbox cannot inject privileged replay ops.
  const entry = {
    at: now(),
    op,
    args,
    error: error instanceof Error ? error.name || "Error" : "Error",
  };
  // F-6: mirrorEvent entries carry a unique event id (in signed args) so
  // replay identity is not merely (type, at, note).
  let effectiveArgs = args;
  if (op === "mirrorEvent" && args && typeof args === "object" && !Array.isArray(args)) {
    const a = args as Record<string, unknown>;
    if (typeof a.eventId !== "string" || !a.eventId) {
      effectiveArgs = { ...a, eventId: randomBytes(16).toString("hex") };
    }
  }
  const signedEntry = { ...entry, args: effectiveArgs };
  let line: string;
  try {
    const sig = signOutboxEntry(cfg, signedEntry);
    // F-1: never persist an unsigned entry. An invalid/empty .key yields
    // no signature and such entries can never verify in flushOutbox while
    // wedging the node; drop with a warning instead of wedging forever.
    if (!sig) {
      if (!quiet) console.warn(`[dwf-continuum-adapter] ${op} failed, NOT persisted to outbox (signing unavailable)`);
      return false;
    }
    line = JSON.stringify({ ...signedEntry, sig });
  } catch {
    if (!quiet) console.warn(`[dwf-continuum-adapter] ${op} failed, NOT persisted to outbox (signing failed)`);
    return false;
  }
  let persisted = false;
  try {
    const outboxDir = dirname(cfg.outboxPath);
    let dirStat;
    try {
      dirStat = lstatSync(outboxDir);
    } catch {
      dirStat = undefined;
    }
    if (dirStat) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("untrusted outbox directory");
      const uid0 = currentUid();
      if ((uid0 !== undefined && dirStat.uid !== uid0) || (dirStat.mode & 0o022) !== 0) throw new Error("untrusted outbox directory");
    } else {
      mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(outboxDir, 0o700);
      } catch {
        // Best-effort: mkdir's creation mode already applied.
      }
      if (!trustedOutboxDir(outboxDir)) throw new Error("untrusted outbox directory");
    }
    if (!acquireOutboxLock(cfg.outboxPath)) throw new Error("outbox lock unavailable");
    try {
      let existing;
      try {
        existing = lstatSync(cfg.outboxPath);
      } catch {
        existing = undefined;
      }
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error("untrusted outbox file");
      const fd = openSync(cfg.outboxPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      try {
        const fst = fstatSync(fd);
        const uid1 = currentUid();
        if (!fst.isFile() || (uid1 !== undefined && fst.uid !== uid1)) throw new Error("untrusted outbox file");
        fchmodSync(fd, 0o600);
        writeSync(fd, `${line}\n`);
        fsyncSync(fd);
        persisted = true;
        if (flushAppendLog && flushAppendLog.outboxPath === cfg.outboxPath) flushAppendLog.lines.push(line);
      } finally {
        closeSync(fd);
      }
    } finally {
      releaseOutboxLock(cfg.outboxPath);
    }
  } catch {
    // The outbox itself is best-effort; the warning below still fires.
  }
  if (!quiet) {
    if (persisted) {
      if (!quietOnPersisted) console.warn(`[dwf-continuum-adapter] ${op} failed, queued to outbox`);
    } else {
      console.warn(`[dwf-continuum-adapter] ${op} failed, NOT persisted to outbox (write failed)`);
    }
  }
  return persisted;
}

/**
 * Config for outbox writes even when init failed before config was
 * resolved (missing bendsql/python): only the outbox path is needed to
 * queue, so fall back to the env/default path instead of dropping work.
 */
function outboxConfig(): AdapterConfig {
  try {
    return config ?? defaultConfig();
  } catch {
    return {
      outboxPath: process.env.CONTINUUM_OUTBOX ?? join(homedir(), ".continuum", "kanbanos-continuum-outbox.jsonl"),
    } as AdapterConfig;
  }
}

/** Run one mirror op; on failure queue it in the outbox instead of throwing. */
function guarded<T>(op: string, args: unknown, run: () => T): T | undefined {
  let cfg: AdapterConfig;
  try {
    cfg = config ?? defaultConfig();
  } catch {
    return undefined;
  }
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
  while (registeredGraphs.size > MAX_REGISTERED_GRAPHS) {
    const oldest = registeredGraphs.values().next().value as string | undefined;
    if (oldest === undefined) break;
    registeredGraphs.delete(oldest);
  }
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

function ledgerCount(cfg: AdapterConfig, nodeId: string): number {
  return Number(sqlRows(cfg, `SELECT count() FROM continuum_transitions WHERE node_id = '${esc(nodeId)}'`)[0]?.[0] ?? 0);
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
const MAX_CACHED_ACTORS = 512;

function restoreOrCreateActor(cfg: AdapterConfig, nodeId: string, title?: string, owner?: string): RestoredActor {
  const cached = actors.get(nodeId);
  if (cached) {
    // Verify the cached actor against the ledger before trusting it: an
    // actor advanced past the ledger (failed INSERT) or behind it (another
    // process landed transitions) must be rebuilt from the ledger instead
    // of computing seq from diverged in-memory history.
    const ledgerLen = ledgerCount(cfg, nodeId);
    if (cached.getSnapshot().context.history.length === ledgerLen) {
      return { actor: cached, restored: false };
    }
    actors.delete(nodeId);
  }
  const k = loadKernel();
  const fresh = (): ActorLike =>
    k
      .createActor(k.phaseStateMachine, { input: { nodeId, title: title ?? nodeId, owner: owner ?? "kanbanos" } })
      .start();
  const ledgerLen = ledgerCount(cfg, nodeId);
  let actor: ActorLike;
  let restored = false;
  if (ledgerLen > 0) {
    const ledger = ledgerRows(cfg, nodeId);
    // The ledger is the source of truth whenever it is non-empty: the
    // snapshot cache is discarded (length equality alone can hide torn
    // DELETE+INSERT content) and history is rebuilt by replaying it.
    // Every replayed event must grow history by exactly one; a refusal
    // means torn/diverged ledger rows, so fail loudly (callers queue to
    // the outbox) instead of caching a silently diverged actor whose
    // history length will not match the ledger on the next restore.
    actor = fresh();
    for (const row of ledger) {
      const beforeLen = actor.getSnapshot().context.history.length;
      actor.send(ledgerEvent(row, now()));
      if (actor.getSnapshot().context.history.length !== beforeLen + 1) {
        throw new Error(`continuum ledger replay diverged for ${nodeId}`);
      }
    }
    if (actor.getSnapshot().context.history.length !== ledger.length) {
      throw new Error(`continuum ledger replay diverged for ${nodeId}`);
    }
    restored = true;
  } else {
    // Empty ledger: trust the snapshot only when it claims no history
    // (length equals the ledger length 0, e.g. a legitimately persisted
    // proposed node). A snapshot claiming history with no ledger
    // evidence (forged/torn row), or an unparseable one, is discarded.
    let snapActor: ActorLike | undefined;
    try {
      const rows = sqlRows(cfg, `SELECT snapshot FROM continuum_snapshots WHERE node_id = '${esc(nodeId)}'`);
      if (rows.length) {
        const raw = unquoteField((rows[0] as string[]).join("\t"));
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") throw new Error("malformed snapshot");
        const candidate = k.createActor(k.phaseStateMachine, { snapshot: parsed }).start();
        const snap = candidate.getSnapshot();
        if (
          String(snap.value) === "proposed" &&
          snap.context.history.length === 0 &&
          !snap.context.gateQuestion &&
          !snap.context.holdReason &&
          !snap.context.holdOrigin
        )
          snapActor = candidate;
      }
    } catch {
      snapActor = undefined;
    }
    actor = snapActor ?? fresh();
    restored = snapActor !== undefined;
  }
  if (actors.size >= MAX_CACHED_ACTORS) {
    const oldest = actors.keys().next().value as string | undefined;
    if (oldest !== undefined) actors.delete(oldest);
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

/**
 * Create the graph row and a `proposed` snapshot for a freshly created
 * run pending node (no transition): registers the graph and persists the
 * fresh actor's snapshot so `nodeState()` reports the node as existing in
 * `proposed` before its first transition. A node that already has ledger
 * history is left untouched.
 */
function ensureProposedSnapshot(cfg: AdapterConfig, nodeId: string, title?: string, owner?: string): void {
  ensureGraph(cfg, nodeId.split("/")[0] as string, title, owner);
  const { actor } = restoreOrCreateActor(cfg, nodeId, title, owner);
  if (actor.getSnapshot().context.history.length) return;
  persistSnapshot(cfg, actor, nodeId);
}

/** Expected provenance for a LAND evidence receipt (checked field-by-field). */
export interface EvidenceExpectation {
  outcome: string;
  correlationId: string;
  detail: string;
  tool?: string;
}

const RECEIPT_CALLER = "kanbanos-continuum-adapter";

function cleanField(v: string | undefined): string {
  return !v || v === "\\N" ? "" : v;
}

/**
 * Guard §4.1: a LAND ref resolves only against a real continuum_receipts row
 * whose provenance matches an explicit expectation — caller, outcome,
 * correlation/detail/tool must all match (drivePlan supplies the expectation
 * from the journal record). Row existence alone never suffices, and without
 * an expectation a LAND never resolves: generic callers (driveEvent) cannot
 * forge a landed transition from any completed-looking receipt row.
 */
function resolveEvidence(cfg: AdapterConfig, ref: string | undefined, expected?: EvidenceExpectation): boolean {
  if (!ref || !expected) return false;
  const match = /^ledger:\/\/receipts\/(.+)$/.exec(ref);
  if (!match) return false;
  const rows = sqlRows(
    cfg,
    `SELECT receipt_id, correlation_id, caller, tool, outcome, detail FROM continuum_receipts WHERE receipt_id = '${esc(match[1] as string)}'`,
  );
  if (!rows.length) return false;
  const [, correlation, caller, tool, outcome, detail] = (rows[0] as string[]).map(cleanField);
  if (caller !== RECEIPT_CALLER || !detail) return false;
  return (
    outcome === expected.outcome &&
    correlation === expected.correlationId &&
    detail === expected.detail &&
    (expected.tool === undefined || tool === expected.tool)
  );
}

/**
 * Seed one immutable evidence receipt row: INSERT only, never DELETE+replace.
 * If a row with this id already exists it must carry identical provenance,
 * otherwise seeding fails (evidence is not mutable after use). Exported for
 * scenario/proof drivers. Returns false when the seed failed (queued to
 * outbox) so callers such as flushOutbox do not count it as applied.
 */
/** Caller stamp for the exported seedReceipt: explicitly untrusted, never resolves for LAND. */
const RECEIPT_CALLER_UNVERIFIED = "kanbanos-continuum-adapter-unverified";

function seedReceiptWithCaller(
  id: string,
  tool: string,
  outcome: string,
  detail: string,
  correlationId: string,
  stamp: string,
  op: string,
): boolean {
  if (!continuumReady()) return false;
  const cfg = config as AdapterConfig;
  const safeDetail = stripTabsNewlines(detail);
  // A pre-existing row with different provenance is a permanent
  // (terminal) collision: receipts are immutable by primary key, so
  // queueing a retry could never succeed. Fail without queueing so the
  // caller dead-letters instead of retaining a poison entry forever.
  try {
    const pre = sqlRows(
      cfg,
      `SELECT receipt_id, correlation_id, caller, tool, outcome, detail FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`,
    );
    if (pre.length) {
      const [, corr, caller, etool, eoutcome, edetail] = (pre[0] as string[]).map(cleanField);
      if (caller === stamp && etool === tool && eoutcome === outcome && edetail === safeDetail && corr === correlationId) {
        return true;
      }
      console.warn(`[dwf-continuum-adapter] ${op} refused: receipt already exists with different evidence (dead-lettered)`);
      return false;
    }
  } catch {
    // Infrastructure failure on the pre-check: the guarded path below
    // queues the retry as before.
  }
  const result = guarded(op, { id, tool, outcome, detail: safeDetail, correlationId }, () => {
    const existing = sqlRows(
      cfg,
      `SELECT receipt_id, correlation_id, caller, tool, outcome, detail FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`,
    );
    if (existing.length) {
      const [, corr, caller, etool, eoutcome, edetail] = (existing[0] as string[]).map(cleanField);
      if (caller === stamp && etool === tool && eoutcome === outcome && edetail === safeDetail && corr === correlationId) {
        return true;
      }
      throw new Error("receipt already exists with different evidence");
    }
    sql(
      cfg,
      `INSERT INTO continuum_receipts (receipt_id, ts, correlation_id, caller, tool, outcome, detail) VALUES ('${esc(id)}', '${now()}', '${esc(correlationId)}', '${esc(stamp)}', '${esc(tool)}', '${esc(outcome)}', '${esc(safeDetail)}')`,
    );
    return true;
  });
  return result === true;
}

/**
 * Trusted seeding used only by drivePlan (journal-derived provenance:
 * fixed tool, `completed` outcome, correlation/detail built from the
 * journal record) and by HMAC-verified outbox replay of those entries.
 * Not exported: in-process callers cannot stamp the trusted caller.
 */
function seedTrustedReceipt(id: string, tool: string, outcome: string, detail: string, correlationId = ""): boolean {
  return seedReceiptWithCaller(id, tool, outcome, detail, correlationId, RECEIPT_CALLER, "seedReceipt");
}

/**
 * Exported seeding for scenario/proof drivers. Stamps the unverified
 * caller, never the trusted adapter caller, so receipts seeded through
 * this surface can never resolve as LAND evidence on caller-supplied
 * tool/outcome/detail. Returns false when seeding failed (queued).
 */
export function seedReceipt(id: string, tool: string, outcome: string, detail: string, correlationId = ""): boolean {
  return seedReceiptWithCaller(id, tool, outcome, detail, correlationId, RECEIPT_CALLER_UNVERIFIED, "seedReceiptUntrusted");
}

/**
 * The driver discipline for one node (SPEC §6). Never throws: a machine
 * refusal or an unresolved LAND ref returns `{ refused: true, why }` and
 * mirrors nothing; an infrastructure failure is queued to the outbox and
 * reported as a refusal with the error as its reason.
 */
/** Events only the journal planner (drivePlan, trusted) or an explicitly authorised scenario driver may mint via the exported surface. */
const PRIVILEGED_EVENT_TYPES: ReadonlySet<ContinuumEvent["type"]> = new Set([
  "GATE",
  "GATE_APPROVE",
  "GATE_REJECT",
  "BLOCK",
  "HOLD",
  "RESUME",
  "REPROPOSE",
  "LAND",
]);

export function mirrorEvent(
  nodeId: string,
  event: ContinuumEvent,
  title?: string,
  owner?: string,
  expectedEvidence?: EvidenceExpectation,
): MirrorResult {
  // The exported surface must not be a bypass of driveEvent's scenario
  // gate: in-process callers get no privileged shapes (GATE_APPROVE a
  // gated node, BLOCK/HOLD/RESUME/REPROPOSE any node, LAND behind
  // caller-supplied expected evidence) unless the scenario driver has
  // explicitly authorised this process. drivePlan/flushOutbox call
  // mirrorEventImpl directly (not exported), so journal-derived plans
  // and HMAC-verified replays are unaffected.
  if (
    PRIVILEGED_EVENT_TYPES.has(event.type) &&
    process.env.KANBANOS_CONTINUUM_SCENARIO !== "1"
  ) {
    return {
      nodeId,
      event: event.type,
      refused: true,
      why: `mirrorEvent ${event.type} requires scenario authorisation (KANBANOS_CONTINUUM_SCENARIO=1)`,
    };
  }
  return mirrorEventImpl(nodeId, event, title, owner, expectedEvidence, false);
}

function hasPendingOutboxForNode(cfg: AdapterConfig, nodeId: string): boolean {
  try {
    const lines = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((l) => l.trim());
    for (const line of lines) {
      try {
        const e = JSON.parse(line) as {
          op?: string;
          sig?: unknown;
          args?: {
            nodeId?: string;
            runId?: string;
            record?: { runId?: string; siteId?: string; ordinal?: number };
          };
        };
        // F-1: unsigned/forged lines must not gate live events for a node.
        if (!verifyOutboxEntry(cfg, e as unknown as Record<string, unknown>, e.sig)) continue;
        const a = e.args;
        if (!a) continue;
        if (e.op === "mirrorEvent" && a.nodeId === nodeId) return true;
        if (e.op === "mirrorRunCreate" && a.record?.runId && deriveRunNodeId(a.record.runId) === nodeId) return true;
        if (e.op === "mirrorRunStatus" && a.runId && deriveRunNodeId(a.runId) === nodeId) return true;
        if (
          e.op === "mirrorNodeTransition" &&
          a.record &&
          deriveNodeId(a.record.runId ?? "", a.record.siteId ?? "", a.record.ordinal ?? 0) === nodeId
        )
          return true;
      } catch {
        // Unparseable lines are retained by flushOutbox; they never gate ordering.
      }
    }
  } catch {
    return false;
  }
  return false;
}

function mirrorEventImpl(
  nodeId: string,
  event: ContinuumEvent,
  title?: string,
  owner?: string,
  expectedEvidence?: EvidenceExpectation,
  replay: boolean,
  replayEventId?: string,
): MirrorResult {
  const base: MirrorResult = { nodeId, event: event.type, refused: true };
  if (!continuumReady() && isEnabled()) initContinuumAdapter();
  // Free-text fields must not contain tabs/newlines or they corrupt TSV
  // ledger rows and replay history; sanitise once, before actor or SQL.
  const safeEvent: ContinuumEvent = (() => {
    switch (event.type) {
      case "GATE":
        return { ...event, question: stripTabsNewlines(event.question) };
      case "GATE_REJECT":
      case "HOLD":
      case "BLOCK":
        return { ...event, reason: stripTabsNewlines(event.reason) };
      case "GATE_APPROVE":
      case "REPROPOSE":
        return event.note ? { ...event, note: stripTabsNewlines(event.note) } : event;
      case "LAND":
        return { ...event, evidenceRef: stripTabsNewlines(event.evidenceRef) };
      default:
        return event;
    }
  })();
  if (!continuumReady()) {
    if (isEnabled()) {
      // Enabled but the plane is down at process start: store-and-forward
      // instead of dropping the transition (the journal hook discards
      // this result, so queueing must happen here).
      toOutbox(
        outboxConfig(),
        "mirrorEvent",
        { nodeId, event: safeEvent, ...(replayEventId ? { eventId: replayEventId } : {}), ...(expectedEvidence ? { expectedEvidence } : {}) },
        new Error("continuum adapter not initialised"),
      );
      return { ...base, why: "kanbanos continuum adapter not initialised; queued to outbox", queued: true };
    }
    return { ...base, why: "kanbanos continuum adapter disabled or not initialised" };
  }
  const cfg = config as AdapterConfig;
  // Ordering: never drive live past a not-yet-replayed outbox entry for
  // this node (a queued ACTIVATE would make a live LAND machine-refuse
  // and be dropped). Queue behind it instead; flushOutbox replays in
  // file order, so the queued entries land in sequence.
  if (!replay && !flushingOutbox && hasPendingOutboxForNode(cfg, nodeId)) {
    toOutbox(
      cfg,
      "mirrorEvent",
      { nodeId, event: safeEvent, ...(expectedEvidence ? { expectedEvidence } : {}) },
      new Error("queued behind pending outbox entries for ordering"),
    );
    return { ...base, queued: true, why: "queued behind pending outbox entries to preserve ordering" };
  }
  // F-6: live calls mint a unique event id (recorded with the transition
  // and carried into any queued entry); replay of a queued entry reuses
  // its id. Legacy replay entries without an id keep payload matching.
  const callEventId = replayEventId ?? (!replay ? randomBytes(16).toString("hex") : undefined);
  const result = guarded(
    "mirrorEvent",
    { nodeId, event: safeEvent, ...(callEventId ? { eventId: callEventId } : {}), ...(expectedEvidence ? { expectedEvidence } : {}) },
    (): MirrorResult => {
    const event = safeEvent;
    ensureGraph(cfg, nodeId.split("/")[0] as string, title, owner);
    // LAND evidence resolves BEFORE the actor is touched (guard §4.1).
    if (event.type === "LAND" && !resolveEvidence(cfg, event.evidenceRef, expectedEvidence)) {
      return { ...base, why: `evidence ref does not resolve: ${event.evidenceRef || "(empty)"}` };
    }
    const { actor } = restoreOrCreateActor(cfg, nodeId, title, owner);
    const beforeHistory = actor.getSnapshot().context.history;
    const lastApplied = beforeHistory[beforeHistory.length - 1];
    // Idempotent replay: an actor restored from the ledger whose last
    // record is exactly this event means a prior attempt already inserted
    // the transition (seq = history length, UNIQUE(node_id, seq)) but
    // failed before publish/persist finished. Resume from that seq:
    // publish once, persist the snapshot, and do not re-drive, re-insert,
    // or re-publish a duplicate transition.
    // The shortcut must key on the full payload, not just type+at: a
    // distinct HOLD/GATE/GATE_APPROVE with the same timestamp but a
    // different reason/question/note is a NEW event the machine must
    // refuse or accept on its merits, not a replay of the last record.
    const expectedNote = ((): string => {
      switch (event.type) {
        case "LAND":
          return event.evidenceRef;
        case "GATE":
          return event.question;
        case "HOLD":
        case "BLOCK":
        case "GATE_REJECT":
          return event.reason;
        case "GATE_APPROVE":
        case "REPROPOSE":
          return event.note ?? "";
        default:
          return "";
      }
    })();
    const legacyReplay = replay && !replayEventId;
    if (replay && replayEventId) {
      const idRows = sqlRows(cfg, `SELECT seq FROM continuum_event_ids WHERE event_id = '${esc(replayEventId)}' AND node_id = '${esc(nodeId)}'`);
      const appliedSeq = idRows.length ? Number((idRows[0] as string[])[0]) : 0;
      const appliedRec = appliedSeq > 0 ? beforeHistory[appliedSeq - 1] : undefined;
      // Identity is the event_id row, not the replanned timestamp: a
      // replayed journal intent replans with at=now(), so requiring
      // appliedRec.at === event.at would miss the resume shortcut after
      // a crash between COMMIT and publish. The applied record carries
      // the original `at` into the resumed publish payload.
      if (appliedRec && appliedRec.event === event.type && (appliedRec.note ?? "") === expectedNote) {
        try {
          publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: appliedSeq, ...appliedRec });
          persistSnapshot(cfg, actor, nodeId);
        } catch (error) {
          actors.delete(nodeId);
          throw error;
        }
        return { nodeId, event: event.type, refused: false, seq: appliedSeq, toState: appliedRec.to };
      }
      // No event-id row: identity is unproven. A payload-only match
      // against an earlier record must NOT backfill this eventId to that
      // seq (a distinct queued event can coincide on event/at/note);
      // fall through and drive the machine on its merits.
    }
    // Legacy replay (no eventId) and live calls never short-circuit on
    // payload coincidence: without a continuum_event_ids row, an exact
    // (event, at, note) match cannot distinguish this entry from an
    // earlier distinct transition, so the machine decides on its merits.
    void legacyReplay;
    void lastApplied;
    const before = beforeHistory.length;
    actor.send(event);
    const history = actor.getSnapshot().context.history;
    if (history.length === before) {
      // The machine refused this event from the current state. If the
      // exact event is already in the ledger history at an earlier seq,
      // this is a replay of a transition whose publish failed before a
      // later transition for the same node succeeded (an outbox entry
      // from that failure): publish the historical ledger record by seq
      // instead of retaining the entry forever as a poison refusal. A
      // genuinely new identical event is unaffected — the send above
      // would have grown history and taken the normal path.
      // No payload fallback (pre-send or post-refusal): only a
      // continuum_event_ids row proves this entry was already applied.
      // A same-payload record from another transition must never be
      // re-published for, or supersede, this entry.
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
    try {
      sql(
        cfg,
        `BEGIN TRANSACTION; INSERT INTO continuum_transitions (node_id, graph_id, seq, from_state, to_state, event, origin_state, evidence_ref, at, note) VALUES ('${esc(nodeId)}', '${esc(nodeId.split("/")[0] as string)}', ${history.length}, '${esc(rec.from)}', '${esc(rec.to)}', '${esc(rec.event)}', ${origin ? `'${esc(origin)}'` : "NULL"}, ${evidenceRef ? `'${esc(evidenceRef)}'` : "NULL"}, '${esc(rec.at)}', '${esc(rec.note ?? "")}'); ${snapshotStatements(cfg, actor, nodeId)}${callEventId ? `; INSERT INTO continuum_event_ids (event_id, node_id, seq) VALUES ('${esc(callEventId)}', '${esc(nodeId)}', ${history.length})` : ""}; COMMIT`,
      );
      publish(cfg, `continuum.machine.${nodeId}`, { node_id: nodeId, seq: history.length, ...rec });
    } catch (error) {
      // The ledger did not land this transition: evict the advanced actor
      // so the next event rebuilds from the ledger instead of computing
      // seq from diverged in-memory history.
      actors.delete(nodeId);
      throw error;
    }
    return { nodeId, event: event.type, refused: false, seq: history.length, toState: rec.to };
  });
  return result ?? { ...base, why: "mirror failed; queued to outbox", queued: true };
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
  // Enabled but still not ready: do not refuse-and-drop here (the journal
  // hooks discard results). drivePlan below queues the planned events to
  // the outbox so transitions attempted while the plane is down at
  // process start are store-and-forwarded and replayed by flushOutbox.
  return undefined;
}

function drivePlan(
  nodeId: string,
  plan: MappingPlan,
  land: { receiptId: string; tool: string; outcome: string; detail: string; correlationId: string } | undefined,
  title?: string,
  owner?: string,
): MirrorResult[] {
  // Deterministic per-index event ids for an outbox-intent replay (set by
  // flushOutboxImpl from the signed intent line): the same line replays
  // with the same ids, so a crash after the transition transaction COMMIT
  // but before JetStream publish resumes via the continuum_event_ids
  // shortcut instead of minting a fresh id and being machine-refused.
  const replayEventIds = replayEventIdsForFlush;
  const eventArgs = (index: number, node: string, ev: ContinuumEvent, expectedEvidence?: EvidenceExpectation) => ({
    nodeId: node,
    event: ev,
    ...(replayEventIds?.[index] ? { eventId: replayEventIds[index] } : {}),
    ...(expectedEvidence ? { expectedEvidence } : {}),
  });
  if (plan.kind === "refused") {
    return [{ nodeId, event: plan.event, refused: true, why: plan.why }];
  }
  if (plan.kind === "noop") {
    return [{ nodeId, event: "NOOP", refused: false, noop: true, why: plan.why }];
  }
  if (!continuumReady()) {
    // Plane down at process start: queue every planned event (seeding the
    // LAND receipt first) instead of dropping the transition, so
    // flushOutbox can replay the plan in order once the plane recovers.
    const cfg = outboxConfig();
    const queuedResults: MirrorResult[] = [];
    for (const [index, kernelEvent] of plan.events.entries()) {
      if (kernelEvent.type === "LAND" && land) {
        const expectedEvidence: EvidenceExpectation = {
          outcome: land.outcome,
          correlationId: land.correlationId,
          detail: stripTabsNewlines(land.detail),
          tool: land.tool,
        };
        const landEvent: ContinuumEvent = { ...kernelEvent, evidenceRef: `ledger://receipts/${land.receiptId}` };
        toOutbox(
          cfg,
          "seedReceipt",
          { id: land.receiptId, tool: land.tool, outcome: land.outcome, detail: stripTabsNewlines(land.detail), correlationId: land.correlationId },
          new Error("continuum adapter not initialised"),
        );
        toOutbox(cfg, "mirrorEvent", eventArgs(index, nodeId, landEvent, expectedEvidence), new Error("continuum adapter not initialised"));
        queuedResults.push({ nodeId, event: "LAND", refused: true, queued: true, why: "kanbanos continuum adapter not initialised; queued to outbox" });
      } else {
        toOutbox(cfg, "mirrorEvent", eventArgs(index, nodeId, kernelEvent), new Error("continuum adapter not initialised"));
        queuedResults.push({ nodeId, event: kernelEvent.type, refused: true, queued: true, why: "kanbanos continuum adapter not initialised; queued to outbox" });
      }
    }
    return queuedResults;
  }
  // Queue every remaining planned event (in plan order, seeding any
  // LAND receipt first) instead of driving it live against the
  // still-unadvanced actor: a live drive would machine-refuse and be
  // dropped, permanently losing the terminal LAND/HOLD. flushOutbox
  // replays the queued sequence in order once the plane recovers.
  const queueRemaining = (fromIndex: number): MirrorResult[] => {
    const cfg = config ?? outboxConfig();
    const queuedResults: MirrorResult[] = [];
    for (let i = fromIndex; i < plan.events.length; i++) {
      const kernelEvent = plan.events[i] as ContinuumEvent;
      if (kernelEvent.type === "LAND" && land) {
        const expectedEvidence: EvidenceExpectation = {
          outcome: land.outcome,
          correlationId: land.correlationId,
          detail: stripTabsNewlines(land.detail),
          tool: land.tool,
        };
        const landEvent: ContinuumEvent = { ...kernelEvent, evidenceRef: `ledger://receipts/${land.receiptId}` };
        toOutbox(
          cfg,
          "seedReceipt",
          { id: land.receiptId, tool: land.tool, outcome: land.outcome, detail: stripTabsNewlines(land.detail), correlationId: land.correlationId },
          new Error("queued behind earlier planned event"),
        );
        toOutbox(cfg, "mirrorEvent", eventArgs(i, nodeId, landEvent, expectedEvidence), new Error("queued behind earlier planned event"));
        queuedResults.push({ nodeId, event: "LAND", refused: true, queued: true, why: "queued behind earlier planned event; queued to outbox" });
      } else {
        toOutbox(cfg, "mirrorEvent", eventArgs(i, nodeId, kernelEvent), new Error("queued behind earlier planned event"));
        queuedResults.push({ nodeId, event: kernelEvent.type, refused: true, queued: true, why: "queued behind earlier planned event; queued to outbox" });
      }
    }
    return queuedResults;
  };
  const results: MirrorResult[] = [];
  for (let index = 0; index < plan.events.length; index++) {
    const kernelEvent = plan.events[index] as ContinuumEvent;
    if (kernelEvent.type === "LAND" && land) {
      // Guard §4.1: seed the receipt citing the local evidence BEFORE the
      // LAND, then land behind it. If seeding failed, queue the LAND itself
      // (a mirrorEvent refusal is returned, not queued, so without this the
      // completion could never be replayed after the seed lands).
      const expectedEvidence: EvidenceExpectation = {
        outcome: land.outcome,
        correlationId: land.correlationId,
        detail: stripTabsNewlines(land.detail),
        tool: land.tool,
      };
      const landEvent: ContinuumEvent = { ...kernelEvent, evidenceRef: `ledger://receipts/${land.receiptId}` };
      if (!seedTrustedReceipt(land.receiptId, land.tool, land.outcome, land.detail, land.correlationId)) {
        toOutbox(
          config ?? defaultConfig(),
          "mirrorEvent",
          eventArgs(index, nodeId, landEvent, expectedEvidence),
          new Error("seedReceipt failed"),
        );
        results.push({ nodeId, event: "LAND", refused: true, queued: true, why: "evidence seed failed; LAND queued to outbox" });
        results.push(...queueRemaining(index + 1));
        break;
      }
      const landResult = mirrorEventImpl(nodeId, landEvent, title, owner, expectedEvidence, replayEventIds !== undefined, replayEventIds?.[index]);
      results.push(landResult);
      if (landResult.queued) {
        results.push(...queueRemaining(index + 1));
        break;
      }
    } else {
      const result = mirrorEventImpl(nodeId, kernelEvent, title, owner, undefined, replayEventIds !== undefined, replayEventIds?.[index]);
      results.push(result);
      // Infrastructure failure of this event was queued by guarded():
      // driving the next planned event against the still-unadvanced
      // actor would lose it to a machine refusal (and, for LAND, leave
      // an orphan seeded receipt), so queue the rest of the plan
      // behind it instead of dropping the terminal event.
      if (result.queued) {
        results.push(...queueRemaining(index + 1));
        break;
      }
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
    const owner = "kanbanos";
    if (plan.kind === "noop") {
      // Pending create: no transition, but the node must exist in
      // `proposed` — register the graph and persist its snapshot (queued
      // as ensureProposed when the plane is down).
      if (!continuumReady()) {
        toOutbox(outboxConfig(), "ensureProposed", { nodeId, title, owner }, new Error("continuum adapter not initialised"));
        return [{ nodeId, event: "CREATE", refused: true, noop: true, queued: true, why: "kanbanos continuum adapter not initialised; proposed creation queued to outbox" }];
      }
      const cfg = config as AdapterConfig;
      const created = guarded("ensureProposed", { nodeId, title, owner }, () => {
        ensureProposedSnapshot(cfg, nodeId, title, owner);
        return true;
      });
      if (created) {
        return [{ nodeId, event: "CREATE", refused: false, noop: true, seq: 0, toState: "proposed", why: plan.why }];
      }
      return [{ nodeId, event: "CREATE", refused: true, noop: true, queued: true, why: "proposed creation failed; queued to outbox" }];
    }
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
  // Privileged shapes are scenario-only: GATE_APPROVE needs explicit
  // scenario authorisation, and LAND through driveEvent never resolves
  // (no expected evidence provenance is supplied here — landed
  // transitions go through the journal mirror's drivePlan).
  if (
    (event.type === "GATE_APPROVE" || event.type === "LAND") &&
    process.env.KANBANOS_CONTINUUM_SCENARIO !== "1"
  ) {
    return {
      nodeId,
      event: event.type,
      refused: true,
      why: `driveEvent ${event.type} requires scenario authorisation (KANBANOS_CONTINUUM_SCENARIO=1)`,
    };
  }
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
    // starts_with avoids LIKE escape semantics; use esc() (NUL-strip +
    // quote-doubling) like every other literal here.
    const prefixLiteral = esc(prefix);
    const rows = sqlRows(
      cfg,
      `SELECT node_id, state, gate_question, hold_reason, hold_origin FROM continuum_snapshots WHERE starts_with(node_id, '${prefixLiteral}') AND state IN ('held', 'gated') ORDER BY node_id`,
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
  if (flushingOutbox) return { flushed: 0, remaining: 0 };
  flushingOutbox = true;
  try {
    return flushOutboxImpl();
  } finally {
    flushingOutbox = false;
  }
}

function receiptExists(cfg: AdapterConfig, id: string): boolean {
  try {
    return sqlRows(cfg, `SELECT receipt_id FROM continuum_receipts WHERE receipt_id = '${esc(id)}'`).length > 0;
  } catch {
    return false;
  }
}

/**
 * True when a refused LAND can never resolve on retry: no expected
 * provenance was supplied (generic LANDs never resolve), or the receipt
 * row exists but does not match the expectation (immutable id reuse).
 * A simply-missing receipt with an expectation is transient (its seed
 * entry may land on a later flush) and stays queued.
 */
function evidenceRefusalIsTerminal(
  cfg: AdapterConfig,
  event: ContinuumEvent,
  expected?: EvidenceExpectation,
): boolean {
  if (event.type !== "LAND") return false;
  if (!expected) return true;
  if (resolveEvidence(cfg, event.evidenceRef, expected)) return false;
  const match = /^ledger:\/\/receipts\/(.+)$/.exec(event.evidenceRef);
  return match !== null && receiptExists(cfg, match[1] as string);
}

function flushOutboxImpl(): { flushed: number; remaining: number } {
  // Resolve config when unset (fresh process, or init failed earlier):
  // try init once, then fall back to the outbox-only config so queued
  // entries are at least counted instead of reported as already gone.
  // Config may be resolved while the schema never applied (transient
  // Databend outage at startup): retry init (hence ensureSchema) even
  // when config is set, instead of returning early forever below.
  if (!continuumReady() && isEnabled()) initContinuumAdapter();
  const cfg = config ?? outboxConfig();
  let lines: string[] = [];
  try {
    lines = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((line) => line.trim());
  } catch {
    return { flushed: 0, remaining: 0 };
  }
  // Not ready (config resolved but schema not applied, or disabled):
  // replaying would requeue mirrorEvents under fresh ids and duplicate
  // every pending entry on each flush. Leave the outbox untouched.
  if (!continuumReady()) return { flushed: 0, remaining: lines.length };
  const remaining: string[] = [];
  const failedNodes = new Set<string>();
  let flushed = 0;
  flushAppendLog = { outboxPath: cfg.outboxPath, lines: [] };
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as {
        op: string;
        sig?: string;
        args: {
          nodeId?: string;
          eventId?: string;
          event?: ContinuumEvent;
          expectedEvidence?: EvidenceExpectation;
          prefix?: string;
          id?: string;
          tool?: string;
          outcome?: string;
          detail?: string;
          correlationId?: string;
          record?: RunRecord | NodeRecord;
          previous?: NodeRecord;
          runId?: string;
          from?: string;
          to?: string;
          scriptHash?: string;
          reason?: string;
          title?: string;
          owner?: string;
        };
      };
      // Never execute unsigned/forged JSONL: only HMAC-signed entries this
      // process (or a sibling with the owner-only key) wrote may replay.
      if (!verifyOutboxEntry(cfg, entry as unknown as Record<string, unknown>, entry.sig)) {
        remaining.push(line);
      } else if (entry.op === "mirrorEvent" && entry.args.nodeId && entry.args.event) {
        if (failedNodes.has(entry.args.nodeId)) {
          // Ordering: an earlier entry for this node failed this flush;
          // do not drive later events out of order against it.
          remaining.push(line);
        } else {
          // Only a confirmed success drops the entry: a refusal (infra
          // failure queued again, receipt still missing, machine refusal)
          // keeps it instead of silently losing the transition.
          const res = mirrorEventImpl(entry.args.nodeId, entry.args.event, undefined, undefined, entry.args.expectedEvidence, true, entry.args.eventId);
          if (!res.refused && !res.queued) flushed++;
          else if (res.queued) {
            failedNodes.add(entry.args.nodeId);
            remaining.push(line);
          } else if (
            res.why?.startsWith("machine refused") ||
            (res.why?.startsWith("evidence ref does not resolve") &&
              evidenceRefusalIsTerminal(cfg, entry.args.event, entry.args.expectedEvidence))
          ) {
            // Dead-letter: a terminal refusal in-order can never succeed
            // on retry. Drop the entry (do not block the node) instead
            // of wedging all later live events behind it forever.
            console.warn(`[dwf-continuum-adapter] dead-lettered ${entry.op} for ${entry.args.nodeId}: ${res.why}`);
          } else {
            failedNodes.add(entry.args.nodeId);
            remaining.push(line);
          }
        }
      } else if (
        (entry.op === "mirrorRunCreate" && entry.args.record) ||
        (entry.op === "mirrorRunStatus" && entry.args.runId && entry.args.to) ||
        (entry.op === "mirrorNodeTransition" && entry.args.record)
      ) {
        const intentNodeId =
          entry.op === "mirrorNodeTransition"
            ? deriveNodeId(
                (entry.args.record as NodeRecord).runId ?? "",
                (entry.args.record as NodeRecord).siteId ?? "",
                (entry.args.record as NodeRecord).ordinal ?? 0,
              )
            : deriveRunNodeId(
                entry.op === "mirrorRunCreate"
                  ? (entry.args.record as RunRecord).runId
                  : (entry.args.runId as string),
              );
        if (failedNodes.has(intentNodeId)) {
          remaining.push(line);
        } else {
          // Same signed intent line -> same deterministic event ids on
          // every replay, so a COMMIT-then-crash-before-publish resumes
          // via continuum_event_ids instead of dead-lettering as a dup.
          replayEventIdsForFlush = Array.from({ length: 4 }, (_, i) =>
            createHash("sha256").update(`${line}\0${i}`).digest("hex"),
          );
          const results =
            entry.op === "mirrorRunCreate"
              ? mirrorRunCreate(entry.args.record as RunRecord)
              : entry.op === "mirrorRunStatus"
                ? mirrorRunStatus(entry.args.runId as string, entry.args.from, entry.args.to as string, {
                    scriptHash: entry.args.scriptHash,
                    reason: entry.args.reason,
                  })
                : mirrorNodeTransition(entry.args.record as NodeRecord, entry.args.previous);
          replayEventIdsForFlush = undefined;
          // Consumed only when every sub-result landed or was durably
          // queued; a refused-not-queued sub-result would be lost and
          // must keep the intent (and block later entries for the node).
          if (results.some((r) => r.refused && !r.queued)) {
            // Dead-letter terminal refusals (machine refusal / plan
            // refusal / unresolvable evidence): retaining them would
            // block every later entry for this node forever. Queued
            // sub-results are infra-transient and handled below.
            console.warn(`[dwf-continuum-adapter] dead-lettered ${entry.op} for ${intentNodeId}`);
          } else {
            // F-2: sub-results queued during this flush (freshAppended)
            // precede later entries for this node; block them here and
            // in the rewrite ordering below.
            if (results.some((r) => r.queued)) failedNodes.add(intentNodeId);
            flushed++;
          }
        }
      } else if (entry.op === "seedReceipt" && entry.args.id) {
        // HMAC-verified above: only drivePlan's trusted journal-derived
        // seeding is queued under this op, so replay stamps the trusted caller.
        if (
          seedTrustedReceipt(
            entry.args.id,
            entry.args.tool ?? "",
            entry.args.outcome ?? "",
            entry.args.detail ?? "",
            entry.args.correlationId ?? "",
          )
        )
          flushed++;
        else if (receiptExists(cfg, entry.args.id)) {
          console.warn(`[dwf-continuum-adapter] dead-lettered seedReceipt for ${entry.args.id}: receipt exists with different evidence`);
        } else remaining.push(line);
      } else if (entry.op === "seedReceiptUntrusted" && entry.args.id) {
        if (
          seedReceipt(
            entry.args.id,
            entry.args.tool ?? "",
            entry.args.outcome ?? "",
            entry.args.detail ?? "",
            entry.args.correlationId ?? "",
          )
        )
          flushed++;
        else if (receiptExists(cfg, entry.args.id)) {
          console.warn(`[dwf-continuum-adapter] dead-lettered seedReceiptUntrusted for ${entry.args.id}: receipt exists with different evidence`);
        } else remaining.push(line);
      } else if (entry.op === "ensureProposed" && entry.args.nodeId) {
        ensureProposedSnapshot(cfg, entry.args.nodeId, entry.args.title, entry.args.owner);
        flushed++;
      } else if (entry.op === "ensureSchema") {
        try {
          ensureSchema(cfg);
          flushed++;
        } catch {
          remaining.push(line);
        }
      } else if (entry.op === "board") {
        board(entry.args.prefix ?? "");
        flushed++;
      } else if (entry.op === "nodeState" && entry.args.nodeId) {
        nodeState(entry.args.nodeId);
        flushed++;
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
  const selfAppended = flushAppendLog?.outboxPath === cfg.outboxPath ? flushAppendLog.lines : [];
  flushAppendLog = null;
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
  // Deduplicate on the full signed line (including at/sig/eventId in
  // args), not op+args: distinct intents with identical op+args (e.g.
  // repeated same-status backfills) each carry their own signed line
  // and must not collapse into one another.
  // Collapse a during-flush re-queue of a retained entry (fresh at/sig,
  // same op+args identity — mirrorEvent args carry the eventId) instead
  // of growing the outbox by one signed copy per flush.
  const keyOf = (l: string): string => {
    try {
      const parsed = JSON.parse(l) as { op?: string; args?: unknown };
      // Canonical key order: drivePlan-queued LAND entries serialize args
      // as nodeId,event,expectedEvidence,eventId (toOutbox appends
      // eventId last) while guarded requeues serialize
      // nodeId,event,eventId,expectedEvidence — raw JSON.stringify keys
      // never match, so dedup must sort object keys recursively.
      const stable = (v: unknown): string =>
        Array.isArray(v)
          ? `[${v.map(stable).join(",")}]`
          : v !== null && typeof v === "object"
            ? `{${Object.keys(v as Record<string, unknown>)
                .sort()
                .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
                .join(",")}}`
            : (JSON.stringify(v) ?? "null");
      return `${parsed.op ?? ""}|${stable(parsed.args ?? null)}`;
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
  // Entries appended during the flush split by origin: sub-events this
  // process re-queued while replaying an earlier intent logically
  // precede retained later entries for the same node; appends by
  // another process during the flush are later entries and must stay
  // after every retained entry. flushAppendLog (recorded in toOutbox)
  // distinguishes the two; blindly prepending all appended lines would
  // reorder an external later entry ahead of retained earlier ones.
  const nodeIdOfLine = (l: string): string | null => {
    try {
      const p = JSON.parse(l) as {
        op?: string;
        args?: { nodeId?: string; runId?: string; record?: { runId?: string; siteId?: string; ordinal?: number } };
      };
      const a = p.args ?? {};
      if (typeof a.nodeId === "string" && a.nodeId) return a.nodeId;
      if (p.op === "mirrorNodeTransition" && a.record) return deriveNodeId(a.record.runId ?? "", a.record.siteId ?? "", a.record.ordinal ?? 0);
      if (p.op === "mirrorRunCreate" && a.record?.runId) return deriveRunNodeId(a.record.runId);
      if (typeof a.runId === "string" && a.runId) return deriveRunNodeId(a.runId);
      return null;
    } catch {
      return null;
    }
  };
  const selfCounts = new Map<string, number>();
  for (const l of selfAppended) selfCounts.set(l, (selfCounts.get(l) ?? 0) + 1);
  const selfGroups = new Map<string | null, string[]>();
  const selfOrder: Array<string | null> = [];
  const externalAppended: string[] = [];
  for (const l of freshAppended) {
    const n = selfCounts.get(l) ?? 0;
    if (n <= 0) {
      externalAppended.push(l);
      continue;
    }
    selfCounts.set(l, n - 1);
    const nid = nodeIdOfLine(l);
    if (!selfGroups.has(nid)) {
      selfGroups.set(nid, []);
      selfOrder.push(nid);
    }
    (selfGroups.get(nid) as string[]).push(l);
  }
  let finalLines: string[] = [];
  const emittedSelf = new Set<string | null>();
  for (const r of remaining) {
    const nid = nodeIdOfLine(r);
    if (nid !== null && selfGroups.has(nid) && !emittedSelf.has(nid)) {
      finalLines.push(...(selfGroups.get(nid) as string[]));
      emittedSelf.add(nid);
    }
    finalLines.push(r);
  }
  for (const nid of selfOrder) {
    if (!emittedSelf.has(nid)) finalLines.push(...(selfGroups.get(nid) as string[]));
  }
  finalLines.push(...externalAppended);
  // Rewrite atomically (temp file + rename in the same directory) instead
  // of truncating in place: a crash mid-rewrite must not lose retained
  // entries, and entries appended by another process since the re-read
  // above are merged in before the rename instead of being clobbered.
  const tmpPath = `${cfg.outboxPath}.flush-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let rewriteFailed = false;
  const rewriteLocked = acquireOutboxLock(cfg.outboxPath);
  try {
    if (!rewriteLocked) throw new Error("outbox lock unavailable");
    let needsRewrite = true;
    for (let attempt = 0; attempt < 3 && needsRewrite; attempt++) {
      {
        const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
        try {
          writeSync(fd, finalLines.length ? `${finalLines.join("\n")}\n` : "");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      needsRewrite = false;
      try {
        const currentNow = readFileSync(cfg.outboxPath, "utf8").split("\n").filter((l) => l.trim());
        const accounted = new Map<string, number>();
        for (const l of finalLines) accounted.set(keyOf(l), (accounted.get(keyOf(l)) ?? 0) + 1);
        const seenInitial = new Map<string, number>();
        for (const l of lines) seenInitial.set(l, (seenInitial.get(l) ?? 0) + 1);
        const extraNow: string[] = [];
        for (const l of currentNow) {
          const n = seenInitial.get(l) ?? 0;
          if (n > 0) {
            seenInitial.set(l, n - 1);
            continue;
          }
          const k = keyOf(l);
          const m = accounted.get(k) ?? 0;
          if (m > 0) accounted.set(k, m - 1);
          else extraNow.push(l);
        }
        if (extraNow.length) {
          finalLines = [...finalLines, ...extraNow];
          needsRewrite = true;
        }
      } catch {
        // Original file unreadable: rename the temp copy as-is.
      }
    }
    // F-3: never install a stale temp file unchecked (appends after the
    // final re-read would be lost); abort the rewrite and keep the
    // original (at-least-once replay on the next flush) instead.
    if (needsRewrite) throw new Error("outbox rewrite raced appends");
    renameSync(tmpPath, cfg.outboxPath);
    try {
      const dfd = openSync(dirname(cfg.outboxPath), constants.O_RDONLY);
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // Directory fsync is best-effort on platforms that reject it.
    }
  } catch {
    rewriteFailed = true;
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup; the original outbox is left intact.
    }
  } finally {
    if (rewriteLocked) releaseOutboxLock(cfg.outboxPath);
  }
  if (!rewriteFailed) {
    try {
      chmodSync(cfg.outboxPath, 0o600);
    } catch {
      // Best-effort tightening of a pre-existing file.
    }
  }
  return { flushed, remaining: rewriteFailed ? lines.length : finalLines.length };
}
