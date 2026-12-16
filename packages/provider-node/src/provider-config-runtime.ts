import {
  ProviderConfigService,
  type ProviderConfigLayerSnapshot,
  type ProviderConfigLayerUpdate,
} from "@kanbanos/provider";
import { NodeKanbanOSBuiltinProviderConfigSource } from "./kanbanos-builtin-provider-config-source.js";
import {
  EndpointScopedKanbanOSBuiltinSource,
  type EndpointScopedKanbanOSBuiltinSourceOptions,
} from "./endpoint-scoped-kanbanos-builtin-source.js";
import {
  KanbanOSBuiltinRemoteSynchronizer,
  type KanbanOSBuiltinRemoteSynchronizerOptions,
  type KanbanOSBuiltinRefreshResult,
} from "./kanbanos-builtin-remote-synchronizer.js";
import {
  NodePersonalProviderConfigRepository,
  type PersonalProviderConfigRecoveryEvent,
} from "./personal-provider-config-repository.js";

export interface NodeProviderConfigRuntimeOptions {
  readonly kanbanosBuiltinFilePath: string;
  readonly kanbanosBuiltinActiveFilePath?: string;
  readonly kanbanosBuiltinRemote?: Omit<KanbanOSBuiltinRemoteSynchronizerOptions, "source">;
  readonly kanbanosBuiltinEnvironment?: Omit<
    EndpointScopedKanbanOSBuiltinSourceOptions,
    "bundledFilePath"
  >;
  readonly onKanbanOSBuiltinRefreshError?: (error: unknown) => void;
  readonly onPersonalConfigRecovery?: (event: PersonalProviderConfigRecoveryEvent) => void;
  readonly onPersonalConfigPollingError?: (error: unknown) => void;
  readonly personalFilePath: string;
  readonly personalPollingIntervalMs?: number | false;
  readonly importLegacy?: (
    kanbanosBuiltin: ProviderConfigLayerSnapshot,
  ) => Promise<ProviderConfigLayerUpdate | null>;
  readonly watch?: boolean;
}

/** 组装一个 Node.js 进程内共享的 KanbanOS Built-in/Personal Config 运行边界。 */
export class NodeProviderConfigRuntime {
  readonly configService: ProviderConfigService;
  readonly #kanbanosBuiltinSource:
    | NodeKanbanOSBuiltinProviderConfigSource
    | EndpointScopedKanbanOSBuiltinSource;
  readonly #personalRepository: NodePersonalProviderConfigRepository;
  readonly #remoteSynchronizer?: KanbanOSBuiltinRemoteSynchronizer;
  readonly #onRemoteRefreshError?: (error: unknown) => void;
  #startPromise: Promise<void> | null = null;
  #disposed = false;
  readonly #checkListeners = new Set<() => Promise<void>>();
  #checkTimer: ReturnType<typeof setInterval> | null = null;
  #checkInFlight: Promise<void> | null = null;

