/**
 * Phoenix supervisor (U3a, SPE-52302; normative contract in specs/phoenix-supervision.md).
 *
 * Launches the Phoenix/NIF child on loopback `127.0.0.1`, preferred port 4041 with sticky
 * ephemeral fallback when 4041 is occupied, probes readiness with a per-launch bearer, relaunches
 * a crashed child a bounded number of times, and drains in-flight dispatches on toggle-off.
 *
 * The bearer is generated per launch (32 bytes from the OS CSPRNG), lives only in this module's
 * memory, is passed to the child solely via the `KANBANOS_SWARM_BEARER_TOKEN` environment variable,
 * and is attached by the supervisor itself as an `Authorization` header on its own loopback calls.
 * It is never in argv, never logged, never persisted, and never part of any health projection: the
 * supervisor record (child handle + bearer) is internal and `swarm/health` is a projection of it.
 * This package stays dependency-free (cf. toolkit-state.ts); the host validates the health shape
 * against the shared wire schema before it reaches the renderer.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";

import type { SwarmQuarantinedEntry, SwarmRoster } from "./swarm-roster.js";
import type { ToolkitToolState } from "./toolkit-state.js";

/** Phoenix loopback host. Hard boundary: Phoenix is never bound to a non-loopback address. */
export const PHOENIX_LOOPBACK_HOST = "127.0.0.1";
/** Preferred Phoenix port; if occupied at pre-flight the supervisor serves on an ephemeral fallback. */
export const PHOENIX_PREFERRED_PORT = 4041;
/** Readiness probe deadline after each launch. */
export const PHOENIX_READY_TIMEOUT_MS = 10_000;
/** Upper bound on readiness-probe pollinginterval. */
export const PHOENIX_READY_PROBE_INTERVAL_MS = 250;
/** Launch cap per start sequence (crash relaunches included). A launch cap, not a probe cap. */
export const PHOENIX_MAX_LAUNCH_ATTEMPTS = 3;
/** How long in-flight dispatches may finish after toggle-off before the child is terminated. */
export const PHOENIX_DRAIN_TIMEOUT_MS = 15_000;
/** Grace between SIGTERM and SIGKILL when terminating the child. */
export const PHOENIX_TERMINATE_GRACE_MS = 1_000;
/** Environment variable carrying the chosen port to the Phoenix child. */
export const PHOENIX_PORT_ENV_VAR = "KANBANOS_SWARM_PORT";
/** Environment variable carrying the per-launch bearer to the Phoenix child. Contract name. */
export const PHOENIX_BEARER_ENV_VAR = "KANBANOS_SWARM_BEARER_TOKEN";

/**
 * Opaque per-launch bearer. The token sits in a private field, so it cannot leak through
 * JSON serialization, spreads, or casual inspection of the supervisor record.
 */
export class BearerHandle {
  #token: string | null;

  private constructor(token: string | null) {
    this.#token = token;
  }

  /** Fresh bearer: 32 bytes from the OS CSPRNG, base64url-encoded. Exists only in supervisor memory. */
  static generate(): BearerHandle {
    return new BearerHandle(randomBytes(32).toString("base64url"));
  }

  /** Bearer before generation / after revocation: holds no token. */
  static empty(): BearerHandle {
    return new BearerHandle(null);
  }

  /** Whether a token is currently held. */
  present(): boolean {
    return this.#token !== null;
  }

  /** `Authorization` header value for the supervisor's own loopback calls, or null when revoked. */
  authorizationHeader(): string | null {
    return this.#token === null ? null : `Bearer ${this.#token}`;
  }

  /** Drops the token reference. A relaunch always generates a fresh bearer. */
  revoke(): void {
    this.#token = null;
  }
}

export type PhoenixSupervisorPhase = "absent" | "starting" | "listening" | "draining" | "stopped" | "failed";

/** Internal failure codes; surfaced to the host only as reason codes, never with token material. */
export type PhoenixFailureReason = "not-bundled" | "bearer_rejected" | "runtime-exit" | "ready-timeout";

/**
 * Supervisor record (internal, never serialized whole): the `child` OS handle and the `bearer`
 * are held only here in Main. `swarm/health` is a projection of this record (see `healthWire`).
 */
