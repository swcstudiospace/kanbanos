/**
 * Continuum adapter pins (Graph Phase Continuum upgrade, Wave 6). The
 * pure planners are proved over the dwf run + node vocabularies against
 * kernel/adapters/kanbanos.md, the documented mapping table is proved to
 * cover the K1 session / K7 target / session_input entries (mapping
 * entries only — no hooks are wired into those surfaces this wave), and
 * the disabled-adapter test pins the strangler seam: with
 * KANBANOS_CONTINUUM_ADAPTER unset the mirrors are inert and never throw.
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAPPING_TABLE,
  NODE_STATUSES,
  RUN_STATUSES,
  SESSION_INPUT_STATE_MAP,
  SESSION_STATE_MAP,
  TARGET_STATE_MAP,
  deriveNodeId,
  deriveRunNodeId,
  initContinuumAdapter,
  isEnabled,
  kernelStateForNode,
  kernelStateForRun,
  mirrorEvent,
  mirrorNodeTransition,
  mirrorRunCreate,
  mirrorRunStatus,
  nodeReceiptId,
  normaliseRunStatus,
  planNodeEvents,
  planRunEvents,
  runReceiptId,
  sanitiseSegment,
  type MappingPlan,
} from "../src/storage/session-store/repositories/dwf-continuum-adapter.js";

const AT = "2026-12-23T00:00:00.000Z";

function eventTypes(plan: MappingPlan): string[] {
  return plan.kind === "events" ? plan.events.map((e) => e.type) : [];
}

describe("dwf run planner (kernel/adapters/kanbanos.md)", () => {
  it("createRun: pending creates the node in proposed (no transition)", () => {
    const plan = planRunEvents({ from: null, to: "pending" }, AT);
    expect(plan.kind).toBe("noop");
  });

  it("createRun: first-seen running / completed / errored / stopped", () => {
    expect(eventTypes(planRunEvents({ from: null, to: "running" }, AT))).toEqual(["ACTIVATE"]);
    expect(eventTypes(planRunEvents({ from: null, to: "completed" }, AT))).toEqual(["ACTIVATE", "LAND"]);
    expect(eventTypes(planRunEvents({ from: null, to: "errored" }, AT))).toEqual(["ACTIVATE", "HOLD"]);
    expect(eventTypes(planRunEvents({ from: null, to: "stopped" }, AT))).toEqual(["ACTIVATE", "HOLD"]);
  });

  it("pending -> running is ACTIVATE", () => {
    expect(eventTypes(planRunEvents({ from: "pending", to: "running" }, AT))).toEqual(["ACTIVATE"]);
  });

  it("running -> completed is LAND with an empty placeholder ref", () => {
    const plan = planRunEvents({ from: "running", to: "completed" }, AT);
    expect(plan.kind).toBe("events");
    if (plan.kind === "events") {
      const land = plan.events[0];
      expect(land?.type).toBe("LAND");
      if (land?.type === "LAND") expect(land.evidenceRef).toBe("");
    }
  });

  it("running -> errored is HOLD with kind=failure; physical 'failed' spells the same", () => {
    for (const to of ["errored", "failed"]) {
      const plan = planRunEvents({ from: "running", to, reason: "script threw" }, AT);
      expect(plan.kind).toBe("events");
      if (plan.kind === "events") {
        const hold = plan.events[0];
        expect(hold?.type).toBe("HOLD");
        if (hold?.type === "HOLD") {
          expect(hold.reason).toContain("kind=failure");
          expect(hold.reason).toContain("script threw");
        }
      }
    }
  });

  it("running -> stopped is HOLD with kind=cancelled; physical 'cancelled' spells the same", () => {
    for (const to of ["stopped", "cancelled"]) {
      const plan = planRunEvents({ from: "running", to }, AT);
      expect(plan.kind).toBe("events");
      if (plan.kind === "events") {
        const hold = plan.events[0];
        expect(hold?.type).toBe("HOLD");
        if (hold?.type === "HOLD") expect(hold.reason).toContain("kind=cancelled");
      }
    }
  });

  it("held exits: -> running RESUME, -> pending REPROPOSE", () => {
    for (const from of ["errored", "stopped"]) {
      expect(eventTypes(planRunEvents({ from, to: "running" }, AT))).toEqual(["RESUME"]);
      expect(eventTypes(planRunEvents({ from, to: "pending" }, AT))).toEqual(["REPROPOSE"]);
    }
  });

  it("same-status rewrites are documented no-ops", () => {
    for (const status of RUN_STATUSES) {
      expect(planRunEvents({ from: status, to: status }, AT).kind).toBe("noop");
    }
  });

  it("illegal pairs are refused, never guessed", () => {
    for (const [from, to] of [
      ["completed", "running"],
      ["completed", "pending"],
      ["errored", "completed"],
      ["stopped", "completed"],
      ["pending", "pending" /* covered as noop above — placeholder removed below */],
    ] as Array<[string, string]>) {
      if (from === "pending" && to === "pending") continue;
      expect(planRunEvents({ from, to }, AT).kind, `${from}->${to}`).toBe("refused");
    }
  });

  it("run state map matches the adapter spec", () => {
    expect(kernelStateForRun("pending")).toBe("proposed");
    expect(kernelStateForRun("running")).toBe("active");
    expect(kernelStateForRun("completed")).toBe("landed");
    expect(kernelStateForRun("errored")).toBe("held");
    expect(kernelStateForRun("stopped")).toBe("held");
    expect(kernelStateForRun("failed")).toBe("held");
    expect(kernelStateForRun("cancelled")).toBe("held");
    expect(normaliseRunStatus("failed")).toBe("errored");
    expect(normaliseRunStatus("cancelled")).toBe("stopped");
  });
});

