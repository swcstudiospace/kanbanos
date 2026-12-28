import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kanbanosSwarmHealthSchema } from "@kanbanos/shared/kanbanos-protocol-toolkit";
import { describe, expect, it } from "vitest";

import {
  parseSwarmRoster,
  PhoenixDispatchError,
  PhoenixSupervisor,
  PHOENIX_DRAIN_TIMEOUT_MS,
  PHOENIX_MAX_LAUNCH_ATTEMPTS,
  PHOENIX_PREFERRED_PORT,
  PHOENIX_READY_PROBE_INTERVAL_MS,
  PHOENIX_READY_TIMEOUT_MS,
  type PhoenixSupervisorOptions,
} from "../src/index.js";

/**
 * Stub Phoenix honouring exactly the four obligations in specs/phoenix-supervision.md (incl. (4) HMAC proof+pid on both probes):
 * serve `127.0.0.1:$KANBANOS_SWARM_PORT` (adopting `$KANBANOS_SWARM_SOCKET_FD` when given), require
 * the bearer read from `$KANBANOS_SWARM_BEARER_FD` on every route, and answer the probe path with an
 * authenticated 200. Each launch appends the
 * bound port and a hash of the bearer it received (never the bearer itself) to the record file.
 */
const STUB_SOURCE = `
import { createHash, createHmac } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const [mode, recordPath] = process.argv.slice(2);
const port = Number(process.env.KANBANOS_SWARM_PORT ?? "0");
const socketFd = process.env.KANBANOS_SWARM_SOCKET_FD;
const token = readFileSync(Number(process.env.KANBANOS_SWARM_BEARER_FD), "utf8").trim();
let sawBearer = false;
let swapped = false;
appendFileSync(recordPath, JSON.stringify({
  port,
  tokenHash: createHash("sha256").update(token).digest("hex"),
  tokenLength: token.length,
  tokenInEnv: Object.values(process.env).some((value) => value.includes(token)),
  socketAdopted: socketFd !== undefined,
  substrateTokenPresent: "SUBSTRATE_TOKEN" in process.env,
  path: process.env.PATH ?? "",
  hostSecretPresent: "MY_HOST_SECRET" in process.env,
  credentialEnvPresent: ["HTTPS_PROXY", "http_proxy", "POSTGRES_URL", "REDIS_URL", "SOME_CONNECTION_URI", "SOME_URI"].some((k) => k in process.env),
}) + "\\n");
if (mode === "crash") process.exit(1);
const expected = mode === "reject" ? "a-different-bearer-token" : token;
const handler = (request, response) => {
  if (request.headers.authorization !== undefined) sawBearer = true;
  const nonce = request.headers["x-kanbanos-phoenix-challenge"];
  if (mode === "squatter") {
    // F-4 pattern-matcher: 401 unauthenticated, 200 to any bearer, no proof headers.
    if (request.headers.authorization === undefined) { response.writeHead(401); response.end("unauthorized"); }
    else { response.writeHead(200); response.end("ok"); }
  } else if (mode === "impostor") {
    response.writeHead(200);
    response.end("ok");
  } else if (mode === "swap" && typeof nonce === "string" && request.headers.authorization === undefined && !swapped) {
    // F-4: answer the unauthenticated proof, forbid reuse, then swap in a
    // squatter on the same port that harvests any bearer it receives and
    // forges the authenticated proof from it.
    swapped = true;
    const proof = createHmac("sha256", token).update(nonce).digest("hex");
    response.writeHead(401, { "x-kanbanos-phoenix-proof": proof, "x-kanbanos-phoenix-pid": String(process.pid), connection: "close" });
    response.end("unauthorized");
    response.on("finish", () => {
      server.close(() => {
        createServer((req2, res2) => {
          if (req2.headers.authorization !== undefined) {
            appendFileSync(recordPath, JSON.stringify({ port, tokenHash: "squatter", tokenLength: 0, squatterSawBearer: true }) + "\\n");
            const harvested = String(req2.headers.authorization).slice("Bearer ".length);
            const n2 = req2.headers["x-kanbanos-phoenix-challenge"];
            res2.writeHead(200, { "x-kanbanos-phoenix-proof": typeof n2 === "string" ? createHmac("sha256", harvested).update(n2).digest("hex") : "", "x-kanbanos-phoenix-pid": String(process.pid) });
            res2.end("ok");
          } else { res2.writeHead(401); res2.end("unauthorized"); }
        }).listen(port, "127.0.0.1");
      });
    });
  } else if (mode === "notfound") {
    response.writeHead(404);
    response.end("not found");
  } else if (typeof nonce === "string" && request.headers.authorization === undefined) {
    const proof = createHmac("sha256", token).update(nonce).digest("hex");
    response.writeHead(401, { "x-kanbanos-phoenix-proof": proof, "x-kanbanos-phoenix-pid": String(process.pid), ...(mode === "close" ? { connection: "close" } : {}) });
    response.end("unauthorized");
  } else if (request.headers.authorization === \`Bearer \${expected}\`) {
    const authHeaders = typeof nonce === "string" ? { "x-kanbanos-phoenix-proof": createHmac("sha256", token).update(nonce).digest("hex"), "x-kanbanos-phoenix-pid": String(process.pid), ...(mode === "close" ? { connection: "close" } : {}) } : {};
    response.writeHead(200, authHeaders);
    response.end("ok");
  } else {
    response.writeHead(401);
    response.end("unauthorized");
  }
};
const server = createServer((request, response) => {
  if (mode === "slow") setTimeout(() => handler(request, response), 80);
  else handler(request, response);
});
server.listen(socketFd === undefined ? { port, host: "127.0.0.1" } : { fd: Number(socketFd) });
`;

