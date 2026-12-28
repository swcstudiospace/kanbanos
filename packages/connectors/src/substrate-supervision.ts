/**
 * Electron Main's Substrate session-attach registry (specs/phoenix-supervision.md §U3b, §7).
 *
 * Single owner of per-session attach state, the per-session proxy id/secret, the MCP proxy and the
 * per-session client process that relays the CLI's calls to it.
 * One attach sequence per session at a time; a superseded sequence is discarded by generation.
 * Idle `attached` starts nothing: the proxy attests each call, and its failure drops the session.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import type {
  KanbanOSSteeringApplication,
  KanbanOSSteeringReceiveResult,
  KanbanOSSteeringRequest,
  KanbanOSSteeringSender,
  KanbanOSTrustedSteeringSendersParams,
} from "@kanbanos/shared/kanbanos-protocol-toolkit";
import {
  loadPeerPidLookup,
  processStartTime,
  type PeerPidLookup,
  type ProcessStartTime,
} from "./peer-credentials.js";
import { buildSubstrateMcpEntry } from "./substrate-attach.js";
import type { SubstrateCredentialStore } from "./substrate-credentials.js";
import { createSubstrateProxy, type SubstrateProxy } from "./substrate-proxy.js";
import { fetchFabricAgents, type FetchFabricAgents } from "./substrate-fabric.js";
import {
  createSteeringGate,
  createSteeringState,
  SubstrateSteeringError,
  type SteeringState,
} from "./substrate-steering.js";
import { createSteeringIdStore } from "./substrate-steering-store.js";
import { SUBSTRATE_CLIENT_ENV, SUBSTRATE_CLIENT_READY } from "./substrate-client.js";
import { SubstrateUnverifiedResponderError } from "./substrate-attestation.js";
import {
  probeSubstrate,
  registerSubstrateAgent,
  SubstrateCredentialRejectedError,
  SubstrateTransportError,
  SubstrateUnknownSessionError,
  SUBSTRATE_DEFAULT_URL,
  SUBSTRATE_PROBE_TIMEOUT_MS,
  SUBSTRATE_REGISTER_TIMEOUT_MS,
  type SubstrateAttachStatus,
  type SubstrateProbe,
  type SubstrateRegister,
} from "./substrate-session.js";

const CLIENT_READY_TIMEOUT_MS = 10_000;
/** How long a revoked client may flush the typed error before it is killed. */
const CLIENT_KILL_GRACE_MS = 2_000;
/** A client that served this long resets the retry backoff. */
const STABLE_ATTACH_MS = 30_000;
/** `sun_path` holds 104 bytes on macOS, 108 on Linux, including the terminator. */
const MAX_SOCKET_PATH_BYTES = 103;

/** The session's entry: the per-session client's socket. It carries no credential. */
export interface SubstrateProxyBinding {
  readonly url: string;
  /** The session's Substrate Agent id, for the CLI's status mirror. */
  readonly agentId: string;
}

/** The CLI process hosting a session; `owner` is the Host it was started by. */
export interface SubstrateCli {
  readonly pid: number;
  readonly owner: object;
  /** Pushes the session's binding, or `undefined` when it must drop the entry. */
  deliver(binding: SubstrateProxyBinding | undefined): void;
}

export interface SubstrateSupervision {
  /** Desired Substrate state. Nothing attaches before the first call. */
  setEnabled(enabled: boolean): void;
  sessionStart(sessionId: string, cli: SubstrateCli): void;
  sessionEnd(sessionId: string, owner: object): void;
  /** The CLI process exited (`pid`) or its whole Host did. */
  releaseClients(owner: object, pid?: number): void;
  /** `false` when this platform or assembly cannot give a session an entry. */
  supported(): Promise<boolean>;
  status(sessionId?: string): SubstrateAttachStatus[];
  setSteeringPaused(sessionId: string, paused: boolean): SubstrateAttachStatus;
  /** `substrate/steering`: verifies and holds the request for the next turn boundary. */
  receiveSteering(request: KanbanOSSteeringRequest): Promise<KanbanOSSteeringReceiveResult>;
  /**
   * The CLI's turn boundary. Returned requests are persisted as applied; `visible` is false when
   * that CLI cannot write the timeline entry, and then nothing is handed out.
   */
  drainSteering(
    sessionId: string,
    cli: Pick<SubstrateCli, "pid" | "owner">,
    visible: boolean,
    deadlineMs: number,
  ): Promise<KanbanOSSteeringApplication[]>;
  /** The CLI could not write the timeline entry for requests it just drained. */
  releaseSteering(
    sessionId: string,
    cli: Pick<SubstrateCli, "pid" | "owner">,
    requestIds: readonly string[],
  ): Promise<void>;
  /** Candidate senders from the fabric Agent registry, for the Settings picker. */
  steeringSenders(sessionId: string): Promise<KanbanOSSteeringSender[]>;
  /** The only way the trusted-sender allowlist changes: one explicit user action per call. */
  setTrustedSteeringSender(params: KanbanOSTrustedSteeringSendersParams): Promise<void>;
  /** Whether there is a token to present at all. */
  hasCredential(): Promise<boolean>;
  dispose(): Promise<void>;
}