describe("dwf node planner (kernel/adapters/kanbanos.md)", () => {
  it("first-seen running is ACTIVATE (ask nodes included: running = active)", () => {
    for (const kind of ["ask", "world-read", "world-run", "report", "artifact"] as const) {
      expect(eventTypes(planNodeEvents({ from: null, to: "running", kind }, AT))).toEqual(["ACTIVATE"]);
    }
    expect(kernelStateForNode("running")).toBe("active");
  });

  it("running -> completed is LAND with an empty placeholder ref", () => {
    const plan = planNodeEvents({ from: "running", to: "completed" }, AT);
    expect(plan.kind).toBe("events");
    if (plan.kind === "events") {
      const land = plan.events[0];
      expect(land?.type).toBe("LAND");
      if (land?.type === "LAND") expect(land.evidenceRef).toBe("");
    }
  });

  it("running -> failed is HOLD with kind=failure in the reason", () => {
    const plan = planNodeEvents({ from: "running", to: "failed", reason: "boom" }, AT);
    expect(plan.kind).toBe("events");
    if (plan.kind === "events") {
      const hold = plan.events[0];
      expect(hold?.type).toBe("HOLD");
      if (hold?.type === "HOLD") {
        expect(hold.reason).toContain("kind=failure");
        expect(hold.reason).toContain("boom");
      }
    }
  });

  it("failed -> running is RESUME", () => {
    expect(eventTypes(planNodeEvents({ from: "failed", to: "running" }, AT))).toEqual(["RESUME"]);
  });

  it("first-seen completed is ACTIVATE then LAND; first-seen failed is ACTIVATE then HOLD", () => {
    expect(eventTypes(planNodeEvents({ from: null, to: "completed" }, AT))).toEqual(["ACTIVATE", "LAND"]);
    expect(eventTypes(planNodeEvents({ from: null, to: "failed" }, AT))).toEqual(["ACTIVATE", "HOLD"]);
  });

  it("same-status rewrites are documented no-ops (driver backfill shape)", () => {
    for (const status of NODE_STATUSES) {
      expect(planNodeEvents({ from: status, to: status }, AT).kind).toBe("noop");
    }
  });

  it("illegal pairs are refused, never guessed", () => {
    expect(planNodeEvents({ from: "completed", to: "running" }, AT).kind).toBe("refused");
    expect(planNodeEvents({ from: "completed", to: "failed" }, AT).kind).toBe("refused");
    expect(planNodeEvents({ from: "failed", to: "completed" }, AT).kind).toBe("refused");
  });

  it("node state map matches the adapter spec", () => {
    expect(kernelStateForNode("running")).toBe("active");
    expect(kernelStateForNode("completed")).toBe("landed");
    expect(kernelStateForNode("failed")).toBe("held");
  });
});

describe("documented mapping table for the unwired surfaces", () => {
  it("K1 session states map per spec", () => {
    expect(SESSION_STATE_MAP).toEqual({
      unloaded: "proposed",
      starting: "active",
      ready: "active",
      stopping: "held",
      faulted: "held",
    });
  });

  it("K7 target statuses map per spec", () => {
    expect(TARGET_STATE_MAP).toEqual({
      active: "active",
      paused: "held",
      budget_limited: "held",
      complete: "landed",
    });
  });

  it("session_input admitted/promoted map per spec", () => {
    expect(SESSION_INPUT_STATE_MAP.admitted).toBe("proposed");
    expect(SESSION_INPUT_STATE_MAP.promoted).toBe("active");
  });

  it("the table carries dwf entries as wired and K1/K7/session-input as unwired", () => {
    const surfaces = new Set(MAPPING_TABLE.map((e) => e.surface));
    expect(surfaces).toEqual(new Set(["dwf-run", "dwf-node", "k1-session", "k7-target", "session-input"]));
    for (const entry of MAPPING_TABLE) {
      const shouldBeWired = entry.surface === "dwf-run" || entry.surface === "dwf-node";
      expect(entry.wired, `${entry.surface} ${entry.from}->${entry.to}`).toBe(shouldBeWired);
    }
    // Every spec row for the unwired surfaces is present in the table.
    for (const [status, kernel] of Object.entries(SESSION_STATE_MAP)) {
      expect(
        MAPPING_TABLE.some((e) => e.surface === "k1-session" && e.to === status && e.kernelState === kernel),
      ).toBe(true);
    }
    for (const [status, kernel] of Object.entries(TARGET_STATE_MAP)) {
      expect(
        MAPPING_TABLE.some((e) => e.surface === "k7-target" && e.to === status && e.kernelState === kernel),
      ).toBe(true);
    }
    for (const [status, kernel] of Object.entries(SESSION_INPUT_STATE_MAP)) {
      expect(
        MAPPING_TABLE.some((e) => e.surface === "session-input" && e.to === status && e.kernelState === kernel),
      ).toBe(true);
    }
  });
});

