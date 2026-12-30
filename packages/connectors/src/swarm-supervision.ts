/**
 * Swarm 的 Phoenix 监管装配（specs/phoenix-supervision.md、five-tools-boot-runtime.md「Swarm」）。
 * 整个应用只实例化一次，由 Electron Main 持有。
 *
 * 根因记录：监管原先挂在每个 CLI 进程里，插件管理 CLI 与会话 CLI 各自抢单例锁，
 * 设置页读到的健康状态来自非持有者，开关也到不了持有者。
 */
import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { createConnectorAdapter, defaultAdapterDeps } from "./adapter.js";
import { CONNECTORS_LOCK_RELATIVE_PATH, resolveConnectorsRoot } from "./connectors-root.js";
import { collectConnectorDisableAttempts } from "./disable-attempts.js";
import { loadConnectorManifests } from "./manifest.js";
import { PhoenixSupervisor, type SwarmHealthWire } from "./phoenix-supervisor.js";
import { defaultExec, type Exec } from "./prerequisites.js";
import { parseSwarmRoster, type SwarmRoster } from "./swarm-roster.js";

/** Phoenix 可执行文件在 swarm 检出中的位置；缺席时 supervisor 停在 `down`（not-bundled）。 */
export const SWARM_PHOENIX_BINARY_RELATIVE_PATH = "bin/phoenix";
const SWARM_RECHECK_INTERVAL_MS = 30_000;
const SWARM_PROBE_DEADLINE_MS = 15_000;
const EMPTY_ROSTER: SwarmRoster = { agents: [], quarantined: [] };

export type SwarmSupervisorPort = Pick<PhoenixSupervisor, "start" | "drain" | "stop" | "healthWire">;

export interface SwarmSupervisionOptions {
  /** 向上查找 connectors 根的起点（绝不用工作目录）。 */
  readonly moduleDir: string;
  /** 打包态传 `resources` 目录：查找绝不越过安装目录。 */
  readonly moduleCeiling?: string;
  /** 运行时环境（含登录 shell 的 PATH）；探测与 Phoenix 子进程共用。 */
  readonly env: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  readonly warn: (message: string, error: unknown) => void;
  readonly exec?: Exec;
  readonly createSupervisor?: (input: {
    binaryPath: string;
    baseEnv: NodeJS.ProcessEnv;
  }) => SwarmSupervisorPort;
}

export interface SwarmSupervision {
  /** 用户偏好：启动时的持久化值与之后的开关。首次调用之前绝不启动 Phoenix。 */
  setEnabled(enabled: boolean): void;
  health(): Promise<SwarmHealthWire>;
  /** 应用退出：drain、释放单例锁，之后不再启动。 */
  dispose(): Promise<void>;
}

interface SwarmCheckout {
  readonly supervisor: SwarmSupervisorPort;
  readonly path: string;
  /** 只有 pin 一致且运行时齐备（ready/degraded）的检出才允许监管。 */
  eligible(): Promise<boolean>;
}