export interface SubstrateSupervisionOptions {
  /**
   * Token and pinned fingerprint, read per attempt. A change event re-runs attach for every live
   * session (`substrateCredentialChanged` / `substrateFingerprintChanged`).
   */
  readonly credentials: Pick<SubstrateCredentialStore, "read" | "onDidChange">;
  readonly url?: string;
  readonly probe?: SubstrateProbe;
  readonly register?: SubstrateRegister;
  /** Main-private file for applied-steering id hashes. Absent: steering is never applied. */
  readonly steeringStorePath?: string;
  readonly fetchAgents?: FetchFabricAgents;
  readonly now?: () => number;
  /** The bundled client entry, run with this executable in Node mode. Absent: no session gets an entry. */
  readonly clientProcess?: { readonly entry: string; readonly execArgv?: readonly string[] };
  readonly loadPeerPid?: () => Promise<PeerPidLookup | undefined>;
  readonly processStartTime?: ProcessStartTime;
  readonly retryInitialMs?: number;
  readonly retryMaxMs?: number;
  readonly warn?: (message: string, error?: unknown) => void;
}

interface SessionRecord {
  readonly sessionId: string;
  readonly proxyId: string;
  cli: SubstrateCli;
  cliStartTime: Promise<string | undefined>;
  /** The session's client process, from spawn until revocation. */
  child: ChildProcess | undefined;
  attachedAt: number;
  state: SubstrateAttachStatus["state"];
  subreason: SubstrateAttachStatus["subreason"];
  agentId: string | undefined;
  readonly steering: SteeringState;
  generation: number;
  inFlight: boolean;
  /** A superseding event arrived mid-sequence; run again when it settles. */
  rerun: boolean;
  timer: NodeJS.Timeout | undefined;
  failures: number;
  /** The credential generation an attested server answered 401 to; never sent again. */
  rejectedGeneration: number | undefined;
  grant:
    | {
        secret: string;
        token: string;
        generation: number;
        fingerprint: string;
        peer: { pid: number; startTime: string };
      }
    | undefined;
}