  constructor(options: NodeProviderConfigRuntimeOptions) {
    this.#kanbanosBuiltinSource = options.kanbanosBuiltinEnvironment
      ? new EndpointScopedKanbanOSBuiltinSource({
          bundledFilePath: options.kanbanosBuiltinFilePath,
          ...options.kanbanosBuiltinEnvironment,
        })
      : new NodeKanbanOSBuiltinProviderConfigSource({
          bundledFilePath: options.kanbanosBuiltinFilePath,
          activeFilePath: options.kanbanosBuiltinActiveFilePath,
          watch: options.watch,
        });
    this.#remoteSynchronizer =
      options.kanbanosBuiltinRemote &&
      this.#kanbanosBuiltinSource instanceof NodeKanbanOSBuiltinProviderConfigSource
        ? new KanbanOSBuiltinRemoteSynchronizer({
            source: this.#kanbanosBuiltinSource,
            ...options.kanbanosBuiltinRemote,
          })
        : undefined;
    this.#onRemoteRefreshError = options.onKanbanOSBuiltinRefreshError;
    this.#personalRepository = new NodePersonalProviderConfigRepository({
      filePath: options.personalFilePath,
      onRecovery: options.onPersonalConfigRecovery,
      onPollingError: options.onPersonalConfigPollingError,
      pollingIntervalMs: options.personalPollingIntervalMs,
      ...(options.importLegacy
        ? {
            importLegacy: async () =>
              options.importLegacy!(await this.#kanbanosBuiltinSource.read()),
          }
        : {}),
    });
    this.configService = new ProviderConfigService({
      kanbanosBuiltinSource: this.#kanbanosBuiltinSource,
      personalRepository: this.#personalRepository,
    });
  }

  resolveKanbanOSBuiltinActiveFilePath(): Promise<string> {
    return this.#kanbanosBuiltinSource instanceof NodeKanbanOSBuiltinProviderConfigSource
      ? Promise.resolve(this.#kanbanosBuiltinSource.activeFilePath)
      : this.#kanbanosBuiltinSource.resolveActiveFilePath();
  }

  get personalRepository(): import("@kanbanos/provider").PersonalProviderConfigRepository {
    return this.#personalRepository;
  }

  /** Environment 同一周期检查中恢复未对齐依赖，不被下载 TTL 或失败挡住。 */
  onDidCheckKanbanOSBuiltin(listener: () => Promise<void>): () => void {
    this.#checkListeners.add(listener);
    return () => this.#checkListeners.delete(listener);
  }

  start(): Promise<void> {
    if (this.#disposed) throw new Error("NodeProviderConfigRuntime 已 dispose");
    if (this.#startPromise) return this.#startPromise;
    const startPromise = this.configService.read().then(() => {
      if (this.#disposed) return;
      void this.#checkBackground();
      // Managed Worker 无下载配置也无恢复 owner，不建立周期任务。
      if (
        this.#remoteSynchronizer ||
        this.#kanbanosBuiltinSource instanceof EndpointScopedKanbanOSBuiltinSource ||
        this.#checkListeners.size > 0
      ) {
        this.#checkTimer = setInterval(() => {
          void this.#checkBackground();
        }, 60_000);
        this.#checkTimer.unref?.();
      }
    });
    this.#startPromise = startPromise;
    void startPromise.catch(() => {
      if (this.#startPromise === startPromise) this.#startPromise = null;
    });
    return startPromise;
  }

  refreshKanbanOSBuiltin(options?: {
    readonly force?: boolean;
  }): Promise<KanbanOSBuiltinRefreshResult> {
    if (this.#disposed) return Promise.resolve("disposed");
    if (this.#kanbanosBuiltinSource instanceof EndpointScopedKanbanOSBuiltinSource) {
      return this.#kanbanosBuiltinSource.refresh(options);
    }
    return this.#remoteSynchronizer?.refresh(options) ?? Promise.resolve("skipped");
  }

  #checkBackground(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (this.#checkInFlight) return this.#checkInFlight;
    const check = Promise.allSettled([
      this.refreshKanbanOSBuiltin(),
      ...[...this.#checkListeners].map((listener) => Promise.resolve().then(listener)),
    ])
      .then((results) => {
        if (this.#disposed) return;
        for (const result of results)
          if (result.status === "rejected") this.#onRemoteRefreshError?.(result.reason);
      })
      .finally(() => {
        if (this.#checkInFlight === check) this.#checkInFlight = null;
      });
    this.#checkInFlight = check;
    return check;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#checkTimer) clearInterval(this.#checkTimer);
    this.#checkTimer = null;
    this.#checkListeners.clear();
    this.#remoteSynchronizer?.dispose();
    this.configService.dispose();
    this.#personalRepository.dispose();
    this.#kanbanosBuiltinSource.dispose();
  }
}

export function createNodeProviderConfigRuntime(
  options: NodeProviderConfigRuntimeOptions,
): NodeProviderConfigRuntime {
  return new NodeProviderConfigRuntime(options);
}