export interface PhoenixSupervisorRecord {
  readonly phase: PhoenixSupervisorPhase;
  readonly child: ChildProcess | null;
  /** Actual bound port, once listening; null until the readiness probe succeeds. */
  readonly port: number | null;
  readonly portSource: "preferred" | "fallback" | null;
  readonly launchAttempts: number;
  readonly bearer: BearerHandle;
}

/** Bearer-free view of the record, safe to log or hand to the host. */
export interface PhoenixSupervisorStatus {
  readonly phase: PhoenixSupervisorPhase;
  readonly port: number | null;
  readonly portSource: "preferred" | "fallback" | null;
  readonly launchAttempts: number;
  readonly failureReason: PhoenixFailureReason | null;
}

/** Wire roster entry: the `KanbanOSSwarmRosterEntry` projection (slug/skillDir/capabilities stay internal). */
export interface SwarmRosterWireEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly skills: readonly string[];
}

/** `swarm/health` wire shape (strict in @kanbanos/shared `kanbanosSwarmHealthSchema`). */
export interface SwarmHealthWire {
  readonly status: "down" | "starting" | "ok" | "port-collision" | "draining";
  /** Present iff Phoenix is listening. */
  readonly port?: number;
  readonly roster: readonly SwarmRosterWireEntry[];
  readonly quarantined: readonly SwarmQuarantinedEntry[];
}

/** Projects the internal roster to the wire roster; the roster is exposed regardless of Phoenix state. */
export function projectSwarmRoster(roster: SwarmRoster): SwarmRosterWireEntry[] {
  return roster.agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    description: agent.description,
    tools: [...agent.tools],
    skills: [...agent.skills],
  }));
}

export type PhoenixDispatchRejectReason = "draining" | "down";

/** Typed rejection for a `swarm_*` dispatch attempted while Phoenix is not accepting work. */
export class PhoenixDispatchError extends Error {
  readonly reason: PhoenixDispatchRejectReason;

  constructor(reason: PhoenixDispatchRejectReason) {
    super(`phoenix dispatch rejected: ${reason}`);
    this.name = "PhoenixDispatchError";
    this.reason = reason;
  }
}

export interface PhoenixSupervisorOptions {
  /** Phoenix binary (or, in tests, the stub command). Absence surfaces as `ENOENT` at launch. */
  readonly binaryPath: string;
  /** Binary arguments. Must never contain the bearer; the bearer travels by env only. */
  readonly binaryArgs?: readonly string[];
  /** Preferred loopback port; defaults to `PHOENIX_PREFERRED_PORT`. */
  readonly preferredPort?: number;
  readonly readyTimeoutMs?: number;
  readonly readyProbeIntervalMs?: number;
  readonly maxLaunchAttempts?: number;
  readonly drainTimeoutMs?: number;
  readonly terminateGraceMs?: number;
  /** Base environment for the child; the port/bearer variables are set on top of it. */
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Ephemeral fallback port source; injectable seam for pre-flight failure tests. */
  readonly ephemeralPort?: () => Promise<number>;
  /** Port-ownership proof (pid owns listening loopback port). Default: Linux /proc check. Injectable seam so the unverifiable-ownership (non-Linux) path can be tested fail-closed. */
  readonly ownsLoopbackPort?: (pid: number, port: number) => boolean;
}

type LaunchOutcome =
  | { readonly kind: "ready" }
  | { readonly kind: "exited" }
  | { readonly kind: "bearer_rejected" }
  | { readonly kind: "absent" }
  | { readonly kind: "squatted" }
  | { readonly kind: "timeout" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when binding `127.0.0.1:<port>` fails (in practice `EADDRINUSE`). The probe socket is released at once. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(true));
    probe.listen(port, PHOENIX_LOOPBACK_HOST, () => {
      probe.close(() => resolve(false));
    });
  });
}

/** F-68: best-effort Linux ownership proof — pid's fd table holds the listening socket inode for the port in /proc/net/tcp{,6}. Unverifiable (non-Linux, races) returns false, so classification falls back to timeout/retry. */
function childOwnsLoopbackPort(pid: number, port: number): boolean {
  try {
    const inodes = new Set<string>();
    for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let rows: string[];
      try { rows = readFileSync(table, "utf8").split("\n"); } catch { continue; }
      for (const row of rows) {
        const cols = row.trim().split(/\s+/);
        const local = cols[1] ?? "";
        const state = cols[3] ?? "";
        if (state !== "0A") continue;
        const localPort = Number.parseInt(local.split(":").pop() ?? "", 16);
        if (localPort === port && cols[9]) inodes.add(cols[9]);
      }
    }
    if (inodes.size === 0) return false;
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        const m = /^socket:\[(\d+)\]$/.exec(target);
        if (m && inodes.has(m[1]!)) return true;
      } catch { /* fd closed meanwhile */ }
    }
    return false;
  } catch {
    return false;
  }
}