export function createSubstrateSupervision(
  options: SubstrateSupervisionOptions,
): SubstrateSupervision {
  const url = options.url ?? SUBSTRATE_DEFAULT_URL;
  const probe = options.probe ?? probeSubstrate;
  const register = options.register ?? registerSubstrateAgent;
  const startTimeOf = options.processStartTime ?? processStartTime;
  const warn = options.warn ?? (() => {});
  const sessions = new Map<string, SessionRecord>();
  const byProxyId = new Map<string, SessionRecord>();
  let enabled = false;
  let disposed = false;
  let proxy: SubstrateProxy | undefined;
  const gate = createSteeringGate({
    url,
    lookup: (sessionId) => sessions.get(sessionId),
    store:
      options.steeringStorePath === undefined
        ? undefined
        : createSteeringIdStore({ path: options.steeringStorePath, now: options.now }),
    fetchAgents: options.fetchAgents ?? fetchFabricAgents,
    warn,
    now: options.now,
  });

  const proxyReady = (async () => {
    const peerPid = await (options.loadPeerPid ?? loadPeerPidLookup)();
    if (peerPid === undefined) {
      warn("[substrate] no peer credentials on this platform; sessions get no MCP entry");
      return;
    }
    const created = await createSubstrateProxy({
      peerPid,
      processStartTime: startTimeOf,
      upstreamUrl: url,
      lookup: (proxyId) => {
        const record = byProxyId.get(proxyId);
        return record?.state === "attached" ? record.grant : undefined;
      },
      onAttestationFailure: (proxyId, kind) => {
        const record = byProxyId.get(proxyId);
        if (record?.state !== "attached") return;
        supersede(record);
        if (kind === "offline") settle(record, "offline");
        else settle(record, "needs-credentials", "server-unverified");
        retry(record);
      },
      onCredentialRejected: (proxyId) => {
        const record = byProxyId.get(proxyId);
        if (record?.state !== "attached") return;
        record.rejectedGeneration = record.grant?.generation;
        supersede(record);
        settle(record, "needs-credentials", "credentials-rejected");
      },
    });
    if (disposed) await created.close();
    else proxy = created;
  })().catch((error: unknown) => warn("[substrate] MCP proxy unavailable", error));

  const unsubscribe = options.credentials.onDidChange(() => {
    for (const record of sessions.values()) {
      // 先吊销再重跑：旧密钥在事件到达时即失效，不等新一轮探测。
      supersede(record);
      record.failures = 0;
      if (record.state !== "detached") settle(record, "attaching");
      start(record);
    }
  });

  function statusOf(record: SessionRecord): SubstrateAttachStatus {
    return {
      sessionId: record.sessionId,
      state: record.state,
      ...(record.state === "attached" ? { agentId: record.agentId } : {}),
      ...(record.state === "needs-credentials" ? { subreason: record.subreason } : {}),
      steeringPaused: record.steering.paused,
    };
  }

  /**
   * Every exit from `attached` goes through here: the secret dies in Main first, then the client
   * process is stopped, then the CLI drops the entry.
   */
  function revoke(record: SessionRecord): void {
    const { child, grant } = record;
    record.grant = undefined;
    record.child = undefined;
    gate.drop(record, "detached");
    if (grant !== undefined) {
      proxy?.revoke(record.proxyId);
      if (Date.now() - record.attachedAt > STABLE_ATTACH_MS) record.failures = 0;
    }
    if (child !== undefined) {
      // Stdin EOF lets the client relay a pending typed error before it exits.
      child.stdin?.end();
      setTimeout(() => child.kill("SIGKILL"), CLIENT_KILL_GRACE_MS).unref();
    }
    if (grant !== undefined) record.cli.deliver(undefined);
  }

  function settle(
    record: SessionRecord,
    state: Exclude<SubstrateAttachStatus["state"], "attached">,
    subreason?: SubstrateAttachStatus["subreason"],
  ): void {
    revoke(record);
    record.state = state;
    record.subreason = subreason;
    record.agentId = undefined;
  }

  /** Cancels the pending retry, revokes, and makes any in-flight sequence's result stale. */
  function supersede(record: SessionRecord): void {
    record.generation += 1;
    record.rerun = false;
    clearTimeout(record.timer);
    record.timer = undefined;
    revoke(record);
  }

  function retry(record: SessionRecord): void {
    const delay = Math.min(
      (options.retryInitialMs ?? 1_000) * 2 ** Math.min(record.failures, 16),
      options.retryMaxMs ?? 30_000,
    );
    record.failures += 1;
    record.timer = setTimeout(() => {
      record.timer = undefined;
      start(record);
    }, delay);
    record.timer.unref?.();
  }

  function start(record: SessionRecord): void {
    if (!enabled || disposed) return;
    if (record.inFlight) {
      record.rerun = true;
      return;
    }
    record.inFlight = true;
    const { generation } = record;
    void attach(record, generation)
      .catch((error: unknown) => {
        // A superseded sequence (its client was stopped) has a successor already.
        if (record.generation !== generation) return;
        warn("[substrate] attach failed", error);
        revoke(record);
        retry(record);
      })
      .finally(() => {
        record.inFlight = false;
        if (!record.rerun || sessions.get(record.sessionId) !== record) return;
        record.rerun = false;
        start(record);
      });
  }

  async function attach(record: SessionRecord, generation: number): Promise<void> {
    const stale = () =>
      record.generation !== generation || sessions.get(record.sessionId) !== record;
    await proxyReady;
    const credentials = await options.credentials.read();
    if (stale()) return;
    // No entry can ever be offered here, so nothing is probed, registered or reported attached.
    if (proxy === undefined || options.clientProcess === undefined) {
      return settle(record, "detached");
    }
    const { token, generation: credentialGeneration } = credentials;
    const fingerprint = credentials.serverKeyFingerprint?.trim();
    if (!token) return settle(record, "needs-credentials", "missing");
    if (credentialGeneration === record.rejectedGeneration) {
      return settle(record, "needs-credentials", "credentials-rejected");
    }
    if (!fingerprint) {
      settle(record, "needs-credentials", "server-unverified");
      return retry(record);
    }
    let reachable = false;
    let unverified = false;
    try {
      const result = await probe(url, SUBSTRATE_PROBE_TIMEOUT_MS, token, fingerprint);
      reachable = typeof result === "boolean" ? result : result.reachable;
      unverified = typeof result !== "boolean" && result.unverified === true;
    } catch (error) {
      unverified = error instanceof SubstrateUnverifiedResponderError;
    }
    if (stale()) return;
    if (unverified || !reachable) {
      if (unverified) settle(record, "needs-credentials", "server-unverified");
      else settle(record, "offline");
      return retry(record);
    }
    let agentId: string;
    try {
      ({ agentId } = await register({
        sessionId: record.sessionId,
        url,
        token,
        serverKeyFingerprint: fingerprint,
        timeoutMs: SUBSTRATE_REGISTER_TIMEOUT_MS,
      }));
    } catch (error) {
      if (stale()) return;
      if (error instanceof SubstrateCredentialRejectedError) {
        record.rejectedGeneration = credentialGeneration;
        return settle(record, "needs-credentials", "credentials-rejected");
      }
      if (error instanceof SubstrateUnverifiedResponderError) {
        settle(record, "needs-credentials", "server-unverified");
      } else if (error instanceof SubstrateTransportError) {
        settle(record, "attaching");
      } else {
        throw error;
      }
      return retry(record);
    }
    const cliStartTime = await record.cliStartTime;
    if (stale()) return;
    if (cliStartTime === undefined) return;
    const socketPath = join(dirname(proxy.socketPath), `${randomBytes(6).toString("hex")}.sock`);
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
      warn("[substrate] temporary directory too long for a unix socket; no MCP entry");
      return settle(record, "detached");
    }
    const secret = randomBytes(32).toString("base64url");
    const child = spawnClient(record, cliStartTime, socketPath, secret, options.clientProcess);
    record.child = child;
    await clientReady(child);
    const clientStartTime = child.pid === undefined ? undefined : await startTimeOf(child.pid);
    // A superseding event already stopped this client.
    if (stale() || record.child !== child) return;
    if (child.pid === undefined || clientStartTime === undefined || child.exitCode !== null) {
      throw new Error("substrate client process is gone");
    }
    record.grant = {
      secret,
      token,
      generation: credentialGeneration,
      fingerprint,
      peer: { pid: child.pid, startTime: clientStartTime },
    };
    record.state = "attached";
    record.subreason = undefined;
    record.agentId = agentId;
    record.attachedAt = Date.now();
    child.once("exit", () => {
      if (record.child !== child) return;
      warn("[substrate] session client exited unexpectedly");
      supersede(record);
      settle(record, "attaching");
      retry(record);
    });
    record.cli.deliver({
      url: buildSubstrateMcpEntry(socketPath, record.proxyId).url,
      agentId,
    });
  }

  /** Minimal client process: an environment built from scratch and the secret on fd 3 only. */
  function spawnClient(
    record: SessionRecord,
    cliStartTime: string,
    socketPath: string,
    secret: string,
    command: NonNullable<SubstrateSupervisionOptions["clientProcess"]>,
  ): ChildProcess {
    const child = spawn(process.execPath, [...(command.execArgv ?? []), command.entry], {
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        [SUBSTRATE_CLIENT_ENV.secretFd]: "3",
        [SUBSTRATE_CLIENT_ENV.proxySocket]: proxy!.socketPath,
        [SUBSTRATE_CLIENT_ENV.proxyId]: record.proxyId,
        [SUBSTRATE_CLIENT_ENV.peerPid]: String(record.cli.pid),
        [SUBSTRATE_CLIENT_ENV.peerStart]: cliStartTime,
        [SUBSTRATE_CLIENT_ENV.socket]: socketPath,
      },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const secretPipe = child.stdio[3] as Writable;
    // A client that dies early breaks these pipes; its exit is what gets handled.
    secretPipe.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (data: Buffer) => warn(data.toString().trim()));
    secretPipe.end(`${secret}\n`);
    child.once("exit", () => void rm(socketPath, { force: true }));
    return child;
  }

  function clientReady(child: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
      let output = "";
      const done = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => done(new Error("substrate client did not become ready")),
        CLIENT_READY_TIMEOUT_MS,
      );
      child.stdout?.on("data", (data: Buffer) => {
        output += data.toString();
        if (output.includes(SUBSTRATE_CLIENT_READY)) done();
      });
      child.once("error", done);
      child.once("exit", () => done(new Error("substrate client exited before ready")));
    });
  }

  function end(record: SessionRecord): void {
    supersede(record);
    sessions.delete(record.sessionId);
    byProxyId.delete(record.proxyId);
  }

  function known(sessionId: string): SessionRecord {
    const record = sessions.get(sessionId);
    if (record === undefined) throw new SubstrateUnknownSessionError(sessionId);
    return record;
  }

  function isHostedBy(sessionId: string, cli: Pick<SubstrateCli, "pid" | "owner">): boolean {
    const record = sessions.get(sessionId);
    return record?.cli.pid === cli.pid && record.cli.owner === cli.owner;
  }

  return {
    setEnabled(next) {
      if (next === enabled) return;
      enabled = next;
      for (const record of sessions.values()) {
        supersede(record);
        record.failures = 0;
        settle(record, next ? "attaching" : "detached");
        start(record);
      }
    },
    sessionStart(sessionId, cli) {
      const existing = sessions.get(sessionId);
      if (existing === undefined) {
        const record: SessionRecord = {
          sessionId,
          proxyId: randomBytes(16).toString("base64url"),
          cli,
          cliStartTime: startTimeOf(cli.pid),
          child: undefined,
          attachedAt: 0,
          state: enabled ? "attaching" : "detached",
          subreason: undefined,
          agentId: undefined,
          steering: createSteeringState(),
          generation: 0,
          inFlight: false,
          rerun: false,
          timer: undefined,
          failures: 0,
          rejectedGeneration: undefined,
          grant: undefined,
        };
        sessions.set(sessionId, record);
        byProxyId.set(record.proxyId, record);
        start(record);
        return;
      }
      if (existing.cli.pid !== cli.pid || existing.cli.owner !== cli.owner) {
        // The session moved to another process: its client and registration proof are void.
        supersede(existing);
        settle(existing, enabled ? "attaching" : "detached");
        existing.cli = cli;
        existing.cliStartTime = startTimeOf(cli.pid);
        start(existing);
        return;
      }
      // Repeat SessionStart starts nothing while attached, in flight or backing off.
      if (existing.state !== "attached" && !existing.inFlight && existing.timer === undefined) {
        start(existing);
      }
    },
    sessionEnd(sessionId, owner) {
      const record = sessions.get(sessionId);
      if (record?.cli.owner === owner) end(record);
    },
    releaseClients(owner, pid) {
      for (const record of [...sessions.values()]) {
        if (record.cli.owner === owner && (pid === undefined || record.cli.pid === pid)) {
          end(record);
        }
      }
    },
    async supported() {
      await proxyReady;
      return proxy !== undefined && options.clientProcess !== undefined;
    },
    status(sessionId) {
      if (sessionId === undefined) return [...sessions.values()].map(statusOf);
      const record = sessions.get(sessionId);
      return record === undefined ? [] : [statusOf(record)];
    },
    setSteeringPaused(sessionId, paused) {
      const record = known(sessionId);
      record.steering.paused = paused;
      if (paused) {
        record.steering.pauseEpoch += 1;
        gate.drop(record, "paused");
      }
      return statusOf(record);
    },
    receiveSteering: (request) => gate.receive(request),
    async drainSteering(sessionId, cli, visible, deadlineMs) {
      return isHostedBy(sessionId, cli) ? gate.drain(sessionId, visible, deadlineMs) : [];
    },
    async releaseSteering(sessionId, cli, requestIds) {
      if (isHostedBy(sessionId, cli)) await gate.release(sessionId, requestIds);
    },
    async steeringSenders(sessionId) {
      const record = known(sessionId);
      if (record.state !== "attached") throw new SubstrateSteeringError("fabric-unavailable");
      return gate.senders(record);
    },
    async setTrustedSteeringSender({ sessionId, agentId, trusted }) {
      const record = known(sessionId);
      if (trusted && record.state !== "attached") {
        throw new SubstrateSteeringError("fabric-unavailable");
      }
      await gate.setTrusted(record, agentId, trusted);
    },
    async hasCredential() {
      return Boolean((await options.credentials.read()).token);
    },
    async dispose() {
      unsubscribe();
      for (const record of [...sessions.values()]) {
        const { child } = record;
        end(record);
        child?.kill("SIGKILL");
      }
      disposed = true;
      await proxyReady;
      await proxy?.close();
      proxy = undefined;
    },
  };
}