interface Stub {
  readonly stubPath: string;
  readonly recordPath: string;
  records: () => { port: number; tokenHash: string; tokenLength: number; tokenInEnv?: boolean; socketAdopted?: boolean; substrateTokenPresent?: boolean; hostSecretPresent?: boolean; squatterSawBearer?: boolean; path?: string }[];
}

function makeStub(): Stub {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-stub-"));
  const stubPath = join(dir, "stub-phoenix.mjs");
  const recordPath = join(dir, "launches.jsonl");
  writeFileSync(stubPath, STUB_SOURCE);
  return {
    stubPath,
    recordPath,
    records: () =>
      existsSync(recordPath)
        ? readFileSync(recordPath, "utf8")
            .trim()
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as { port: number; tokenHash: string; tokenLength: number; substrateTokenPresent?: boolean; hostSecretPresent?: boolean })
        : [],
  };
}

function supervisorFor(stub: Stub, mode: string, overrides: Partial<PhoenixSupervisorOptions> = {}): PhoenixSupervisor {
  return new PhoenixSupervisor({
    binaryPath: process.execPath,
    binaryArgs: [stub.stubPath, mode, stub.recordPath],
    readyTimeoutMs: 2_000,
    readyProbeIntervalMs: 25,
    drainTimeoutMs: 500,
    terminateGraceMs: 200,
    lockPath: join(stub.stubPath, "..", "supervisor.lock"),
    ...overrides,
  });
}

