/**
 * Phoenix supervisor (U3a, SPE-52302; normative contract in specs/phoenix-supervision.md).
 *
 * Launches the Phoenix/NIF child on loopback `127.0.0.1`, preferred port 4041 with sticky
 * ephemeral fallback when 4041 is occupied, probes readiness with a per-launch bearer, relaunches
 * a crashed child a bounded number of times, and drains in-flight dispatches on toggle-off.
 *
 * The bearer is generated per launch (32 bytes from the OS CSPRNG), lives only in this module's
 * memory, is passed to the child solely through an inherited pipe FD (`KANBANOS_SWARM_BEARER_FD`),
 * and is attached by the supervisor itself as an `Authorization` header on its own loopback calls.
 * It is never in env or argv, never logged, never persisted, and never part of any health projection:
 * the supervisor record (child handle + bearer) is internal and swarm health is a projection of it.
 * This package's only runtime dependency is the leaf `@kanbanos/shared/substrate-mcp-entry`
 * predicate module (imports nothing; shared never imports connectors, so no cycle); the host
 * validates the health shape against the shared wire schema before it reaches the renderer.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import type { AddressInfo, Server, Socket } from "node:net";
import type { Writable } from "node:stream";

import { acquireSupervisorLock, holdListener, PHOENIX_DEFAULT_LOCK_PATH } from "./phoenix-host.js";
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
/** Environment variable naming the inherited pipe FD the child reads the per-launch bearer from. */
export const PHOENIX_BEARER_FD_ENV_VAR = "KANBANOS_SWARM_BEARER_FD";
/** Environment variable naming the inherited listening-socket FD (POSIX only) the child must adopt. */
export const PHOENIX_SOCKET_FD_ENV_VAR = "KANBANOS_SWARM_SOCKET_FD";
const PHOENIX_BEARER_FD = 3;
const PHOENIX_SOCKET_FD = 4;
/** F-1: responder-binding headers — the responder must prove knowledge of the per-launch bearer (HMAC of a fresh nonce) and report the spawned child's pid before any bearer is sent, and again on the authenticated response over the same pinned socket. Port responses alone (401/200 to any bearer) never establish readiness: a squatter winning the port in the pre-flight/spawn gap cannot forge the proof and never harvests the bearer. */
export const PHOENIX_CHALLENGE_HEADER = "x-kanbanos-phoenix-challenge";
export const PHOENIX_PROOF_HEADER = "x-kanbanos-phoenix-proof";
export const PHOENIX_PID_HEADER = "x-kanbanos-phoenix-pid";

/**
 * Opaque per-launch bearer. The token sits in a private field, so it cannot leak through
 * JSON serialization, spreads, or casual inspection of the supervisor record.
 */
export class BearerHandle {
  #token: string | null;
  readonly #redacted: boolean;

  private constructor(token: string | null, redacted = false) {
    this.#token = token;
    this.#redacted = redacted;
  }

  /** F-4: detached snapshot for record() — present() reflects liveness at snapshot time but never yields the token. */
  static redacted(present: boolean): BearerHandle {
    return new BearerHandle(present ? "" : null, true);
  }

  /** Fresh bearer: 32 bytes from the OS CSPRNG, base64url-encoded. Exists only in supervisor memory. */
  static generate(): BearerHandle {
    return new BearerHandle(randomBytes(32).toString("base64url"));
  }

  /** Bearer before generation / after revocation: holds no token. */
  static empty(): BearerHandle {
    return new BearerHandle(null);
  }

  /** Whether a usable token is currently held. Redacted snapshots never report present: they hold no authorizing material, so present() must agree with authorizationHeader() (F-6). */
  present(): boolean {
    return !this.#redacted && this.#token !== null && this.#token !== "";
  }

  /** `Authorization` header value for the supervisor's own loopback calls, or null when revoked. */
  authorizationHeader(): string | null {
    return this.#redacted || this.#token === null ? null : `Bearer ${this.#token}`; // F-4: redacted snapshots never yield material
  }

  /** Drops the token reference. A relaunch always generates a fresh bearer. */
  revoke(): void {
    this.#token = null;
  }
}

export type PhoenixSupervisorPhase = "absent" | "starting" | "listening" | "draining" | "stopped" | "failed";

/** Internal failure codes; surfaced to the host only as reason codes, never with token material. */
export type PhoenixFailureReason =
  | "not-bundled"
  | "bearer_rejected"
  | "runtime-exit"
  | "ready-timeout"
  | "already-running"
  | "preflight-failed";

/** Why a `stopped` supervisor stopped. */
export type PhoenixStopReason = "drained" | "drain-timeout" | "cancelled";

/**
 * Supervisor record (internal, never serialized whole): the `child` OS handle and the `bearer`
 * are held only here in Main. swarm health is a projection of this record (see `healthWire`).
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

/** Swarm health wire shape (strict in @kanbanos/shared `kanbanosSwarmHealthSchema`). */
export interface SwarmHealthWire {
  readonly status: "down" | "starting" | "ok" | "port-collision" | "draining" | "stopped";
  /** Only on `down`/`stopped`; absent on a `down` that precedes the first start. */
  readonly reason?: Exclude<PhoenixFailureReason, "ready-timeout"> | PhoenixStopReason;
  /** Present while a port is assigned: `starting` (once bound), `ok`, `port-collision`, `draining`. */
  readonly port?: number;
  /** Supervision episode counter; consumers drop messages older than the last applied one. */
  readonly generation: number;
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
  /** Binary arguments. Must never contain the bearer; the bearer travels by the pipe FD only. */
  readonly binaryArgs?: readonly string[];
  /** Preferred loopback port; defaults to `PHOENIX_PREFERRED_PORT`. */
  readonly preferredPort?: number;
  readonly readyTimeoutMs?: number;
  readonly readyProbeIntervalMs?: number;
  readonly maxLaunchAttempts?: number;
  readonly drainTimeoutMs?: number;
  readonly terminateGraceMs?: number;
  /** Base environment for the child; the port/FD variables are set on top of it. */
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Singleton supervision lock file; defaults to the per-user `~/.kanbanos` path. */
  readonly lockPath?: string;
}

