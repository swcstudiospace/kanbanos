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
  /** F-5: cheap revision of live state prepare reads outside the loaded
   * entry (substrate enable flag, env tokens, caller-owned maps). When it
   * is unchanged and the loaded entry reference is unchanged, getSnapshot
   * serves the current snapshot without re-running prepare. Absent means
   * prepare re-runs on every read (legacy live-flip behaviour). */
  prepareRevision?: (servers?: Record<string, McpServerConfig>, pluginServers?: Record<string, McpServerConfig>, enabled?: boolean) => string;
}

/** F-1/F-5: clone for pristine restore points. structuredClone throws when the
 * snapshot holds any non-plain entry (e.g. a broker-injected node_repl
 * handler); fall back to copying plain containers (own `__proto__` keys via
 * defineProperty) and detaching non-plain nodes instead of keeping them by
 * reference: functions become delegating wrappers carrying cloned own fields,
 * class instances become same-prototype copies with cloned own fields, and
 * builtins structuredClone handles (Date/Map/...) are cloned directly — so
 * caller mutation of a handed-out handler cannot leak into the pristine
 * clone, and a pristine clone always exists for such snapshots. */
function cloneSnapshotWithFallback(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof value === "function") {
    const hitFn = seen.get(value);
    if (hitFn !== undefined) return hitFn;
    const src = value as (this: unknown, ...args: unknown[]) => unknown;
    // F-5: preserve callable shape — carry the (cloned) `prototype` and the
    // original static-prototype chain so `instanceof`/prototype methods and
    // constructor use survive a pristine restore; class constructors wrap
    // via a real subclass instead of a plain delegating function.
    const isClass = /^\s*class[\s{]/.test(Function.prototype.toString.call(value));
    let wrapper: Record<string, unknown>;
    if (isClass) {
      const Base = value as abstract new (...args: never[]) => object;
      wrapper = class extends (Base as new (...a: unknown[]) => object) {
        constructor(...args: unknown[]) { super(...args); }
      } as unknown as Record<string, unknown>;
      seen.set(value, wrapper);
      try {
        const baseProto = (Base as { prototype: object }).prototype;
        const clonedProto = cloneSnapshotWithFallback(baseProto, seen) as Record<PropertyKey, unknown>;
        try { Object.setPrototypeOf(wrapper["prototype"] as object, Object.getPrototypeOf(baseProto)); } catch { /* keep chain */ }
        for (const k of Reflect.ownKeys(clonedProto)) {
          if (k === "constructor") continue;
          const d = Object.getOwnPropertyDescriptor(clonedProto, k);
          try { if (d !== undefined && !("value" in d)) Object.defineProperty(wrapper["prototype"] as object, k, { get: d.get, set: d.set, enumerable: d.enumerable, configurable: true }); else Object.defineProperty(wrapper["prototype"] as object, k, { value: d !== undefined && "value" in d ? d.value : undefined, writable: true, enumerable: d?.enumerable ?? false, configurable: true }); } catch { /* keep wrapper shape */ }
        }
        try { Object.defineProperty(wrapper["prototype"] as object, "constructor", { value: wrapper, writable: true, enumerable: false, configurable: true }); } catch { /* keep */ }
      } catch { /* wrapper keeps Base prototype */ }
    } else {
      wrapper = function (this: unknown, ...args: unknown[]) { if (new.target) return Reflect.construct(src as unknown as new (...a: unknown[]) => object, args, new.target as unknown as new (...a: unknown[]) => object); return src.apply(this, args); } as unknown as Record<string, unknown>;
      try { Object.setPrototypeOf(wrapper, Object.getPrototypeOf(value)); } catch { /* keep Function.prototype */ }
      const protoDesc = Object.getOwnPropertyDescriptor(value, "prototype");
      if (protoDesc !== undefined && "value" in protoDesc && protoDesc.value !== null && typeof protoDesc.value === "object") {
        // F-5: clone the prototype object (registering the wrapper first so
        // a `constructor` back-reference resolves to it) — assigning it by
        // reference let caller mutation leak into the pristine clone.
        seen.set(value, wrapper);
        try { Object.defineProperty(wrapper, "prototype", { value: cloneSnapshotWithFallback(protoDesc.value, seen), writable: true, enumerable: false, configurable: true }); } catch { /* functions without writable prototype */ }
      }
    }
    seen.set(value, wrapper);
    for (const k of Reflect.ownKeys(value)) {
      // F-6: copy symbol-keyed state too (only intrinsic function slots skipped)
      if (k === "length" || k === "name" || k === "prototype" || k === "arguments" || k === "caller") continue;
      const desc = Object.getOwnPropertyDescriptor(value, k);
      const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<string, unknown>)[k];
      try { Object.defineProperty(wrapper, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true }); } catch { /* wrapper keeps its own shape for non-configurable fields */ }
    }
    return wrapper;
  }
  if (value === null || typeof value !== "object") return value;
  const hit = seen.get(value);
  if (hit !== undefined) return hit;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(cloneSnapshotWithFallback(item, seen));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    if (value instanceof Date || value instanceof RegExp || value instanceof Map || value instanceof Set || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      try { const cloned = structuredClone(value); seen.set(value, cloned); return cloned; } catch { /* manual detach below — never return the original by reference */ }
      const copyOwn = (target: object): object => {
        for (const k of Reflect.ownKeys(value)) {
          // F-6: symbol-keyed state is copied, not silently dropped
          const desc = Object.getOwnPropertyDescriptor(value, k);
          const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<string, unknown>)[k as string];
          try { Object.defineProperty(target, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true }); } catch { /* keep target shape */ }
        }
        return target;
      };
      try {
        if (value instanceof Date) { const out = new Date(value.getTime()); seen.set(value, out); return copyOwn(out); }
        if (value instanceof RegExp) { const out = new RegExp(value.source, value.flags); out.lastIndex = value.lastIndex; seen.set(value, out); return copyOwn(out); }
        if (value instanceof Map) {
          const out = new Map<unknown, unknown>(); seen.set(value, out);
          for (const [k, v] of value) out.set(cloneSnapshotWithFallback(k, seen), cloneSnapshotWithFallback(v, seen));
          return copyOwn(out);
        }
        if (value instanceof Set) {
          const out = new Set<unknown>(); seen.set(value, out);
          for (const v of value) out.add(cloneSnapshotWithFallback(v, seen));
          return copyOwn(out);
        }
        if (value instanceof ArrayBuffer) { const out = value.slice(0); seen.set(value, out); return out; }
        if (ArrayBuffer.isView(value)) {
          const buf = cloneSnapshotWithFallback(value.buffer, seen) as ArrayBuffer;
          const out = value instanceof DataView
            ? new DataView(buf, value.byteOffset, value.byteLength)
            : new (value.constructor as new (b: ArrayBuffer, o: number, l: number) => object)(buf, value.byteOffset, (value as unknown as { length: number }).length);
          seen.set(value, out);
          return copyOwn(out);
        }
      } catch { /* fall through to same-prototype detach */ }
      const detached: Record<string, unknown> = Object.create(proto) as Record<string, unknown>;
      seen.set(value, detached);
      return copyOwn(detached);
    }
    const detached: Record<string, unknown> = Object.create(proto) as Record<string, unknown>;
    seen.set(value, detached);
    for (const k of Reflect.ownKeys(value)) {
      // F-6: symbol-keyed state is copied, not silently dropped
      const desc = Object.getOwnPropertyDescriptor(value, k);
      try {
        if (desc !== undefined && !("value" in desc)) { Object.defineProperty(detached, k, { get: desc.get ? cloneSnapshotWithFallback(desc.get, seen) : undefined, set: desc.set ? cloneSnapshotWithFallback(desc.set, seen) : undefined, enumerable: desc.enumerable, configurable: true }); continue; }
        const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[k];
        Object.defineProperty(detached, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
      } catch { /* keep prototype behavior for non-configurable fields */ }
    }
    return detached;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const k of Reflect.ownKeys(value)) {
    // F-13: per-key try/catch like the detached branch — a throwing getter
    // or non-configurable key must not abort the whole pristine clone.
    try {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[k];
      Object.defineProperty(out, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
    } catch { /* keep pristine clone; drop only this key */ }
  }
  return out;
}
function stableSnapshotClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return cloneSnapshotWithFallback(value) as T;
  }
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
    key: ({ prepare: _prepare, prepareRevision: _prepareRevision, ...loaderOptions }) => sourceKey(loaderOptions),
    // 修复原因：条目比创建它的会话活得久；带着 prepare 闭包会让该会话的 app 作用域无法回收。
    create: ({ prepare: _prepare, prepareRevision: _prepareRevision, ...loaderOptions }) =>
      createSharedConfigEntry({
        ...loaderOptions,
        logger: registryOptions.logger ?? loaderOptions.logger,
      }),
    view: (entry, options, release) =>
      createConfigView(entry, options.prepare, release, options.logger, options.env ?? process.env, options.prepareRevision),
  });
}

