import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type {
  Logger,
  McpConfigurationSnapshot,
  McpConfigurationSource,
  McpServerConfig,
} from "@kanbanos/contracts";
import { mcpConfigKey } from "@kanbanos/contracts";
import { isBuiltInSubstrateMcpEntry } from "@kanbanos/shared/substrate-mcp-entry";
import {
  createMcpConfigurationLoader,
  type McpConfigurationLoaderOptions,
} from "./config-loader.js";
import {
  createRefcountedRegistry,
  createWatchedEntry,
  WATCHED_SOURCE_DEBOUNCE_MS,
  type WatchedEntry,
} from "../watch/watched-source.js";

/** 一次保存常产生多个 raw / all 事件；尾部去抖把它们合成一次读盘。 */
export const MCP_CONFIG_EVENT_DEBOUNCE_MS = WATCHED_SOURCE_DEBOUNCE_MS;

export interface McpConfigurationSourceOptions extends McpConfigurationLoaderOptions {
  /** 每个会话自己的整形（内建 server、computerUse、显式 enabled、broker）；必须复制后修改。 */
  prepare?(
    servers: Record<string, McpServerConfig>,
    pluginServers: Record<string, McpServerConfig>,
    enabled: boolean,
  ): McpConfigurationSnapshot;
}

export interface McpConfigSourceRegistry {
  /** 同一进程内输入相同的会话共用一组 watcher 与读盘结果；每次返回一个可幂等释放的 view。 */
  acquire(options: McpConfigurationSourceOptions): Promise<McpConfigurationSource>;
  /** 进程退出时强制关闭全部条目；之后迟到的 view 释放什么也不做。 */
  close(): void;
}

type LoadedConfiguration = Awaited<
  ReturnType<ReturnType<typeof createMcpConfigurationLoader>["load"]>
>;

type SharedConfigEntry = WatchedEntry<LoadedConfiguration>;

/** 单个调用方的配置源（TUI、headless、测试）：私有 registry，view 释放即关闭全部资源。 */
export async function createDynamicMcpConfigSource(
  options: McpConfigurationSourceOptions,
): Promise<McpConfigurationSource> {
  return createMcpConfigSourceRegistry().acquire(options);
}

/**
 * key 与加载器输入取自同一份 options，覆盖范围一致。Set 先转成有序数组：直接交给
 * mcpConfigKey 一律是 "{}"。只有 official 根目录被加载器使用。含 env 原值，只保留哈希。
 */
function sourceKey(options: McpConfigurationLoaderOptions): string {
  const byKey = ([left]: [string, unknown], [right]: [string, unknown]) =>
    left < right ? -1 : left > right ? 1 : 0;
  return createHash("sha256")
    .update(
      JSON.stringify([
        options.configPaths,
        options.userConfigPath ?? null,
        Object.entries(options.fallbackPaths ?? {}).toSorted(byKey),
        options.pluginStorageRoot,
        // 修复原因：已信任的项目目录插件也是加载器输入。键里只有官方根目录时，信任前后创建的
        // 会话共用同一个源，信任后的新会话仍拿不到插件的 MCP 与技能（WPL-014 运行时日志确认）。
        options.pluginRoots
          .filter((root) => root.source === "official" || root.workspaceTrust?.state === "trusted")
          .map((root) => [
            root.rootPath,
            root.marketplace,
            root.workspaceTrust?.state === "trusted" ? root.workspaceTrust.declarationDigest : null,
          ]),
        mcpConfigKey(options.explicitServers),
        options.workingDirectory,
        Object.entries(options.env ?? process.env).toSorted(byKey),
        [...(options.defaultEnabledPlugins ?? [])].toSorted(),
      ]),
    )
    .digest("hex");
}

