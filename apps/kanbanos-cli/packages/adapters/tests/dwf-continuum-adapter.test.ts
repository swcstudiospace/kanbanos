/**
 * Continuum adapter pins (Graph Phase Continuum upgrade, Wave 6). The
 * pure planners are proved over the dwf run + node vocabularies against
 * kernel/adapters/kanbanos.md, the documented mapping table is proved to
 * cover the K1 session / K7 target / session_input entries (mapping
 * entries only — no hooks are wired into those surfaces this wave), and
 * the disabled-adapter test pins the strangler seam: with
 * KANBANOS_CONTINUUM_ADAPTER unset the mirrors are inert and never throw.
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  continuumReady,
  deriveRunNodeId,
  driveEvent,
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
  board,
  enqueueMirror,
  flushOutbox,
  flushPendingMirrors,
  seedReceipt,
  sanitiseSegment,
  type MappingPlan,
} from "../src/storage/session-store/repositories/dwf-continuum-adapter.js";

const AT = "2026-12-23T00:00:00.000Z";

function eventTypes(plan: MappingPlan): string[] {
  return plan.kind === "events" ? plan.events.map((e) => e.type) : [];
}

/**
 * A CONTINUUM_PYTHON stand-in that executes the REAL
 * dwf-continuum-publish.py against a stub `nats` module (on PYTHONPATH via
 * the wrapper shell script), so subject validation, the payload size cap
 * and the publish call itself are exercised, not echoed away. The stub
 * records `subject<TAB>payloadBytes` per publish to pubLog.
 */
function stubbedPublisher(dir: string): { python: string; stubDir: string; pubLog: string } {
  const stubDir = join(dir, "stubnats");
  mkdirSync(join(stubDir, "nats"), { recursive: true });
  writeFileSync(
    join(stubDir, "nats", "__init__.py"),
    [
      "import os",
      "class _Ack:",
      "    seq = 7",
      "    stream = 'CONTINUUM_MACHINES'",
      "class _JS:",
      "    async def publish(self, subject, data):",
      "        with open(os.environ['NATS_STUB_LOG'], 'a', encoding='utf8') as fh:",
      "            fh.write(subject + '\\t' + str(len(data)) + '\\n')",
      "        return _Ack()",
      "class _NC:",
      "    def jetstream(self):",
      "        return _JS()",
      "    async def close(self):",
      "        return None",
      "async def connect(url, **kwargs):",
      "    return _NC()",
      "",
    ].join("\n"),
  );
  const pubLog = join(dir, "publish.log");
  const python = join(dir, "python");
  writeFileSync(python, `#!/bin/sh\nPYTHONPATH='${stubDir}' NATS_STUB_LOG='${pubLog}' exec python3 "$@"\n`);
  chmodSync(python, 0o755);
  return { python, stubDir, pubLog };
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

  it("pending -> terminal preserves caller reason and pending provenance (F-10)", () => {
    const withReason = planRunEvents({ from: "pending", to: "errored", reason: "boom from pending" }, AT);
    expect(withReason.kind).toBe("events");
    if (withReason.kind === "events") {
      const hold = withReason.events[1];
      if (hold?.type === "HOLD") {
        expect(hold.reason).toContain("boom from pending");
        expect(hold.reason).toContain("kind=failure");
      }
    }
    const defaulted = planRunEvents({ from: "pending", to: "stopped" }, AT);
    if (defaulted.kind === "events") {
      const hold = defaulted.events[1];
      if (hold?.type === "HOLD") expect(hold.reason).toContain("dwf run pending->stopped");
    }
    // Physical spellings survive pending->terminal (no normalised rebuild).
    const physical = planRunEvents({ from: "pending", to: "failed" }, AT);
    if (physical.kind === "events") {
      const hold = physical.events[1];
      if (hold?.type === "HOLD") expect(hold.reason).toContain("dwf run pending->failed");
    }
    const refused = planRunEvents({ from: "pending", to: "bogus" }, AT);
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") expect(refused.why).toContain("dwf run pending (proposed) -> bogus");
  });

  it("build script copies the phase-state machine explicitly (F-3)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.build).toContain(
      "cp src/storage/session-store/repositories/continuum/phase-state.machine.mjs dist/storage/session-store/repositories/continuum/phase-state.machine.mjs",
    );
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
    expect(deriveNodeId("run-1", "ask#1", 2)).toBe("run_2D1/ask_231-2");
    expect(deriveRunNodeId("run-1")).toBe("run_2D1/run");
  });

  it("segments are sanitised injectively (no dots, whitespace, slashes or separator collisions)", () => {
    expect(sanitiseSegment("a.b c\td")).toBe("a_2Eb_20c_09d");
    expect(deriveNodeId("r.1 x", "s.2", 0)).toBe("r_2E1_20x/s_2E2-0");
    expect(deriveNodeId("a", "b/c", 0)).not.toBe(deriveNodeId("a/b", "c", 0));
    expect(nodeReceiptId("r-x", "y", 0)).not.toBe(nodeReceiptId("r", "x-y", 0));
    expect(runReceiptId("a/b")).not.toBe(runReceiptId("a-b"));
  });

  it("receipt ids follow the adapter formulas", () => {
    expect(runReceiptId("run-1")).toBe("rcpt-kanbanos-run_2D1-run");
    expect(nodeReceiptId("run-1", "ask#1", 2)).toBe("rcpt-kanbanos-run_2D1-ask_231-2");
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
      expect(node[0]?.nodeId).toBe("r_2Ddisabled/ask_231-0");
    } finally {
      if (saved === undefined) {
        delete process.env.KANBANOS_CONTINUUM_ADAPTER;
      } else {
        process.env.KANBANOS_CONTINUUM_ADAPTER = saved;
      }
    }
  });
});