// Canonical predicate: `isBuiltInSubstrateMcpEntry` from @kanbanos/shared/substrate-mcp-entry.


function createConfigView(
  entry: SharedConfigEntry,
  prepare: McpConfigurationSourceOptions["prepare"],
  release: () => void,
  logger: Logger | undefined,
  env: Record<string, string | undefined> = process.env,
  prepareRevision?: McpConfigurationSourceOptions["prepareRevision"],
): McpConfigurationSource {
  const snapshot = (loadedArg?: Awaited<ReturnType<SharedConfigEntry["current"]>>) => {
    const loaded = loadedArg ?? entry.current();
    return prepare
      ? prepare(loaded.configuration.servers, loaded.pluginServers, loaded.configuration.enabled)
      : loaded.configuration;
  };
  let current = snapshot();
  let currentKey = mcpConfigKey(current);
  // F-6: pristine clone of the last trusted snapshot, restored when a
  // caller mutates the handed-out object and prepare returns that same
  // mutated object (no fresh snapshot available from prepare).
  // F-1: stableSnapshotClone falls back to a plain-container copy keeping
  // non-plain entries by reference, so a pristine clone exists even when
  // structuredClone throws (e.g. broker-injected node_repl handler).
  let pristineClone: typeof current | undefined;
  const refreshPristineClone = () => { try { pristineClone = stableSnapshotClone(current); } catch { pristineClone = undefined; } };
  refreshPristineClone();
  // F-5: last loaded-entry reference + prepare revision that served `current`.
  let lastLoaded: unknown;
  let lastRevision: string | undefined;
  let revisionInit = false;
  const readRevision = (loadedArg?: Awaited<ReturnType<SharedConfigEntry["current"]>>): string | undefined => {
    if (!prepareRevision) return undefined;
    // F-3: pass loader-owned maps so in-place mutation under the same loaded reference changes the revision (fast path must not serve stale).
    try { const loaded = loadedArg ?? entry.current(); return prepareRevision(loaded.configuration.servers, loaded.pluginServers, loaded.configuration.enabled); } catch { return undefined; }
  };
  try { lastLoaded = entry.current(); } catch { lastLoaded = undefined; }
  lastRevision = lastLoaded !== undefined ? readRevision(lastLoaded as Awaited<ReturnType<SharedConfigEntry["current"]>>) : readRevision();
  revisionInit = prepareRevision !== undefined && lastRevision !== undefined;
  let lastRawSnapshot: unknown;
  let closed = false;
  let refreshing = false;
  let refreshPending = false;
  let retryQueued = false;
  let notifyQueued = false;
  // F-6: per-listener generation at subscribe time, so a listener joining between
  // two coalesced changes is notified of the later change but not the earlier one.
  const listeners = new Map<() => void, number>();
  let notifyGen = 0;
  // F-4: snapshot-copy iteration with per-listener isolation: one throwing
  // listener neither aborts notification of the remaining listeners nor
  // surfaces as an uncaught microtask exception, and it is marked seen only
  // after a successful call so a later change re-notifies it for that generation.
  let notifying = false; // F-5: true while notifyListeners iterates its snapshot
  let joinDuringNotify = false; // F-5: a subscribe landed during the in-flight iteration
  // F-8: bound consecutive join-triggered re-queue passes per generation —
  // listeners subscribing inside callbacks of every pass must not chain
  // microtasks unboundedly and starve the loop.
  const MAX_JOIN_NOTIFY_PASSES = 16;
  let joinPasses = 0;
  let joinPassGen = -1;
  const notifyListeners = () => {
    notifying = true;
    try {
    for (const [listener, seenGen] of Array.from(listeners)) {
      if (seenGen >= notifyGen) continue;
      try {
        listener();
      } catch {
        continue;
      }
      if (listeners.has(listener)) listeners.set(listener, notifyGen);
    }
    } catch { /* loop errors isolated per-listener above */ }
    // F-8: keep notifying=true until the join re-queue decision is made, so
    // a subscribe landing after iteration but before this check is stamped
    // behind and re-queued instead of stranded at notifyGen.
    // F-19: ALWAYS clear joinDuringNotify here — when notifyQueued is already
    // true the queued microtask pass covers the joiner (stamped behind), so
    // leaving the flag set re-queued a spurious pass on every later notify.
    const joined = joinDuringNotify;
    joinDuringNotify = false;
    if (joinPassGen !== notifyGen) { joinPassGen = notifyGen; joinPasses = 0; }
    if (!closed && joined && joinPasses < MAX_JOIN_NOTIFY_PASSES && !notifyQueued) {
      joinPasses += 1;
      notifying = false;
      notifyQueued = true;
      queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); });
      return;
    }
    notifying = false;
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
      // F-7: schedule the retry microtask NOW (deduped) instead of relying on
      // the outer refresh's tail — a synchronously re-reading caller can then
      // never starve notification; the microtask runs once the stack unwinds
      // and refreshing has cleared.
      if (!retryQueued) {
        retryQueued = true;
        queueMicrotask(() => {
          retryQueued = false;
          if (closed || !refreshPending) return;
          refreshPending = false;
          refreshedSnapshot();
        });
      }
      return current;
    }
    // F-5: fast path — loaded entry and prepare's live inputs unchanged, so
    // serve the stable snapshot without re-running prepare on every read
    // (e.g. React useSyncExternalStore checks). A caller-mutated handed-out
    // snapshot (content key drift) falls through to the full refresh below.
    if (prepareRevision && revisionInit) {
      let loadedNow: Awaited<ReturnType<SharedConfigEntry["current"]>> | undefined;
      try { loadedNow = entry.current(); } catch { loadedNow = undefined; }
      const rev = loadedNow !== undefined ? readRevision(loadedNow) : undefined;
      if (rev !== undefined && rev === lastRevision) {
        const loadedSame = loadedNow === lastLoaded;
        if (loadedSame) {
          let k: string | null = null;
          try { k = mcpConfigKey(current); } catch { k = null; }
          if (k === currentKey) return current;
        }
      }
    }
    refreshing = true;
    let refreshLoaded: unknown;
    let refreshOk = false;
    try {
      try { refreshLoaded = entry.current(); } catch { refreshLoaded = undefined; }
      const next = snapshot(refreshLoaded as never);
      // F-10: prepare may return the identical cached snapshot object when
      // nothing changed (memoized prepare); skip re-keying/republishing then.
      if (next === lastRawSnapshot) {
        // F-5: do NOT clear lastRefreshFailureKey here — if the mutation
        // handling below forces a fresh snapshot() that throws, clearing
        // would re-arm the warn dedup for the same persistent failure.
        // Cleared only on the proven-success branches below.
        // F-5: a caller may have mutated the handed-out current snapshot in
        // place (it is also lastRawSnapshot). Re-key it; on mismatch force a
        // fresh snapshot() and adopt it, instead of serving the mutation forever.
        let mutatedKey: string | null = null;
        try { mutatedKey = mcpConfigKey(current); } catch { mutatedKey = null; }
        if ((mutatedKey ?? "\u0000unkeyable") === currentKey) { lastRefreshFailureKey = undefined; } else if ((mutatedKey ?? "\u0000unkeyable") !== currentKey) {
          let handled = false;
          try {
            const fresh = snapshot();
            if (fresh !== next) {
              const freshKey = mcpConfigKey(fresh);
              lastRawSnapshot = fresh;
              // F-18/F-28: content equal to the mutated content was derived
              // from the caller-mutated object by prepare — never adopt it
              // as trusted current/currentKey nor refresh the pristine
              // clone from it. Restore the pristine clone instead
              // (currentKey stays the pristine key; lastRawSnapshot=fresh
              // keeps later reads on the pristine clone).
              if (freshKey === mutatedKey) {
                let restored: typeof current | undefined;
                try { restored = pristineClone !== undefined ? stableSnapshotClone(pristineClone) : undefined; } catch { restored = undefined; }
                if (restored !== undefined) {
                  handled = true;
                  current = restored; notifyGen += 1;
                  if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
                } else {
                  // F-6: no pristine restore possible — adopt the mutated
                  // content key so later reads serve stably instead of
                  // re-running prepare + queueing a notification per read.
                  currentKey = mutatedKey; handled = true;
                }
              } else {
                handled = true;
                if (freshKey !== currentKey) {
                  current = fresh; currentKey = freshKey; notifyGen += 1;
                  if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
                } else current = fresh;
                refreshPristineClone();
              }
            } else if (mutatedKey !== null && pristineClone !== undefined) {
              // F-6: fresh snapshot is the same caller-mutated object — do
              // NOT legitimize it as trusted current. Restore a fresh clone
              // of the last pristine snapshot (currentKey stays the
              // pristine key; lastRawSnapshot keeps pointing at the mutated
              // prepare result so later reads stay on the pristine clone),
              // then advance+notify visibly.
              let restored: typeof current | undefined;
              try { restored = stableSnapshotClone(pristineClone); } catch { restored = undefined; }
              if (restored !== undefined) {
                handled = true;
                current = restored; notifyGen += 1;
                if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
              }
            }
          } catch { handled = false; }
          if (!handled) {
            let restored: typeof current | undefined;
            try { restored = pristineClone !== undefined ? stableSnapshotClone(pristineClone) : undefined; } catch { restored = undefined; }
            if (restored !== undefined) {
              current = restored;
              try { currentKey = mcpConfigKey(current); } catch { currentKey = ""; }
              refreshPristineClone();
              // Keep lastRawSnapshot pointing at prepare's mutated object: the next read re-enters here with mutatedKey===currentKey and serves the restored clone stably, with no further notification.
              notifyGen += 1;
              if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
            } else if (mutatedKey !== null) {
              // No restore possible: adopt the current content key without notifying. Keeping lastRawSnapshot=next makes the next read return stably instead of queueing a notification per read (unbounded microtask loop).
              currentKey = mutatedKey;
            } else {
              // F-6: unkeyable mutated content (mutatedKey===null) with no pristine clone — adopt sentinel so subsequent reads take the stable branch instead of re-running prepare+snapshot() per read.
              currentKey = "\u0000unkeyable";
            }
          } else { lastRefreshFailureKey = undefined; }
        }
      } else {
      const nextKey = mcpConfigKey(next);
      // F-46: only advance lastRawSnapshot after snapshot/key succeed; on throw the next read retries.
      lastRawSnapshot = next;
      lastRefreshFailureKey = undefined; // F-4: success re-arms the warn dedup
      if (nextKey !== currentKey) {
        try {
          logger?.debug("MCP configuration snapshot published", {
            serverNames: Object.keys(next.servers),
          });
        } catch { /* a throwing logger must not fail a successful refresh */ }
        current = next;
        currentKey = nextKey;
        try { pristineClone = stableSnapshotClone(current); } catch { pristineClone = undefined; } // F-6: refresh the pristine restore point on adoption
        notifyGen += 1; // F-6: every distinct change advances the generation, even when coalesced
        if (!notifyQueued) {
          notifyQueued = true;
          queueMicrotask(() => {
            notifyQueued = false;
            if (closed) return;
            notifyListeners();
          });
        }
      } else {
        // F-1: a caller may have mutated the handed-out `current` snapshot
        // in place; its stored key no longer matches its content. Adopt the
        // fresh (equal-content) snapshot without notifying, since the
        // published content key is unchanged.
        let currentContentKey: string | null = null;
        try { currentContentKey = mcpConfigKey(current); } catch { currentContentKey = null; }
        if (currentContentKey !== nextKey) { current = next; refreshPristineClone(); }
      }
      }
      refreshOk = true;
    } catch (error) {
      // F-4/F-2 (provable-only revocation): on prepare failure, strip the
      // `substrate` entry from the last-good snapshot only when it is provably
      // the built-in loopback-7410/token-bearing entry — it may target 7410
      // (genuine Substrate exited / toggle-off) and a squatter binding that
      // window would receive the prepared session. Provably distinct
      // (non-7410) or URL-less user entries are kept, per
      // removeSubstrateMcpEntry's policy.
      // F-5: the whole revocation scan below walks a possibly caller-mutated
      // snapshot; guard it so a throwing getter/proxy serves last-good instead of throwing out of getSnapshot/listen.
      let staleServers: Record<string, McpServerConfig | undefined> = {};
      try { staleServers = (current.servers as Record<string, McpServerConfig | undefined>) ?? {}; } catch { staleServers = {}; }
      // Gate strictly on the canonical predicate: it already covers a
      // URL-less bearer-bearing survivor and a URL-less explicit-remote
      // ({type:'http'}) entry that defaults to 7410. A transport-undefined
      // URL-less entry ({}, headers-only without a bearer) proves no remote
      // target, so it is kept — over-stripping would silently drop user config
      // on a transient prepare error.
      // F-4: provable revocation by VALUE — supply the actual token + env
      // aliases, matching resolveEffectiveMcpConfiguration, so a stale entry
      // bearing the token (or an alias holding it) under a renamed header
      // with no literal 'SUBSTRATE_TOKEN' string is still stripped.
      let substrateOpts: { tokenValues: string[]; envVarValues: Record<string, string | undefined> };
      try {
        substrateOpts = {
          tokenValues: [env["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter(
            (v): v is string => typeof v === "string" && v !== "",
          ),
          envVarValues: env === process.env ? env : { ...process.env, ...env },
        };
      } catch { substrateOpts = { tokenValues: [], envVarValues: {} }; }
      // F-3: strip EVERY built-in-shaped entry (any name), not only 'substrate'.
      // F-5: per-name/key guards — a throwing getter/proxy on the mutated snapshot must not escape this catch.
      let strippedNames: string[] = [];
      try {
        strippedNames = Object.keys(staleServers).filter((name) => {
          try { return isBuiltInSubstrateMcpEntry(staleServers[name], substrateOpts); } catch { return false; }
        });
      } catch { strippedNames = []; }
      if (strippedNames.length > 0) {
        try {
        lastRawSnapshot = undefined;
        const servers = { ...(current.servers as Record<string, McpServerConfig>) };
        for (const name of strippedNames) delete servers[name];
        current = { ...current, servers: servers as typeof current.servers };
        // F-5: the handed-out snapshot may have been mutated into a
        // circular/unkeyable shape; never let re-keying throw out of the
        // never-break-reads catch — sentinel forces re-key/publish next read.
        try { currentKey = mcpConfigKey(current); } catch { currentKey = ""; }
        refreshPristineClone();
        notifyGen += 1;
        if (!notifyQueued) {
          notifyQueued = true;
          queueMicrotask(() => {
            notifyQueued = false;
            if (closed) return;
            notifyListeners();
          });
        }
        } catch { /* F-5: serve last-good if the mutated snapshot cannot be rebuilt */ }
      }
      // F-83: a failing prepare/key must not break external-store reads or the
      // entry.listen callback — serve the last good snapshot and retry next read.
      // F-4: log once per distinct persistent failure, not on every read.
      let failureKey = "";
      try { failureKey = `${error instanceof Error ? error.name : typeof error}:${error instanceof Error ? error.message : String(error)}`; } catch { failureKey = "unknown"; }
      if (failureKey !== lastRefreshFailureKey) {
        lastRefreshFailureKey = failureKey;
        try {
          logger?.warn("MCP configuration snapshot refresh failed; serving last good snapshot", {
            event: "kanbanos_protocol.mcp_config.refresh_failed",
            errorType: error instanceof Error ? error.name : typeof error,
          });
        } catch { /* F-5: a throwing logger must not escape getSnapshot/listen */ }
      }
    } finally {
      refreshing = false;
      if (refreshOk && refreshLoaded !== undefined) {
        const rev = readRevision(refreshLoaded as Awaited<ReturnType<SharedConfigEntry["current"]>>);
        if (rev !== undefined) { lastLoaded = refreshLoaded; lastRevision = rev; revisionInit = true; } else { revisionInit = false; }
      }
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
      // F-8: stamp with notifyGen-1 when a notification is already queued, so a listener subscribing between the change and the queued microtask is still notified of that pending change instead of being permanently skipped.
      if (notifying) joinDuringNotify = true;
      listeners.set(listener, notifyQueued || notifying ? notifyGen - 1 : notifyGen); // F-5: subscribing during notification must not be stamped at the in-flight generation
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