type LaunchOutcome =
  | { readonly kind: "ready" }
  | { readonly kind: "exited" }
  | { readonly kind: "bearer_rejected" }
  | { readonly kind: "absent" }
  | { readonly kind: "timeout" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cancellable sleep for races: cancel() clears the timer so a losing race does not keep the event loop alive. */
function sleepCancellable(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/** F-6/F-10/F-4: allowlist (fail closed) — a denylist on key names misses
 *  credential-bearing values under innocent names (HTTPS_PROXY/http_proxy
 *  URLs with embedded credentials, POSTGRES_URL/REDIS_URL, *_CONNECTION_URI /
 *  *_URI), so only known-benign runtime keys (paths, locale, temp) pass. */
const PHOENIX_ENV_ALLOWLIST = new Set([
  "PATH", "HOME", "LANG", "LANGUAGE", "TZ", "TERM", "COLORTERM",
  "TMPDIR", "TEMP", "TMP", "NODE_ENV",
  "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
]);
const PHOENIX_LC_ALLOWLIST = new Set([
  "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_TIME", "LC_NUMERIC", "LC_MONETARY",
  "LC_COLLATE", "LC_PAPER", "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE",
  "LC_MEASUREMENT", "LC_IDENTIFICATION",
]);
/** F-10/F-6: bearer material must never travel in argv (spec forbids); reject at construction/spawn. */
const PHOENIX_ARGS_BEARER_PATTERN = /bearer|authorization|KANBANOS_SWARM_BEARER_TOKEN|substrate[\s_-]*token|api[-_]?key|passwd|private[-_]?key/i;
/** Secret-carrying long-flag names, matched as whole tokens (split on
 *  separators/camelCase, `=value` stripped): argv is world-visible in process
 *  listings. `--header-value`/`--auth_token`/`--api-token-value` are rejected,
 *  but benign `--environment`/`--help` and single-dash flags (`-p`, `-h`, `-a`)
 *  are not — single-dash rejection is conditioned on actual bearer material
 *  (pattern/fragments/windows below), never on a flag letter. */
// F-13: "env" alone is NOT a marker (benign --environment flags); env-FILE
// loading flags are rejected explicitly below. Note: argv screening cannot
// stop a child that itself reads files/env — it only keeps bearer/header
// material and known secret-file flags out of world-visible listings.
const PHOENIX_ARGS_SECRET_FLAG_MARKERS = ["bearer", "token", "auth", "header", "secret", "credential", "password", "passwd", "apikey", "privatekey"];
function assertBinaryArgsClean(args: readonly string[], bearerToken?: string, screenMarkers = true): void {
  const bearer = bearerToken?.trim() ?? "";
  // F-6: check every encoding a caller might smuggle the bearer through — split fragments,
  // separator-stripped, percent-decoded, base64/base64url/hex, reversed. The constructor call
  // has no live bearer yet, so pattern/flag checks run there; #launchOnce re-runs with the
  // live bearer before spawn, which is what catches split/encoded token copies.
  const fragments =
    bearer.length >= 20
      ? [bearer, bearer.slice(0, bearer.length >> 1), bearer.slice(bearer.length >> 1)] // F-7: no 12-char fragments/windows
      : bearer === ""
        ? []
        : [bearer];
  const encoded =
    bearer === ""
      ? []
      : [
          Buffer.from(bearer).toString("base64"),
          Buffer.from(bearer).toString("base64url"),
          Buffer.from(bearer).toString("hex"),
          [...bearer].reverse().join(""),
        ];
  const reject = (): never => {
    throw new Error("phoenix binaryArgs must not contain bearer/header material; the bearer travels by pipe FD only");
  };
  // No short sliding windows: a 12-char window of an encoded form matches
  // benign long hex/base64 ids/hashes by chance and blocks launch. Full
  // bearer/encoding and half-bearer fragments are checked below instead.
  for (const arg of args) {
    let decoded = arg;
    try {
      decoded = decodeURIComponent(arg);
    } catch {
      decoded = arg;
    }
    const forms = [arg, decoded, arg.replace(/[^a-z0-9]/gi, ""), decoded.replace(/[^a-z0-9]/gi, "")];
    const compact = forms[3]!.toLowerCase();
    if (
      screenMarkers &&
      (PHOENIX_ARGS_BEARER_PATTERN.test(arg) ||
      PHOENIX_ARGS_BEARER_PATTERN.test(decoded) ||
      compact.includes("bearertoken") ||
      compact.includes("authorization") ||
      compact.includes("kanbanoswarmbearertoken") ||
      compact.includes("substratetoken"))
    ) {
      reject();
    }
    // Long flags only, whole-token match: --header-value/--auth_token name a
    // secret carrier; --environment/--help do not. Single-dash flags are not
    // rejected by letter (ordinary -p/-h/-a/-t launches stay launchable) —
    // actual bearer material in any arg is rejected below/at launch.
    const rawFlag = /^\s*(--[^=\s]+|-[^\s]+)/.exec(decoded)?.[1] ?? "";
    // F-30: single-dash combined flags are checked too when the flag name is
    // longer than one letter (bare -p/-h/-t stay allowed).
    if (screenMarkers && rawFlag.startsWith("-") && rawFlag.replace(/^-+/, "").length > 1) {
      // F-5: split camelCase/acronym boundaries BEFORE lowercasing, then
      // lowercase before the separator split — otherwise uppercase letters
      // act as separators (or glue acronyms like APIToken into one token)
      // and lowercase markers (--TOKEN/--apiToken/--envFile) never match.
      const flagTokens = rawFlag
        .replace(/^-+/, "")
        .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      if (flagTokens.some((token) => PHOENIX_ARGS_SECRET_FLAG_MARKERS.includes(token))) {
        reject();
      }
      // F-13: env-FILE loading flags (--envfile / --env-file / --env_file) rejected.
      const compactFlag = flagTokens.join("");
      if (compactFlag.includes("envfile") || rawFlag.toLowerCase().replace(/[^a-z0-9]/g, "").includes("envfile")) reject();
      // F-10: combined single-dash flags (-eTOKEN/-oAuthorization) hide the
      // marker as a suffix of one token — whole-token match misses them.
      if (!rawFlag.startsWith("--") && PHOENIX_ARGS_SECRET_FLAG_MARKERS.some((m) => compactFlag.includes(m))) reject();
    }
    // F-11: at launch time also reject any 16-char window of the live bearer
    // (or its encodings) in this arg. 8 chars false-positived on benign long
    // hex/base64 args (hashes/ids) that construction-time checks passed.
    // No short-window screening (12-char per-arg / 8-char single-dash):
    // benign hashes/ids share such windows with encoded forms by chance.
    // Full bearer, encodings and half fragments are rejected below.
    if (screenMarkers && /^[a-z0-9_-]*(bearer|token|authorization|secret|credential)[a-z0-9_-]*\s*=/i.test(decoded)) reject();
    for (const needle of [...fragments, ...encoded]) {
      if (needle !== "" && forms.some((form) => form.includes(needle) || form.toLowerCase().includes(needle.toLowerCase()))) {
        reject();
      }
    }
  }
  // F-10: bearer word split across argv entries (['Bear','er …']) evades per-arg checks — test joined form.
  if (screenMarkers && PHOENIX_ARGS_BEARER_PATTERN.test(args.join(""))) reject();
  // F-7: a bearer split across argv entries (even sub-12-char chunks, with
  // separators) is still visible in listings and reassemblable by the child.
  if (bearer !== "") {
    const joined = args.join("");
    const joinedAlnum = joined.replace(/[^a-z0-9]/gi, "");
    const needles = [bearer, ...encoded];
    // F-30: compare alnum-stripped forms on both sides so a bearer containing
    // '-'/'_' reassembled across args (separators stripped in joinedAlnum)
    // still matches, including 16-char alnum windows.
    const alnum = (s: string) => s.replace(/[^a-z0-9]/gi, "").toLowerCase();
    const alnumNeedles = needles.map(alnum).filter((n) => n !== "");
    // No 6-char joined windows: any benign long alnum arg sharing a
    // 6-char substring with the bearer/encodings would false-positive.
    // F-14: reject any >=12-char fragment (already-computed fragments and
    // 12-char windows of the bearer alnum form) in joined alnum form — a
    // 23-char visible fragment with separators must not slip past 24-windows.
    const alnumFragments = fragments.map(alnum).filter((n) => n.length >= 6); // F-5: >=6 so sub-12 fragments are rejected
    const joinedLower = joinedAlnum.toLowerCase();
    // F-46: 12-char windows over EVERY alnum needle form (raw bearer plus
    // base64/base64url/hex/reversed), not only the raw bearer — a 12–23-char
    // encoded fragment split across argv (separators stripped in
    // joinedAlnum) must not pass while the raw-bearer equivalent is rejected.
    if (needles.some((n) => n !== "" && (joined.includes(n) || joinedLower.includes(n.toLowerCase()))) || alnumNeedles.some((n) => joinedLower.includes(n)) || alnumFragments.some((n) => joinedLower.includes(n))) reject();
  }
}
function scrubbedBaseEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    // F-15 (round2): env keys are case-sensitive on POSIX — a lowercase `path`/`home` must not pass the uppercase allowlist check and create duplicate PATH/path entries; only win32 matching is case-insensitive.
    if (process.platform !== "win32" && key !== key.toUpperCase()) continue;
    const upper = key.toUpperCase();
    // F-16: HOME is kept only as a plain absolute path (many binaries need
    // it); PATH keeps only fixed system bin dirs.
    if (upper === "HOME") {
      // F-16: world-writable/ephemeral dirs (/tmp/evil etc.) are not a home —
      // a child trusting HOME there would read attacker-planted config.
      const normalizedHome = value === undefined ? undefined : value.replace(/^\/+/, "/").replace(/^\/private\//, "/");
      let worldWritable = normalizedHome !== undefined && /^\/(?:tmp|var\/tmp|dev\/shm|run\/shm)(?:\/|$)/.test(normalizedHome);
      // F-7: no statSync on HOME — sandboxed/inaccessible homes must not lose
      // HOME or stall startup on synchronous filesystem IO.
      if (!worldWritable && value !== undefined && /(^|[\\/])\.([\\/]|$)/.test(value)) worldWritable = true;
      // F-63: system directories are not a home — a child trusting HOME=/etc
      // (or /usr, /proc, C:\Windows) reads planted system config, not user config.
      if (!worldWritable && normalizedHome !== undefined && (/^\/(?:etc|proc|sys|dev|boot|bin|sbin|usr|lib|lib64)(?:\/|$)/.test(normalizedHome) || /^[a-z]:\\(?:windows|program files)(?:\\|$)/i.test(normalizedHome))) worldWritable = true;
      // F-7: no strict home-shape allowlist — /var/root, /workspace,
      // container-managed homes etc. are legitimate; the world-writable
      // check above plus absolute/control-char/`..` checks cover the threat.
      if (value === undefined || worldWritable || value.length > 4096 || /[\u0000-\u001F\u007F]/.test(value) || !(value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) || /(^|[\\/])\.\.([\\/]|$)/.test(value)) continue;
      env[key] = value;
      continue;
    }
    if (upper === "PATH") {
      if (value === undefined || /[\u0000-\u001F\u007F]/.test(value)) continue;
      // F-2: Windows PATH entries are ';'-separated drive paths — a POSIX-only allowlist/split dropped every entry on win32, leaving no PATH.
      const winLike = process.platform === "win32" || /[A-Za-z]:\\/.test(value);
      if (winLike) {
        // F-7: keep every absolute drive entry (incl. user-local bin dirs);
        // only relative/dot-dot entries are dropped.
        const safe = value.split(";").map((e) => e.trim().replace(/\\+$/, "")).filter((e) => /^[a-z]:\\/i.test(e) && !/(^|[\\/])\.\.([\\/]|$)/.test(e));
        if (safe.length > 0) env[key] = safe.join(";");
      } else {
        // F-7: keep every absolute entry (incl. user-local bin dirs such as
        // /home/user/.local/bin); drop relative/world-writable-temp entries.
        const normPosix = (p: string): string => { const abs = p.startsWith("/"); const out: string[] = []; for (const seg of p.split("/")) { if (seg === "" || seg === ".") continue; if (seg === "..") { out.pop(); continue; } out.push(seg); } return abs && out.length > 0 ? "/" + out.join("/") : ""; };
        const safe = value.split(":").map((e) => normPosix(e.trim())).filter((e) => e.startsWith("/") && !/^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm|run\/shm)(?:\/|$)/.test(e)); // F-2: /private prefix (macOS /tmp -> /private/tmp) must not bypass the temp-dir drop
        if (safe.length > 0) env[key] = safe.join(":");
      }
      continue;
    }
    const isLc = PHOENIX_LC_ALLOWLIST.has(upper);
    if (!PHOENIX_ENV_ALLOWLIST.has(upper) && !isLc) continue;
    if (value === undefined || value.length > 4096 || /[\u0000-\u001F\u007F]/.test(value)) continue;
    if (isLc && !/^[A-Za-z0-9@._-]+$/.test(value)) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i.test(value)) continue;
    env[key] = value;
  }
  return env;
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
  readonly #lockPath: string;
  #releaseLock: (() => void) | null = null;
  #stopReason: PhoenixStopReason = "cancelled";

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
  #inFlightDrained = new Set<() => void>(); // F-25: one resolver per concurrent drain() — a second drain must not overwrite the first's
  #startPromise: Promise<void> | null = null;
  #drainPromise: Promise<void> | null = null; // F-47: lets start() await an in-progress drain instead of losing the request
  #stopRequested = false;
  /** 每次 drain()/stop() 递增；排队中的 start() 据此判断自己是否已被之后的关闭撤销。 */
  #offEpoch = 0;
  #probeAbortController: AbortController | null = null; // F-1: aborted on child exit / stop so a hanging readiness probe settles promptly instead of at the ready deadline
  /** F-1: bumped by start/drain/stop; a crash-relaunch captured under an older generation must not spawn after drain/stop settled. */
  #lifecycleGeneration = 0;

  constructor(options: PhoenixSupervisorOptions) {
    const preferredPort = options.preferredPort ?? PHOENIX_PREFERRED_PORT;
    if (!Number.isInteger(preferredPort) || preferredPort < 1 || preferredPort > 65535) {
      throw new Error(`phoenix preferred port must be an integer in 1-65535, got ${preferredPort}`);
    }
    this.#binaryPath = options.binaryPath;
    // F-5: copy (and freeze) so external mutation after construction cannot bypass construction-time screening.
    // F-7: materialize by indexed single reads into a frozen string copy —
    // a caller retaining/mutating the original array (or getter elements)
    // after construction cannot change what launch screens/spawns.
    const copiedArgs: string[] = [];
    for (let i = 0; i < (options.binaryArgs?.length ?? 0); i += 1) {
      const a: unknown = options.binaryArgs![i];
      if (typeof a !== "string") throw new Error("phoenix binaryArgs must be strings; the bearer travels by pipe FD only");
      copiedArgs.push(a);
    }
    this.#binaryArgs = Object.freeze(copiedArgs);
    assertBinaryArgsClean(this.#binaryArgs);
    this.#preferredPort = preferredPort;
    this.#readyTimeoutMs = options.readyTimeoutMs ?? PHOENIX_READY_TIMEOUT_MS;
    this.#readyProbeIntervalMs = Math.min(
      options.readyProbeIntervalMs ?? PHOENIX_READY_PROBE_INTERVAL_MS,
      PHOENIX_READY_PROBE_INTERVAL_MS,
    );
    this.#maxLaunchAttempts = options.maxLaunchAttempts ?? PHOENIX_MAX_LAUNCH_ATTEMPTS;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? PHOENIX_DRAIN_TIMEOUT_MS;
    this.#terminateGraceMs = options.terminateGraceMs ?? PHOENIX_TERMINATE_GRACE_MS;
    this.#baseEnv = scrubbedBaseEnv(options.baseEnv ?? process.env);
    this.#lockPath = options.lockPath ?? PHOENIX_DEFAULT_LOCK_PATH;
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
      bearer: BearerHandle.redacted(this.#bearer.present()), // F-4: never hand out the live handle/token (or via authorizationHeader) through record()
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

  /** Swarm health projection of the record plus the roster (exposed in every Phoenix state). */
  healthWire(roster: SwarmRoster): SwarmHealthWire {
    const wireRoster = projectSwarmRoster(roster);
    const quarantined = roster.quarantined.map((entry) => ({ id: entry.id, reason: entry.reason }));
    const base = { generation: this.#lifecycleGeneration, roster: wireRoster, quarantined };
    const port = this.#port === null ? {} : { port: this.#port };
    switch (this.#phase) {
      case "starting":
        return { status: "starting", ...(this.#chosenPort === null ? {} : { port: this.#chosenPort }), ...base };
      case "listening":
        return { status: this.#portSource === "fallback" ? "port-collision" : "ok", ...port, ...base };
      case "draining":
        return { status: "draining", ...port, ...base };
      case "stopped":
        return { status: "stopped", reason: this.#stopReason, ...base };
      case "absent":
      case "failed": {
        // `ready-timeout` 只是内部细分；线上统一为"重启次数耗尽"。
        const reason = this.#failureReason === "ready-timeout" ? "runtime-exit" : this.#failureReason;
        return { status: "down", ...(reason === null ? {} : { reason }), ...base };
      }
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
        for (const resolve of this.#inFlightDrained) resolve(); // F-25: settle every concurrent drain
        this.#inFlightDrained.clear();
      }
    }
  }

  /**
   * Starts supervision from pre-flight (idempotent while starting/listening). Resolves when Phoenix
   * is listening or has settled into `absent`/`failed`; never rejects for child failures.
   */
  async start(): Promise<PhoenixSupervisorStatus> {
    if (this.#phase === "listening") return this.status();
    const offEpoch = this.#offEpoch;
    // F-47: a start requested during drain must not return the draining
    // status and be lost — wait for the drain to settle, then re-enter so
    // this same request launches once the supervisor reaches `stopped`.
    if (this.#drainPromise !== null || this.#phase === "draining") {
      const pending = this.#drainPromise;
      if (pending !== null) await pending;
      else await new Promise<void>((resolve) => setImmediate(resolve));
      // 修复：开→关→开→关 落在同一次 drain 内时，第二次 drain() 只返回共享 promise，
      // 排队的 start() 随后照常启动，留下已关闭却仍在运行的 Phoenix（规格 § Drain、验收 26）。
      return this.#offEpoch === offEpoch ? this.start() : this.status();
    }
    if (this.#startPromise !== null) {
      // 等待期间发生的 drain()/stop() 晚于本次请求，不得在其后再启动。
      await this.#startPromise;
      return this.status();
    }
    // F-5: an authenticated 401 is terminal with no retry this boot — a second
    // start() must stay failed(bearer_rejected, retryable=false) instead of
    // resetting the launch cap and respawning Phoenix.
    // F-15: any non-retryable terminal failure (incl. runtime-exit cap) stays
    // failed until toggle-or-reboot; a repeat start() must not reset the cap.
    if (this.#phase === "failed" && !this.#failureRetryable) {
      return this.status();
    }
    this.#stopRequested = false;
    this.#lifecycleGeneration += 1;
    this.#failureReason = null;
    this.#failureRetryable = false;
    this.#launchAttempts = 0;
    this.#port = null;
    this.#chosenPort = null;
    this.#portSource = null;
    const startPromise = this.#preFlightAndLaunch().then(
      () => undefined,
      () => undefined,
    );
    this.#startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      // F-4: a post-ready crash may have overwritten #startPromise with the relaunch
      // loop before this finally runs — only clear the reference this call created.
      if (this.#startPromise === startPromise) this.#startPromise = null;
    }
    return this.status();
  }

  /**
   * Toggle-off / quit: health → `draining`, new dispatches fail typed-`draining` immediately,
   * in-flight runs get up to `PHOENIX_DRAIN_TIMEOUT_MS`, then the child is terminated
   * (TERM, grace, KILL) and the bearer revoked. Never blocks on a stuck in-flight run.
   */
  async drain(): Promise<void> {
    // F-47: expose the in-flight drain so a concurrent start() can await
    // settlement (and then launch) instead of returning `draining` at once.
    // Concurrent drains share this promise (both settle together).
    this.#offEpoch += 1;
    if (this.#drainPromise !== null) return this.#drainPromise;
    const promise = this.#drainInner();
    this.#drainPromise = promise;
    try {
      await promise;
    } finally {
      if (this.#drainPromise === promise) this.#drainPromise = null;
    }
  }

  async #drainInner(): Promise<void> {
    if (this.#phase === "absent" || this.#phase === "stopped" || this.#phase === "failed") {
      this.#lifecycleGeneration += 1; // F-10: invalidate any scheduled/captured relaunch even on the early-return path
      this.#stopRequested = true;
      this.#probeAbortController?.abort(); // F-1: cancel any in-flight readiness probe so drain settles promptly
      this.#bearer.revoke();
      // 规格 § Drain：从 `down` 关闭不改写健康状态（保留原 reason），但必须放开下次
      // start() 的重试，否则终态失败在开关一轮后仍被拒绝。
      if (this.#phase === "failed") this.#failureRetryable = true;
      return;
    }
    this.#stopRequested = true;
    this.#probeAbortController?.abort(); // F-1: cancel any in-flight readiness probe so drain settles promptly
    this.#lifecycleGeneration += 1; // F-1: invalidate any crash-relaunch captured before drain
    const wasListening = this.#phase === "listening";
    // Only a not-yet-serving (starting) episode is cancelled; a listening
    // episode keeps its reason until settlement below (drained/drain-timeout),
    // so a repeated drain can never overwrite a terminal reason with cancelled.
    if (!wasListening) this.#stopReason = "cancelled";
    this.#phase = "draining";
    if (this.#inFlight > 0) {
      const timeout = sleepCancellable(this.#drainTimeoutMs);
      let resolveDrained!: () => void;
      const drained = new Promise<void>((resolve) => {
        resolveDrained = resolve;
        this.#inFlightDrained.add(resolve); // F-25: register alongside any concurrent drain's resolver
      });
      await Promise.race([drained, timeout.promise]);
      timeout.cancel();
      this.#inFlightDrained.delete(resolveDrained); // F-25: remove only this drain's resolver (timeout path)
    }
    // 只有真正在服务过的 episode 才能声称 drained；超时仍有在途调用则如实报 drain-timeout。
    if (wasListening) this.#stopReason = this.#inFlight === 0 ? "drained" : "drain-timeout";
    // F-4: await (and only clear) each run's own promise; a crash relaunch that
    // replaced #startPromise must settle before we terminate child state.
    while (this.#startPromise !== null) {
      const pending = this.#startPromise;
      await pending;
      if (this.#startPromise === pending) this.#startPromise = null;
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
    this.#offEpoch += 1;
    if (this.#phase === "listening" || this.#phase === "draining") {
      this.#stopReason = this.#inFlight === 0 ? "drained" : "drain-timeout";
    } else if (this.#phase !== "stopped") {
      this.#stopReason = "cancelled";
    }
    this.#stopRequested = true;
    this.#probeAbortController?.abort(); // F-1: cancel any in-flight readiness probe so stop settles promptly
    this.#lifecycleGeneration += 1; // F-1: invalidate any crash-relaunch captured before stop
    // F-4: same own-promise guard as drain() — never lose a relaunch loop's reference.
    while (this.#startPromise !== null) {
      const pending = this.#startPromise;
      await pending;
      if (this.#startPromise === pending) this.#startPromise = null;
    }
    await this.#terminateChild();
    this.#bearer.revoke();
    this.#child = null;
    this.#port = null;
    this.#chosenPort = null;
    if (this.#phase !== "absent") this.#phase = "stopped";
    this.#releaseLock?.();
    this.#releaseLock = null;
  }

  async #preFlightAndLaunch(): Promise<void> {
    this.#phase = "starting";
    // 第 0 步：单例锁先于任何端口绑定；锁持有到 stop()，拿不到就绝不启动第二个 Phoenix。
    try {
      this.#releaseLock ??= acquireSupervisorLock(this.#lockPath);
    } catch {
      this.#settlePreflight("preflight-failed");
      return;
    }
    if (this.#releaseLock === null) {
      this.#settlePreflight("already-running");
      return;
    }
    await this.#launchLoop();
  }

  /** Terminal outcome reached before any spawn; a later start() may retry. */
  #settlePreflight(reason: "already-running" | "preflight-failed"): void {
    this.#chosenPort = null;
    this.#failureReason = reason;
    this.#failureRetryable = true;
    this.#phase = this.#stopRequested ? "stopped" : "failed";
  }

  /**
   * Bind-and-hold for one launch: the port in use this episode (preferred at first), else a sticky
   * ephemeral fallback. Never probes, kills or adopts whatever owns an occupied port.
   */
  async #holdLaunchPort(): Promise<Server | null> {
    const wanted = this.#chosenPort ?? this.#preferredPort;
    const held = await holdListener(PHOENIX_LOOPBACK_HOST, wanted).catch(() =>
      holdListener(PHOENIX_LOOPBACK_HOST, 0).catch(() => null),
    );
    if (held === null) return null;
    this.#chosenPort = (held.address() as AddressInfo).port;
    this.#portSource =
      this.#chosenPort === this.#preferredPort && this.#portSource !== "fallback" ? "preferred" : "fallback";
    return held;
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

  async #launchLoop(): Promise<void> {
    try {
      await this.#launchLoopInner();
    } catch {
      // F-15: settle at loop level (e.g. a synchronous spawn failure) so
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

  async #launchLoopInner(): Promise<void> {
    while (this.#launchAttempts < this.#maxLaunchAttempts) {
      if (this.#stopRequested) {
        this.#phase = "stopped";
        return;
      }
      this.#phase = "starting";
      const held = await this.#holdLaunchPort();
      if (held === null) {
        this.#settlePreflight("preflight-failed");
        return;
      }
      if (this.#stopRequested) {
        held.close();
        this.#phase = "stopped";
        return;
      }
      const port = this.#chosenPort!;
      const bearer = BearerHandle.generate();
      this.#bearer = bearer;
      let outcome: LaunchOutcome;
      try {
        outcome = await this.#launchOnce(held, port, bearer);
      } finally {
        if (held.listening) held.close();
      }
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
      if (this.#child !== null) { // F-8: terminate any still-live child on every non-ready outcome; #terminateChild no-ops for a genuinely exited child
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
        // Spec §4/§supervision step 2: an authenticated probe answered 401 is terminal —
        // stop the child (terminated above), settle bearer_rejected, no retry this boot.
        this.#failureReason = "bearer_rejected";
        this.#failureRetryable = false;
        this.#phase = this.#stopRequested ? "stopped" : "failed";
        return;
      }
      if (this.#stopRequested) {
        this.#phase = "stopped";
        return;
      }
      if (this.#launchAttempts >= this.#maxLaunchAttempts) {
        this.#failureReason =
          outcome.kind === "timeout" ? "ready-timeout" : "runtime-exit";
        // F-77: squat/impostor-exhausted ready-timeouts stay retryable (a later
        // start() may win a fresh port); runtime-exit stays non-retryable.
        this.#failureRetryable = outcome.kind === "timeout";
        this.#phase = "failed";
        return;
      }
      // Relaunch with a fresh bearer; the next hold re-uses this port or falls back if it was taken.
    }
    this.#failureReason = "runtime-exit";
    this.#phase = "failed";
  }

  async #launchOnce(held: Server, port: number, bearer: BearerHandle): Promise<LaunchOutcome> {
    const header = bearer.authorizationHeader();
    assertBinaryArgsClean(this.#binaryArgs, header?.slice("Bearer ".length));
    // binaryPath: screen only for actual bearer material/fragments (screenMarkers=false) — marker substrings in dir/file names (…/token-server, …/auth-helper) are legitimate.
    assertBinaryArgsClean([this.#binaryPath], header?.slice("Bearer ".length), false); // F-6: path screened only for an actual bearer value, never marker substrings in legitimate paths
    const generation = this.#lifecycleGeneration;
    // 端口交接：POSIX 上把持有中的监听 FD 直接传给子进程，端口从未空出，没有 TOCTOU。
    // Windows 无法继承监听句柄，只能释放后由子进程重新绑定；残余窗口靠就绪探针的
    // HMAC proof + pid 兜底（抢占者拿不到 bearer，也永远不会被判为 ready）。
    // Node 不公开监听句柄的 FD（stdio 也不接受 net.Server 本身），只能读内部 `_handle.fd`。
    const internals = held as unknown as { readonly _handle: { readonly fd: number } };
    const socketFd = process.platform === "win32" ? null : internals._handle.fd;
    if (socketFd === null) held.close();
    // bearer 只走继承的管道 FD：环境变量对同用户的其他进程可读，且会被孙进程继承。
    const child = spawn(this.#binaryPath, [...this.#binaryArgs], {
      env: {
        ...this.#baseEnv,
        [PHOENIX_PORT_ENV_VAR]: String(port),
        [PHOENIX_BEARER_FD_ENV_VAR]: String(PHOENIX_BEARER_FD),
        ...(socketFd === null ? {} : { [PHOENIX_SOCKET_FD_ENV_VAR]: String(PHOENIX_SOCKET_FD) }),
      },
      stdio: ["ignore", "ignore", "ignore", "pipe", ...(socketFd === null ? [] : [socketFd])],
      windowsHide: true,
    });
    // 必须在 spawn 返回的同一同步段关闭本进程副本：事件循环一转，Main 就会抢走连接。
    if (held.listening) held.close();
    this.#child = child;
    this.#launchAttempts += 1;
    const bearerPipe = child.stdio?.[PHOENIX_BEARER_FD] as Writable | null | undefined;
    // 子进程先退出会触发 EPIPE；退出本身由下面的 exit 路径分类。
    bearerPipe?.on("error", () => undefined);
    if (header !== null) bearerPipe?.end(`${header.slice("Bearer ".length)}\n`, () => bearerPipe.destroy());

    let spawnCode: string | undefined;
    let exited = false;
    let settle: () => void = () => undefined;
    const childSettled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    // F-69: 'close' fires after both 'error' and 'exit'; awaiting it before
    // the absent/exited decision ensures a late ENOENT 'error' is observed.
    const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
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
    // F-6: single-owner claim — exactly one of the ready path (returns
    // `exited` for the loop to relaunch) or this handler relaunches.
    let crashClaimed = false;
    const handlePostReadyCrash = () => {
      if (!ready || crashClaimed) return;
      crashClaimed = true;
      // F-1: only relaunch if no drain/stop/start superseded this launch generation.
      if (this.#child === child && !this.#stopRequested && this.#lifecycleGeneration === generation) {
        this.#child = null;
        this.#port = null;
        this.#bearer.revoke();
        this.#phase = "starting";
        const relaunchPromise = this.#launchLoop().then(
          () => undefined,
          () => this.#settleFailedUnexpectedly(),
        );
        this.#startPromise = relaunchPromise;
        void relaunchPromise.then(() => {
          if (this.#startPromise === relaunchPromise) this.#startPromise = null;
        });
      }
    };
    child.once("exit", handlePostReadyCrash);

    const probe = this.#probeUntilReady(port, header, () => exited, child);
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
      // F-41/F-69: exit may win the race before error sets spawnCode — for an
      // exited child await 'close' (after 'error') so ENOENT is observed and
      // consumes no attempt regardless of event ordering.
      if (outcome.kind === "exited") {
        // F-1: a synthetic 'exited' from #probeUntilReady on stopRequested
        // leaves the live child running; terminate it here or awaiting
        // childClosed wedges against drain()/stop() awaiting this start.
        if (!exited && child.exitCode === null && child.signalCode === null && this.#stopRequested && this.#child === child) {
          await this.#terminateChild();
        }
        await childClosed;
      }
      if (outcome.kind === "exited" && spawnCode === "ENOENT") {
        this.#launchAttempts -= 1;
        this.#child = null;
        return { kind: "absent" };
      }
      await probe.catch(() => undefined);
      // F-8: stopRequested during a non-exited outcome (bearer_rejected/
      // timeout/squatted) leaves the child live; terminate it here instead
      // of relying solely on the caller loop's exit/stop ordering.
      if (!exited && child.exitCode === null && child.signalCode === null && this.#stopRequested && this.#child === child) {
        await this.#terminateChild();
      }
      // F-2: probe may win the race with bearer_rejected just as the child exits on a
      // collision — re-check liveness so the loop takes the exited+collision fallback.
      if (
        outcome.kind === "bearer_rejected" &&
        (exited || child.exitCode !== null || child.signalCode !== null)
      ) {
        return { kind: "exited" };
      }
      return outcome;
    }
    // Claim ownership synchronously with the ready flip: if the child
    // already exited, claim the crash here and report `exited` for the
    // loop's single relaunch; the exit handler then sees the claim and
    // cannot relaunch a second time (and vice versa after ready=true).
    ready = true;
    if (exited || child.exitCode !== null || child.signalCode !== null) {
      crashClaimed = true;
      return { kind: "exited" };
    }
    return outcome;
  }

  /**
   * Spec readiness (§supervision step 2 + obligations (1)–(4)): Phoenix requires
   * `Authorization: Bearer <token>` on every route. Each poll first probes
   * unauthenticated — a spec Phoenix answers 401, proving it enforces the bearer
   * (an impostor returning bare 200 never becomes ready) — then probes with the
   * bearer: an authenticated 2xx is ready, an authenticated 401 is the terminal
   * `bearer_rejected`. Both probes carry the obligation-(4) challenge and must
   * return proof+pid; they run on one pinned keep-alive socket (see below), so
   * a squatter taking the port between them never receives the bearer.
   */
  async #probeUntilReady(
    port: number,
    header: string | null,
    isExited: () => boolean,
    expectedChild: ChildProcess,
  ): Promise<LaunchOutcome> {
    // F-1: pin identity to the spawned child captured at launch — handle
    // liveness plus the obligation-(4) proof/pid headers on the pinned socket.
    const childStillOurs = () =>
      this.#child === expectedChild && !isExited() && expectedChild.exitCode === null && expectedChild.signalCode === null;
    const probeAbort = new AbortController(); // F-1: child exit / stop aborts the in-flight probe (see probeOnce signal) instead of waiting out the ready budget
    this.#probeAbortController = probeAbort;
    const abortProbe = () => probeAbort.abort();
    expectedChild.once("exit", abortProbe);
    if (isExited() || this.#stopRequested) probeAbort.abort();
    const deadline = Date.now() + this.#readyTimeoutMs;
    // F-8: one pinned keep-alive agent for the WHOLE readiness sequence (all
    // polls), destroyed only when the sequence settles — a socket proved
    // against the spawned child in an early poll stays pinned for later
    // polls instead of being torn down and re-dialed per poll.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    // F-5: pin spawned-child identity ONCE for the whole readiness sequence
    // (not recaptured per poll iteration, which reset pid-reuse pinning), and
    // liveness re-reads /proc synchronously (no spawn); on other platforms
    // pidAlive re-runs ps/powershell on every check to re-verify start time
    // and zombie state (F-4) — kill(pid,0) alone passes zombies/reused pids.
    // Fail closed until the non-Linux pin is captured.
    let procCache: { pid: number; at: number; val: { state: string; startTime: string } | null } | null = null;
    const procStatUncached = (pid: number): { state: string; startTime: string } | null => { // F-6: 250ms TTL — sync ps/powershell per check stalls the readiness loop past its deadline; the fresh-dial send still gates on proof+pid headers + direct-child handle liveness
      // F-4: never serve the 250ms cache — a pid reused within the window after the genuine child exits would return the dead child's cached startTime and pass pidAlive's equality check for the reuser. Every pin capture / liveness check computes fresh; the cache is write-only bookkeeping.
      const compute = (): { state: string; startTime: string } | null => {
      try {
        if (process.platform === "linux") {
          const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
          const close = raw.lastIndexOf(")");
          if (close < 0) return null;
          const rest = raw.slice(close + 2).split(" ");
          return { state: rest[0] ?? "", startTime: rest[19] ?? "" };
        }
        if (process.platform === "win32") {
          const out = spawnSync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString("o") }`],
            { encoding: "utf8", timeout: 2_000, windowsHide: true },
          );
          const text = typeof out.stdout === "string" ? out.stdout.trim() : "";
          if (out.status !== 0 || text === "") return null;
          return { state: "R", startTime: text.split(/\r?\n/)[0]?.trim() ?? "" };
        }
        const stat = spawnSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 500 });
        const text = typeof stat.stdout === "string" ? stat.stdout.trim() : "";
        const state = text.split(/\s+/)[0] ?? "";
        if (stat.status !== 0 || state === "") return null;
        const rawStart = text.slice(state.length).trim().replace(/\s+/g, " ");
        // F-5: keep the raw lstart string — Date.parse+floor collapsed
        // distinct spellings to the same second and widened same-second
        // pid-reuse collisions.
        return { state, startTime: rawStart };
      } catch { return null; }
      };
      const val = compute();
      procCache = { pid, at: Date.now(), val };
      return val;
    };
    const pinnedChildPid = expectedChild.pid;
    let childStartTime = pinnedChildPid !== undefined ? procStatUncached(pinnedChildPid)?.startTime : undefined;
    if (childStartTime === "") childStartTime = undefined;
    // F-6: no cached-true on non-Linux — kill(pid,0) succeeds for zombies and
    // just-reused pids, so every check re-verifies start time + zombie state.
    const pidAlive = (): boolean => {
      const pid = expectedChild.pid;
      if (pid === undefined) return false;
      try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") return false; }
      if (process.platform === "linux") {
        const now = procStatUncached(pid);
        if (now === null || now.state.startsWith("Z")) return false;
        if (childStartTime) return now.startTime !== "" && now.startTime === childStartTime;
        return false; // no spawn-time pin: never lazily pin the current pid holder (may be a reuser)
      }
      // Fail closed on non-Linux too: without the spawn-time pin there is
      // no verified owner to compare against — lazy-pinning the first
      // observed process could pin a pid reuser and approve a fresh-dial
      // bearer send to it.
      if (!childStartTime) return false; // never lazily pin the current pid holder (may be a reuser)
      // F-4: every check re-verifies on non-Linux too — kill(pid,0) alone
      // passes zombies and just-exited/reused pids whose exit event has
      // not been processed, reopening the fresh-dial bearer-harvest race.
      const now = procStatUncached(pid);
      if (now === null) return false; // F-3: fail closed — a transient ps/powershell failure must not pass the fresh-dial liveness gate on the child handle alone (zombie/reused pid could harvest the bearer)
      return !now.state.startsWith("Z") && now.startTime !== "" && now.startTime === childStartTime;
    };
    const childSendable = (): boolean => childStillOurs() && pidAlive();
    try {
    while (Date.now() < deadline) {
      if (isExited() || this.#stopRequested) return { kind: "exited" };
      // F-45: per-request timeout bounded by remaining deadline only — capping
      // it at the poll interval aborts every poll from a genuine Phoenix that
      // consistently responds slower than that interval.
      const budget = () => Math.max(1, deadline - Date.now());
      try {
        // Spec obligations only: an unauthenticated probe must be 401 (bearer
        // enforced on every route), then an authenticated 2xx is ready and an
        // authenticated 401 is terminal bearer_rejected. Obligation (4) headers
        // (challenge/proof/pid) are normative in specs/phoenix-supervision.md, not invented.
        if (!childStillOurs()) return { kind: "exited" };
        // F-1: bind the responder before any bearer is sent — fresh-nonce HMAC proof + spawned-child pid required on the unauthenticated 401, and again (fresh nonce) on the authenticated response. A port squatter answering 401/200 to any bearer fails proof/pid, is never marked ready, and never receives the bearer.
        const token = header !== null && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
        const nonce = randomBytes(32).toString("hex");
        // F-8/F-7/F-13: reuse the sequence-wide agent above; the bearer is only
        // written after the assigned socket is proven identical to the
        // unauthenticated probe's socket — unless that response forbids
        // reuse (`Connection: close`, which obligation (3) permits Phoenix
        // to send after every response). On that fresh-dial path the bearer
        // recipient is NOT authenticated by the first socket's proof (a
        // squatter binding the port after the genuine child exits — before
        // its `exit` event is processed — would harvest the bearer and forge
        // the authenticated proof from it), so first re-prove the recipient
        // with an unauthenticated challenge on a fresh socket (proof+pid
        // require bearer knowledge a squatter does not have), pin the bearer
        // to that socket when it is reusable, and gate every send on
        // synchronous OS liveness (kill(pid,0)), not cached exit state.
        // F-23: kill(pid,0) succeeds on zombies and reused pids — on Linux
        // also require /proc state != Z (zombie child not yet reaped by us)
        // and the same start-time captured for this spawned child, so a
        // squatter binding the port after the genuine child died (or pid
        // reuse) can never pass childSendable() on the fresh-dial path.
        // F-4: synchronous OS liveness on every platform — /proc on Linux,
        // `ps` on other POSIX, `tasklist` on Windows. kill(pid,0)+cached exit
        // flags alone pass zombies/just-exited children whose exit event
        // libuv has not processed, reopening the fresh-dial harvest race.
        // F-5: procStatUncached/childStartTime/pidAlive/childSendable are pinned once above, outside the poll loop.
        const unauthenticated = await this.#probeOnce(port, null, budget(), { [PHOENIX_CHALLENGE_HEADER]: nonce }, agent, undefined, undefined, probeAbort.signal); // F-1: cancelled on child exit/stop
        const reusePinned = unauthenticated.socket !== undefined && !unauthenticated.socket.destroyed && !this.#forbidsReuse(unauthenticated.headers);
        if (unauthenticated.status === 401 && header !== null && token !== null && this.#isBoundResponder(unauthenticated.headers, nonce, token, expectedChild)) {
          if (!childStillOurs()) return { kind: "exited" };
          const authNonce = randomBytes(32).toString("hex");
          let authenticated: { status: number; headers: Record<string, string | string[] | undefined>; socket: Socket | undefined } | undefined;
          if (reusePinned) {
            authenticated = await this.#probeOnce(port, header, budget(), { [PHOENIX_CHALLENGE_HEADER]: authNonce }, agent, unauthenticated.socket, undefined, probeAbort.signal); // F-7: pinned socket already proof+pid bound — do not gate it on childSendable
          } else {
            // Fresh dial: authenticate the new recipient before any bearer.
            const freshNonce = randomBytes(32).toString("hex");
            const freshUnauthenticated = await this.#probeOnce(port, null, budget(), { [PHOENIX_CHALLENGE_HEADER]: freshNonce }, agent, undefined, undefined, probeAbort.signal); // F-1: cancelled on child exit/stop
            if (
              freshUnauthenticated.status === 401 &&
              this.#isBoundResponder(freshUnauthenticated.headers, freshNonce, token, expectedChild) &&
              childSendable()
            ) {
              const freshReusable = freshUnauthenticated.socket !== undefined && !freshUnauthenticated.socket.destroyed && !this.#forbidsReuse(freshUnauthenticated.headers);
              // F-6/F-7: send on the pinned fresh socket when reusable; when
              // the fresh response forbids reuse (Connection: close after
              // every response), send the authenticated probe on a fresh
              // dial gated by the fresh proof+pid above and synchronous
              // childSendable() at send time (beforeSend) — skipping it
              // would never become ready against a close-mode Phoenix.
              // F-6: close-mode Phoenix (Connection: close on every response)
              // never yields a reusable socket — send the authenticated probe
              // on a fresh dial gated by childSendable() at send time
              // (beforeSend), after the fresh unauthenticated proof+pid above.
              authenticated = freshReusable
                ? await this.#probeOnce(port, header, budget(), { [PHOENIX_CHALLENGE_HEADER]: authNonce }, agent, freshUnauthenticated.socket, undefined, probeAbort.signal) // F-7: pinned socket already proof+pid bound — no childSendable gate
                : await this.#probeOnce(port, header, budget(), { [PHOENIX_CHALLENGE_HEADER]: authNonce }, agent, undefined, childSendable, probeAbort.signal); // F-1: cancelled on child exit/stop
            }
          }
          if (authenticated !== undefined && authenticated.status === 401) {
            if (!childStillOurs()) return { kind: "exited" };
            return { kind: "bearer_rejected" };
          }
          if (authenticated !== undefined && authenticated.status >= 200 && authenticated.status < 300 && this.#isBoundResponder(authenticated.headers, authNonce, token, expectedChild) && childStillOurs()) {
            return { kind: "ready" };
          }
        }
      } catch {
        // Not listening yet / transient probe failure: keep polling to the deadline.
      }
      await sleep(this.#readyProbeIntervalMs);
    }
    return { kind: "timeout" };
    } finally {
      if (this.#probeAbortController === probeAbort) this.#probeAbortController = null;
      try { expectedChild.removeListener("exit", abortProbe); } catch { /* child already gone */ }
      probeAbort.abort(); // F-1: any still-running probe was cancelled above; destroying the agent settles its socket
      agent.destroy();
    }
  }

  /** F-4: a `Connection: close` response forbids socket reuse — never send the bearer on a fresh connection after it. */
  #forbidsReuse(headers: Record<string, string | string[] | undefined>): boolean {
    const value = headers["connection"];
    const text = Array.isArray(value) ? value.join(",") : (value ?? "");
    return /(?:^|,)\s*close\s*(?:,|$)/i.test(text);
  }

  /** F-1: HMAC(bearer, nonce) proof + pid of the spawned child. Without both, port responses prove nothing about responder identity. */
  #isBoundResponder(
    headers: Record<string, string | string[] | undefined>,
    nonce: string,
    token: string,
    expectedChild: ChildProcess,
  ): boolean {
    if (expectedChild.pid === undefined) return false;
    const headerValue = (name: string): string => {
      const value = headers[name];
      return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
    };
    const proof = headerValue(PHOENIX_PROOF_HEADER).toLowerCase();
    const expected = createHmac("sha256", token).update(nonce).digest("hex");
    const proofBuf = Buffer.from(proof);
    const expectedBuf = Buffer.from(expected);
    return proofBuf.length === expectedBuf.length && timingSafeEqual(proofBuf, expectedBuf) && headerValue(PHOENIX_PID_HEADER) === String(expectedChild.pid);
  }

  #probeOnce(
    port: number,
    authorization: string | null,
    timeoutMs: number,
    extraHeaders: Record<string, string> = {},
    agent?: Agent,
    expectedSocket?: Socket,
    beforeSend?: () => boolean,
    signal?: AbortSignal, // F-1: abort on child exit / stop so a hanging squatter cannot hold the probe to the ready deadline
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; socket: Socket | undefined }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket: Socket | undefined;
      let sent = false;
      let onAbort: (() => void) | undefined;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
        reject(error);
      };
      const succeed = (value: { status: number; headers: Record<string, string | string[] | undefined>; socket: Socket | undefined }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const timer = setTimeout(() => {
        fail(new Error("phoenix readiness probe timed out"));
        request.destroy();
      }, timeoutMs);
      // F-31: timer stays ref'd — a hung probe must settle at the deadline
      // even when the process is otherwise idle.
      const request = httpRequest(
        {
          agent,
          host: PHOENIX_LOOPBACK_HOST,
          port,
          path: "/",
          method: "GET",
          // F-2: Authorization is NOT passed at construction — it is set via
          // setHeader in send() only after the assigned socket is proven to be
          // the pinned socket, so no bearer bytes can flush on a fresh/swapped conn.
          headers: {}, // F-6: extras deferred to send() after socket proof
        },
        (response) => {
          socket = (response.socket as Socket | undefined) ?? socket;
          const chunks: Buffer[] = [];
          let received = 0;
          response.on("data", (chunk: Buffer) => { received += chunk.length; if (received > 64 * 1024) { fail(new Error("phoenix readiness probe response too large")); request.destroy(); return; } chunks.push(chunk); });
          response.on("end", () =>
            succeed({ status: response.statusCode ?? 0, headers: response.headers, socket }),
          );
          response.on("error", fail);
        },
      );
      if (signal !== undefined) {
        onAbort = () => { fail(new Error("phoenix readiness probe cancelled")); request.destroy(); }; // F-1: child exit/stop cancels a hanging probe immediately
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      request.once("error", fail);
      // F-4: end the request only once the assigned socket is proven identical
      // to the pinned one, so no Authorization header leaves this process on a
      // swapped socket.
      const send = () => {
        if (socket === undefined) socket = request.socket as Socket | undefined; // F-4: re-read pre-assigned socket if 'socket' event already fired
        if (sent || settled) return;
        // F-68: re-validate at send time — a timeout/destroy racing socket
        // assignment must not setHeader/end on a destroyed request.
        if (request.destroyed) { fail(new Error("phoenix readiness probe timed out")); return; }
        sent = true;
        // F-6: verify the assigned socket is loopback on every send, including
        // the unauthenticated probe (expectedSocket === undefined) — never
        // write on a socket that did not dial our loopback target.
        if (
          socket === undefined ||
          socket.destroyed ||
          // F-7: undefined remoteAddress is NOT proof of loopback — require an exact loopback peer before any header is written.
          (socket.remoteAddress !== PHOENIX_LOOPBACK_HOST &&
            socket.remoteAddress !== "::ffff:127.0.0.1")
        ) {
          fail(new Error("phoenix readiness probe socket changed"));
          request.destroy();
          return;
        }
        if (
          expectedSocket !== undefined &&
          (socket !== expectedSocket || socket.destroyed)
        ) {
          fail(new Error("phoenix readiness probe socket changed"));
          request.destroy();
          return;
        }
        // F-7: on a fresh dial (unauthenticated response forbade reuse) the
        // socket cannot be pinned to the proven one; recheck child liveness
        // synchronously at send time so the bearer is never written once the
        // spawned child has exited.
        if (beforeSend !== undefined && !beforeSend()) {
          fail(new Error("phoenix readiness probe socket changed"));
          request.destroy();
          return;
        }
        // F-2: bearer enters the request only here — synchronously after the
        // pinned-socket identity check, on the socket that returned the proof.
        for (const [k, v] of Object.entries(extraHeaders)) request.setHeader(k, v);
        if (authorization !== null) request.setHeader("authorization", authorization);
        request.end();
      };
      // F-7 (repair): a fresh socket is still connecting when it is assigned
      // (remoteAddress is undefined until 'connect'), so the loopback proof in
      // send() must wait for the connection instead of failing every probe:
      // defer to the socket's 'connect' event, then run the same exact-match
      // check. A connected socket whose peer is not exactly loopback — or one
      // that never connects — still fails closed.
      let connectWaitArmed = false;
      const attemptSend = () => {
        if (socket === undefined || sent || settled) return;
        if (socket.connecting) {
          if (!connectWaitArmed) {
            connectWaitArmed = true;
            socket.once("connect", () => send());
          }
          return;
        }
        send();
      };
      request.on("socket", (assigned: Socket) => {
        socket = assigned;
        attemptSend();
      });
      if (request.socket) {
        socket = request.socket as Socket;
        queueMicrotask(attemptSend);
      }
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
    const grace = sleepCancellable(this.#terminateGraceMs);
    const graceful = await Promise.race([exited.then(() => true), grace.promise.then(() => false)]);
    grace.cancel();
    if (!graceful) {
      child.kill("SIGKILL");
      const killGrace = sleepCancellable(this.#terminateGraceMs);
      await Promise.race([exited, killGrace.promise]);
      killGrace.cancel();
    }
  }
}