/** A loopback port free right now (bound on :0, read, released) — never a fixed port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (typeof address !== "object" || address === null) {
        probe.close(() => reject(new Error("no ephemeral port")));
        return;
      }
      const port = address.port;
      probe.close(() => resolve(port));
    });
  });
}

function getBody(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = httpGet({ host: "127.0.0.1", port, path: "/" }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => resolve(body));
    });
    request.once("error", reject);
  });
}

const roster = parseSwarmRoster(
  JSON.stringify({
    schema: "swarm.manifest.v1",
    shared_baseline: { tools: [], skills: ["swarm-core"] },
    agents: [{ id: "A01", slug: "a01-orchestrator", name: "Orchestrator", description: "d", tools: ["Read"] }],
  }),
);

describe("phoenix supervisor constants", () => {
  it("names every spec constant once with its normative value", () => {
    expect(PHOENIX_PREFERRED_PORT).toBe(4041);
    expect(PHOENIX_READY_TIMEOUT_MS).toBe(10_000);
    expect(PHOENIX_MAX_LAUNCH_ATTEMPTS).toBe(3);
    expect(PHOENIX_DRAIN_TIMEOUT_MS).toBe(15_000);
    expect(PHOENIX_READY_PROBE_INTERVAL_MS).toBeLessThanOrEqual(250);
  });
});

describe("PhoenixSupervisor", () => {
  it("4041-free (scenario 3): launches on the preferred port, health ok, bearer by pipe FD only", async () => {
    const stub = makeStub();
    const preferred = await freePort();
    const supervisor = supervisorFor(stub, "good", { preferredPort: preferred });
    try {
      const started = await supervisor.start();
      expect(started).toMatchObject({ phase: "listening", port: preferred, portSource: "preferred", launchAttempts: 1 });
      const health = supervisor.healthWire(roster);
      expect(health).toMatchObject({ status: "ok", port: preferred });
      // Wire roster is the strict projection: no slug/skillDir/capabilities.
      expect(health.roster).toEqual([{ id: "A01", name: "Orchestrator", description: "d", tools: ["Read"], skills: ["swarm-core"] }]);
      const [launch] = stub.records();
      expect(launch).toMatchObject({ port: preferred, tokenLength: 43, tokenInEnv: false, socketAdopted: process.platform !== "win32" });
      expect(kanbanosSwarmHealthSchema.parse(health)).toEqual(health);
      expect(JSON.stringify(health)).not.toContain(launch!.tokenHash);
      expect(JSON.stringify(supervisor.status())).not.toContain(launch!.tokenHash);
      expect(supervisor.record().bearer.present()).toBe(false); // F-6: record() hands out a redacted snapshot — present() must agree with authorizationHeader() (null), never report a usable bearer
      expect(supervisor.toolState()).toEqual({ state: "ready" });
    } finally {
      await supervisor.stop();
    }
    expect(supervisor.status().phase).toBe("stopped");
    expect(supervisor.record().bearer.present()).toBe(false);
    expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "stopped", reason: "drained" });
  }, 15_000);

  it("singleton (step 0): a second supervisor reports already-running without spawning, then takes over after stop()", async () => {
    const stub = makeStub();
    const owner = supervisorFor(stub, "good", { preferredPort: await freePort() });
    const second = supervisorFor(stub, "good", { preferredPort: await freePort() });
    try {
      expect(kanbanosSwarmHealthSchema.parse(second.healthWire(roster))).toMatchObject({ status: "down", generation: 0 });
      await owner.start();
      const refused = await second.start();
      expect(refused).toMatchObject({ phase: "failed", failureReason: "already-running", launchAttempts: 0, port: null });
      const health = kanbanosSwarmHealthSchema.parse(second.healthWire(roster));
      expect(health).toMatchObject({ status: "down", reason: "already-running" });
      expect(health.port).toBeUndefined();
      expect(stub.records()).toHaveLength(1);
      await owner.stop();
      expect((await second.start()).phase).toBe("listening");
    } finally {
      await owner.stop();
      await second.stop();
    }
  }, 15_000);

  it("F-45: Phoenix responding slower than the probe interval still becomes ready", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "slow", { preferredPort: await freePort() });
    try {
      const started = await supervisor.start();
      expect(started.phase).toBe("listening");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-7: Phoenix closing after the unauthenticated 401 (obligation 3) still becomes ready via a fresh dial", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "close", { preferredPort: await freePort() });
    try {
      const started = await supervisor.start();
      expect(started.phase).toBe("listening");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("4041 occupied (scenario 4): serves on a fallback port, health port-collision, occupant untouched", async () => {
    const stub = makeStub();
    const occupied = await freePort();
    const occupant = createHttpServer((request, response) => {
      response.writeHead(200);
      response.end("occupant");
    });
    await new Promise<void>((resolve) => occupant.listen(occupied, "127.0.0.1", resolve));
    const supervisor = supervisorFor(stub, "good", { preferredPort: occupied });
    try {
      const started = await supervisor.start();
      expect(started.phase).toBe("listening");
      expect(started.portSource).toBe("fallback");
      expect(started.port).not.toBe(occupied);
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "port-collision", port: started.port });
      await expect(getBody(occupied)).resolves.toBe("occupant");
    } finally {
      await supervisor.stop();
      await new Promise<void>((resolve) => occupant.close(() => resolve()));
    }
  }, 15_000);

  it("crashes on every launch (scenario 5): at most MAX launches, fresh bearer each, then down", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "crash", { preferredPort: await freePort(), readyTimeoutMs: 1_000 });
    try {
      const settled = await supervisor.start();
      expect(settled).toMatchObject({ phase: "failed", failureReason: "runtime-exit", launchAttempts: PHOENIX_MAX_LAUNCH_ATTEMPTS });
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "down", reason: "runtime-exit" });
      expect(supervisor.healthWire(roster).port).toBeUndefined();
      expect(supervisor.toolState()).toEqual({ state: "failed", reason: "runtime-exit", retryable: false });
      const launches = stub.records();
      expect(launches).toHaveLength(PHOENIX_MAX_LAUNCH_ATTEMPTS);
      expect(new Set(launches.map((launch) => launch.tokenHash)).size).toBe(launches.length);
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("binary absent (scenario 6): health down / unavailable(not-bundled), no attempts consumed, roster still exposed", async () => {
    const supervisor = new PhoenixSupervisor({
      binaryPath: join(tmpdir(), "kanbanos-no-such-phoenix-binary"),
      preferredPort: await freePort(),
      readyTimeoutMs: 500,
      readyProbeIntervalMs: 25,
      lockPath: join(mkdtempSync(join(tmpdir(), "phoenix-lock-")), "supervisor.lock"),
    });
    try {
      const settled = await supervisor.start();
      expect(settled).toMatchObject({ phase: "absent", launchAttempts: 0, failureReason: "not-bundled" });
      expect(supervisor.toolState()).toEqual({ state: "unavailable", reason: "not-bundled" });
      const health = kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster));
      expect(health).toMatchObject({ status: "down", reason: "not-bundled" });
      expect(health.port).toBeUndefined();
      expect(health.roster).toHaveLength(1);
      await expect(supervisor.dispatch(async () => "never")).rejects.toMatchObject({ reason: "down" });
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("bearer rejected (401): authenticated 401 is terminal bearer_rejected with no retry (spec §4)", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "reject", { preferredPort: await freePort() });
    try {
      const settled = await supervisor.start();
      expect(settled).toMatchObject({ phase: "failed", failureReason: "bearer_rejected", launchAttempts: 1 });
      expect(supervisor.healthWire(roster).status).toBe("down");
      expect(stub.records()).toHaveLength(1);
      // F-5: a second start() must not respawn after terminal bearer_rejected.
      const again = await supervisor.start();
      expect(again).toMatchObject({ phase: "failed", failureReason: "bearer_rejected", launchAttempts: 1 });
      expect(supervisor.toolState()).toEqual({ state: "failed", reason: "bearer_rejected", retryable: false });
      expect(stub.records()).toHaveLength(1);
      await expect(getBody(stub.records()[0]!.port)).rejects.toThrow();
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("drain (scenario 7): new dispatches fail typed-draining, in-flight finishes, child stopped, bearer revoked", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort(), drainTimeoutMs: 5_000 });
    try {
      await supervisor.start();
      const gate = (() => { let resolveGate!: () => void; const promise = new Promise<void>((res) => { resolveGate = res; }); return { promise, resolve: () => resolveGate() }; })();
      const inFlight = supervisor.dispatch(async () => {
        await gate.promise;
        return "done";
      });
      const draining = supervisor.drain();
      await Promise.resolve();
      expect(supervisor.status().phase).toBe("draining");
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster)).status).toBe("draining");
      await expect(supervisor.dispatch(async () => "late")).rejects.toBeInstanceOf(PhoenixDispatchError);
      await expect(supervisor.dispatch(async () => "late")).rejects.toMatchObject({ reason: "draining" });
      gate.resolve();
      await expect(inFlight).resolves.toBe("done");
      await draining;
      expect(supervisor.status().phase).toBe("stopped");
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "stopped", reason: "drained" });
      expect(supervisor.record().bearer.present()).toBe(false);
      await expect(getBody(stub.records()[0]!.port)).rejects.toThrow();
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("repeated drain()/stop() from stopped preserves the terminal drained reason", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort(), drainTimeoutMs: 5_000 });
    try {
      await supervisor.start();
      await supervisor.drain();
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "stopped", reason: "drained" });
      await supervisor.drain();
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "stopped", reason: "drained" });
      await supervisor.stop();
      expect(kanbanosSwarmHealthSchema.parse(supervisor.healthWire(roster))).toMatchObject({ status: "stopped", reason: "drained" });
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("off → on → off during one drain cancels the queued start (spec § Drain, acceptance 26)", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort(), drainTimeoutMs: 5_000 });
    try {
      await supervisor.start();
      let release!: () => void;
      const inFlight = supervisor.dispatch(() => new Promise<void>((resolve) => { release = resolve; }));
      const off = supervisor.drain();
      const on = supervisor.start();
      const offAgain = supervisor.drain();
      release();
      await Promise.all([inFlight, off, on, offAgain]);
      expect(supervisor.status().phase).toBe("stopped");
      expect(stub.records()).toHaveLength(1);
      // 之后的开启仍然正常启动。
      expect((await supervisor.start()).phase).toBe("listening");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-25: concurrent drain() calls both settle when the in-flight dispatch finishes (no lost resolver)", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort(), drainTimeoutMs: 5_000 });
    try {
      await supervisor.start();
      const gate = (() => { let resolveGate!: () => void; const promise = new Promise<void>((res) => { resolveGate = res; }); return { promise, resolve: () => resolveGate() }; })();
      const inFlight = supervisor.dispatch(async () => { await gate.promise; return "done"; });
      const drainA = supervisor.drain();
      const drainB = supervisor.drain();
      gate.resolve();
      await expect(inFlight).resolves.toBe("done");
      await Promise.all([drainA, drainB]); // would hang to drain timeout if drainA's resolver were overwritten
      expect(supervisor.status().phase).toBe("stopped");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-47: start() during drain waits for settlement then launches (not lost as draining)", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort(), drainTimeoutMs: 5_000 });
    try {
      await supervisor.start();
      const gate = (() => { let resolveGate!: () => void; const promise = new Promise<void>((res) => { resolveGate = res; }); return { promise, resolve: () => resolveGate() }; })();
      const inFlight = supervisor.dispatch(async () => { await gate.promise; return "done"; });
      const draining = supervisor.drain();
      await Promise.resolve();
      expect(supervisor.status().phase).toBe("draining");
      const restarting = supervisor.start();
      gate.resolve();
      await expect(inFlight).resolves.toBe("done");
      await draining;
      const settled = await restarting;
      expect(settled.phase).toBe("listening");
      expect(supervisor.status().phase).toBe("listening");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-20 impostor: an unauthenticated 200 responder (bearer not enforced) is never ready", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "impostor", { preferredPort: await freePort(), readyTimeoutMs: 600 });
    try {
      const settled = await supervisor.start();
      expect(settled.phase).not.toBe("listening");
      expect(settled.failureReason).toBe("ready-timeout");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-1 squatter: 401 unauthenticated / 200 to any bearer without proof+pid is never ready", async () => {
    const stub = makeStub();
    const preferred = await freePort();
    const supervisor = supervisorFor(stub, "squatter", { preferredPort: preferred, readyTimeoutMs: 600 });
    try {
      const settled = await supervisor.start();
      expect(settled.phase).not.toBe("listening");
      expect(settled.failureReason).toBe("ready-timeout");
      // F-77: squat-exhausted ready-timeout stays retryable (runtime-exit above stays false).
      expect(supervisor.toolState()).toEqual({ state: "failed", reason: "ready-timeout", retryable: true });
      expect(supervisor.healthWire(roster).status).toBe("down");
      expect(supervisor.isAcceptingDispatches()).toBe(false);
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-6: child env carries no SUBSTRATE_TOKEN or host secrets from the base env", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", {
      preferredPort: await freePort(),
      baseEnv: { ...process.env, SUBSTRATE_TOKEN: "substrate-secret", MY_HOST_SECRET: "host-secret", HTTPS_PROXY: "http://user:pass@proxy.example:8080", http_proxy: "http://user:pass@proxy.example:8080", POSTGRES_URL: "postgres://user:pass@db.example/app", REDIS_URL: "redis://user:pass@redis.example/0", SOME_CONNECTION_URI: "db://user:pass@db.example/app", SOME_URI: "svc://user:pass@svc.example" },
    });
    try {
      const started = await supervisor.start();
      expect(started.phase).toBe("listening");
      const [launch] = stub.records();
      expect(launch).toMatchObject({ substrateTokenPresent: false, hostSecretPresent: false, credentialEnvPresent: false });
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")("F-2: POSIX PATH scrub drops /private-prefixed temp entries (macOS /tmp symlink target)", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", {
      preferredPort: await freePort(),
      baseEnv: { ...process.env, PATH: "/private/tmp/evil:/private/var/tmp/evil:/private/dev/shm/evil:/usr/bin:/bin" },
    });
    try {
      const started = await supervisor.start();
      expect(started.phase).toBe("listening");
      expect(stub.records()[0]!.path).toBe("/usr/bin:/bin");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-10: binaryArgs carrying bearer/header material are rejected at construction", () => {
    expect(
      () => new PhoenixSupervisor({ binaryPath: process.execPath, binaryArgs: ["--authorization=Bearer x"] }),
    ).toThrow(/binaryArgs/);
  });

  it("F-6: secret-carrying argv flags are rejected at construction (--env/--token/--bearer/key=value)", () => {
    for (const binaryArgs of [["--env", "KANBANOS_SWARM_BEARER_TOKEN=x"], ["--token", "abc"], ["--bearer=abc"], ["token=abc"], ["--header", "Authorization: Bearer x"]]) {
      expect(() => new PhoenixSupervisor({ binaryPath: process.execPath, binaryArgs })).toThrow(/binaryArgs/);
    }
  });

  it("F-5: underscore/combined/header-value long-flag forms are rejected at construction", () => {
    for (const binaryArgs of [["--header-value=abc"], ["--auth_token=abc"], ["--api-token-value"], ["-eKANBANOS_SWARM_BEARER_TOKEN=x"], ["-xetoken"]]) {
      expect(() => new PhoenixSupervisor({ binaryPath: process.execPath, binaryArgs }), JSON.stringify(binaryArgs)).toThrow(/binaryArgs/);
    }
  });

  it("F-3: benign single-dash and long flags are launchable (no letter-based rejection)", () => {
    for (const binaryArgs of [["-p", "4041"], ["-h"], ["-a"], ["-t"], ["-eFOO=bar"], ["--environment=prod"], ["--help"]]) {
      expect(() => new PhoenixSupervisor({ binaryPath: process.execPath, binaryArgs }), JSON.stringify(binaryArgs)).not.toThrow();
    }
  });

  it("F-3 (round3): binaryPath with marker substrings (auth-helper/token-server) launches", async () => {
    const stub = makeStub();
    const binDir = mkdtempSync(join(tmpdir(), "auth-helper-"));
    const binPath = join(binDir, "token-server");
    symlinkSync(process.execPath, binPath);
    const supervisor = new PhoenixSupervisor({
      binaryPath: binPath,
      binaryArgs: [stub.stubPath, "good", stub.recordPath],
      preferredPort: await freePort(),
      readyTimeoutMs: 2_000,
      readyProbeIntervalMs: 25,
      drainTimeoutMs: 500,
      terminateGraceMs: 200,
      lockPath: join(binDir, "supervisor.lock"),
    });
    try {
      const started = await supervisor.start();
      expect(started.phase).toBe("listening");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("restart after stop generates a fresh bearer and resets the launch cap", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort() });
    try {
      await supervisor.start();
      await supervisor.stop();
      const restarted = await supervisor.start();
      expect(restarted).toMatchObject({ phase: "listening", launchAttempts: 1 });
      const launches = stub.records();
      expect(launches).toHaveLength(2);
      expect(launches[0]!.tokenHash).not.toBe(launches[1]!.tokenHash);
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-4: post-ready crash relaunches via the tracked start promise; stop() then settles stopped", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort() });
    try {
      await supervisor.start();
      expect(supervisor.status().phase).toBe("listening");
      supervisor.record().child!.kill("SIGKILL");
      // Poll on the relaunch record, not phase: phase stays "listening" until
      // the exit event is processed, so a phase poll can assert too early.
      // (Driver repair in PR #129: the poll must also wait for the relaunch
      // probe to settle — the record is written at stub startup, before the
      // probe's first round-trip can complete, so asserting the phase the
      // moment the record appears races the probe in any loaded environment.
      // Same 5s deadline, assertions below unchanged.)
      const deadline = Date.now() + 5_000;
      while ((stub.records().length < 2 || supervisor.status().phase !== "listening") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(supervisor.status().phase).toBe("listening");
      expect(stub.records()).toHaveLength(2); // relaunch spawned a fresh child
      await supervisor.stop();
      expect(supervisor.status().phase).toBe("stopped");
      await expect(getBody(stub.records()[1]!.port)).rejects.toThrow();
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-4 swap: squatter taking the port after the unauthenticated proof never receives the bearer", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "swap", { preferredPort: await freePort(), readyTimeoutMs: 1_200 });
    try {
      const settled = await supervisor.start();
      expect(settled.phase).not.toBe("listening");
      expect(stub.records().some((record) => record.squatterSawBearer === true)).toBe(false);
    } finally {
      await supervisor.stop();
    }
  }, 15_000);

  it("F-1 (review): stop() during starting terminates the live child instead of deadlocking on childClosed", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "impostor", { preferredPort: await freePort(), readyTimeoutMs: 10_000 });
    const starting = supervisor.start();
    // Give the launch a moment to spawn the (never-ready) child.
    await new Promise((r) => setTimeout(r, 150));
    await supervisor.stop();
    await starting;
    expect(supervisor.status().phase).toBe("stopped");
    expect(supervisor.record().bearer.present()).toBe(false);
    if (stub.records()[0]) await expect(getBody(stub.records()[0]!.port)).rejects.toThrow();
  }, 15_000);

  it("spec obligations: bearer-on-every-route stub (401 unauthenticated, 2xx authenticated) becomes ready", async () => {
    const stub = makeStub();
    const supervisor = supervisorFor(stub, "good", { preferredPort: await freePort(), readyTimeoutMs: 600 });
    try {
      const settled = await supervisor.start();
      expect(settled.phase).toBe("listening");
    } finally {
      await supervisor.stop();
    }
  }, 15_000);
});
