/**
 * Scenario driver for the KanbanOS dwf continuum adapter (Wave 6).
 *
 * Drives REAL dwf journal writes (a real temp SQLite DB + the real
 * `SqliteDwfJournalStore` from `dwf-journal.ts`, with
 * `KANBANOS_CONTINUUM_ADAPTER=1` so the journal hooks mirror each write)
 * against the Texas continuum plane, plus raw kernel events via the
 * adapter's `driveEvent` for the shapes dwf's vocabulary cannot mint
 * (dwf has no gate and no blocked status: GATE / GATE_APPROVE /
 * GATE_REJECT / REPROPOSE-after-reject / BLOCK, fabricated-ref LAND
 * attempts and post-land attempts are driveEvent steps and are labelled
 * as such in the drive log).
 *
 * Usage (adapter must be enabled):
 *   KANBANOS_CONTINUUM_ADAPTER=1 node dist/.../dwf-continuum-scenario.js \
 *     <conformance-drive.json> <roles.json> <proof-drive.json>
 *
 * Two graph prefixes are driven, both suffixed with the run's UTC
 * timestamp. A graph prefix is a dwf run id: kernel node ids are
 * `<run_id>/<site_id>-<ordinal>` for dwf nodes and `<run_id>/run` for the
 * run node.
 *   - conformance `kanbanos-w6-conf-<ts>`: four runs (guard / holds /
 *     block / repropose), one dwf node each — the role node ids point at
 *     those dwf nodes;
 *   - proof `kanbanos-w6-proof-<ts>`: ONE realistic dwf run driven ONLY
 *     by real store writes (no driveEvent).
 * Refusals are recorded as `{ node_id, via, label, refused: true,
 * event: "<BARE event name>", why }` entries — bare event names, no
 * qualifiers (the Wave 4/5 verifier lesson).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  applySqliteSchemaMigration,
  ensureSqliteSchemaMigrationTable,
} from "@kanbanos/shared/sqlite-migrations";
import type { NodeKind, NodeRecord, RunRecord } from "@kanbanos/dynamic-workflow";
import { SQLITE_MIGRATIONS } from "../migrations.js";
import { createDwfJournalStore } from "./dwf-journal.js";
import {
  deriveNodeId,
  deriveRunNodeId,
  driveEvent,
  flushPendingMirrors,
  initContinuumAdapter,
  isEnabled,
  nodeState,
  type ContinuumEvent,
  type MirrorResult,
} from "./dwf-continuum-adapter.js";

const now = (): string => new Date().toISOString();
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
const GRAPH = `kanbanos-w6-conf-${stamp}`;
const PROOF = `kanbanos-w6-proof-${stamp}`;
const TITLE = "kanbanos wave6 scenario";
const OWNER = "kanbanos";

// --- real store on a temp SQLite DB ---------------------------------------

const dbDir = mkdtempSync(join(tmpdir(), "kanbanos-w6-scenario-"));
const db = new DatabaseSync(join(dbDir, "dwf.sqlite"));
db.exec("BEGIN IMMEDIATE");
ensureSqliteSchemaMigrationTable(db);
for (const migration of SQLITE_MIGRATIONS) applySqliteSchemaMigration(db, migration);
db.exec("COMMIT");
const store = createDwfJournalStore(db);

interface Step {
  node_id: string;
  via: string;
  [key: string]: unknown;
}

interface NodeLog {
  node_id: string;
  role: string;
  steps: Step[];
  final: Record<string, unknown>;
}

/** One step per result; a refusal ALSO gets a bare-name refusal entry. */
function recordResult(steps: Step[], nodeId: string, via: string, label: string, r: MirrorResult): void {
  steps.push({
    node_id: nodeId,
    via,
    label,
    event: r.event,
    refused: r.refused,
    ...(r.why ? { why: r.why } : {}),
    ...(r.seq !== undefined ? { seq: r.seq } : {}),
    ...(r.toState ? { to_state: r.toState } : {}),
    ...(r.noop ? { noop: true } : {}),
  });
  if (r.refused) {
    steps.push({ node_id: nodeId, via, label, refused: true, event: r.event, why: r.why ?? "" });
  }
}

function driveRaw(steps: Step[], nodeId: string, event: ContinuumEvent, label: string): MirrorResult {
  const r = driveEvent(nodeId, TITLE, OWNER, event);
  recordResult(steps, nodeId, "driveEvent", label, r);
  return r;
}