export function createMcpConfigSourceRegistry(
  registryOptions: { logger?: Logger } = {},
): McpConfigSourceRegistry {
  return createRefcountedRegistry<
    McpConfigurationSourceOptions,
    SharedConfigEntry,
    McpConfigurationSource
  >({
    label: "MCP configuration source",
    key: ({ prepare: _prepare, ...loaderOptions }) => sourceKey(loaderOptions),
    // 修复原因：条目比创建它的会话活得久；带着 prepare 闭包会让该会话的 app 作用域无法回收。
    create: ({ prepare: _prepare, ...loaderOptions }) =>
      createSharedConfigEntry({
        ...loaderOptions,
        logger: registryOptions.logger ?? loaderOptions.logger,
      }),
    view: (entry, options, release) =>
      createConfigView(entry, options.prepare, release, options.logger),
  });
}

/** F-2: provable-only built-in substrate discrimination, mirroring
 * `isBuiltInSubstrateMcpEntry`/`removeSubstrateMcpEntry` in
 * `@kanbanos/connectors` (this package has no connectors dependency): only an
 * entry provably targeting loopback 7410 or bearing `SUBSTRATE_TOKEN` is
 * stripped on prepare failure. Distinct-port (e.g. 9999) and URL-less
 * user-defined entries are kept, matching the provable-only removal policy. */
/** Mirror of connectors `isLoopback7410Hostname` (no connectors dependency here):
 * WHATWG serializes IPv4-mapped IPv6 as ::ffff:7f00:1 (never ::ffff:127.0.0.1),
 * expanded forms occur, and any number of trailing dots (localhost../foo.localhost..)
 * must be stripped before the *.localhost check. */
function isLoopback7410Hostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/\]+$/, "").replace(/\[[^\]]*\]$/, (m) => m).replace(/^\[/, "").replace(/\]$/, "").replace(/\.+$/, "");
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "::1" || hostname === "0:0:0:0:0:0:0:1" || hostname === "0.0.0.0") return true;
  if (hostname.includes(":")) {
    const lastColon = hostname.lastIndexOf(":");
    const tail = hostname.slice(lastColon + 1);
    const mappedDotted = /^0:0:0:0:0:ffff:(.+)$/.test(hostname) ? hostname.slice("0:0:0:0:0:ffff:".length) : hostname.startsWith("::ffff:") ? hostname.slice("::ffff:".length) : undefined;
    if (mappedDotted !== undefined) {
      if (mappedDotted === "127.0.0.1" || mappedDotted === "7f00:1" || mappedDotted === "7f00:0001") return true;
    }
    if (tail.includes(".")) {
      const dotted = hostname.slice(hostname.lastIndexOf(":") + 1);
      if (dotted === "127.0.0.1" && /(^|:)ffff:$/i.test(hostname.slice(0, hostname.lastIndexOf(":")))) return true;
    }
    if (/^0:0:0:0:0:ffff:7f00:0*1$/.test(hostname)) return true;
  }
  if (/^\d+$/.test(hostname)) return Number.parseInt(hostname, 10) === 2130706433;
  if (/^0x[0-9a-f]+$/.test(hostname)) return Number.parseInt(hostname, 16) === 0x7f000001;
  const parts = hostname.split(".");
  return parts.length >= 2 && parts.length <= 4 && parts[0] === "127" && parts.every((p) => /^\d+$/.test(p));
}