describe("schema recovery after a transient outage (F-1)", () => {
  it("flushOutbox retries ensureSchema when config was resolved but the schema failed, without queueing duplicates", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-continuum-f1-"));
    const flag = join(dir, "plane-down");
    writeFileSync(flag, "down");
    writeFileSync(join(dir, "pass"), "pw-only-in-env", { mode: 0o600 });
    const bendsql = join(dir, "bendsql");
    writeFileSync(bendsql, `#!/bin/sh\ncat >/dev/null\nif [ -f '${flag}' ]; then exit 1; fi\n`);
    chmodSync(bendsql, 0o755);
    const pub = stubbedPublisher(dir);
    const env: Record<string, string> = {
      KANBANOS_CONTINUUM_ADAPTER: "1",
      CONTINUUM_BENDSQL: bendsql,
      CONTINUUM_PYTHON: pub.python,
      CONTINUUM_PASS_FILE: join(dir, "pass"),
      CONTINUUM_OUTBOX: join(dir, "outbox.jsonl"),
    };
    const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const outboxText = (): string => {
      try {
        return readFileSync(join(dir, "outbox.jsonl"), "utf8");
      } catch {
        return "";
      }
    };
    try {
      expect(initContinuumAdapter()).toBe(false);
      expect(continuumReady()).toBe(false);
      rmSync(flag, { force: true });
      const res = flushOutbox();
      expect(continuumReady()).toBe(true);
      expect(res.remaining).toBe(0);
      expect(outboxText()).not.toContain("ensureSchema");
      expect(initContinuumAdapter()).toBe(true);
      expect(outboxText()).not.toContain("ensureSchema");
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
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
    writeFileSync(join(dir, "pass"), "pw-only-in-env", { mode: 0o600 });
    writeFileSync(join(dir, "nats-token"), "tok123\n");
    const pub = stubbedPublisher(dir);
    const landRun = `rland${process.pid}`;
    const landDetail = `kanbanos dwf node completion runId ${landRun} siteId n1 ordinal 0 kind ask input_hash h1`;
    const bendsqlBody =
      "q=$(cat); printf '%s\\n' \"$q\" >> '" +
      log +
      "'; case \"$q\" in *\"receipt_id = 'none'\"*) : ;; *\"receipt_id = 'rcpt-untrusted'\"*) printf 'rcpt-untrusted\\tcorr-1\\tkanbanos-continuum-adapter-unverified\\ttool1\\tcompleted\\tdetail-1\\n';; *\"receipt_id = 'rcpt-kanbanos-" +
      landRun +
      "-n1-0'\"*) printf 'rcpt-kanbanos-" +
      landRun +
      "-n1-0\\t" +
      landRun +
      "\\tkanbanos-continuum-adapter\\tkanbanos-dwf-journal\\tcompleted\\t" +
      landDetail +
      "\\n';; *\"SELECT receipt_id\"*) printf 'rcpt-ok\\tcorr-1\\tkanbanos-continuum-adapter\\ttool1\\tcompleted\\tdetail-1\\n';; *\"SELECT seq, event, at\"*) if grep -q 'INSERT INTO continuum_transitions.*'" +
      landRun +
      "' '" +
      log +
      "'; then printf '1\\tACTIVATE\\t2026-12-23T00:00:00.000Z\\t\\\\N\\t\\\\N\\t\\tactive\\tproposed\\n'; fi;; esac";
    const env: Record<string, string> = {
      KANBANOS_CONTINUUM_ADAPTER: "1",
      CONTINUUM_BENDSQL: script("bendsql", bendsqlBody),
      CONTINUUM_PYTHON: pub.python,
      CONTINUUM_PASS_FILE: join(dir, "pass"),
      CONTINUUM_NATS_TOKEN_FILE: join(dir, "nats-token"),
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
      // Exported seedReceipt stamps the unverified caller: it can never
      // resolve as LAND evidence, even with an exact expectation match.
      expect(seedReceipt("rcpt-untrusted", "tool1", "completed", "detail-1", "corr-1")).toBe(true);
      expect(
        mirrorEvent(node, { type: "LAND", at, evidenceRef: "ledger://receipts/rcpt-untrusted" }, undefined, undefined, {
          outcome: "completed",
          correlationId: "corr-1",
          detail: "detail-1",
          tool: "tool1",
        }),
      ).toMatchObject({ refused: true });
      // Generic LAND without expected provenance never resolves.
      expect(mirrorEvent(node, { type: "LAND", at, evidenceRef: "ledger://receipts/rcpt-ok" })).toMatchObject({ refused: true });
      // driveEvent privileged shapes need scenario authorisation.
      expect(driveEvent(node, "t", "o", { type: "GATE_APPROVE", at }).why).toContain("scenario authorisation");
      expect(driveEvent(node, "t", "o", { type: "LAND", at, evidenceRef: "ledger://receipts/rcpt-ok" }).why).toContain(
        "scenario authorisation",
      );
      // A real journal completion LANDs behind internally seeded evidence.
      const landed = mirrorNodeTransition({
        runId: landRun,
        siteId: "n1",
        ordinal: 0,
        kind: "ask",
        inputHash: "h1",
        status: "completed",
      });
      expect(landed).toHaveLength(2);
      expect(landed[1]).toMatchObject({ refused: false, toState: "landed" });
      const argv = readFileSync(log, "utf8");
      expect(argv.match(/INSERT INTO continuum_transitions/g)).toHaveLength(3);
      expect(argv).not.toContain("pw-only-in-env");
      const published = readFileSync(join(dir, "publish.log"), "utf8").trim().split("\n");
      expect(published).toHaveLength(3);
      expect(published[0]?.startsWith(`continuum.machine.${node}\t`)).toBe(true);
      for (const line of published.slice(1))
        expect(line.startsWith(`continuum.machine.${landRun}/n1-0\t`)).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("real publisher contract (dwf-continuum-publish.py)", () => {
  it("accepts slash subjects and >64KiB payloads, rejects bad subjects and >1MiB payloads", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-publish-contract-"));
    try {
      const pub = stubbedPublisher(dir);
      const token = join(dir, "nats-token");
      writeFileSync(token, "tok123\n");
      const py = fileURLToPath(
        new URL("../src/storage/session-store/repositories/dwf-continuum-publish.py", import.meta.url),
      );
      const run = (subject: string, payload: string): string => {
        const file = join(dir, "payload.json");
        writeFileSync(file, payload);
        return execFileSync("python3", [py, subject, file], {
          encoding: "utf8",
          env: {
            ...process.env,
            PYTHONPATH: pub.stubDir,
            NATS_STUB_LOG: pub.pubLog,
            CONTINUUM_NATS_TOKEN_FILE: token,
          },
        });
      };
      const subject = "continuum.machine.run_2D1/n1-0";
      expect(run(subject, "x".repeat(70000))).toContain(`published ${subject} seq=7`);
      expect(readFileSync(pub.pubLog, "utf8")).toContain(`${subject}\t70000`);
      expect(() => run("bad subject!", "{}")).toThrow();
      for (const bad of ["continuum.machine..//x", "continuum.machine./x", "continuum.machine.a..b/x", "continuum.machine.a//b", "continuum.machine.a/"])
        expect(() => run(bad, "{}"), bad).toThrow();
      expect(() => run(subject, "x".repeat(1048577))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("review regressions: atomic snapshot, ledger rebuild, outbox, LIKE, token parse", () => {
  function fakePlane(body: string): { dir: string; log: string; env: Record<string, string>; restore: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-continuum-review-"));
    const log = join(dir, "argv.log");
    const script = (name: string, b: string): string => {
      const p = join(dir, name);
      writeFileSync(p, `#!/bin/sh\n${b}\n`);
      chmodSync(p, 0o755);
      return p;
    };
    writeFileSync(join(dir, "pass"), "pw-only-in-env", { mode: 0o600 });
    writeFileSync(join(dir, "nats-token"), "tok123\n");
    const pub = stubbedPublisher(dir);
    const env: Record<string, string> = {
      KANBANOS_CONTINUUM_ADAPTER: "1",
      CONTINUUM_BENDSQL: script("bendsql", body.replaceAll("__LOG__", log)),
      CONTINUUM_PYTHON: pub.python,
      CONTINUUM_PASS_FILE: join(dir, "pass"),
      CONTINUUM_NATS_TOKEN_FILE: join(dir, "nats-token"),
      CONTINUUM_OUTBOX: join(dir, "outbox.jsonl"),
    };
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    initContinuumAdapter();
    return {
      dir,
      log,
      env,
      restore: () => {
        for (const [k, v] of Object.entries(before)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("rebuilds from the ledger when the snapshot row is absent; a duplicate live ACTIVATE is refused on its merits (no payload shortcut)", () => {
    const plane = fakePlane(
      [
        `q=$(cat); printf '%s\\n' "$q" >> '__LOG__'`,
        `case "$q" in *"SELECT seq, event, at"*) printf '1\\tACTIVATE\\t2026-12-23T00:00:00.000Z\\t\\\\N\\t\\\\N\\t\\tactive\\tproposed\\n' ;; esac`,
      ].join("\n"),
    );
    try {
      const node = `rebuild-${process.pid}/n1`;
      const replay = mirrorEvent(node, { type: "ACTIVATE", at: "2026-12-23T00:00:00.000Z" });
      expect(replay).toMatchObject({ refused: true });
      const argv1 = readFileSync(plane.log, "utf8");
      expect(argv1).not.toContain("INSERT INTO continuum_transitions");
      // HOLD is privileged on the exported surface (F-2): the scenario
      // driver authorises it explicitly for this replay-shaped call.
      process.env.KANBANOS_CONTINUUM_SCENARIO = "1";
      const hold = mirrorEvent(node, { type: "HOLD", at: "2026-12-23T00:01:00.000Z", reason: "held" });
      delete process.env.KANBANOS_CONTINUUM_SCENARIO;
      expect(hold).toMatchObject({ refused: false, seq: 2, toState: "held" });
      const lines = readFileSync(plane.log, "utf8").split("\n");
      expect(lines.some((l) => l.includes("INSERT INTO continuum_transitions") && l.includes("INSERT INTO continuum_snapshots"))).toBe(true);
      expect(board("%")).toEqual([]);
      const boardLine = readFileSync(plane.log, "utf8").split("\n").find((l) => l.includes("starts_with")) ?? "";
      expect(boardLine).toContain("starts_with(node_id, '%')");
      expect(boardLine).not.toContain("LIKE");
    } finally {
      plane.restore();
    }
  });

  it("flushOutbox replays signed seedReceipt/mirrorEvent entries, retains failures and unsigned entries, preserves entries queued during a signed replay, and tightens outbox to 0o600", async () => {
    const KEY = "test-outbox-hmac-key-0123456789abcdef";
    const { createHmac } = await import("node:crypto");
    const signed = (entry: Record<string, unknown>): string =>
      JSON.stringify({ ...entry, sig: createHmac("sha256", KEY).update(JSON.stringify(entry)).digest("hex") });
    const duringLine = signed({
      at: AT,
      op: "seedReceipt",
      args: { id: "rcpt-during-flush", tool: "t", outcome: "ok", detail: "d", correlationId: "" },
      error: "Error",
    });
    const plane = fakePlane(
      [
        `q=$(cat); printf '%s\\n' "$q" >> '__LOG__'`,
        `case "$q" in *"INSERT INTO continuum_transitions"*) printf '%s\\n' '${duringLine}' >> "$(dirname '__LOG__')/outbox.jsonl" ;; esac`,
        `case "$q" in *"receipt_id = 'rcpt-ok'"*) printf 'rcpt-ok\\tcorr-1\\tkanbanos-continuum-adapter\\ttool1\\tcompleted\\tdetail-1\\n' ;; esac`,
      ].join("\n"),
    );
    try {
      const outbox = plane.env.CONTINUUM_OUTBOX as string;
      writeFileSync(`${outbox}.key`, KEY, { mode: 0o600 });
      const node = `flush-${process.pid}/n1`;
      const lines = [
        // Unsigned: verification must retain it without executing it.
        JSON.stringify({ at: AT, op: "seedReceipt", args: { id: "rcpt-unsigned", tool: "t", outcome: "ok", detail: "d" }, error: "Error" }),
        // Signed seedReceipt replay: existing row matches -> flushed.
        signed({ at: AT, op: "seedReceipt", args: { id: "rcpt-ok", tool: "tool1", outcome: "completed", detail: "detail-1", correlationId: "corr-1" }, error: "Error" }),
        // Signed mirrorEvent replay: ACTIVATE lands -> flushed; its INSERT
        // appends the during-flush entry (preserved by the rewrite).
        signed({ at: AT, op: "mirrorEvent", args: { nodeId: node, event: { type: "ACTIVATE", at: AT } }, error: "Error" }),
        // Signed mirrorEvent replay that refuses (missing evidence) -> retained.
        signed({ at: AT, op: "mirrorEvent", args: { nodeId: node, event: { type: "LAND", at: AT, evidenceRef: "ledger://receipts/missing" } }, error: "Error" }),
      ];
      writeFileSync(outbox, `${lines.join("\n")}\n`, { mode: 0o644 });
      const res = flushOutbox();
      expect(res.flushed).toBe(2);
      // Unsigned + during-flush entries remain; the LAND with no expected
      // provenance can never resolve and is dead-lettered, not retained.
      expect(res.remaining).toBe(2);
      const content = readFileSync(outbox, "utf8");
      expect(content).toContain("rcpt-unsigned");
      expect(content).toContain("rcpt-during-flush");
      expect(content).not.toContain("ledger://receipts/missing");
      expect(content).not.toContain("rcpt-ok");
      expect(statSync(outbox).mode & 0o777).toBe(0o600);
    } finally {
      plane.restore();
    }
  });

  it("mirrorRunCreate pending registers the graph and a proposed snapshot with no transition", () => {
    const plane = fakePlane(`q=$(cat); printf '%s\\n' "$q" >> '__LOG__'`);
    try {
      const res = mirrorRunCreate({
        runId: `pending${process.pid}`,
        caps: { maxConcurrency: 1 },
        spentTokens: 0,
        status: "pending",
      });
      expect(res[0]).toMatchObject({ refused: false, noop: true, toState: "proposed" });
      const log = readFileSync(plane.log, "utf8");
      expect(log).toContain("INSERT INTO continuum_graphs");
      expect(log).toContain("INSERT INTO continuum_snapshots");
      expect(log).not.toContain("INSERT INTO continuum_transitions");
    } finally {
      plane.restore();
    }
  });

  it("toOutbox does not chmod a pre-existing outbox directory", () => {
    const plane = fakePlane(`exit 1`);
    try {
      chmodSync(plane.dir, 0o755);
      mirrorEvent(`outboxdir${process.pid}/n1`, { type: "ACTIVATE", at: AT });
      expect(statSync(plane.dir).mode & 0o777).toBe(0o755);
      expect(statSync(plane.env.CONTINUUM_OUTBOX as string).mode & 0o777).toBe(0o600);
    } finally {
      plane.restore();
    }
  });

  it("Databend DSN requires verified TLS (never sslmode=disable)", () => {
    const plane = fakePlane(`printf '%s\\n' "$BENDSQL_DSN" >> '__LOG__'`);
    try {
      mirrorEvent(`dsn${process.pid}/n1`, { type: "ACTIVATE", at: AT });
      const log = readFileSync(plane.log, "utf8");
      expect(log).toContain("sslmode=verify-full");
      expect(log).not.toContain("sslmode=disable");
    } finally {
      plane.restore();
    }
  });

  it("reclaims an aged torn (empty) outbox key so signing recovers", () => {
    const plane = fakePlane(`exit 1`);
    try {
      const keyPath = `${plane.env.CONTINUUM_OUTBOX}.key`;
      writeFileSync(keyPath, "", { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      utimesSync(keyPath, old, old);
      mirrorEvent(`tornkey${process.pid}/n1`, { type: "ACTIVATE", at: AT });
      expect(readFileSync(keyPath, "utf8").trim().length).toBeGreaterThanOrEqual(32);
      expect(readFileSync(plane.env.CONTINUUM_OUTBOX as string, "utf8")).toContain("mirrorEvent");
    } finally {
      plane.restore();
    }
  });

  it("extract_token brace-counts nested authorization blocks and strips trailing punctuation", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-token-test-"));
    try {
      const conf = join(dir, "nats.conf");
      writeFileSync(conf, "authorization {\n  users {\n    u { token: nested-token-123, }\n  }\n}\ntoken: outer-should-not-win\n");
      const py = new URL("../src/storage/session-store/repositories/dwf-continuum-publish.py", import.meta.url);
      const code = "import importlib.util,sys; s=importlib.util.spec_from_file_location('pub', sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.extract_token())";
      const out = execFileSync("python3", ["-c", code, fileURLToPath(py)], {
        encoding: "utf8",
        env: { ...process.env, CONTINUUM_NATS_CONF: conf },
      }).trim();
      expect(out).toBe("nested-token-123");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drivePlan queues the remaining LAND behind a transiently failed ACTIVATE (ready path)", () => {
    const plane = fakePlane(
      `q=$(cat); case "$q" in *"CREATE TABLE"*) exit 0 ;; *) exit 1 ;; esac`,
    );
    try {
      const results = mirrorNodeTransition({
        runId: `queue${process.pid}`,
        siteId: "n1",
        ordinal: 0,
        kind: "ask",
        inputHash: "h1",
        status: "completed",
      });
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ event: "ACTIVATE", queued: true });
      expect(results[1]).toMatchObject({ event: "LAND", queued: true });
      const outbox = readFileSync(plane.env.CONTINUUM_OUTBOX as string, "utf8");
      expect(outbox).toContain('"type":"ACTIVATE"');
      expect(outbox).toContain("seedReceipt");
      expect(outbox).toContain('"type":"LAND"');
    } finally {
      plane.restore();
    }
  });

  it("enqueueMirror durably appends the intent before any drain, then flushPendingMirrors replays it", () => {
    const plane = fakePlane(`q=$(cat); printf '%s\\n' "$q" >> '__LOG__'`);
    try {
      enqueueMirror({
        op: "mirrorNodeTransition",
        args: {
          record: {
            runId: `durable${process.pid}`,
            siteId: "n1",
            ordinal: 0,
            kind: "ask",
            inputHash: "h1",
            status: "running",
          },
        },
      });
      const queued = readFileSync(plane.env.CONTINUUM_OUTBOX as string, "utf8");
      expect(queued).toContain("mirrorNodeTransition");
      flushPendingMirrors();
      const log = readFileSync(plane.log, "utf8");
      expect(log).toContain("INSERT INTO continuum_transitions");
    } finally {
      plane.restore();
    }
  });

  it("toOutbox never appends through a symlinked outbox path", () => {
    const plane = fakePlane(`exit 1`);
    try {
      const victim = join(plane.dir, "victim.txt");
      writeFileSync(victim, "keep\n");
      symlinkSync(victim, plane.env.CONTINUUM_OUTBOX as string);
      mirrorEvent(`symlink${process.pid}/n1`, { type: "ACTIVATE", at: AT });
      expect(readFileSync(victim, "utf8")).toBe("keep\n");
    } finally {
      plane.restore();
    }
  });

  it("publisher refuses a non-loopback CONTINUUM_NATS_URL before presenting the token", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-publish-loopback-"));
    try {
      const pub = stubbedPublisher(dir);
      const token = join(dir, "nats-token");
      writeFileSync(token, "tok123\n");
      const py = fileURLToPath(
        new URL("../src/storage/session-store/repositories/dwf-continuum-publish.py", import.meta.url),
      );
      const file = join(dir, "payload.json");
      writeFileSync(file, "{}");
      expect(() =>
        execFileSync("python3", [py, "continuum.machine.r/n1-0", file], {
          encoding: "utf8",
          env: {
            ...process.env,
            PYTHONPATH: pub.stubDir,
            NATS_STUB_LOG: pub.pubLog,
            CONTINUUM_NATS_TOKEN_FILE: token,
            CONTINUUM_NATS_URL: "nats://example.com:4222",
          },
        }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publisher refuses plaintext nats:// even on loopback (F-4)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-publish-plain-"));
    try {
      const pub = stubbedPublisher(dir);
      const token = join(dir, "nats-token");
      writeFileSync(token, "tok123\n");
      const py = fileURLToPath(
        new URL("../src/storage/session-store/repositories/dwf-continuum-publish.py", import.meta.url),
      );
      const file = join(dir, "payload.json");
      writeFileSync(file, "{}");
      const run = (url: string): string =>
        execFileSync("python3", [py, "continuum.machine.r/n1-0", file], {
          encoding: "utf8",
          env: { ...process.env, PYTHONPATH: pub.stubDir, NATS_STUB_LOG: pub.pubLog, CONTINUUM_NATS_TOKEN_FILE: token, CONTINUUM_NATS_URL: url },
        });
      expect(() => run("nats://127.0.0.1:4422")).toThrow();
      expect(run("tls://127.0.0.1:4422")).toContain("published continuum.machine.r/n1-0 seq=7");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extract_token accepts a system-owned (non-euid) token file that is not group/world-writable (F-5)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-publish-owner-"));
    try {
      const token = join(dir, "nats-token");
      writeFileSync(token, "svc-token\n", { mode: 0o640 });
      const py = new URL("../src/storage/session-store/repositories/dwf-continuum-publish.py", import.meta.url);
      const code = "import importlib.util,sys,os; os.geteuid=lambda: 999999; s=importlib.util.spec_from_file_location('pub', sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.extract_token())";
      const out = execFileSync("python3", ["-c", code, fileURLToPath(py)], {
        encoding: "utf8",
        env: { ...process.env, CONTINUUM_NATS_TOKEN_FILE: token },
      }).trim();
      expect(out).toBe("svc-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("review round-1 regressions: SQL escape, privileged mirrorEvent, NATS env forwarding, outbox durability", () => {
  it("esc() doubles backslashes before quotes; exported mirrorEvent refuses privileged events without scenario authorisation; relative CONTINUUM_NATS_TOKEN_FILE fails loudly; unpersistable enqueue warns memory-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-continuum-r1-"));
    const log = join(dir, "argv.log");
    const bendsql = join(dir, "bendsql");
    writeFileSync(bendsql, `#!/bin/sh\nq=$(cat); printf '%s\\n' "$q" >> '${log}'\n`);
    chmodSync(bendsql, 0o755);
    writeFileSync(join(dir, "pass"), "pw-only-in-env", { mode: 0o600 });
    writeFileSync(join(dir, "nats-token"), "tok123\n");
    const pub = stubbedPublisher(dir);
    const env: Record<string, string> = {
      KANBANOS_CONTINUUM_ADAPTER: "1",
      CONTINUUM_BENDSQL: bendsql,
      CONTINUUM_PYTHON: pub.python,
      CONTINUUM_PASS_FILE: join(dir, "pass"),
      CONTINUUM_NATS_TOKEN_FILE: join(dir, "nats-token"),
      CONTINUUM_OUTBOX: join(dir, "outbox.jsonl"),
    };
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    const savedScenario = process.env.KANBANOS_CONTINUUM_SCENARIO;
    delete process.env.KANBANOS_CONTINUUM_SCENARIO;
    const savedWarn = console.warn;
    const warns: string[] = [];
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
    Object.assign(process.env, env);
    try {
      expect(initContinuumAdapter()).toBe(true);
      const node = `r1-${process.pid}/n1`;
      // F-2: exported mirrorEvent is not a driveEvent bypass.
      expect(mirrorEvent(node, { type: "GATE_APPROVE", at: AT }).why).toContain("scenario authorisation");
      expect(mirrorEvent(node, { type: "HOLD", at: AT, reason: "x" }).why).toContain("scenario authorisation");
      expect(mirrorEvent(node, { type: "LAND", at: AT, evidenceRef: "ledger://receipts/x" }).refused).toBe(true);
      // F-1: a backslash-quote in a literal must reach SQL doubled.
      board("a\\'b");
      const sqlLog = readFileSync(log, "utf8");
      expect(sqlLog).toContain("a\\\\''b");
      // F-5 (TS): a relative token file is a loud publish failure, not a
      // silent fall back to the default conf/token file.
      process.env.CONTINUUM_NATS_TOKEN_FILE = "relative/token";
      const rel = mirrorEvent(node, { type: "ACTIVATE", at: AT });
      expect(rel.refused).toBe(true);
      expect(rel.queued).toBe(true);
      delete process.env.CONTINUUM_NATS_TOKEN_FILE;
      // F-7: with an invalid signing key the intent cannot persist; the
      // fallback must warn that it is memory-only, then dispatch live.
      writeFileSync(`${env.CONTINUUM_OUTBOX}.key`, "short", { mode: 0o600 });
      enqueueMirror({
        op: "mirrorNodeTransition",
        args: { record: { runId: `r1mem${process.pid}`, siteId: "n1", ordinal: 0, kind: "ask", inputHash: "h1", status: "running" } },
      });
      flushPendingMirrors();
      expect(warns.some((w) => w.includes("retained in memory only"))).toBe(true);
      expect(readFileSync(log, "utf8")).toContain("INSERT INTO continuum_transitions");
    } finally {
      console.warn = savedWarn;
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (savedScenario === undefined) delete process.env.KANBANOS_CONTINUUM_SCENARIO;
      else process.env.KANBANOS_CONTINUUM_SCENARIO = savedScenario;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a group-writable CONTINUUM_BENDSQL override (F-3)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-continuum-f3-"));
    const bendsql = join(dir, "bendsql");
    writeFileSync(bendsql, "#!/bin/sh\nexit 0\n", { mode: 0o775 });
    const before = process.env.CONTINUUM_BENDSQL;
    process.env.KANBANOS_CONTINUUM_ADAPTER = "1";
    process.env.CONTINUUM_BENDSQL = bendsql;
    try {
      expect(initContinuumAdapter()).toBe(false);
      expect(continuumReady()).toBe(false);
    } finally {
      if (before === undefined) delete process.env.CONTINUUM_BENDSQL;
      else process.env.CONTINUUM_BENDSQL = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