export function createSwarmSupervision(options: SwarmSupervisionOptions): SwarmSupervision {
  let desired: boolean | undefined;
  /** 最近一次交给 supervisor 的指令是否为 start；只在变化时下发，终态失败不被周期复查重试。 */
  let supervising = false;
  let disposed = false;
  let loading: Promise<SwarmCheckout | undefined> | undefined;
  let checkout: SwarmCheckout | undefined;
  let pending: Promise<void> = Promise.resolve();
  let recheck: ReturnType<typeof setInterval> | undefined;
  let connectorsRoot: string | undefined;
  let watchers: FSWatcher[] | undefined;
  let watchFailed = false;
  let reconcileInFlight = false;
  let reconcileQueued = false;

  const load = async (): Promise<SwarmCheckout | undefined> => {
    const env = await options.env;
    const { root } = await resolveConnectorsRoot({
      env,
      moduleDir: options.moduleDir,
      ceiling: options.moduleCeiling,
      pathExists: defaultAdapterDeps.exists,
    });
    if (root === undefined) return undefined;
    connectorsRoot = root;
    const manifests = await loadConnectorManifests(join(root, CONNECTORS_LOCK_RELATIVE_PATH));
    const manifest = manifests.find((candidate) => candidate.id === "swarm");
    if (manifest === undefined) return undefined;
    const path = join(root, manifest.submodulePath);
    const exec = options.exec ?? defaultExec;
    const adapter = createConnectorAdapter(manifest, {
      ...defaultAdapterDeps,
      exec: (command, args, execOptions) => exec(command, args, { ...execOptions, env }),
    });
    // E2E 运行不开监听端口（five-tools 验收 7）；env 关闭与 CLI 侧同一解析口径。
    const blocked =
      Boolean(env["KANBANOS_E2E_RUN_ID"]?.trim()) ||
      collectConnectorDisableAttempts({ env }).some(
        (attempt) => attempt.id === "swarm" && attempt.auditOnly !== true,
      );
    const createSupervisor =
      options.createSupervisor ?? ((input) => new PhoenixSupervisor(input));
    checkout = {
      path,
      supervisor: createSupervisor({
        binaryPath: join(path, SWARM_PHOENIX_BINARY_RELATIVE_PATH),
        baseEnv: env,
      }),
      eligible: async () => {
        if (blocked) return false;
        const status = await adapter.probe({
          repoRoot: root,
          signal: AbortSignal.timeout(SWARM_PROBE_DEADLINE_MS),
        });
        return status.state === "ready" || status.state === "degraded";
      },
    };
    return checkout;
  };
  const loadOnce = (): Promise<SwarmCheckout | undefined> => {
    if (loading === undefined) {
      loading = load()
        .catch((error: unknown) => {
          options.warn("Swarm checkout could not be loaded", error);
          return undefined;
        })
        .then((result) => {
          // A failed/absent first load must not cache forever: the 30s
          // recheck (and health()) retry so a checkout appearing later loads.
          if (result === undefined) loading = undefined;
          return result;
        });
    }
    return loading;
  };

  const apply = (supervisor: SwarmSupervisorPort, next: boolean): void => {
    if (next === supervising) return;
    supervising = next;
    // 不等待：就绪探测最长 10s、drain 最长 15s。
    void (next ? supervisor.start() : supervisor.drain()).catch((error: unknown) =>
      options.warn("Swarm supervision failed", error),
    );
  };

  const teardownWatching = (): void => {
    if (watchers === undefined) return;
    for (const watcher of watchers) watcher.close();
    watchers = undefined;
  };

  const armInterval = (): void => {
    // 检出可能在运行中变成 version_mismatch（或补齐），周期复查。
    recheck ??= setInterval(() => {
      triggerReconcile();
    }, SWARM_RECHECK_INTERVAL_MS);
    recheck.unref();
  };

  const ensureWatching = (): void => {
    if (watchers !== undefined || watchFailed || disposed || connectorsRoot === undefined) return;
    try {
      const next: FSWatcher[] = [];
      // W3: fs.watch 是复查的主触发源——lock 文件所在目录（清单/pin 变化）
      // 与检出目录（版本变化，递归）。任一 watcher 失效即整体回退周期复查。
      next.push(watch(dirname(join(connectorsRoot, CONNECTORS_LOCK_RELATIVE_PATH)), () => triggerReconcile()));
      if (checkout !== undefined) {
        next.push(watch(checkout.path, { recursive: true }, () => triggerReconcile()));
      }
      for (const watcher of next) {
        watcher.on("error", () => {
          watchFailed = true;
          teardownWatching();
          if (desired === true && !disposed) armInterval();
        });
        watcher.unref();
      }
      watchers = next;
      // watch 已接管触发，周期复查只作 watch 失败时的 fallback。
      clearInterval(recheck);
      recheck = undefined;
    } catch {
      watchFailed = true;
      armInterval();
    }
  };

  const triggerReconcile = (): void => {
    if (reconcileInFlight) {
      // reconcile 是状态幂等的（apply 只在 supervising 变化时下发）；
      // 在飞期间的变化排队一次，飞完立刻补跑，不丢触发也不叠加。
      reconcileQueued = true;
      return;
    }
    reconcileInFlight = true;
    pending = reconcile().finally(() => {
      reconcileInFlight = false;
      if (reconcileQueued) {
        reconcileQueued = false;
        triggerReconcile();
      }
    });
  };

  const reconcile = async (): Promise<void> => {
    const current = await loadOnce();
    ensureWatching();
    if (current === undefined || desired !== true) return;
    const eligible = await current.eligible().catch((error: unknown) => {
      options.warn("Swarm checkout probe failed", error);
      return false;
    });
    // 探测期间可能已关闭；关闭路径自己同步下发 drain。
    if (desired === true) apply(current.supervisor, eligible);
  };

  return {
    setEnabled(enabled) {
      if (disposed) return;
      desired = enabled;
      if (!enabled) {
        clearInterval(recheck);
        recheck = undefined;
        teardownWatching();
        // 同步下发，保证后来的关闭能撤销 supervisor 里排队的启动。
        if (checkout !== undefined) apply(checkout.supervisor, false);
        return;
      }
      triggerReconcile();
      // watch 尚未建立（root 未知或建立失败）时先挂周期复查；
      // ensureWatching 成功后会自行摘掉它，只留 watch 触发。
      if (watchers === undefined) armInterval();
    },
    async health() {
      await pending;
      const current = await loadOnce();
      if (current === undefined) {
        return { status: "down", reason: "not-bundled", generation: 0, roster: [], quarantined: [] };
      }
      let roster = EMPTY_ROSTER;
      try {
        roster = parseSwarmRoster(await readFile(join(current.path, "agents.json"), "utf8"));
      } catch (error) {
        options.warn("Swarm roster could not be loaded", error);
      }
      return current.supervisor.healthWire(roster);
    },
    async dispose() {
      disposed = true;
      desired = false;
      clearInterval(recheck);
      teardownWatching();
      if (checkout === undefined) return;
      await checkout.supervisor.drain();
      await checkout.supervisor.stop();
    },
  };
}