function isProvablyBuiltInSubstrateEntry(entry: Record<string, unknown> | undefined): boolean {
  if (entry === undefined) return false;
  const transport =
    typeof entry["type"] === "string"
      ? entry["type"]
      : typeof entry["transport"] === "string"
        ? entry["transport"]
        : undefined;
  if (transport !== undefined && transport.toLowerCase() === "stdio") return false;
  const bearer = entry["bearerTokenEnvVar"] === "SUBSTRATE_TOKEN";
  const url =
    typeof entry["url"] === "string"
      ? entry["url"]
      : typeof entry["serverUrl"] === "string"
        ? entry["serverUrl"]
        : undefined;
  // Canonical mirror of connectors isBuiltInSubstrateMcpEntry: parseable
  // distinct-port URLs are kept even with a SUBSTRATE_TOKEN bearer (user
  // entry wins); loopback:7410, or bearer on port 7410 (any host), strips.
  if (url === undefined) return bearer || transport?.toLowerCase() === "http";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    void bearer; void isLoopback7410Hostname;
    return parsed.port === "7410";
  } catch {
    return /(127\.0\.0\.1\.?|127\.\d+|localhost\.+|0\.0\.0\.0|\[?::1\]?|0:0:0:0:0:0:0:1|::ffff:(127\.0\.0\.1|7f00:0*1)|0:0:0:0:0:ffff:7f00:0*1|2130706433|0x7f000001)[:/][^\s]*7410/.test(url) || (/7410/.test(url) && /(127\.|localhost|::1|::ffff:7f00:|2130706433|0x7f000001)/i.test(url)) || (bearer && /7410/.test(url));
  }
}