describe("node identity + receipts", () => {
  it("node ids derive from (runId, siteId, ordinal); the run node from (runId, 'run')", () => {
    expect(deriveNodeId("run-1", "ask#1", 2)).toBe("run-1/ask#1-2");
    expect(deriveRunNodeId("run-1")).toBe("run-1/run");
  });

  it("segments are sanitised (no dots or whitespace)", () => {
    expect(sanitiseSegment("a.b c\td")).toBe("a-b-c-d");
    expect(deriveNodeId("r.1 x", "s.2", 0)).toBe("r-1-x/s-2-0");
  });

  it("receipt ids follow the adapter formulas", () => {
    expect(runReceiptId("run-1")).toBe("rcpt-kanbanos-run-1-run");
    expect(nodeReceiptId("run-1", "ask#1", 2)).toBe("rcpt-kanbanos-run-1-ask#1-2");
  });
});

describe("strangler seam", () => {
  it("the adapter is inert unless KANBANOS_CONTINUUM_ADAPTER is exactly '1'", () => {
    expect(isEnabled({})).toBe(false);
    expect(isEnabled({ KANBANOS_CONTINUUM_ADAPTER: "0" })).toBe(false);
    expect(isEnabled({ KANBANOS_CONTINUUM_ADAPTER: "true" })).toBe(false);
    expect(isEnabled({ KANBANOS_CONTINUUM_ADAPTER: "1" })).toBe(true);
  });

  it("disabled adapter: mirrors are no-op refusals and never throw", () => {
    const saved = process.env.KANBANOS_CONTINUUM_ADAPTER;
    delete process.env.KANBANOS_CONTINUUM_ADAPTER;
    try {
      const created = mirrorRunCreate({
        runId: "r-disabled",
        caps: { maxConcurrency: 1 },
        spentTokens: 0,
        status: "pending",
      });
      expect(created).toHaveLength(1);
      expect(created[0]?.refused).toBe(true);
      expect(created[0]?.why).toMatch(/disabled/);

      const status = mirrorRunStatus("r-disabled", "pending", "running");
      expect(status[0]?.refused).toBe(true);

      const node = mirrorNodeTransition({
        runId: "r-disabled",
        siteId: "ask#1",
        ordinal: 0,
        kind: "ask",
        inputHash: "h",
        status: "running",
      });
      expect(node[0]?.refused).toBe(true);
      expect(node[0]?.nodeId).toBe("r-disabled/ask#1-0");
    } finally {
      if (saved === undefined) {
        delete process.env.KANBANOS_CONTINUUM_ADAPTER;
      } else {
        process.env.KANBANOS_CONTINUUM_ADAPTER = saved;
      }
    }
  });
});

describe("enabled mirror (vendored kernel, stand-in plane)", () => {
  it("records only legal transitions with resolved evidence, and never puts the password on argv", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-continuum-test-"));
    const log = join(dir, "argv.log");
    const script = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    writeFileSync(join(dir, "pass"), "pw-only-in-env");
    const env: Record<string, string> = {
      KANBANOS_CONTINUUM_ADAPTER: "1",
      CONTINUUM_BENDSQL: script("bendsql", `printf '%s\\n' "$*" >> '${log}'`),
      CONTINUUM_PYTHON: script("python", "echo seq=1"),
      CONTINUUM_PASS_FILE: join(dir, "pass"),
      CONTINUUM_OUTBOX: join(dir, "outbox.jsonl"),
    };
    const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      expect(initContinuumAdapter()).toBe(true);
      const node = `test-${process.pid}/n1`;
      const at = "2026-12-23T00:00:00.000Z";
      expect(mirrorEvent(node, { type: "GATE_APPROVE", at })).toMatchObject({ refused: true });
      expect(mirrorEvent(node, { type: "ACTIVATE", at })).toMatchObject({ refused: false, toState: "active" });
      expect(mirrorEvent(node, { type: "LAND", at, evidenceRef: "ledger://receipts/none" }).why).toContain("does not resolve");
      const argv = readFileSync(log, "utf8");
      expect(argv.match(/INSERT INTO continuum_transitions/g)).toHaveLength(1);
      expect(argv).not.toContain("pw-only-in-env");
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