/** An OS-assigned free loopback port: bind `127.0.0.1:0`, read the port, release. */
function ephemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, PHOENIX_LOOPBACK_HOST, () => {
      const address = probe.address();
      if (typeof address !== "object" || address === null) {
        probe.close(() => reject(new Error("ephemeral port probe returned no address")));
        return;
      }
      const port = address.port;
      probe.close(() => resolve(port));
    });
  });
}

export class PhoenixSupervisor {
  readonly #binaryPath: string;
  readonly #binaryArgs: readonly string[];
  readonly #preferredPort: number;
  readonly #readyTimeoutMs: number;
  readonly #readyProbeIntervalMs: number;
  readonly #maxLaunchAttempts: number;
  readonly #drainTimeoutMs: number;
  readonly #terminateGraceMs: number;
  readonly #baseEnv: NodeJS.ProcessEnv;
  readonly #ephemeralPort: () => Promise<number>;
  readonly #ownsLoopbackPort: (pid: number, port: number) => boolean;

  #phase: PhoenixSupervisorPhase = "absent";
  #child: ChildProcess | null = null;
  #port: number | null = null;
  #chosenPort: number | null = null;
  #portSource: "preferred" | "fallback" | null = null;
  #launchAttempts = 0;
  #bearer: BearerHandle = BearerHandle.empty();
  #failureReason: PhoenixFailureReason | null = null;
  #failureRetryable = false;
  #inFlight = 0;
  #inFlightDrained: (() => void) | null = null;
  #startPromise: Promise<void> | null = null;
  #stopRequested = false;