function createConfigView(
  entry: SharedConfigEntry,
  prepare: McpConfigurationSourceOptions["prepare"],
  release: () => void,
  logger: Logger | undefined,
): McpConfigurationSource {
  const snapshot = () => {
    const loaded = entry.current();
    return prepare
      ? prepare(loaded.configuration.servers, loaded.pluginServers, loaded.configuration.enabled)
      : loaded.configuration;
  };
  let current = snapshot();
  let currentKey = mcpConfigKey(current);
  let lastLoaded: unknown = entry.current();
  let lastRawSnapshot: unknown;
  let closed = false;
  let refreshing = false;
  let refreshPending = false;
  let notifyQueued = false;
  // F-6: per-listener generation at subscribe time, so a listener joining between
  // two coalesced changes is notified of the later change but not the earlier one.
  const listeners = new Map<() => void, number>();
  let notifyGen = 0;
  // F-4: snapshot-copy iteration with per-listener isolation: one throwing
  // listener neither aborts notification of the remaining listeners nor
  // surfaces as an uncaught microtask exception, and it is marked seen only
  // after a successful call so a later change re-notifies it for that generation.
  const notifyListeners = () => {
    for (const [listener, seenGen] of Array.from(listeners)) {
      if (seenGen >= notifyGen) continue;
      try {
        listener();
      } catch {
        continue;
      }
      if (listeners.has(listener)) listeners.set(listener, notifyGen);
    }
  };
  // F-4: deduplicate persistent refresh failures so frequent external-store reads
  // do not flood logs; cleared on the next successful refresh.
  let lastRefreshFailureKey: string | undefined;
  // F-35: never notify synchronously during a read; listener notification is deferred
  // to a microtask after the read returns.
  // F-56: prepare must re-run on each read even when the loaded entry reference is
  // unchanged — prepare reads live state (the substrate verified-attach env getter),
  // which flips after session creation when background attach completes. Gating on
  // entry.current() reference change would never merge the substrate entry for such
  // sessions. Change detection still gates notification via currentKey.
  const refreshedSnapshot = () => {
    if (closed) return current;
    // F-6: a re-entrant call during snapshot() must not silently drop the newer
    // snapshot — remember it and retry on a microtask after this refresh settles
    // so listeners are notified even if React never re-reads getSnapshot().
    if (refreshing) {
      refreshPending = true;
      return current;
    }
    refreshing = true;
    try {
      const loaded = entry.current();
      const next = snapshot();
      // F-10: prepare may return the identical cached snapshot object when
      // nothing changed (memoized prepare); skip re-keying/republishing then.
      if (next === lastRawSnapshot) { lastRefreshFailureKey = undefined; return current; }
      lastRawSnapshot = next;
      const nextKey = mcpConfigKey(next);
      lastRefreshFailureKey = undefined; // F-4: success re-arms the warn dedup
      // F-46: only advance after snapshot/key succeed; on throw the next read retries.
      lastLoaded = loaded;
      void lastLoaded;
      if (nextKey !== currentKey) {
        logger?.debug("MCP configuration snapshot published", {
          serverNames: Object.keys(next.servers),
        });
        current = next;
        currentKey = nextKey;
        notifyGen += 1; // F-6: every distinct change advances the generation, even when coalesced
        if (!notifyQueued) {
          notifyQueued = true;
          queueMicrotask(() => {
            notifyQueued = false;
            if (closed) return;
            notifyListeners();
          });
        }
      }
    } catch (error) {
      // F-4/F-2 (provable-only revocation): on prepare failure, strip the
      // `substrate` entry from the last-good snapshot only when it is provably
      // the built-in loopback-7410/token-bearing entry — it may target 7410
      // (genuine Substrate exited / toggle-off) and a squatter binding that
      // window would receive the prepared session. Provably distinct
      // (non-7410) or URL-less user entries are kept, per
      // removeSubstrateMcpEntry's policy.
      const staleSubstrate = (current.servers as Record<string, McpServerConfig | undefined>)?.["substrate"] as
        | Record<string, unknown>
        | undefined;
      if (isBuiltInSubstrateMcpEntry(staleSubstrate)) {
        const servers = { ...(current.servers as Record<string, McpServerConfig>) };
        delete servers["substrate"];
        current = { ...current, servers: servers as typeof current.servers };
        currentKey = mcpConfigKey(current);
        notifyGen += 1;
        if (!notifyQueued) {
          notifyQueued = true;
          queueMicrotask(() => {
            notifyQueued = false;
            if (closed) return;
            notifyListeners();
          });
        }
      }
      // F-83: a failing prepare/key must not break external-store reads or the
      // entry.listen callback — serve the last good snapshot and retry next read.
      // F-4: log once per distinct persistent failure, not on every read.
      const failureKey = `${error instanceof Error ? error.name : typeof error}:${error instanceof Error ? error.message : String(error)}`;
      if (failureKey !== lastRefreshFailureKey) {
        lastRefreshFailureKey = failureKey;
        logger?.warn("MCP configuration snapshot refresh failed; serving last good snapshot", {
          event: "kanbanos_protocol.mcp_config.refresh_failed",
          errorType: error instanceof Error ? error.name : typeof error,
        });
      }
    } finally {
      refreshing = false;
    }
    // F-4: a re-entrant refresh during snapshot() set refreshPending and its
    // newer snapshot would otherwise be dropped forever if nothing re-reads.
    // Retry on a microtask (after this refresh settles) so listeners are
    // notified; the retry recomputes from live state and re-queues itself
    // only if another re-entrant refresh lands during it.
    if (refreshPending && !closed) {
      queueMicrotask(() => {
        if (closed || !refreshPending) return;
        refreshPending = false;
        refreshedSnapshot();
      });
    }
    return current;
  };
  // 条目对每次采纳都通知；内容不变的 view 不通知会话，避免多余的 reconcile。
  const unlisten = entry.listen(() => {
    refreshedSnapshot();
  });
  return {
    getSnapshot: () => refreshedSnapshot(),
    subscribe(listener) {
      if (closed) return () => {};
      listeners.set(listener, notifyGen);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      // 一次 app 关闭会多次走 beginShutdown；只释放一次引用。
      if (closed) return;
      closed = true;
      listeners.clear();
      unlisten();
      release();
    },
  };
}

/** 首载和后续文件事件只调用同一加载器；监听器不解析或合并配置。 */
function createSharedConfigEntry(
  options: McpConfigurationLoaderOptions,
): Promise<SharedConfigEntry> {
  const loader = createMcpConfigurationLoader(options);
  return createWatchedEntry({
    load: () => loader.load(),
    // 缺失目录只在这些根目录之内向上找锚点。
    bounds: [
      options.workingDirectory,
      dirname(options.pluginStorageRoot),
      ...(options.userConfigPath ? [dirname(options.userConfigPath)] : []),
    ],
    label: "MCP configuration",
    logger: options.logger,
  });
}