// The journal hooks mirror internally and return nothing, so real writes
// are recorded as local-write steps; their kernel effect is read back
// from the ledger via nodeState() at the end of each walk.
function createRun(steps: Step[], runId: string): void {
  const record: RunRecord = {
    runId,
    parentSessionId: "ses-w6-scenario",
    cwd: "/tmp",
    scriptText: `// w6 scenario run ${runId}`,
    scriptHash: `sha-w6-${runId}`,
    caps: { maxConcurrency: 4 },
    spentTokens: 0,
    status: "pending",
  };
  store.createRun(record);
  flushPendingMirrors();
  steps.push({
    node_id: deriveRunNodeId(runId),
    via: "store.createRun",
    label: "createRun pending",
    event: "CREATE",
    refused: false,
    local_status: "pending",
  });
}

function updateRun(steps: Step[], runId: string, status: "running" | "completed"): void {
  store.updateRunStatus(runId, status, status === "completed" ? { result: { done: true } } : undefined);
  flushPendingMirrors();
  steps.push({
    node_id: deriveRunNodeId(runId),
    via: "store.updateRunStatus",
    label: `updateRunStatus ${status}`,
    event: "UPDATE",
    refused: false,
    local_status: status,
  });
}

function putNode(steps: Step[], runId: string, siteId: string, kind: NodeKind, status: NodeRecord["status"]): void {
  const record: NodeRecord = {
    runId,
    siteId,
    ordinal: 0,
    kind,
    inputHash: `hash-${siteId}-0`,
    status,
    ...(status === "completed" ? { result: { ok: true } } : {}),
    ...(status === "failed" ? { error: { code: "DriverError", message: `node ${siteId} failed in scenario` } } : {}),
  };
  store.putNode(record);
  flushPendingMirrors();
  steps.push({
    node_id: deriveNodeId(runId, siteId, 0),
    via: "store.putNode",
    label: `putNode ${status}`,
    event: "PUT",
    refused: false,
    local_status: status,
    kind,
  });
}

function runConformance(): { nodes: NodeLog[]; roles: Record<string, string> } {
  const nodes: NodeLog[] = [];
  const roles: Record<string, string> = {};

  // --- guard: LAND evidence guard + landed-is-final -----------------------
  {
    const runId = `${GRAPH}-guard`;
    const nodeId = deriveNodeId(runId, "guard", 0);
    roles.guard = nodeId;
    const steps: Step[] = [];
    createRun(steps, runId);
    updateRun(steps, runId, "running");
    putNode(steps, runId, "guard", "world-read", "running");
    driveRaw(steps, nodeId, { type: "LAND", at: now(), evidenceRef: "" }, "LAND empty ref");
    driveRaw(steps, nodeId, { type: "LAND", at: now(), evidenceRef: "ledger://receipts/rcpt-kanbanos-fabricated" }, "LAND fabricated ref");
    putNode(steps, runId, "guard", "world-read", "completed");
    driveRaw(steps, nodeId, { type: "ACTIVATE", at: now() }, "ACTIVATE post-land");
    driveRaw(steps, nodeId, { type: "RESUME", at: now() }, "RESUME post-land");
    nodes.push({ node_id: nodeId, role: "guard", steps, final: nodeState(nodeId) });
  }

  // --- holds: GATE -> HOLD (origin=gated) -> RESUME -> GATE_APPROVE -> LAND
  {
    const runId = `${GRAPH}-holds`;
    const nodeId = deriveNodeId(runId, "holds", 0);
    roles.holds = nodeId;
    const steps: Step[] = [];
    createRun(steps, runId);
    updateRun(steps, runId, "running");
    // Real write: an ask node admitted running -> ACTIVATE. The ask waits
    // as `running` locally; the gate exists only at the kernel level.
    putNode(steps, runId, "holds", "ask", "running");
    driveRaw(steps, nodeId, { type: "GATE", at: now(), question: "KanbanOS W6 conformance gate — proceed?" }, "GATE");
    // Real write: the ask fails while gated -> the planner drives HOLD;
    // the machine records origin=gated.
    putNode(steps, runId, "holds", "ask", "failed");
    // Real write: failed -> running plans RESUME, returning to gated.
    putNode(steps, runId, "holds", "ask", "running");
    driveRaw(steps, nodeId, { type: "GATE_APPROVE", at: now(), note: "approved in scenario" }, "GATE_APPROVE");
    putNode(steps, runId, "holds", "ask", "completed");
    nodes.push({ node_id: nodeId, role: "holds", steps, final: nodeState(nodeId) });
  }

  // --- block: ACTIVATE real; BLOCK driveEvent (dwf has no blocked
  //     status); RESUME driveEvent; LAND real ------------------------------
  {
    const runId = `${GRAPH}-block`;
    const nodeId = deriveNodeId(runId, "block", 0);
    roles.block = nodeId;
    const steps: Step[] = [];
    createRun(steps, runId);
    updateRun(steps, runId, "running");
    putNode(steps, runId, "block", "world-run", "running");
    driveRaw(steps, nodeId, { type: "BLOCK", at: now(), reason: "blocked in scenario (dwf has no blocked status)" }, "BLOCK");
    driveRaw(steps, nodeId, { type: "RESUME", at: now() }, "RESUME");
    putNode(steps, runId, "block", "world-run", "completed");
    nodes.push({ node_id: nodeId, role: "block", steps, final: nodeState(nodeId) });
  }

  // --- repropose: GATE + GATE_REJECT + REPROPOSE + ACTIVATE driveEvent;
  //     ACTIVATE (first) and LAND via real writes ---------------------------
  {
    const runId = `${GRAPH}-repropose`;
    const nodeId = deriveNodeId(runId, "repropose", 0);
    roles.repropose = nodeId;
    const steps: Step[] = [];
    createRun(steps, runId);
    updateRun(steps, runId, "running");
    putNode(steps, runId, "repropose", "world-read", "running");
    driveRaw(steps, nodeId, { type: "GATE", at: now(), question: "KanbanOS W6 conformance gate — proceed?" }, "GATE");
    driveRaw(steps, nodeId, { type: "GATE_REJECT", at: now(), reason: "scope rejected in scenario" }, "GATE_REJECT");
    driveRaw(steps, nodeId, { type: "REPROPOSE", at: now(), note: "reproposed after gate reject" }, "REPROPOSE");
    driveRaw(steps, nodeId, { type: "ACTIVATE", at: now() }, "ACTIVATE after repropose");
    putNode(steps, runId, "repropose", "world-read", "completed");
    nodes.push({ node_id: nodeId, role: "repropose", steps, final: nodeState(nodeId) });
  }

  return { nodes, roles };
}