  constructor(options: PhoenixSupervisorOptions) {
    const preferredPort = options.preferredPort ?? PHOENIX_PREFERRED_PORT;
    if (!Number.isInteger(preferredPort) || preferredPort < 1 || preferredPort > 65535) {
      throw new Error(`phoenix preferred port must be an integer in 1-65535, got ${preferredPort}`);
    }
    this.#binaryPath = options.binaryPath;
    this.#binaryArgs = options.binaryArgs ?? [];
    this.#preferredPort = preferredPort;
    this.#readyTimeoutMs = options.readyTimeoutMs ?? PHOENIX_READY_TIMEOUT_MS;
    this.#readyProbeIntervalMs = Math.min(
      options.readyProbeIntervalMs ?? PHOENIX_READY_PROBE_INTERVAL_MS,
      PHOENIX_READY_PROBE_INTERVAL_MS,
    );
    this.#maxLaunchAttempts = options.maxLaunchAttempts ?? PHOENIX_MAX_LAUNCH_ATTEMPTS;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? PHOENIX_DRAIN_TIMEOUT_MS;
    this.#terminateGraceMs = options.terminateGraceMs ?? PHOENIX_TERMINATE_GRACE_MS;
    this.#baseEnv = options.baseEnv ?? process.env;
    this.#ephemeralPort = options.ephemeralPort ?? ephemeralPort;
    this.#ownsLoopbackPort = options.ownsLoopbackPort ?? childOwnsLoopbackPort;
  }

  get phase(): PhoenixSupervisorPhase {
    return this.#phase;
  }

  /** Internal record view (child + bearer). Never serialize, log, or put this on the wire. */
  record(): PhoenixSupervisorRecord {
    return {
      phase: this.#phase,
      child: this.#child,
      port: this.#port,
      portSource: this.#portSource,
      launchAttempts: this.#launchAttempts,
      bearer: this.#bearer,
    };
  }

  /** Bearer-free status; safe to log or return to the host. */
  status(): PhoenixSupervisorStatus {
    return {
      phase: this.#phase,
      port: this.#port,
      portSource: this.#portSource,
      launchAttempts: this.#launchAttempts,
      failureReason: this.#failureReason,
    };
  }

  /** `swarm/health` projection of the record plus the roster (exposed in every Phoenix state). */
  healthWire(roster: SwarmRoster): SwarmHealthWire {
    const wireRoster = projectSwarmRoster(roster);
    const quarantined = roster.quarantined.map((entry) => ({ id: entry.id, reason: entry.reason }));
    switch (this.#phase) {
      case "starting":
        return { status: "starting", roster: wireRoster, quarantined };
      case "listening":
        return {
          status: this.#portSource === "fallback" ? "port-collision" : "ok",
          ...(this.#port === null ? {} : { port: this.#port }),
          roster: wireRoster,
          quarantined,
        };
      case "draining":
        return {
          status: "draining",
          ...(this.#port === null ? {} : { port: this.#port }),
          roster: wireRoster,
          quarantined,
        };
      default:
        return { status: "down", roster: wireRoster, quarantined };
    }
  }

  /**
   * Toolkit tool state for Swarm (spec failure modes): absent binary is `unavailable(not-bundled)`,
   * exhausted/bearer-rejected launches are `failed(..., retryable=false)` until toggle-or-reboot.
   */
  toolState(): ToolkitToolState {
    switch (this.#phase) {
      case "listening":
        return { state: "ready" };
      case "starting":
        return { state: "starting" };
      case "absent":
        return { state: "unavailable", reason: "not-bundled" };
      case "failed":
        // F-77: squat-exhausted failure stays retryable (a later start() may win a fresh port);
        // genuine bearer/runtime failures remain non-retryable for this boot.
        return { state: "failed", reason: this.#failureReason ?? "runtime-exit", retryable: this.#failureRetryable };
      case "draining":
        return { state: "failed", reason: "draining", retryable: true };
      case "stopped":
        return { state: "disabled", source: "phoenix-supervisor" };
    }
  }

  /** Whether new `swarm_*` dispatches are accepted right now (listening only). */
  isAcceptingDispatches(): boolean {
    return this.#phase === "listening";
  }

  /**
   * Runs one dispatch against the listening Phoenix, tracked as in-flight so `drain()` can wait
   * for it. Rejects immediately with a typed `PhoenixDispatchError` while draining or down.
   */
  async dispatch<T>(work: () => Promise<T>): Promise<T> {
    if (this.#phase === "draining") throw new PhoenixDispatchError("draining");
    if (this.#phase !== "listening") throw new PhoenixDispatchError("down");
    this.#inFlight += 1;
    try {
      return await work();
    } finally {
      this.#inFlight -= 1;
      if (this.#inFlight === 0) {
        this.#inFlightDrained?.();
        this.#inFlightDrained = null;
      }
    }
  }

  /**
   * Starts supervision from pre-flight (idempotent while starting/listening). Resolves when Phoenix
   * is listening or has settled into `absent`/`failed`; never rejects for child failures.
   */
  async start(): Promise<PhoenixSupervisorStatus> {
    if (this.#phase === "listening") return this.status();
    if (this.#startPromise !== null) {
      await this.#startPromise;
      return this.status();
    }
    if (this.#phase === "draining") return this.status();
    this.#stopRequested = false;
    this.#failureReason = null;
    this.#failureRetryable = false;
    this.#launchAttempts = 0;
    this.#port = null;
    this.#startPromise = this.#preFlightAndLaunch().then(
      () => undefined,
      () => undefined,
    );
    try {
      await this.#startPromise;
    } finally {
      this.#startPromise = null;
    }
    return this.status();
  }

  /**
   * Toggle-off / quit: health → `draining`, new dispatches fail typed-`draining` immediately,
   * in-flight runs get up to `PHOENIX_DRAIN_TIMEOUT_MS`, then the child is terminated
   * (TERM, grace, KILL) and the bearer revoked. Never blocks on a stuck in-flight run.
   */
  async drain(): Promise<void> {
    if (this.#phase === "absent" || this.#phase === "stopped" || this.#phase === "failed") {
      this.#bearer.revoke();
      return;
    }
    this.#stopRequested = true;
    this.#phase = "draining";
    if (this.#inFlight > 0) {
      await Promise.race([
        new Promise<void>((resolve) => {
          this.#inFlightDrained = resolve;
        }),
        sleep(this.#drainTimeoutMs),
      ]);
      this.#inFlightDrained = null;
    }
    if (this.#startPromise !== null) {
      await this.#startPromise;
      this.#startPromise = null;
    }
    await this.#terminateChild();
    this.#bearer.revoke();
    this.#port = null;
    this.#chosenPort = null;
    this.#child = null;
    this.#phase = "stopped";
  }

  /** Immediate stop (app quit after drain, cleanup): terminate only the tracked child, revoke the bearer. */
  async stop(): Promise<void> {
    this.#stopRequested = true;
    if (this.#startPromise !== null) {
      await this.#startPromise;
      this.#startPromise = null;
    }
    await this.#terminateChild();
    this.#bearer.revoke();
    this.#child = null;
    this.#port = null;
    this.#chosenPort = null;
    if (this.#phase !== "absent") this.#phase = "stopped";
  }

  async #preFlightAndLaunch(): Promise<void> {
    this.#phase = "starting";
    try {
      // Pre-flight: bind the preferred port ourselves. Occupied means fallback — never probe,
      // kill, or adopt whatever owns 4041; the occupant is untouched.
      let port = this.#preferredPort;
      let source: "preferred" | "fallback" = "preferred";
      if (await portInUse(this.#preferredPort)) {
        port = await this.#ephemeralPort();
        source = "fallback";
      }
      this.#chosenPort = port;
      this.#portSource = source;
      await this.#launchLoop(port, source);
    } catch {
      // Unexpected pre-flight/launch errors (e.g. ephemeralPort) must settle, never stick at starting.
      this.#settleFailedUnexpectedly();
    }
  }

  /** Settles a still-`starting` supervisor after an unexpected launch error. */
  #settleFailedUnexpectedly(): void {
    if (this.#phase !== "starting") return;
    this.#bearer.revoke();
    this.#child = null;
    this.#port = null;
    this.#failureReason ??= "runtime-exit";
    this.#phase = this.#stopRequested ? "stopped" : "failed";
  }

  async #launchLoop(initialPort: number, initialSource: "preferred" | "fallback"): Promise<void> {
    try {
      await this.#launchLoopInner(initialPort, initialSource);
    } catch {
      // F-15: settle at loop level (e.g. ephemeralPort failure after a crash) so
      // startPromise callers never hang/reject and bearer/child state stays consistent.
      try {
        await this.#terminateChild();
      } catch {
        // terminating below is best-effort; settling is mandatory
      }
      this.#child = null;
      this.#bearer.revoke();
      this.#port = null;
      if (this.#phase === "starting" || this.#phase === "listening") {
        this.#failureReason ??= "runtime-exit";
        this.#phase = this.#stopRequested ? "stopped" : "failed";
      }
    }
  }

  async #launchLoopInner(initialPort: number, initialSource: "preferred" | "fallback"): Promise<void> {
    let port = initialPort;
    let source = initialSource;
    let squatRetries = 0;
    while (this.#launchAttempts < this.#maxLaunchAttempts) {
      if (this.#stopRequested) {
        this.#phase = "stopped";
        return;
      }
      this.#phase = "starting";
      this.#portSource = source;
      this.#chosenPort = port;
      const bearer = BearerHandle.generate();
      this.#bearer = bearer;
      const outcome = await this.#launchOnce(port, bearer);
      if (outcome.kind === "ready" && this.#stopRequested) {
        await this.#terminateChild();
        this.#child = null;
        bearer.revoke();
        this.#phase = "stopped";
        return;
      }
      if (outcome.kind === "ready") {
        this.#phase = "listening";
        this.#port = port;
        this.#failureReason = null;
        return;
      }
      bearer.revoke();
      if (this.#child !== null && outcome.kind !== "exited") {
        await this.#terminateChild();
        this.#child = null;
      }
      if (outcome.kind === "absent") {
        // Absent binary: no attempts consumed (see #launchOnce), no retry.
        this.#failureReason = "not-bundled";
        this.#phase = "absent";
        return;
      }
      if (outcome.kind === "bearer_rejected") {
        // F-49: pid+bad-proof can be a TOCTOU squatter that guessed/observed the sequential
        // child pid, not proof our child rejected the bearer. Never settle terminally on
        // first sight: fall through to the bounded retry below (fallback port when the
        // preferred port is occupied), failing as bearer_rejected only at the launch cap.
      }
      if (outcome.kind === "squatted") {
        // F-77: a squatter answered with the observed child pid + bad proof but our child
        // does not own the port. The probe-release/preferred race must not consume the
        // launch cap or settle non-retryable: refund the attempt and retry on a fresh
        // ephemeral port (squatter cannot pre-know it), bounded by squatRetries.
        if (this.#launchAttempts > 0) this.#launchAttempts -= 1;
        if (squatRetries < this.#maxLaunchAttempts && !this.#stopRequested) {
          squatRetries += 1;
          port = await this.#ephemeralPort();
          source = "fallback";
          this.#portSource = source;
          this.#chosenPort = port;
          continue;
        }
        this.#failureReason = "bearer_rejected";
        this.#failureRetryable = true;
        this.#phase = this.#stopRequested ? "stopped" : "failed";
        return;
      }
      if (this.#stopRequested) {
        this.#phase = "stopped";
        return;
      }
      if ((outcome.kind === "exited" || outcome.kind === "bearer_rejected" || outcome.kind === "timeout") && source === "preferred" && port === this.#preferredPort) {
        // Race window: pre-flight passed but 4041 was taken before Phoenix bound it. One
        // collision consumes one fallback launch against the same cap; fallback is then sticky.
        if (await portInUse(this.#preferredPort)) {
          port = await this.#ephemeralPort();
          source = "fallback";
          this.#portSource = source;
          this.#chosenPort = port;
        }
      }
      if (this.#launchAttempts >= this.#maxLaunchAttempts) {
        this.#failureReason =
          outcome.kind === "timeout" ? "ready-timeout" : outcome.kind === "bearer_rejected" ? "bearer_rejected" : "runtime-exit";
        this.#phase = "failed";
        return;
      }
      // Crash (not collision): relaunch on the same port with a fresh bearer while attempts remain.
    }
    this.#failureReason = "runtime-exit";
    this.#phase = "failed";
  }

  async #launchOnce(port: number, bearer: BearerHandle): Promise<LaunchOutcome> {
    const header = bearer.authorizationHeader();
    const child = spawn(this.#binaryPath, [...this.#binaryArgs], {
      env: {
        ...this.#baseEnv,
        [PHOENIX_PORT_ENV_VAR]: String(port),
        [PHOENIX_BEARER_ENV_VAR]: header === null ? "" : header.slice("Bearer ".length),
      },
      stdio: "ignore",
      windowsHide: true,
    });
    this.#child = child;
    this.#launchAttempts += 1;

    let spawnCode: string | undefined;
    let exited = false;
    let settle: () => void = () => undefined;
    const childSettled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      spawnCode = error.code;
      exited = true;
      settle();
    });
    child.once("exit", () => {
      exited = true;
      settle();
    });
    // Post-ready crash handler registered at spawn time: an exit between probe
    // success and late registration must not be missed. It only acts once ready.
    let ready = false;
    const handlePostReadyCrash = () => {
      if (!ready) return;
      if (this.#child === child && this.#phase === "listening" && !this.#stopRequested) {
        this.#child = null;
        this.#port = null;
        this.#bearer.revoke();
        this.#phase = "starting";
        this.#startPromise = this.#launchLoop(port, this.#portSource ?? "preferred").then(
          () => undefined,
          () => this.#settleFailedUnexpectedly(),
        );
        void this.#startPromise.then(() => {
          this.#startPromise = null;
        });
      }
    };
    child.once("exit", handlePostReadyCrash);

    const probe = this.#probeUntilReady(port, header, child.pid ?? null, () => exited);
    const outcome = await Promise.race([
      probe,
      childSettled.then((): LaunchOutcome => {
        if (spawnCode === "ENOENT") {
          // Absent binary consumes no launch attempt.
          this.#launchAttempts -= 1;
          this.#child = null;
          return { kind: "absent" };
        }
        return { kind: "exited" };
      }),
    ]);
    if (outcome.kind !== "ready") {
      await probe.catch(() => undefined);
      return outcome;
    }
    // Already exited before the ready flag flips: report exited so #launchLoop
    // relaunches/fails through the normal outcome path instead of missing the exit.
    if (child.exitCode !== null || child.signalCode !== null) {
      return { kind: "exited" };
    }
    ready = true;
    return outcome;
  }

  /**
   * Polls readiness with a pid-bound challenge (F-20): each probe sends a fresh nonce
   * (never the bearer) and readiness requires HMAC(bearer, nonce) plus the spawned
   * child's pid in the response headers. A squatter on the port learns no bearer and
   * cannot forge either value.
   */
  async #probeUntilReady(
    port: number,
    header: string | null,
    childPid: number | null,
    isExited: () => boolean,
  ): Promise<LaunchOutcome> {
    const token = header === null ? null : header.slice("Bearer ".length);
    const deadline = Date.now() + this.#readyTimeoutMs;
    // F-59: consecutive pid+bad-proof polls required before classifying as
    // bearer_rejected, so a transient TOCTOU squatter that briefly answers with a
    // guessed sequential pid cannot force a terminal rejection on the first poll.
    let badProofStreak = 0;
    while (Date.now() < deadline) {
      if (isExited() || this.#stopRequested) return { kind: "exited" };
      try {
        const nonce = randomBytes(32).toString("hex");
        const { status, proof, pid } = await this.#probeOnce(port, nonce, Math.max(1, Math.min(this.#readyProbeIntervalMs, deadline - Date.now())));
        // F-32: a bare status (401 included) proves nothing about who answered — a TOCTOU squatter
        // must not permanently fail supervision as `bearer_rejected`. Only a response carrying the
        // spawned child's pid with a bad proof is a genuine bearer rejection; anything else loops.
        const expected = token === null ? "" : createHmac("sha256", token).update(nonce).digest("hex");
        const proofBuf = Buffer.from(proof.toLowerCase());
        const expectedBuf = Buffer.from(expected);
        const proofOk =
          expectedBuf.length > 0 &&
          proofBuf.length === expectedBuf.length &&
          timingSafeEqual(proofBuf, expectedBuf);
        const pidOk = childPid !== null && pid === String(childPid);
        if ((proof !== "" || pid !== "") && pidOk && !proofOk) {
          // F-68: pid is observable/guessable (/proc), so pid+bad-proof — however many
          // polls — never settles bearer_rejected early. Keep polling until child exit
          // (bind failure vs squatter) or the deadline; classify only at the deadline
          // and only if the still-live child verifiably owns the listening port.
          badProofStreak += 1;
          await sleep(this.#readyProbeIntervalMs);
          continue;
        }
        badProofStreak = 0;
        // F-86: proof+pid alone is not ownership — the bearer travels via the child's
        // env, readable same-user via /proc/<pid>/environ, so a squatter that wins the
        // pre-flight TOCTOU race can forge a correct HMAC while our child is still
        // starting. Where /proc ownership is verifiable (Linux, as on the deadline
        // path), settle ready only when the child verifiably owns the listening port;
        // otherwise keep polling (deadline classification then retries on a fresh port).
        if (status >= 200 && status < 300 && proofOk && pidOk && childPid !== null && this.#ownsLoopbackPort(childPid, port) && !isExited() && this.#child !== null && this.#child.exitCode === null) {
          return { kind: "ready" };
        }
        await sleep(this.#readyProbeIntervalMs);
      } catch {
        badProofStreak = 0;
        await sleep(this.#readyProbeIntervalMs);
      }
    }
    if (
      badProofStreak >= 3 &&
      !isExited() &&
      this.#child !== null &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null &&
      childPid !== null
    ) {
      // F-77: pid+bad-proof from a responder our child does not own the port for is a
      // squatter (pid is observable via /proc), not a genuine bearer rejection.
      return this.#ownsLoopbackPort(childPid, port) ? { kind: "bearer_rejected" } : { kind: "squatted" };
    }
    return { kind: "timeout" };
  }

  #probeOnce(
    port: number,
    nonce: string,
    timeoutMs: number,
  ): Promise<{ status: number; proof: string; pid: string }> {
    return new Promise((resolve, reject) => {
      const request = httpGet(
        {
          host: PHOENIX_LOOPBACK_HOST,
          port,
          path: "/",
          headers: { "x-kanbanos-swarm-challenge": nonce },
        },
        (response) => {
          response.resume();
          resolve({
            status: response.statusCode ?? 0,
            proof: String(response.headers["x-kanbanos-swarm-proof"] ?? ""),
            pid: String(response.headers["x-kanbanos-phoenix-pid"] ?? ""),
          });
        },
      );
      request.once("error", reject);
      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error("phoenix readiness probe timed out"));
      });
    });
  }

  /** Terminates only the tracked child: TERM, brief grace, then KILL. */
  async #terminateChild(): Promise<void> {
    const child = this.#child;
    if (child === null || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    child.kill("SIGTERM");
    const graceful = await Promise.race([exited.then(() => true), sleep(this.#terminateGraceMs).then(() => false)]);
    if (!graceful) {
      child.kill("SIGKILL");
      await Promise.race([exited, sleep(this.#terminateGraceMs)]);
    }
  }
}