function runProof(): NodeLog[] {
  const nodes: NodeLog[] = [];
  const steps: Step[] = [];
  createRun(steps, PROOF);
  updateRun(steps, PROOF, "running");

  const walk = (siteId: string, kind: NodeKind, role: string, path: Array<NodeRecord["status"]>): void => {
    const nodeSteps: Step[] = [];
    for (const status of path) putNode(nodeSteps, PROOF, siteId, kind, status);
    nodes.push({
      node_id: deriveNodeId(PROOF, siteId, 0),
      role,
      steps: nodeSteps,
      final: nodeState(deriveNodeId(PROOF, siteId, 0)),
    });
  };

  walk("world-read-1", "world-read", "world-read landed", ["running", "completed"]);
  walk("ask-1", "ask", "ask landed", ["running", "completed"]);
  walk("world-run-1", "world-run", "world-run held (kind=failure)", ["running", "failed"]);
  walk("world-read-2", "world-read", "left active", ["running"]);

  updateRun(steps, PROOF, "completed");
  nodes.push({
    node_id: deriveRunNodeId(PROOF),
    role: "run node landed",
    steps,
    final: nodeState(deriveRunNodeId(PROOF)),
  });
  return nodes;
}

function main(): void {
  if (!isEnabled()) throw new Error("KANBANOS_CONTINUUM_ADAPTER must be '1' to run the scenario");
  // Authorise driveEvent's privileged shapes (GATE_APPROVE) for this
  // proof driver only; LAND via driveEvent still never resolves.
  process.env.KANBANOS_CONTINUUM_SCENARIO = "1";
  initContinuumAdapter();
  const [drivePath, rolesPath, proofPath] = process.argv.slice(2);
  if (!drivePath || !rolesPath || !proofPath) {
    throw new Error("usage: dwf-continuum-scenario.js <drive.json> <roles.json> <proof.json>");
  }
  const conformance = runConformance();
  const proof = runProof();
  writeFileSync(drivePath, `${JSON.stringify({ graph_id: GRAPH, generated_at: now(), db_dir: dbDir, nodes: conformance.nodes }, null, 1)}\n`);
  writeFileSync(rolesPath, `${JSON.stringify(conformance.roles, null, 1)}\n`);
  writeFileSync(proofPath, `${JSON.stringify({ graph_id: PROOF, generated_at: now(), db_dir: dbDir, nodes: proof }, null, 1)}\n`);
  console.log(
    JSON.stringify(
      {
        graph_id: GRAPH,
        proof_graph_id: PROOF,
        conformance: conformance.nodes.map((n) => ({ node: n.node_id, state: n.final.state, transitions: n.final.transitions })),
        proof: proof.map((n) => ({ node: n.node_id, state: n.final.state, transitions: n.final.transitions })),
      },
      null,
      1,
    ),
  );
}

main();
