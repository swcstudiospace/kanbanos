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
const sealedSnapshotProxies = new WeakSet<object>(); // F-2: sealed prototype proxies created below; chain walks must stop at them instead of following getPrototypeOf back to the live prototype
interface FacadeSession { pristine: Map<PropertyKey, PropertyDescriptor | undefined>; syncIn: () => void; syncOut: () => void; restorePristine: () => void; isFinished: () => boolean; isSynced?: () => boolean }
const activeFacadeSessions = new WeakMap<object, FacadeSession[]>(); // F-29: live facade sessions per pristine value (stack; bottom holds true pristine)
function cloneSnapshotWithFallback(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (value !== null && (typeof value === "object" || typeof value === "function") && !seen.has(value as object)) {
    const stack = activeFacadeSessions.get(value as object);
    const top = stack?.[stack.length - 1];
    if (top !== undefined && !top.isFinished()) {
      // F-29: a concurrent clone must never observe the in-progress synced
      // state — capture writes to the facade, restore pristine for the
      // synchronous clone, then re-sync the pending session afterwards.
      const wasSyncedOnEntry = top.isSynced?.() ?? false; // F-47: between generator segments isSynced=false (pristine restored) — re-syncing in finally would leave the pristine original synced with facade mutation
      top.syncOut(); top.restorePristine();
      try { return cloneSnapshotInner(value, seen); } finally { if (wasSyncedOnEntry && !top.isFinished()) top.syncIn(); }
    }
  }
  return cloneSnapshotInner(value, seen);
}
function cloneSnapshotInner(value: unknown, seen = new Map<object, unknown>()): unknown {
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
        // F-55: clone baseProto's OWN descriptors directly (not via a plain
        // clone, which materializes getters into data values): data values
        // and accessor get/set are each cloned and defined as own shadows
        // on wrapper.prototype, detaching clone-time props from the live
        // Base.prototype. F-36 tradeoff retained: wrapper.prototype's chain
        // still reaches Base.prototype for `instanceof Base`, so a prop
        // ADDED to Base.prototype after cloning remains visible — pristine
        // isolation covers every prop present at clone time.
        // F-3: shadow EVERY prototype-chain level (closest wins) so later
        // mutation of a grandparent prototype cannot leak into the pristine
        // clone through wrapper.prototype's Base chain.
        for (let p: object | null = baseProto; p !== null && p !== Object.prototype; p = sealedSnapshotProxies.has(p) ? null : Object.getPrototypeOf(p)) { // F-2: stop at an already-sealed proxy — following its getPrototypeOf trap to the live Base.prototype would copy post-clone additions (addedLater) as own shadows
          for (const k of Reflect.ownKeys(p)) {
            if (k === "constructor") continue;
            if (Object.getOwnPropertyDescriptor(wrapper["prototype"] as object, k) !== undefined) continue;
            const d = Object.getOwnPropertyDescriptor(p, k);
            if (d === undefined) continue;
            try {
              if (!("value" in d)) Object.defineProperty(wrapper["prototype"] as object, k, { get: d.get ? cloneSnapshotWithFallback(d.get, seen) : undefined, set: d.set ? cloneSnapshotWithFallback(d.set, seen) : undefined, enumerable: d.enumerable, configurable: true });
              else Object.defineProperty(wrapper["prototype"] as object, k, { value: cloneSnapshotWithFallback(d.value, seen), writable: true, enumerable: d.enumerable, configurable: true });
            } catch { /* keep wrapper shape */ }
          }
        }
        try { Object.defineProperty(wrapper["prototype"] as object, "constructor", { value: wrapper, writable: true, enumerable: false, configurable: true }); } catch { /* keep */ }
        // F-8: seal against post-clone Base.prototype additions — a Proxy over
        // the shadowed clone-time prototype exposes only snapshot keys (own/
        // get/has), while getPrototypeOf still reports the real Base chain so
        // `instanceof Base` holds. Without it, a prop added to Base.prototype
        // after cloning leaks into every pristine-restored instance.
        try {
          // Class `prototype` is non-writable/non-configurable, so wrapper.prototype cannot be reassigned to the sealed proxy. Instead reparent the shadowed liveProto onto a sealing proxy over the Base chain: lookups falling through liveProto hit the proxy [[Get]], which exposes only clone-time chain keys (plus Object.prototype), while getPrototypeOf still reports baseProto so `instanceof Base` holds.
          const liveProto = wrapper["prototype"] as object;
          const snapshotKeys = new Set<PropertyKey>(Reflect.ownKeys(liveProto));
          for (let p: object | null = baseProto; p !== null && p !== Object.prototype; p = sealedSnapshotProxies.has(p) ? null : Object.getPrototypeOf(p)) for (const k of Reflect.ownKeys(p)) snapshotKeys.add(k); // F-2: stop at sealed proxy (snapshot keys only)
          const objectKeys = new Set<PropertyKey>(Reflect.ownKeys(Object.prototype));
          for (const k of objectKeys) snapshotKeys.add(k); // enumeration must agree with has/get for Object.prototype members (toString etc.)
          // F-2: capture clone-time descriptors so ownKeys/getOwnPropertyDescriptor
          // cannot surface properties added to the live Base.prototype later.
          const snapshotDescriptors = new Map<PropertyKey, PropertyDescriptor>();
          for (const k of snapshotKeys) {
            const liveDesc = Object.getOwnPropertyDescriptor(liveProto, k);
            if (liveDesc !== undefined) { snapshotDescriptors.set(k, { ...liveDesc }); continue; }
            for (let p: object | null = baseProto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
              const d = Object.getOwnPropertyDescriptor(p, k);
              if (d !== undefined) { snapshotDescriptors.set(k, { ...d }); break; }
            }
          }
          // Proxy invariants: a non-configurable own key of the target (e.g.
          // `constructor`) must stay reported as non-configurable.
          for (const k of snapshotKeys) {
            const targetDesc = Object.getOwnPropertyDescriptor(baseProto, k);
            if (targetDesc !== undefined && !targetDesc.configurable) {
              const captured = snapshotDescriptors.get(k);
              snapshotDescriptors.set(k, { ...targetDesc, ...(captured !== undefined && "value" in captured && "value" in targetDesc && targetDesc.writable ? { value: captured.value } : {}), configurable: false });
            }
          }
          if (!snapshotKeys.has("constructor")) snapshotKeys.add("constructor"); // F-2: required by Proxy invariants (target's non-configurable own key)
          if (!snapshotDescriptors.has("constructor")) { const td = Object.getOwnPropertyDescriptor(baseProto, "constructor"); if (td !== undefined) snapshotDescriptors.set("constructor", { ...td, configurable: false }); }
          for (const k of objectKeys) if (!snapshotDescriptors.has(k)) { const td = Object.getOwnPropertyDescriptor(Object.prototype, k); if (td !== undefined) snapshotDescriptors.set(k, { ...td }); }
          const sealedChain = new Proxy(baseProto, {
            get(t, k, r) { if (snapshotKeys.has(k)) return Reflect.get(t, k, r); if (objectKeys.has(k)) return Reflect.get(Object.prototype, k as string, r); return undefined; },
            has(_t, k) { return snapshotKeys.has(k) || objectKeys.has(k); },
            ownKeys(t) { return Object.isExtensible(t) ? [...snapshotKeys] : Reflect.ownKeys(t); },
            getOwnPropertyDescriptor(t, k) { if (!Object.isExtensible(t) && Object.getOwnPropertyDescriptor(t, k) === undefined) return undefined; const d = snapshotDescriptors.get(k); return d !== undefined ? { ...d } : undefined; },
            getPrototypeOf(_t) { return baseProto; },
          });
          sealedSnapshotProxies.add(sealedChain); // F-2: re-clones of this wrapper must stop chain walks at the seal
          Object.setPrototypeOf(liveProto, sealedChain);
        } catch { /* keep Base prototype */ }
        // F-4/F-6: do NOT sever wrapper.prototype to Object.prototype — that
        // broke `instanceof Base` and grandparent prototype methods for
        // pristine-restored handlers. Clone-time props are shadowed above;
        // keeping the Base chain preserves instanceof (tradeoff: post-clone
        // Base.prototype additions remain visible, as F-36 notes).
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
        // F-36: parent the cloned prototype object on the ORIGINAL prototype
        // so instances stay `instanceof` the original constructor (the cloned
        // own fields shadow, detaching caller mutation of those fields).
        const clonedProtoObj = cloneSnapshotWithFallback(protoDesc.value, seen);
        try { if (clonedProtoObj !== null && typeof clonedProtoObj === "object") Object.setPrototypeOf(clonedProtoObj, Object.getPrototypeOf(protoDesc.value as object)); } catch { /* keep cloned shape */ } // F-1: keep the real prototype chain (shadowed below) so instanceof holds
        // F-3: shadow ancestor-prototype own props (closest wins) so later
        // grandparent mutation cannot leak through the original-prototype parent.
        try {
          if (clonedProtoObj !== null && typeof clonedProtoObj === "object") {
            for (let p: object | null = Object.getPrototypeOf(protoDesc.value as object); p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
              for (const k of Reflect.ownKeys(p)) {
                if (k === "constructor" || Object.getOwnPropertyDescriptor(clonedProtoObj as object, k) !== undefined) continue;
                const d = Object.getOwnPropertyDescriptor(p, k); if (d === undefined) continue;
                try {
                  if (!("value" in d)) Object.defineProperty(clonedProtoObj as object, k, { get: d.get ? cloneSnapshotWithFallback(d.get, seen) : undefined, set: d.set ? cloneSnapshotWithFallback(d.set, seen) : undefined, enumerable: d.enumerable, configurable: true });
                  else Object.defineProperty(clonedProtoObj as object, k, { value: cloneSnapshotWithFallback(d.value, seen), writable: true, enumerable: d.enumerable, configurable: true });
                } catch { /* keep cloned shape */ }
              }
            }
          }
        } catch { /* keep cloned shape */ }
        try {
          if (clonedProtoObj !== null && typeof clonedProtoObj === "object") {
            // F-8: same post-clone seal as the class branch — only clone-time
            // prototype keys are visible; getPrototypeOf keeps the real chain
            // so instanceof the original constructor still holds.
            const snapKeys = new Set<PropertyKey>(Reflect.ownKeys(clonedProtoObj as object));
            const objectKeys = new Set<PropertyKey>(Reflect.ownKeys(Object.prototype));
            wrapper["prototype"] = new Proxy(clonedProtoObj as object, {
              get(t, k, r) { if (snapKeys.has(k)) return Reflect.get(t, k, r); if (objectKeys.has(k)) return Reflect.get(Object.prototype, k as string, r); return undefined; },
              has(_t, k) { return snapKeys.has(k) || objectKeys.has(k); },
              ownKeys(t) { const own = Reflect.ownKeys(t); return Object.isExtensible(t) ? [...own, ...[...objectKeys].filter((k) => !own.includes(k))] : own; },
              getOwnPropertyDescriptor(t, k) { const own = Reflect.getOwnPropertyDescriptor(t, k); if (own !== undefined) return own; return !Object.isExtensible(t) ? undefined : (objectKeys.has(k) ? Object.getOwnPropertyDescriptor(Object.prototype, k) : undefined); },
              getPrototypeOf(_t) { return protoDesc.value as object; },
            });
            sealedSnapshotProxies.add(wrapper["prototype"] as object); // F-2: mark sealed so re-clone chain walks stop here
          }
        } catch { /* functions without writable prototype */ }
      }
    }
    seen.set(value, wrapper);
    // F-3 (round3): preserve the callable shape — name/length are skipped by
    // the own-keys copy below, so restore them explicitly (both are
    // configurable on functions/classes) instead of reporting the wrapper's.
    for (const k of ["name", "length"] as const) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (d !== undefined && "value" in d) { try { Object.defineProperty(wrapper, k, { value: d.value }); } catch { /* keep wrapper shape */ } }
    }
    try { Object.setPrototypeOf(wrapper, Object.getPrototypeOf(value)); } catch { /* keep subclass static chain */ } // F-3: preserve static prototype chain for class wrappers too
    for (const k of Reflect.ownKeys(value)) {
      // F-6: copy symbol-keyed state too (only intrinsic function slots skipped)
      if (k === "length" || k === "name" || k === "prototype" || k === "arguments" || k === "caller") continue;
      const desc = Object.getOwnPropertyDescriptor(value, k);
      try {
        if (desc !== undefined && !("value" in desc)) { Object.defineProperty(wrapper, k, { get: desc.get ? cloneSnapshotWithFallback(desc.get, seen) : undefined, set: desc.set ? cloneSnapshotWithFallback(desc.set, seen) : undefined, enumerable: desc.enumerable, configurable: true }); continue; } // F-3: preserve accessor statics as accessors, never materialize getters
        Object.defineProperty(wrapper, k, { value: cloneSnapshotWithFallback(desc?.value, seen), writable: desc?.writable ?? true, enumerable: desc?.enumerable ?? true, configurable: true });
      } catch { /* wrapper keeps its own shape for non-configurable fields */ }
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
    // F-40: preserve extra own keys (non-index/symbol/non-enumerable) instead of dropping them.
    for (const k of Reflect.ownKeys(value)) {
      if (k === "length" || (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k))) continue;
      try {
        const desc = Object.getOwnPropertyDescriptor(value, k);
        const raw = desc !== undefined && "value" in desc ? desc.value : (value as unknown as Record<PropertyKey, unknown>)[k];
        Object.defineProperty(out, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
      } catch { /* keep array shape for this key */ }
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    if (value instanceof Date || value instanceof RegExp || value instanceof Map || value instanceof Set || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      const copyOwn = (target: object): object => {
        for (const k of Reflect.ownKeys(value)) {
          // F-6: symbol-keyed state is copied, not silently dropped
          const desc = Object.getOwnPropertyDescriptor(value, k);
          const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<string, unknown>)[k as string];
          try { Object.defineProperty(target, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true }); } catch { /* keep target shape */ }
        }
        return target;
      };
      // Insert a cloned intermediate prototype (parented on the original
      // for instanceof) carrying cloned shadows of every proto-chain level,
      // so later mutation of a builtin SUBCLASS prototype (existing props)
      // cannot leak into the pristine clone through the shared prototype.
      const withClonedProto = (out: object): object => {
        try {
          const clonedProto: Record<string, unknown> = {};
          for (let p: object | null = proto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
            for (const k of Reflect.ownKeys(p)) {
              if (k === "constructor" || Object.getOwnPropertyDescriptor(clonedProto, k) !== undefined) continue;
              const d = Object.getOwnPropertyDescriptor(p, k); if (d === undefined) continue;
              try {
                if (!("value" in d)) Object.defineProperty(clonedProto, k, { get: d.get ? cloneSnapshotWithFallback(d.get, seen) : undefined, set: d.set ? cloneSnapshotWithFallback(d.set, seen) : undefined, enumerable: d.enumerable, configurable: true });
                else Object.defineProperty(clonedProto, k, { value: cloneSnapshotWithFallback(d.value, seen), writable: true, enumerable: d.enumerable, configurable: true });
              } catch { /* keep cloned-proto shape for this key */ }
            }
          }
          Object.setPrototypeOf(clonedProto, proto); // F-4: parent on the real builtin prototype so instanceof Date/Map/Set/... holds; clone-time chain props are shadowed above
          Object.setPrototypeOf(out, clonedProto);
        } catch { try { Object.setPrototypeOf(out, proto); } catch { /* keep base proto */ } }
        return out;
      };
      try {
        if (value instanceof Date) { const out = new Date(value.getTime()); seen.set(value, out); return copyOwn(withClonedProto(out)); }
        if (value instanceof RegExp) { const out = new RegExp(value.source, value.flags); out.lastIndex = value.lastIndex; seen.set(value, out); return copyOwn(withClonedProto(out)); }
        if (value instanceof Map) {
          const out = new Map<unknown, unknown>(); seen.set(value, out);
          for (const [k, v] of value) out.set(cloneSnapshotWithFallback(k, seen), cloneSnapshotWithFallback(v, seen));
          return copyOwn(withClonedProto(out));
        }
        if (value instanceof Set) {
          const out = new Set<unknown>(); seen.set(value, out);
          for (const v of value) out.add(cloneSnapshotWithFallback(v, seen));
          return copyOwn(withClonedProto(out));
        }
        if (value instanceof ArrayBuffer) { const out = value.slice(0); seen.set(value, out); return copyOwn(withClonedProto(out)); }
        if (ArrayBuffer.isView(value)) {
          const buf = cloneSnapshotWithFallback(value.buffer, seen) as ArrayBuffer;
          const out = value instanceof DataView
            ? new DataView(buf, value.byteOffset, value.byteLength)
            : new (value.constructor as new (b: ArrayBuffer, o: number, l: number) => object)(buf, value.byteOffset, (value as unknown as { length: number }).length);
          seen.set(value, out);
          return copyOwn(withClonedProto(out));
        }
      } catch { /* failed builtin clone falls through to the usable original below */ }
      const detachedBuiltin: Record<string, unknown> = Object.create(proto) as Record<string, unknown>;
      seen.set(value, detachedBuiltin);
      for (const k of Reflect.ownKeys(value)) { const d = Object.getOwnPropertyDescriptor(value, k); try { if (d !== undefined && !("value" in d)) Object.defineProperty(detachedBuiltin, k, { get: d.get ? cloneSnapshotWithFallback(d.get, seen) : undefined, set: d.set ? cloneSnapshotWithFallback(d.set, seen) : undefined, enumerable: d.enumerable, configurable: true }); else Object.defineProperty(detachedBuiltin, k, { value: cloneSnapshotWithFallback(d?.value, seen), writable: true, enumerable: d?.enumerable ?? true, configurable: true }); } catch { /* keep shape */ } }
      return detachedBuiltin;
    }
    // F-40: Object.create(proto) copies lose internal slots, so native/
    // internal-slot builtins would throw on incompatible receivers — keep
    // such nodes by reference below. #private USER-class instances take
    // the facade-detach path (F-17, hasPrivateBrand/callOnOriginal below).
    // F-17: #private state (fields/methods/accessors and `#x in obj` brand
    // checks) lives in internal slots an Object.create copy cannot carry —
    // a detached copy without them throws TypeError on any private access.
    // Detect it from constructor/prototype/own function sources (conservative:
    // a `#` inside a string/comment also counts, which is safe).
    const srcHasPrivate = (f: unknown): boolean => typeof f === "function" && /#\s*[A-Za-z_$]/.test(Function.prototype.toString.call(f));
    const hasPrivateBrand = ((): boolean => {
      try {
        const ctor = (proto as { constructor?: unknown } | null)?.constructor;
        if (srcHasPrivate(ctor)) return true;
        for (let p: object | null = proto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
          for (const k of Reflect.ownKeys(p)) {
            const d = Object.getOwnPropertyDescriptor(p, k);
            if (d === undefined) continue;
            if ("value" in d && srcHasPrivate(d.value)) return true;
            if (d.get !== undefined && srcHasPrivate(d.get)) return true;
            if (d.set !== undefined && srcHasPrivate(d.set)) return true;
          }
        }
        for (const k of Reflect.ownKeys(value)) {
          const d = Object.getOwnPropertyDescriptor(value, k);
          if (d === undefined) continue;
          if ("value" in d && srcHasPrivate(d.value)) return true;
          // F-22: own accessors referencing this.#x also brand the instance —
          // scanning only own data descriptors missed regular own get/set.
          if (d.get !== undefined && srcHasPrivate(d.get)) return true;
          if (d.set !== undefined && srcHasPrivate(d.set)) return true;
        }
        return false;
      } catch { return false; }
    })();
    // F-17: run a #private-bearing instance's methods/accessors on the
    // ORIGINAL instance (the only object carrying the private brand), with
    // the facade copy's own public fields synced onto it beforehand and
    // copied back afterwards (original public fields restored) — so
    // #private methods keep working on restored copies while public-field
    // mutation of a handed-out copy cannot poison the pristine point.
    // F-39: facade detection is identity against the actual detached object
    // created for this value (assigned below), never a prototype-chain
    // heuristic — a subclass instance or Object.create(customProto)
    // borrower has chain entries absent from value's chain yet must run
    // on the receiver itself, honoring its overrides/private state.
    let facadeObject: object | null = null;
    const isFacadeReceiver = (recv: unknown): boolean => facadeObject !== null && recv === facadeObject;
    const callOnOriginal = (recv: unknown, call: () => unknown): unknown => {
      if (recv === null || (typeof recv !== "object" && typeof recv !== "function") || recv === value) return call();
      const recvObj = recv as Record<PropertyKey, unknown>;
      // F-29: pristine descriptors come from the bottom active session when
      // one is pending, never from the in-progress mutated original — a
      // nested deferred finish() must restore true pristine, not stale sync.
      const activeStack = activeFacadeSessions.get(value);
      const origOwn: Map<PropertyKey, PropertyDescriptor | undefined> = activeStack !== undefined && activeStack.length > 0 ? activeStack[0]!.pristine : new Map<PropertyKey, PropertyDescriptor | undefined>(Reflect.ownKeys(value).map((k) => [k, Object.getOwnPropertyDescriptor(value, k)] as const));
      const initialRecvKeys = new Set<PropertyKey>(Reflect.ownKeys(recvObj));
      // F-21: a fluent method/accessor returning (or a copy-back field
      // storing) `this` must hand the caller the facade, never the pristine
      // original — otherwise the caller can mutate the original directly.
      // F-30: remap `value` wherever it appears in the result — direct
      // return, direct field, nested in containers ({self:this}, [this]),
      // Map/Set entries — so the caller never receives the pristine original.
      // F-40: remap `value` everywhere it can surface — writable data (in
      // place), non-writable/configurable data (redefined), frozen data
      // (shallow copy, frozen restored), accessors and #private-backed
      // members (proxy surrogate: getters/methods run on the target so
      // private brands hold, and every returned value is remapped), and
      // closures (wrapped so a captured original maps to the facade).
      const mappedCache = new Map<object, unknown>();
      const containsValue = (root: unknown, seenC = new Set<object>()): boolean => {
        if (root === value) return true;
        if (root === null || (typeof root !== "object" && typeof root !== "function")) return false;
        const o = root as object;
        if (seenC.has(o)) return false;
        seenC.add(o);
        try {
          if (root instanceof Map) { for (const [k, v] of root) if (containsValue(k, seenC) || containsValue(v, seenC)) return true; }
          else if (root instanceof Set) { for (const v of root) if (containsValue(v, seenC)) return true; }
          if (typeof root === "function") return false;
          for (const k of Reflect.ownKeys(o)) { const d = Object.getOwnPropertyDescriptor(o, k); if (d !== undefined && "value" in d && containsValue(d.value, seenC)) return true; }
        } catch { return false; }
        return false;
      };
      const hasPrivateBrandFor = (root: object): boolean => {
        try {
          const ctor = (Object.getPrototypeOf(root) as { constructor?: unknown } | null)?.constructor;
          if (srcHasPrivate(ctor)) return true;
          for (let p: object | null = Object.getPrototypeOf(root); p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
            for (const k of Reflect.ownKeys(p)) { const d = Object.getOwnPropertyDescriptor(p, k); if (d === undefined) continue; if ("value" in d && srcHasPrivate(d.value)) return true; if (d.get !== undefined && srcHasPrivate(d.get)) return true; if (d.set !== undefined && srcHasPrivate(d.set)) return true; }
          }
          for (const k of Reflect.ownKeys(root)) { const d = Object.getOwnPropertyDescriptor(root, k); if (d === undefined) continue; if ("value" in d && srcHasPrivate(d.value)) return true; if (d.get !== undefined && srcHasPrivate(d.get)) return true; if (d.set !== undefined && srcHasPrivate(d.set)) return true; }
        } catch { return false; }
        return false;
      };
      type IterResult2 = { done?: boolean; value?: unknown };
      const mapResult = (r: unknown): unknown => {
        if (r === value) return recvObj;
        if (r === null || (typeof r !== "object" && typeof r !== "function")) return r;
        const ro = r as object;
        const hit = mappedCache.get(ro);
        if (hit !== undefined) return hit;
        if (typeof r === "function") {
          const fn = r as (this: unknown, ...args: unknown[]) => unknown;
          // F-50: a nested closure must run inside this facade session — syncIn before it reads/writes the captured original, syncOut+restore after (deferred until a returned promise settles; iterator results go through mapResult's nested iterator wrapper).
          const wrapped = function (this: unknown, ...args: unknown[]) {
            const wasSynced = isSynced;
            if (!wasSynced) syncIn();
            const endSeg = (): void => { if (!wasSynced) { syncOut(); restorePristine(); resumeBelowSession(); } };
            let out: unknown;
            try { out = Reflect.apply(fn, this === value ? recvObj : this, args); } catch (e) { endSeg(); throw e; }
            try {
              if (out !== null && (typeof out === "object" || typeof out === "function") && typeof (out as { then?: unknown }).then === "function" && !(typeof (out as IterLike).next === "function" && typeof (out as IterLike).throw === "function")) {
                return Promise.resolve(out as PromiseLike<unknown>).then((v) => { endSeg(); return mapResult(v); }, (e: unknown) => { endSeg(); throw e; });
              }
            } catch { /* fall through to the sync path */ }
            endSeg();
            return mapResult(out);
          } as unknown as (...a: unknown[]) => unknown;
          mappedCache.set(ro, wrapped);
          try { for (const k of Reflect.ownKeys(ro)) { if (k === "length" || k === "name" || k === "prototype") continue; const d = Object.getOwnPropertyDescriptor(ro, k); if (d !== undefined && "value" in d) { try { Object.defineProperty(wrapped, k, { value: mapResult(d.value), writable: true, enumerable: d.enumerable, configurable: true }); } catch { /* keep fn shape */ } } } } catch { /* keep fn shape */ }
          return wrapped;
        }
        // Nested iterators/thenables (e.g. from a closure): map every
        // yielded/resolved value so the original never surfaces.
        try {
          const cand = r as { next?: unknown; throw?: unknown; then?: unknown };
          if (typeof cand.next === "function" && typeof cand.throw === "function") {
            const syncSelf = typeof (ro as Record<symbol, unknown>)[Symbol.iterator] === "function" && ((ro as Record<symbol, unknown>)[Symbol.iterator] as (this: unknown) => unknown).call(ro) === ro;
            const asyncSelf = typeof (ro as Record<symbol, unknown>)[Symbol.asyncIterator] === "function" && ((ro as Record<symbol, unknown>)[Symbol.asyncIterator] as (this: unknown) => unknown).call(ro) === ro;
            if (syncSelf || asyncSelf) {
              const src = r as { next: (v?: unknown) => IterResult2 | Promise<IterResult2>; throw: (e: unknown) => IterResult2 | Promise<IterResult2>; return?: (v?: unknown) => IterResult2 | Promise<IterResult2> };
              // F-50: nested iterators run each segment inside this facade session (syncIn before the step, syncOut+restorePristine after it, incl. async steps deferred to settle) with a wrapper-local done flag — the top-level session may already be finished.
              let nestedDone = false;
              const runStep = (fnStep: () => IterResult2 | Promise<IterResult2>): IterResult2 | Promise<IterResult2> => {
                if (nestedDone) { const o = fnStep(); return o instanceof Promise ? o.then((res) => ({ done: res.done === true, value: mapResult(res.value) })) : { done: (o as IterResult2).done === true, value: mapResult((o as IterResult2).value) }; }
                const wasSynced = isSynced;
                if (!wasSynced) syncIn();
                const endNested = (): void => { if (!wasSynced) { syncOut(); restorePristine(); resumeBelowSession(); } };
                let out: IterResult2 | Promise<IterResult2>;
                try { out = fnStep(); } catch (e) { nestedDone = true; endNested(); throw e; }
                if (out instanceof Promise) return out.then((res) => { if (res.done === true) nestedDone = true; endNested(); return { done: res.done === true, value: mapResult(res.value) }; }, (e: unknown) => { nestedDone = true; endNested(); throw e; });
                const res = out as IterResult2;
                if (res.done === true) nestedDone = true;
                endNested();
                return { done: res.done === true, value: mapResult(res.value) };
              };
              const w: Record<PropertyKey, unknown> = {
                next: (v?: unknown) => runStep(() => src.next(v)),
                throw: (e: unknown) => runStep(() => src.throw(e)),
                return: (v?: unknown) => runStep(() => (typeof src.return === "function" ? src.return(v) : { done: true, value: v })),
              };
              if (syncSelf) w[Symbol.iterator] = () => w;
              if (asyncSelf) w[Symbol.asyncIterator] = () => w;
              mappedCache.set(ro, w);
              return w;
            }
          }
          if (typeof cand.then === "function") { const wp = Promise.resolve(r as PromiseLike<unknown>).then((v) => { const wasSynced = isSynced; if (!wasSynced) syncIn(); const mv = mapResult(v); if (!wasSynced) { syncOut(); restorePristine(); resumeBelowSession(); } return mv; }, (e: unknown) => { throw e; }); mappedCache.set(ro, wp); return wp; } // F-50: nested thenables settle inside the facade session
        } catch { /* fall through to structural remap */ }
        try {
          if (Array.isArray(r)) {
            if (!Object.isFrozen(r)) {
              mappedCache.set(ro, r);
              for (let i = 0; i < r.length; i += 1) { try { (r as unknown[])[i] = mapResult(r[i]); } catch { /* keep element */ } }
              for (const k of Reflect.ownKeys(r)) { if (k === "length" || (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k))) continue; const d = Object.getOwnPropertyDescriptor(r, k); if (d !== undefined && "value" in d && (d.writable || d.configurable)) { try { Object.defineProperty(r, k, { ...d, value: mapResult(d.value) }); } catch { /* keep field */ } } }
              return r;
            }
            const copyArr: unknown[] = [];
            mappedCache.set(ro, copyArr);
            for (let i = 0; i < r.length; i += 1) copyArr.push(mapResult(r[i]));
            for (const k of Reflect.ownKeys(r)) { if (k === "length" || (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k))) continue; const d = Object.getOwnPropertyDescriptor(r, k); if (d !== undefined && "value" in d) { try { Object.defineProperty(copyArr, k, { value: mapResult(d.value), writable: true, enumerable: d.enumerable, configurable: true }); } catch { /* keep field */ } } }
            Object.freeze(copyArr);
            return copyArr;
          }
          if (r instanceof Map) { mappedCache.set(ro, r); for (const [k, v] of [...r.entries()]) { const nk = mapResult(k); const nv = mapResult(v); if (nk !== k || nv !== v) { r.delete(k); r.set(nk, nv); } } }
          else if (r instanceof Set) { mappedCache.set(ro, r); for (const v of [...r.values()]) { const nv = mapResult(v); if (nv !== v) { r.delete(v); r.add(nv); } } }
          else {
            const protoR = Object.getPrototypeOf(ro);
            let hasOwnAccessor = false; let hasProtoAccessor = false; let frozenDataContains = false;
            for (const k of Reflect.ownKeys(ro)) { const d = Object.getOwnPropertyDescriptor(ro, k); if (d === undefined) continue; if (!("value" in d)) hasOwnAccessor = true; else if (!d.writable && !d.configurable && containsValue(d.value)) frozenDataContains = true; }
            for (let p: object | null = protoR; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) { for (const k of Reflect.ownKeys(p)) { const d = Object.getOwnPropertyDescriptor(p, k); if (d !== undefined && !("value" in d)) { hasProtoAccessor = true; break; } } if (hasProtoAccessor) break; }
            const privateBrand = hasPrivateBrandFor(ro);
            const builtinInternal = ro instanceof Date || ro instanceof RegExp || ro instanceof ArrayBuffer || ArrayBuffer.isView(ro) || (typeof URL !== "undefined" && ro instanceof URL) || (typeof URLSearchParams !== "undefined" && ro instanceof URLSearchParams);
            if (frozenDataContains) {
              // F-49: frozen data cannot be redefined and a proxy get trap may
              // not substitute it (proxy invariant) — return a mapped copy
              // with the same frozen state for private-brand and builtin
              // objects too (real builtin clones keep their internal slots).
              let copy: Record<PropertyKey, unknown>;
              try {
                if (ro instanceof Date) copy = new Date(ro.getTime()) as Record<PropertyKey, unknown>;
                else if (ro instanceof RegExp) { const re = new RegExp(ro.source, ro.flags); try { re.lastIndex = ro.lastIndex; } catch { /* keep 0 */ } copy = re as unknown as Record<PropertyKey, unknown>; }
                else if (ro instanceof ArrayBuffer) copy = ro.slice(0) as unknown as Record<PropertyKey, unknown>;
                else if (ArrayBuffer.isView(ro)) copy = (ro instanceof DataView ? new DataView(ro.buffer.slice(ro.byteOffset, ro.byteOffset + ro.byteLength)) : (ro as unknown as { slice: () => object }).slice.call(ro)) as unknown as Record<PropertyKey, unknown>;
                else if (typeof URL !== "undefined" && ro instanceof URL) copy = new URL(ro.href) as unknown as Record<PropertyKey, unknown>;
                else if (typeof URLSearchParams !== "undefined" && ro instanceof URLSearchParams) copy = new URLSearchParams(ro.toString()) as unknown as Record<PropertyKey, unknown>;
                else copy = Object.create(protoR) as Record<PropertyKey, unknown>;
              } catch { copy = Object.create(protoR) as Record<PropertyKey, unknown>; }
              void builtinInternal;
              mappedCache.set(ro, copy);
              for (const k of Reflect.ownKeys(ro)) { const d = Object.getOwnPropertyDescriptor(ro, k); if (d === undefined) continue; try { if ("value" in d) Object.defineProperty(copy, k, { value: mapResult(d.value), writable: d.writable, enumerable: d.enumerable, configurable: d.configurable }); else Object.defineProperty(copy, k, { enumerable: d.enumerable, configurable: d.configurable, get: d.get ? function (this: unknown) { return mapResult((d.get as (this: unknown) => unknown).call(this === ro ? copy : this)); } : undefined, set: d.set ? function (this: unknown, v: unknown) { (d.set as (this: unknown, v: unknown) => void).call(this === ro ? copy : this, v === value ? recvObj : v); } : undefined }); } catch { /* keep copy field */ } }
              if (Object.isFrozen(ro)) Object.freeze(copy); else if (Object.isSealed(ro)) Object.seal(copy); else if (!Object.isExtensible(ro)) Object.preventExtensions(copy);
              return copy;
            }
            if (privateBrand || hasOwnAccessor || hasProtoAccessor) {
              const boundFns = new Map<PropertyKey, unknown>();
              const proxy: object = new Proxy(ro, {
                get(t, k) {
                  const v = Reflect.get(t, k, t);
                  if (typeof v === "function") {
                    const bf = boundFns.get(k);
                    if (bf !== undefined) return bf;
                    const origFn = v as (this: unknown, ...args: unknown[]) => unknown;
                    const bound = function (this: unknown, ...args: unknown[]) { return mapResult(Reflect.apply(origFn, t, args.map((a) => a === value ? recvObj : a))); } as unknown as (...a: unknown[]) => unknown;
                    boundFns.set(k, bound);
                    return bound;
                  }
                  return mapResult(v);
                },
                set(t, k, v) { return Reflect.set(t, k, v === value ? recvObj : v, t); },
                defineProperty(t, k, d) { const nd: PropertyDescriptor = { ...d }; if ("value" in nd) nd.value = mapResult(nd.value); return Reflect.defineProperty(t, k, nd); },
                getOwnPropertyDescriptor(t, k) {
                  const d = Reflect.getOwnPropertyDescriptor(t, k);
                  if (d === undefined) return undefined;
                  if ("value" in d) return { ...d, value: mapResult(d.value) };
                  const og = d.get; const os = d.set;
                  return { ...d, get: og !== undefined ? function (this: unknown) { return mapResult(og.call(this === proxy ? t : this)); } : undefined, set: os !== undefined ? function (this: unknown, v: unknown) { os.call(this === proxy ? t : this, v === value ? recvObj : v); } : undefined };
                },
              });
              mappedCache.set(ro, proxy);
              return proxy;
            }
            mappedCache.set(ro, r);
            for (const k of Reflect.ownKeys(ro)) { const d = Object.getOwnPropertyDescriptor(ro, k); if (d !== undefined && "value" in d && (d.writable || d.configurable)) { try { Object.defineProperty(r, k, { ...d, value: mapResult(d.value) }); } catch { /* keep field */ } } }
            return r;
          }
        } catch { /* keep result shape */ }
        return r;
      };
      let finished = false;
      let isSynced = false; // F-41: original is pristine between generator segments
      let syncedRecvKeys = new Set<PropertyKey>(Reflect.ownKeys(recvObj)); // F-48: keys present at latest syncIn (refreshed per segment), not only at entry
      const syncIn = (): void => {
        const curKeys = new Set<PropertyKey>(Reflect.ownKeys(recvObj));
        syncedRecvKeys = new Set<PropertyKey>(curKeys); // F-48: a field added to the facade between segments is tracked from this syncIn on
        for (const k of curKeys) { const d = Object.getOwnPropertyDescriptor(recvObj, k); if (d !== undefined && "value" in d) { try { Object.defineProperty(value, k, { value: d.value, writable: true, enumerable: origOwn.get(k)?.enumerable ?? true, configurable: true }); } catch { /* keep original field */ } } }
        // F-23: a field deleted from the facade must be absent on the
        // original for the call, or the method reads the pristine value.
        for (const k of origOwn.keys()) if (!curKeys.has(k)) { try { delete (value as Record<PropertyKey, unknown>)[k]; } catch { /* keep original field */ } }
        isSynced = true;
      };
      const syncOut = (): void => {
        if (!isSynced) return; // F-41: between segments original is pristine; copying it back would clobber facade edits
        const afterKeys = new Set<PropertyKey>();
        for (const k of Reflect.ownKeys(value)) {
          const d = Object.getOwnPropertyDescriptor(value, k);
          if (d === undefined) continue;
          afterKeys.add(k);
          if ("value" in d) { try { Object.defineProperty(recvObj, k, { value: mapResult(d.value), writable: true, enumerable: d.enumerable, configurable: true }); } catch { /* keep facade field */ } } // F-30: deep remap, not only direct field values
        }
        // F-23: fields deleted (on the facade before the call, or by the
        // method during it) stay deleted on the facade — copy-back must
        // not resurrect them from the pristine original.
        for (const k of Reflect.ownKeys(recvObj)) if (!afterKeys.has(k) && (origOwn.has(k) || initialRecvKeys.has(k) || syncedRecvKeys.has(k))) { try { delete recvObj[k]; } catch { /* keep facade field */ } } // F-48: syncedRecvKeys covers fields added between segments and synced in at the next segment
      };
      const restorePristine = (): void => {
        for (const k of Reflect.ownKeys(value)) if (!origOwn.has(k)) { try { delete (value as Record<PropertyKey, unknown>)[k]; } catch { /* keep added field */ } }
        for (const [k, d] of origOwn) { try { if (d !== undefined) Object.defineProperty(value, k, d); } catch { /* keep synced field */ } }
        isSynced = false;
      };
      let sessionRef: FacadeSession | undefined;
      // F-29: between generator steps (and after a yielded segment) copy
      // back, restore pristine, and resume any suspended outer session —
      // an abandoned generator then leaves the pristine instance clean.
      const resumeBelowSession = (): void => { const st = activeFacadeSessions.get(value); const idx = sessionRef !== undefined && st !== undefined ? st.indexOf(sessionRef) : -1; const below = idx > 0 ? st![idx - 1] : undefined; if (below !== undefined && !below.isFinished()) below.syncIn(); }; // F-50: resume the session below after a nested segment ends
      const afterSegment = (): void => {
        if (finished) return;
        syncOut(); restorePristine();
        const st = activeFacadeSessions.get(value);
        const idx = sessionRef !== undefined && st !== undefined ? st.indexOf(sessionRef) : -1;
        const below = idx > 0 ? st![idx - 1] : undefined;
        if (below !== undefined && !below.isFinished()) below.syncIn();
      };
      const finish = (): void => {
        if (finished) return;
        finished = true;
        syncOut(); restorePristine();
        const st = activeFacadeSessions.get(value);
        if (st !== undefined && sessionRef !== undefined) {
          const i = st.indexOf(sessionRef);
          if (i >= 0) st.splice(i, 1);
          if (st.length === 0) activeFacadeSessions.delete(value);
          else st[st.length - 1]!.syncIn();
        }
      };
      sessionRef = { pristine: origOwn, syncIn, syncOut, restorePristine, isFinished: () => finished, isSynced: () => isSynced };
      type IterResult = { done?: boolean; value?: unknown };
      interface IterLike { next: (v?: unknown) => IterResult | Promise<IterResult>; throw?: (e: unknown) => IterResult | Promise<IterResult>; return?: (v?: unknown) => IterResult | Promise<IterResult> }
      // F-20: async/generator results are still pending when call() returns
      // — deferring finish() (restore pristine + copy back) until the
      // promise settles / iterator completes keeps post-await/post-yield
      // code reading facade-synced fields, and its writes copy back.
      const wrapSyncGen = (gen: IterLike): IterLike => {
        const wrapper: IterLike & Record<PropertyKey, unknown> = {
          next: (v?: unknown) => { const was = finished; if (!was) syncIn(); let r: IterResult; try { r = gen.next(v) as IterResult; } catch (e) { finish(); throw e; } if (r.done === true) { finish(); return { done: true, value: mapResult(r.value) }; } afterSegment(); return { done: false, value: mapResult(r.value) }; },
          throw: (e: unknown) => { const was = finished; if (!was) syncIn(); let r: IterResult; try { if (typeof gen.throw !== "function") throw e; r = gen.throw(e) as IterResult; } catch (err) { finish(); throw err; } if (r.done === true) { finish(); return { done: true, value: mapResult(r.value) }; } afterSegment(); return { done: false, value: mapResult(r.value) }; },
          // F-31: preserve the iterator protocol — a finally block may yield
          // (done:false) from return(); only a done:true result finishes.
          return: (v?: unknown) => { const was = finished; if (!was) syncIn(); let r: IterResult; try { r = (typeof gen.return === "function" ? gen.return(v) : { done: true, value: v }) as IterResult; } catch (e) { finish(); throw e; } if (r.done === true) { finish(); return { done: true, value: mapResult(r.value) }; } afterSegment(); return { done: false, value: mapResult(r.value) }; },
        };
        wrapper[Symbol.iterator] = () => wrapper;
        return wrapper;
      };
      const wrapAsyncGen = (gen: IterLike): IterLike => {
        const step = async (fn: () => IterResult | Promise<IterResult>): Promise<IterResult> => {
          const was = finished;
          if (!was) syncIn();
          let r: IterResult;
          try { r = await fn(); } catch (e) { finish(); throw e; }
          if (r.done === true) { finish(); return { done: true, value: mapResult(r.value) }; }
          afterSegment();
          return { done: false, value: mapResult(r.value) }; // F-29/F-30: pristine restored between steps; yielded original remapped
        };
        const wrapper: IterLike & Record<PropertyKey, unknown> = {
          next: (v?: unknown) => step(() => gen.next(v)),
          throw: (e: unknown) => step(() => { if (typeof gen.throw !== "function") throw e; return gen.throw(e); }),
          return: (v?: unknown) => step(async () => (typeof gen.return === "function" ? (await gen.return(v)) as IterResult : { done: true, value: v })),
        };
        wrapper[Symbol.asyncIterator] = () => wrapper;
        return wrapper;
      };
      let result: unknown;
      try {
        // F-29: yield the original from any pending session first (capture
        // its writes to its facade, restore pristine), then push this one.
        const st0 = activeFacadeSessions.get(value);
        const prev = st0 !== undefined && st0.length > 0 ? st0[st0.length - 1] : undefined;
        if (prev !== undefined && prev !== sessionRef) { prev.syncOut(); prev.restorePristine(); }
        if (sessionRef !== undefined) { if (st0 !== undefined) { if (!st0.includes(sessionRef)) st0.push(sessionRef); } else activeFacadeSessions.set(value, [sessionRef]); }
        syncIn();
        result = call();
      } catch (e) { finish(); throw e; }
      if (result !== null && (typeof result === "object" || typeof result === "function")) {
        try {
          const r = result as IterLike & Record<PropertyKey, unknown>;
          if (typeof r.next === "function" && typeof r.throw === "function") {
            const syncIter = typeof r[Symbol.iterator] === "function" ? r[Symbol.iterator] : undefined;
            const asyncIter = typeof r[Symbol.asyncIterator] === "function" ? r[Symbol.asyncIterator] : undefined;
            if (syncIter !== undefined && (syncIter.call(result) as unknown) === result) { const w = wrapSyncGen(r); afterSegment(); return w; } // F-41: body not yet run — restore pristine now so an abandoned generator leaves the original clean (next() re-syncs)
            if (asyncIter !== undefined && (asyncIter.call(result) as unknown) === result) { const w = wrapAsyncGen(r); afterSegment(); return w; } // F-41: same for async generators
          }
          if (typeof (result as { then?: unknown }).then === "function") {
            return Promise.resolve(result as PromiseLike<unknown>).then((v) => { finish(); return mapResult(v); }, (e: unknown) => { finish(); throw e; });
          }
        } catch { /* detection failed — fall through to the sync finish below */ }
      }
      finish();
      return mapResult(result);
    };
    const unsafeToDetach = ((): boolean => {
      try {
        for (const c of [globalThis.Promise, globalThis.WeakMap, globalThis.WeakSet, globalThis.URL, globalThis.URLSearchParams]) {
          if (typeof c === "function" && value instanceof (c as abstract new (...a: never[]) => object)) return true;
        }
        const ctor = (proto as { constructor?: unknown } | null)?.constructor;
        if (typeof ctor === "function" && /\[native code\]/.test(Function.prototype.toString.call(ctor))) return true;
        // #private state (fields/methods/accessors and `#x in obj` brand
        // checks) lives in internal slots an Object.create copy cannot
        // carry — a detached copy would throw TypeError on any private
        // access. Any `#name` in the constructor or prototype/own
        // function sources keeps the instance by reference, like the
        // native/internal-slot types above (conservative: a `#` inside a
        // string/comment also keeps by reference, which is safe).
        // F-13/F-17: user class instances (with or without #private state)
        // detach via the cloned-prototype copy below (constructor never
        // re-run) so caller mutation of handed-out public fields cannot
        // leak into the pristine restore point. #private-bearing instances
        // additionally get facade methods/accessors that run on the
        // original via callOnOriginal — the brand itself cannot be cloned,
        // but public fields stay pristine and private methods work. Only
        // native/internal-slot types above stay by reference.
        return false;
      } catch { return true; }
    })();
    if (unsafeToDetach) {
      // Native internal-slot types that clone properly (URL/URLSearchParams)
      // are cloned so caller mutation cannot leak into the pristine point;
      // the rest (Promise/WeakMap/native) cannot be soundly detached and are
      // handed out by reference (they expose no mutable plain own fields
      // through the snapshot handlers).
      try {
        // F-2 (round3): copy own fields like the Date/RegExp/Map/Set branch —
        // custom/symbol-keyed/non-enumerable props must survive the clone.
        const copyOwnUrl = (target: object): object => {
          for (const k of Reflect.ownKeys(value)) {
            const desc = Object.getOwnPropertyDescriptor(value, k);
            const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[k];
            try { Object.defineProperty(target, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true }); } catch { /* keep target shape */ }
          }
          return target;
        };
        if (value instanceof URL) { const out = new URL(value.href); seen.set(value, out); return copyOwnUrl(out); }
        if (value instanceof URLSearchParams) { const out = new URLSearchParams(value); seen.set(value, out); return copyOwnUrl(out); }
      } catch { /* fall through to by-reference original below */ }
      // Internal-slot instances cannot be soundly detached: an
      // Object.create(proto) copy loses internal slots and throws TypeError
      // on normal method access. Keep the original by reference so restored
      // values behave like the original. (#private user instances take the
      // facade-detach path below instead.)
      // F-1/F-3/F-5/F-6: cannot faithfully detach (internal slots live on
      // the original identity) — keep by reference so instanceof,
      // constructor and native methods keep working on restored
      // snapshots. Never Reflect.construct a fresh instance: #private state
      // set from constructor arguments cannot be restored from own keys (it
      // would clone as undefined/wrong while public fields are overwritten),
      // construction re-runs arbitrary side effects per clone, and internal-
      // slot subclasses (Map/Set/Date/Error/RegExp/WeakMap/...) would lose
      // entries/time/message. By-reference aliasing of public fields is the
      // accepted tradeoff for these types.
      seen.set(value, value);
      return value;
    }
    // F-5: detached copy parented on a cloned intermediate prototype
    // (every chain level shadowed), never the live original prototype.
    const clonedProto: Record<string, unknown> = {};
    for (let p: object | null = proto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const k of Reflect.ownKeys(p)) {
        if (k === "constructor" || Object.getOwnPropertyDescriptor(clonedProto, k) !== undefined) continue;
        const d = Object.getOwnPropertyDescriptor(p, k); if (d === undefined) continue;
        try {
          if (!("value" in d)) Object.defineProperty(clonedProto, k, { get: d.get ? cloneSnapshotWithFallback(d.get, seen) : undefined, set: d.set ? cloneSnapshotWithFallback(d.set, seen) : undefined, enumerable: d.enumerable, configurable: true });
          else Object.defineProperty(clonedProto, k, { value: cloneSnapshotWithFallback(d.value, seen), writable: true, enumerable: d.enumerable, configurable: true });
        } catch { /* keep cloned-proto shape for this key */ }
      }
    }
    try { Object.setPrototypeOf(clonedProto, proto); } catch { /* keep cloned-proto shape */ } // F-1: parent on the real prototype so instanceof/constructor hold; clone-time chain props are shadowed above
    try { Object.defineProperty(clonedProto, "constructor", { value: (proto as { constructor?: unknown }).constructor, writable: true, enumerable: false, configurable: true }); } catch { /* keep */ }
    if (hasPrivateBrand) {
      // F-17: replace cloned-prototype method/accessor shadows with facade
      // versions running on the original (closest chain level wins, as above).
      const boundKeys = new Set<PropertyKey>();
      for (let p: object | null = proto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const k of Reflect.ownKeys(p)) {
          if (k === "constructor") continue;
          const alreadyBound = boundKeys.has(k); boundKeys.add(k);
          if (alreadyBound) continue;
          const d = Object.getOwnPropertyDescriptor(p, k);
          if (d === undefined) continue;
          try {
            if (!("value" in d)) {
              const origGet = d.get; const origSet = d.set;
              // F-32: only #-referencing accessors need the original; others keep the cloned shadow so dynamic this (incl. .call(other)) works.
              if (origGet !== undefined && !srcHasPrivate(origGet) && (origSet === undefined || !srcHasPrivate(origSet))) { /* keep cloned shadow */ }
              else Object.defineProperty(clonedProto, k, { enumerable: d.enumerable, configurable: true, get: origGet !== undefined ? function (this: unknown) { if (!isFacadeReceiver(this)) return origGet.call(this); return callOnOriginal(this, () => origGet.call(value)); } as unknown as () => unknown : undefined, set: origSet !== undefined ? function (this: unknown, v: unknown) { if (!isFacadeReceiver(this)) { origSet.call(this, v); return; } callOnOriginal(this, () => origSet.call(value, v)); } as unknown as (v: unknown) => void : undefined });
            } else if (typeof d.value === "function") {
              const origFn = d.value as (this: unknown, ...args: unknown[]) => unknown;
              // F-32: only #-referencing methods are wrapped to the original; others keep the cloned shadow (dynamic this preserved).
              if (srcHasPrivate(origFn)) Object.defineProperty(clonedProto, k, { value: function (this: unknown, ...args: unknown[]) { if (!isFacadeReceiver(this)) return origFn.apply(this, args); return callOnOriginal(this, () => origFn.apply(value, args)); } as unknown as (...a: unknown[]) => unknown, writable: true, enumerable: d.enumerable, configurable: true });
            }
          } catch { /* keep cloned shadow for this key */ }
        }
      }
    }
    const detached: Record<string, unknown> = Object.create(clonedProto) as Record<string, unknown>;
    facadeObject = detached; // F-39: identity for isFacadeReceiver
    seen.set(value, detached);
    for (const k of Reflect.ownKeys(value)) {
      // F-6: symbol-keyed state is copied, not silently dropped
      const desc = Object.getOwnPropertyDescriptor(value, k);
      try {
        if (desc !== undefined && !("value" in desc)) {
          // F-22: own accessors of a #private instance must run on the
          // original like prototype accessors/data fns — a cloned-unwrapped
          // regular getter referencing this.#x throws on the brand-less facade.
          if (hasPrivateBrand && ((desc.get !== undefined && srcHasPrivate(desc.get)) || (desc.set !== undefined && srcHasPrivate(desc.set)))) {
            const origGet = desc.get; const origSet = desc.set;
            Object.defineProperty(detached, k, { enumerable: desc.enumerable, configurable: true, get: origGet !== undefined ? function (this: unknown) { if (!isFacadeReceiver(this)) return origGet.call(this); return callOnOriginal(this, () => origGet.call(value)); } as unknown as () => unknown : undefined, set: origSet !== undefined ? function (this: unknown, v: unknown) { if (!isFacadeReceiver(this)) { origSet.call(this, v); return; } callOnOriginal(this, () => origSet.call(value, v)); } as unknown as (v: unknown) => void : undefined });
          } else { Object.defineProperty(detached, k, { get: desc.get ? cloneSnapshotWithFallback(desc.get, seen) : undefined, set: desc.set ? cloneSnapshotWithFallback(desc.set, seen) : undefined, enumerable: desc.enumerable, configurable: true }); }
          continue;
        }
        const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[k];
        const clonedRaw = cloneSnapshotWithFallback(raw, seen);
        // F-17: own function props of a #private instance also run on the original (regular fns referencing this.#x); arrows ignore receiver either way.
        const finalRaw = hasPrivateBrand && typeof raw === "function" && srcHasPrivate(raw) ? function (this: unknown, ...args: unknown[]) { if (!isFacadeReceiver(this)) return (raw as (this: unknown, ...a: unknown[]) => unknown).apply(this, args); return callOnOriginal(this, () => (raw as (this: unknown, ...a: unknown[]) => unknown).apply(value, args)); } as unknown as (...a: unknown[]) => unknown : clonedRaw; // F-32: wrap only #-referencing own fns; borrowed/dynamic-this calls run on the actual receiver
        Object.defineProperty(detached, k, { value: finalRaw, writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
      } catch { /* keep prototype behavior for non-configurable fields */ }
    }
    return detached;
  }
  const out: Record<string, unknown> = Object.create(proto) as Record<string, unknown>; // F-4: preserve a null prototype — a plain {} would restore inherited members the original never had
  seen.set(value, out);
  for (const k of Reflect.ownKeys(value)) {
    // F-13: per-key try/catch like the detached branch — a throwing getter
    // or non-configurable key must not abort the whole pristine clone.
    // F-3: preserve accessor semantics instead of materializing a getter's
    // one-time value into a data prop (TOCTOU class the mcp-config scrub
    // guards against) — clone get/set like the detached branch.
    try {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (desc !== undefined && !("value" in desc)) { Object.defineProperty(out, k, { get: desc.get ? cloneSnapshotWithFallback(desc.get, seen) : undefined, set: desc.set ? cloneSnapshotWithFallback(desc.set, seen) : undefined, enumerable: desc.enumerable, configurable: true }); continue; }
      const raw = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[k];
      Object.defineProperty(out, k, { value: cloneSnapshotWithFallback(raw, seen), writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
    } catch { /* keep pristine clone; drop only this key */ }
  }
  return out;
}
function stableSnapshotClone<T>(value: T): T {
  // F-1: structuredClone succeeds on class instances but degrades them to
  // plain objects (loses prototype/#private) — route any non-plain node
  // (except builtins structuredClone faithfully handles) to the fallback.
  const needsFallback = (v: unknown, seen = new Set<object>()): boolean => {
    if (typeof v === "function") return true;
    if (v === null || typeof v !== "object" || seen.has(v)) return false;
    seen.add(v);
    try {
      const ownVals: unknown[] = [];
      const isBuiltinNode = v instanceof Date || v instanceof RegExp || v instanceof Map || v instanceof Set || v instanceof ArrayBuffer || ArrayBuffer.isView(v) || v instanceof URL || v instanceof URLSearchParams;
      const isView = ArrayBuffer.isView(v);
      for (const k of Reflect.ownKeys(v)) {
        if (typeof k === "symbol") return true; // F-2: structuredClone drops symbol-keyed own props — route to the fallback clone that preserves them
        const d = Object.getOwnPropertyDescriptor(v, k);
        if (d !== undefined && !("value" in d)) return true;
        if (d !== undefined && !d.enumerable && k !== "length" && !isView) return true; // F-2: structuredClone drops non-enumerable own props (array length/typed-array internals stay faithful)
        if (Array.isArray(v) && k !== "length" && !/^(0|[1-9]\d*)$/.test(k)) return true; // F-2: extra own props on arrays are dropped by structuredClone
        // Enumerable expandos on builtins (Map.mode, Date/URL/typed-array props) are dropped by structuredClone — route to fallback which copies own keys.
        if (isBuiltinNode) {
          const intrinsic = (v instanceof RegExp && k === "lastIndex") || (isView && k === "length") || (isView && typeof k === "string" && /^(0|[1-9]\d*)$/.test(k) && Number(k) < (v as { length?: number }).length!);
          if (!intrinsic) return true;
        }
        if (d !== undefined) ownVals.push(d.value);
      }
      if (v instanceof Map) { for (const [mk, mv] of v) ownVals.push(mk, mv); }
      if (v instanceof Set) { for (const sv of v) ownVals.push(sv); }
      if (ArrayBuffer.isView(v)) ownVals.push(v.buffer);
      const p = Object.getPrototypeOf(v);
      const isBuiltin = v instanceof Date || v instanceof RegExp || v instanceof Map || v instanceof Set || v instanceof ArrayBuffer || ArrayBuffer.isView(v) || v instanceof URL || v instanceof URLSearchParams;
      if (!Array.isArray(v) && p !== Object.prototype && !isBuiltin) return true; // F-4: null-prototype nodes route to the fallback (structuredClone degrades them to plain {})
      return ownVals.some((o) => needsFallback(o, seen));
    } finally { seen.delete(v); }
  };
  try {
    if (!needsFallback(value)) return structuredClone(value);
  } catch { /* fall through */ }
  return cloneSnapshotWithFallback(value) as T;
}

// F-20: mutation fingerprint covering non-plain fields mcpConfigKey drops
// (functions/classes, handler own fields, prototypes). Returns a hash so
// no literal values are retained; null when unkeyable (caller falls back
// to the JSON key).
const fpRefIds = new WeakMap<object, number>();
let fpRefSeq = 0;
const fpRefId = (o: object): number => {
  let id = fpRefIds.get(o);
  if (id === undefined) { id = ++fpRefSeq; fpRefIds.set(o, id); }
  return id;
};
function deepFingerprint(value: unknown): string | null {
  const seen = new Set<object>();
  // F-8: bound the walk — a huge/churning snapshot (or a Proxy whose traps
  // keep yielding fresh objects) must not burn unbounded CPU on the
  // getSnapshot hot path. Exhaustion throws into the catch below and yields
  // the "#unfingerprintable" sentinel (callers treat it as never-proven,
  // i.e. full refresh — fail-closed, never a false "unchanged").
  let fpBudget = 4096;
  const keyName = (k: string | symbol): string => (typeof k === "symbol" ? `#sym:${k.description ?? ""}` : k);
  const ownParts = (v: object): string[] =>
    Reflect.ownKeys(v).map((k) => {
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (d !== undefined && !("value" in d)) return `${keyName(k)}=#acc${d.get ? fpRefId(d.get) : 0}/${d.set ? fpRefId(d.set) : 0}`;
      let raw: unknown;
      try { raw = d !== undefined && "value" in d ? d.value : (v as Record<PropertyKey, unknown>)[k]; } catch { return `${keyName(k)}=#throw`; }
      return `${keyName(k)}=${fp(raw)}`;
    });
  const fp = (v: unknown): string => {
    if (--fpBudget < 0) throw new Error("deepFingerprint budget exceeded"); // F-8
    if (typeof v === "function") {
      if (seen.has(v)) return `#fnref${fpRefId(v)}`;
      seen.add(v);
      try {
        const proto = Object.getPrototypeOf(v);
        const parts = Reflect.ownKeys(v).filter((k) => k !== "arguments" && k !== "caller").map((k) => {
          const d = Object.getOwnPropertyDescriptor(v, k);
          if (d !== undefined && !("value" in d)) return `${keyName(k)}=#acc${d.get ? fpRefId(d.get) : 0}/${d.set ? fpRefId(d.set) : 0}`;
          let raw: unknown;
          try { raw = d !== undefined && "value" in d ? d.value : (v as Record<PropertyKey, unknown>)[k]; } catch { return `${keyName(k)}=#throw`; }
          return `${keyName(k)}=${fp(raw)}`;
        });
        return `#fn${fpRefId(v)}|proto${proto ? fpRefId(proto) : 0}{${parts.join(",")}}`;
      } finally { seen.delete(v); }
    }
    if (v === null || typeof v !== "object") return v === undefined ? "#undef" : typeof v === "bigint" ? `#bigint:${v}` : typeof v === "number" ? (Number.isNaN(v) ? "#num:NaN" : v === Infinity ? "#num:Inf" : v === -Infinity ? "#num:-Inf" : Object.is(v, -0) ? "#num:-0" : `#num:${v}`) : typeof v === "string" ? `#str:${v.length}:${v}` : `#${typeof v}:${String(v)}`;
    if (seen.has(v)) return `#ref${fpRefId(v)}`;
    seen.add(v);
    try {
      // Prototype-chain walk shared by every object kind (incl. builtin
      // Date/RegExp/Map/Set): mutating a builtin subclass prototype must
      // change the fingerprint, not just own instance fields.
      const protoChain = (proto: object | null): string => {
        if (proto === null) return "#nullproto";
        if (proto === Object.prototype) return "";
        let prefix = `#proto${fpRefId(proto)}`;
        let p: object | null = proto;
        while (p !== null && p !== Object.prototype) {
          if (seen.has(p)) { prefix += `#pref${fpRefId(p)}{${Reflect.ownKeys(p).filter((k) => k !== "constructor").map((k) => { const d = Object.getOwnPropertyDescriptor(p, k); if (d !== undefined && !("value" in d)) return `${keyName(k)}=#acc`; let raw: unknown; try { raw = d !== undefined && "value" in d ? d.value : (p as Record<PropertyKey, unknown>)[k]; } catch { return `${keyName(k)}=#throw`; } return `${keyName(k)}=${fp(raw)}`; }).join(",")}}`; break; } // F-4: cycle back-edge walks the node's own keys shallowly instead of a truncated colliding prefix
          seen.add(p);
          try { prefix += `#p${fpRefId(p)}{${Reflect.ownKeys(p).filter((k) => k !== "constructor").map((k) => { const d = Object.getOwnPropertyDescriptor(p as object, k); if (d !== undefined && !("value" in d)) return `${keyName(k)}=#acc`; let raw: unknown; try { raw = d !== undefined && "value" in d ? d.value : (p as Record<PropertyKey, unknown>)[k]; } catch { return `${keyName(k)}=#throw`; } return `${keyName(k)}=${fp(raw)}`; }).join(",")}}`; } finally { seen.delete(p); }
          p = Object.getPrototypeOf(p);
        }
        return prefix;
      };
      const chain = protoChain(Object.getPrototypeOf(v));
      if (v instanceof Date) return `${chain}#date(${v.getTime()}){${ownParts(v).join(",")}}`;
      if (v instanceof RegExp) return `${chain}#regexp(${v.source}/${v.flags}@${v.lastIndex}){${ownParts(v).join(",")}}`;
      if (v instanceof Map) return `${chain}#map{${[...v.entries()].map(([k, val]) => `${fp(k)}=${fp(val)}`).toSorted().join(",")}}[${ownParts(v).join(",")}]`;
      if (v instanceof Set) return `${chain}#set{${[...v.values()].map((item) => fp(item)).toSorted().join(",")}}[${ownParts(v).join(",")}]`;
      return `${chain}{${ownParts(v).join(",")}}`;
    } finally { seen.delete(v); }
  };
  // F-56: a throwing walk (e.g. a Proxy whose ownKeys trap starts throwing
  // after adoption) must never yield a stable/null fingerprint callers treat
  // as "unchanged" — return a unique sentinel hash so every comparison
  // mismatches and the fast path fails closed to a full refresh/restore.
  try { return createHash("sha256").update(fp(value)).digest("hex"); } catch { return "#unfingerprintable"; } // F-8: stable sentinel — callers treat a sentinel/null baseline as never-proven (fpOk=false, fpMutated=true), never as equality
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
  // F-20: baseline fingerprint of the trusted `current` (covers non-plain
  // fields mcpConfigKey drops); synced wherever `current` is adopted or
  // restored so drift of the handed-out object is detectable.
  let currentFingerprint: string | null = null; // F-8: synced by refreshPristineClone() below — computing it here too doubled the deep walk on every view creation
  const syncFingerprint = () => { currentFingerprint = deepFingerprint(current); };
  const refreshPristineClone = () => { try { pristineClone = stableSnapshotClone(current); } catch { pristineClone = undefined; } syncFingerprint(); };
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
  // F-1: an unfingerprintable snapshot (deepFingerprint sentinel) can never
  // prove the handed-out object unchanged, so the fail-closed restore used
  // to re-restore and re-notify on every read. Instead, once a snapshot is
  // adopted/restored while unfingerprintable, serve that same object stably
  // until its JSON key (mcpConfigKey) or prepare revision actually changes.
  let unfingerprintableStableKey: string | null = null;
  let unfingerprintableStableRevision: string | undefined;
  let unfingerprintableStableHasRevision = false;
  let unfingerprintableStableInit = false;
  const isUnfingerprintableFp = (fp: string | null): boolean => fp === null || fp.startsWith("#unfingerprintable");
  // F-2: an unfingerprintable snapshot may serve stably only if it still
  // deep-equals the pristine clone — JSON key/revision alone are blind to
  // handler-function/prototype mutations, which must restore pristine.
  const unfingerprintableMatchesPristine = (): boolean => {
    if (pristineClone === undefined) return false;
    const seen = new Map<object, object>();
    let budget = 200_000;
    // Pristine clones sit on cloned intermediate prototypes parented on the
    // original prototype (or sealed proxies over it), so accept when either
    // prototype chain contains the other prototype — identity alone never
    // holds for a cloned class instance / builtin subclass.
    const protoCompatible = (a: object, b: object): boolean => {
      const pa = Object.getPrototypeOf(a) as object | null;
      const pb = Object.getPrototypeOf(b) as object | null;
      if (pa === pb) return true;
      for (let p: object | null = pb; p !== null; p = Object.getPrototypeOf(p)) if (p === pa) return true;
      for (let p: object | null = pa; p !== null; p = Object.getPrototypeOf(p)) if (p === pb) return true;
      const plainish = (p: object | null): boolean => p === null || p === Object.prototype;
      return plainish(pa) && plainish(pb);
    };
    const eq = (a: unknown, b: unknown): boolean => {
      if (--budget < 0) return false;
      if (Object.is(a, b)) return true;
      // pristineClone wraps handlers in new delegating functions / class
      // subclasses, so a function pair never matches by identity — compare
      // own fields structurally instead of failing every handler snapshot.
      if (typeof a === "function" && typeof b === "function") {
        const prevFn = seen.get(a as object);
        if (prevFn !== undefined) return prevFn === b;
        seen.set(a as object, b as object);
        if (!protoCompatible(a as object, b as object)) return false;
        const skip = (k: PropertyKey): boolean => k === "prototype" || k === "arguments" || k === "caller";
        const ka = Reflect.ownKeys(a).filter((k) => !skip(k));
        const kb = Reflect.ownKeys(b).filter((k) => !skip(k));
        if (ka.length !== kb.length) return false;
        for (const k of ka) {
          const da = Object.getOwnPropertyDescriptor(a, k);
          const db = Object.getOwnPropertyDescriptor(b, k);
          if (db === undefined) return false;
          const aAcc = da !== undefined && !("value" in da);
          if (aAcc !== !("value" in db)) return false;
          if (aAcc) { if (!eq(da!.get, db.get) || !eq(da!.set, db.set)) return false; continue; }
          if (!eq((da as PropertyDescriptor).value, (db as PropertyDescriptor).value)) return false;
        }
        // Prototype object: compare only the original side's own fields —
        // wrapper prototypes are sealed proxies / subclass prototypes
        // carrying extra snapshot keys, so key-set equality never holds.
        const pa = Object.getOwnPropertyDescriptor(a, "prototype");
        const pb = Object.getOwnPropertyDescriptor(b, "prototype");
        if (pa !== undefined && "value" in pa && pa.value !== null && typeof pa.value === "object") {
          if (pb === undefined || !("value" in pb) || pb.value === null || typeof pb.value !== "object") return false;
          const protoA = pa.value as object;
          const protoB = pb.value as object;
          if (seen.get(protoA) === protoB) return true;
          seen.set(protoA, protoB);
          for (const k of Reflect.ownKeys(protoA)) {
            if (k === "constructor") continue;
            const da = Object.getOwnPropertyDescriptor(protoA, k);
            const dbv = Object.getOwnPropertyDescriptor(protoB, k);
            if (dbv === undefined) return false;
            if (da !== undefined && !("value" in da)) { if ("value" in dbv) return false; continue; }
            if (!("value" in dbv)) return false;
            if (!eq((da as PropertyDescriptor).value, (dbv as PropertyDescriptor).value)) return false;
          }
        }
        return true;
      }
      if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
      const prev = seen.get(a);
      if (prev !== undefined) return prev === b;
      seen.set(a, b);
      if (!protoCompatible(a, b)) return false;
      if (a instanceof Date || b instanceof Date) {
        if (!(a instanceof Date && b instanceof Date) || a.getTime() !== b.getTime()) return false;
      } else if (a instanceof RegExp || b instanceof RegExp) {
        if (!(a instanceof RegExp && b instanceof RegExp) || a.source !== b.source || a.flags !== b.flags) return false;
      } else if (a instanceof Map || b instanceof Map) {
        if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
        // Cloned entries are keyed by cloned objects — b.has(k) by identity
        // never hits; match entries structurally (with seen rollback).
        const unmatched = [...b.entries()];
        for (const [k, v] of a) {
          const hit = unmatched.findIndex(([bk, bv]) => {
            const backup = new Map(seen);
            const ok = eq(k, bk) && eq(v, bv);
            if (!ok) { seen.clear(); for (const [sk, sv] of backup) seen.set(sk, sv); }
            return ok;
          });
          if (hit < 0) return false;
          unmatched.splice(hit, 1);
        }
      } else if (a instanceof Set || b instanceof Set) {
        if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
        const unmatched = [...b.values()];
        for (const v of a) {
          const hit = unmatched.findIndex((bv) => {
            const backup = new Map(seen);
            const ok = eq(v, bv);
            if (!ok) { seen.clear(); for (const [sk, sv] of backup) seen.set(sk, sv); }
            return ok;
          });
          if (hit < 0) return false;
          unmatched.splice(hit, 1);
        }
      }
      const ka = Reflect.ownKeys(a);
      const kb = Reflect.ownKeys(b);
      if (ka.length !== kb.length) return false;
      for (const k of ka) {
        const da = Object.getOwnPropertyDescriptor(a, k);
        const db = Object.getOwnPropertyDescriptor(b, k);
        if (db === undefined) return false;
        const aAcc = da !== undefined && !("value" in da);
        const bAcc = !("value" in db);
        if (aAcc !== bAcc) return false;
        if (aAcc) { if (!eq(da!.get, db.get) || !eq(da!.set, db.set)) return false; continue; }
        if (!eq((da as PropertyDescriptor).value, (db as PropertyDescriptor).value)) return false;
      }
      return true;
    };
    try { return eq(current, pristineClone); } catch { return false; }
  };
  const stableUnfingerprintableRevisionOk = (rev: string | undefined): boolean =>
    unfingerprintableMatchesPristine() && (!unfingerprintableStableHasRevision || (rev !== undefined && rev === unfingerprintableStableRevision));
  const noteUnfingerprintableStability = () => {
    if (!isUnfingerprintableFp(currentFingerprint)) {
      unfingerprintableStableInit = false; unfingerprintableStableKey = null; unfingerprintableStableRevision = undefined; unfingerprintableStableHasRevision = false; return;
    }
    let k: string | null = null;
    try { k = mcpConfigKey(current); } catch { k = null; }
    if (k === null && currentKey !== "" && currentKey !== "\u0000unkeyable") k = currentKey;
    if (k === null) { unfingerprintableStableInit = false; unfingerprintableStableKey = null; return; }
    const revNow = prepareRevision ? readRevision() : undefined;
    unfingerprintableStableKey = k;
    unfingerprintableStableRevision = revNow ?? lastRevision;
    unfingerprintableStableHasRevision = revNow !== undefined || revisionInit;
    unfingerprintableStableInit = true;
  };
  noteUnfingerprintableStability(); // F-1: initial unfingerprintable snapshot serves stably from the first read
  // F-19: initialize from the initial snapshot — otherwise the first full
  // refresh after a fast-path read sees next !== undefined and adopts a
  // caller-mutated memoized object as trusted (refreshing the pristine
  // clone from the mutation) instead of restoring.
  let lastRawSnapshot: unknown = current;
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
  // F-3: one terminal drain pass beyond MAX per generation, so a listener
  // joining during the final allowed pass is still notified; joiners during
  // the drain pass are delivered synchronously (drainJoiners), joiners
  // during that delivery are stamped seen — the chain still terminates.
  let joinDrainGen = -1;
  let joinDraining = false;
  let drainDelivering = false;
  let drainJoiners: Array<() => void> = [];
  const notifyListeners = () => {
    const passGen = notifyGen; // F-3: stamp with the generation captured at pass start, never the mutable notifyGen read after callbacks
    const draining = joinPassGen === passGen && joinPasses > MAX_JOIN_NOTIFY_PASSES; // F-3: terminal pass beyond MAX
    joinDraining = draining;
    if (draining) drainJoiners = [];
    notifying = true;
    try {
    for (const [listener] of Array.from(listeners)) {
      const seenGen = listeners.get(listener); // F-3: re-check current membership/stamp — an earlier callback may have unsubscribed this listener
      if (seenGen === undefined || seenGen >= passGen) continue;
      try {
        listener();
      } catch {
        continue;
      }
      const curGen = listeners.get(listener);
      if (curGen !== undefined && curGen < passGen) listeners.set(listener, passGen);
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
    if (draining) {
      // F-3: deliver synchronously to listeners that joined during the drain
      // pass so they are not stranded behind passGen with no pass queued.
      const joiners = drainJoiners;
      drainDelivering = true;
      try {
        // F-3: bound drain deliveries to the joiners present at drain start —
        // a listener subscribing another on each invocation appends during
        // delivery and must not extend this synchronous loop without bound
        // (appends stay stamped behind for a later generation).
        const drainBound = joiners.length;
        for (let ji = 0; ji < drainBound; ji += 1) { const joiner = joiners[ji]!;
          if (closed || notifyGen !== passGen) break; // a newer queued pass covers remaining joiners
          const seen = listeners.get(joiner);
          if (seen === undefined || seen >= passGen) continue;
          try { joiner(); } catch { continue; }
          const cur = listeners.get(joiner);
          if (cur !== undefined && cur < passGen) listeners.set(joiner, passGen);
        }
      } finally { drainDelivering = false; joinDraining = false; }
      // F-5: joiners appended during drain delivery (beyond drainBound) are still stamped behind passGen — queue another pass for this generation instead of stranding them until an unrelated later change.
      const remainingJoiners = drainJoiners.slice(drainBound).some((joiner) => { const seen = listeners.get(joiner); return seen !== undefined && seen < passGen; }); // F-1: joiners alias drainJoiners, so slice at drainBound (not joiners.length) or joiners appended during delivery are always missed and discarded below
      drainJoiners = [];
      joinDuringNotify = false;
      notifying = false;
      if (!closed && remainingJoiners && notifyGen === passGen && !notifyQueued && joinPasses <= MAX_JOIN_NOTIFY_PASSES + 1) { // F-1(rev): bound terminal-drain re-queues — increment the shared pass counter so a listener subscribing on every invocation terminates instead of chaining microtasks forever for the same generation
        joinPasses += 1;
        notifyQueued = true;
        queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); });
      }
      return;
    }
    joinDraining = false;
    if (!closed && joined && !notifyQueued && (joinPasses < MAX_JOIN_NOTIFY_PASSES || joinDrainGen !== notifyGen)) {
      if (joinPasses >= MAX_JOIN_NOTIFY_PASSES) joinDrainGen = notifyGen; // F-3: terminal drain pass for the final-pass joiner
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
          // F-20: JSON key alone is blind to handler/prototype-only
          // mutation — require fingerprint stability too. F-19: record
          // the raw snapshot on this path when unset (restore paths keep
          // lastRawSnapshot pointing at prepare's mutated object).
          const fpBaselineUnknown = currentFingerprint === null || currentFingerprint.startsWith("#unfingerprintable"); // F-3: sentinel/null baseline is UNPROVEN, never equality
          const curFpFast = fpBaselineUnknown ? null : deepFingerprint(current);
          const fpOk = !fpBaselineUnknown && curFpFast !== null && !curFpFast.startsWith("#unfingerprintable") && curFpFast === currentFingerprint; // F-3: fail closed — an unfingerprintable baseline must not fast-path serve the handed-out object (handler/prototype mutations would leak permanently); fall through to full refresh/pristine restore below
          if (k === currentKey && fpOk) { if (lastRawSnapshot === undefined) lastRawSnapshot = current; return current; }
          if (k !== null && unfingerprintableStableInit && isUnfingerprintableFp(currentFingerprint) && k === unfingerprintableStableKey && stableUnfingerprintableRevisionOk(rev)) { if (lastRawSnapshot === undefined) lastRawSnapshot = current; return current; } // F-1: serve the restored unfingerprintable clone stably until JSON key/revision changes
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
        // F-20: handler/prototype-only mutation leaves mutatedKey unchanged.
        const currentFp = deepFingerprint(current);
        const fpUnknownMain = currentFingerprint === null || currentFingerprint.startsWith("#unfingerprintable") || currentFp === null || currentFp.startsWith("#unfingerprintable");
        const fpMutated = fpUnknownMain || currentFp !== currentFingerprint; // F-4: sentinel/null = UNPROVEN even for a restored clone (current!==lastRawSnapshot) — never serve it on JSON-key equality alone; fail closed to pristine restore below
        const stableUnfpMain = fpUnknownMain && unfingerprintableStableInit && mutatedKey !== null && mutatedKey === unfingerprintableStableKey && stableUnfingerprintableRevisionOk(readRevision(refreshLoaded as never)); // F-1: restored unfingerprintable clone serves stably until JSON key/revision changes — no per-read re-restore/notify
        if (stableUnfpMain) { lastRefreshFailureKey = undefined; } else if (!fpMutated && (mutatedKey ?? "\u0000unkeyable") === currentKey) { lastRefreshFailureKey = undefined; } else if (fpMutated || (mutatedKey ?? "\u0000unkeyable") !== currentKey) {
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
              const freshFp = deepFingerprint(fresh);
              if (freshKey === mutatedKey && currentFp !== null && !currentFp.startsWith("#unfingerprintable") && freshFp !== null && !freshFp.startsWith("#unfingerprintable") && freshFp === currentFp) { // F-1: restore pristine only on proven (non-sentinel) fingerprint equality with mutated content; sentinel = unknown, never proof
                let restored: typeof current | undefined;
                try { restored = pristineClone !== undefined ? stableSnapshotClone(pristineClone) : undefined; } catch { restored = undefined; }
                if (restored !== undefined) {
                  handled = true;
                  current = restored; syncFingerprint(); notifyGen += 1;
                  if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
                } else {
                  // F-6: no pristine restore possible — adopt the mutated
                  // content key so later reads serve stably instead of
                  // re-running prepare + queueing a notification per read.
                  currentKey = mutatedKey; handled = true; // F-7 (round2): do NOT syncFingerprint — that legitimized caller-mutated content as the trusted baseline and defeated pristine restore on later reads
                }
              } else {
                handled = true;
                if (freshKey !== currentKey) {
                  current = fresh; currentKey = freshKey; notifyGen += 1;
                  if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
                } else current = fresh;
                refreshPristineClone();
              }
            } else if ((mutatedKey !== null || fpMutated) && pristineClone !== undefined) {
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
                current = restored; syncFingerprint(); notifyGen += 1;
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
              currentKey = mutatedKey; // F-7 (round2): do NOT adopt the mutated fingerprint as trusted baseline (prepare re-runs per read in this no-restore path — acceptable vs legitimizing mutation)
            } else {
              // F-6: unkeyable mutated content (mutatedKey===null) with no pristine clone — adopt sentinel so subsequent reads take the stable branch instead of re-running prepare+snapshot() per read.
              currentKey = "\u0000unkeyable"; // F-7 (round2): keep pristine fingerprint baseline, do not sync from mutated content
            }
          } else { lastRefreshFailureKey = undefined; }
        }
      } else {
      const nextKey = mcpConfigKey(next);
      // F-46: only advance lastRawSnapshot after snapshot/key succeed; on throw the next read retries.
      lastRawSnapshot = next;
      lastRefreshFailureKey = undefined; // F-4: success re-arms the warn dedup
      // F-20: drift of the handed-out snapshot (JSON or fingerprint) whose
      // content prepare merely re-derived (next equals the mutated content)
      // must restore pristine, never adopt/refresh pristine from it.
      let curJsonKey: string | null = null;
      try { curJsonKey = mcpConfigKey(current); } catch { curJsonKey = null; }
      const curFpElse = deepFingerprint(current);
      const nextFpElse = deepFingerprint(next);
      const fpUnknownElse = currentFingerprint === null || currentFingerprint.startsWith("#unfingerprintable") || curFpElse === null || curFpElse.startsWith("#unfingerprintable"); // F-1: sentinel = unknown, not drifted and not proven-equal
      const driftedElse = (curJsonKey === null || curJsonKey !== currentKey) || fpUnknownElse || curFpElse !== currentFingerprint; // F-3: sentinel/null fingerprint = UNPROVEN drift — fail closed to adopting the fresh prepare result below, never serve the handed-out object as proven-unchanged
      const nextDriftedElse = !fpUnknownElse && nextFpElse !== null && !nextFpElse.startsWith("#unfingerprintable") && nextFpElse !== currentFingerprint; // F-2/F-1: fresh handler-only swap adopted when computable; sentinel next = unknown (JSON key above decides adoption)
      const stableUnfpElse = unfingerprintableStableInit && isUnfingerprintableFp(currentFingerprint) && curJsonKey !== null && curJsonKey === unfingerprintableStableKey && nextKey === unfingerprintableStableKey && stableUnfingerprintableRevisionOk(readRevision(refreshLoaded as never)); // F-1: serve current stably — do not adopt the fresh prepare result or notify per read
      if (stableUnfpElse) {
        // F-1: JSON key and prepare revision unchanged; keep serving the same snapshot object.
      } else if (driftedElse && curJsonKey !== null && curJsonKey === nextKey && curFpElse !== null && !curFpElse.startsWith("#unfingerprintable") && nextFpElse === curFpElse && pristineClone !== undefined) { // F-3: two sentinel fingerprints are equal strings, not proof of equal content — never restore+notify on sentinel equality
        let restoredElse: typeof current | undefined;
        try { restoredElse = stableSnapshotClone(pristineClone); } catch { restoredElse = undefined; }
        if (restoredElse !== undefined) {
          current = restoredElse; syncFingerprint(); notifyGen += 1;
          if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
        }
      } else if (pristineClone !== undefined && curJsonKey !== null && curJsonKey === nextKey && driftedElse && (fpUnknownElse || nextFpElse === null || nextFpElse.startsWith("#unfingerprintable"))) {
        // F-4: an over-budget deepFingerprint is unproven (sentinel) — when prepare merely re-derived the handed-out content (nextKey === mutated current's key), adopting next would legitimize a caller-mutated handler/plain entry as the new trusted baseline and refresh pristine from it. Fail closed to the pristine restore instead; legitimate JSON changes (nextKey !== curJsonKey) fall through to adoption below.
        let restoredSentinel: typeof current | undefined;
        try { restoredSentinel = stableSnapshotClone(pristineClone); } catch { restoredSentinel = undefined; }
        if (restoredSentinel !== undefined) {
          current = restoredSentinel; syncFingerprint(); notifyGen += 1;
          if (!notifyQueued) { notifyQueued = true; queueMicrotask(() => { notifyQueued = false; if (closed) return; notifyListeners(); }); }
        }
      } else if (nextKey !== currentKey || driftedElse || nextDriftedElse) { // F-3: sentinel-unknown drift lands here too — adopt the fresh (prepare-derived) snapshot, never the possibly caller-mutated handed-out one
        try {
          logger?.debug("MCP configuration snapshot published", {
            serverNames: Object.keys(next.servers),
          });
        } catch { /* a throwing logger must not fail a successful refresh */ }
        current = next;
        currentKey = nextKey;
        syncFingerprint();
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
        if (curJsonKey !== nextKey) { current = next; refreshPristineClone(); }
      }
      }
      noteUnfingerprintableStability(); // F-1: (re)establish stable serving for an adopted/restored unfingerprintable snapshot; clears the marker once fingerprintable again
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
      let serversUnreadable = false;
      try { staleServers = (current.servers as Record<string, McpServerConfig | undefined>) ?? {}; } catch { serversUnreadable = true; staleServers = {}; } // F-1: a throwing `servers` getter must fail close to stripping the canonical entry, not read as an empty map that serves last-good unstripped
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
          // Revocation-by-value must match the scrub's union in
          // resolveEffectiveMcpConfiguration: a literal process.env token
          // under a renamed header is still the long-lived secret even
          // when the host env rotated to a different token.
          // F-1: `env` is already the authoritative channel (host env when
          // supplied, else process.env — see the createConfigView call site);
          // never union ambient process.env, so host rotation withdraws it.
          tokenValues: [...new Set([env["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter(
            (v): v is string => typeof v === "string" && v !== "",
          ))],
          envVarValues: (() => { const merged: Record<string, string | undefined> = { ...process.env, ...env }; for (const src of [process.env, env]) for (const [k, v] of Object.entries(src)) if (v !== undefined && (v === env["SUBSTRATE_TOKEN"] || v === process.env["SUBSTRATE_TOKEN"])) merged[k] = v; return merged; })(),
        };
      } catch { substrateOpts = { tokenValues: [], envVarValues: {} }; }
      // F-3: strip EVERY built-in-shaped entry (any name), not only 'substrate'.
      // F-5: per-name/key guards — a throwing getter/proxy on the mutated snapshot must not escape this catch.
      let strippedNames: string[] = serversUnreadable ? ["substrate"] : [];
      try {
        if (serversUnreadable) throw new Error("servers unreadable"); // F-1: skip the scan; fail closed to the canonical entry above
        strippedNames = Object.keys(staleServers).filter((name) => {
          try { return isBuiltInSubstrateMcpEntry(staleServers[name], substrateOpts); } catch { return true; } // F-39: unreadable entry fail-closes to stripped, never kept
        });
      } catch { strippedNames = ["substrate"]; } // F-3: Object.keys itself throwing (proxy/getter) fail-closes to stripping the canonical entry, never serves it unstripped
      if (strippedNames.length > 0) {
        try {
        lastRawSnapshot = undefined;
        let servers: Record<string, McpServerConfig>;
        try { servers = { ...(current.servers as Record<string, McpServerConfig>) }; } catch { servers = {}; } // F-3: unreadable servers map cannot be spread — fail closed to empty rather than serving last-good unstripped
        for (const name of strippedNames) delete servers[name];
        try { current = { ...current, servers: servers as typeof current.servers }; } catch { let enabledFallback = false; try { enabledFallback = current.enabled; } catch { /* keep false */ } current = { enabled: enabledFallback, servers } as typeof current; } // F-1: a throwing `servers` getter on `current` must not re-fail the spread and serve last-good unstripped — fall back to a fresh fail-closed snapshot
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
      if (refreshLoaded !== undefined) {
        const rev = readRevision(refreshLoaded as Awaited<ReturnType<SharedConfigEntry["current"]>>);
        if (rev !== undefined) { lastLoaded = refreshLoaded; lastRevision = rev; revisionInit = true; } // F-13/F-9: init revision even when prepare failed (rev inputs unchanged => fast-path serves last-good/stripped without re-running failing prepare per read)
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
      if (joinDraining) { listeners.set(listener, notifyGen - 1); drainJoiners.push(listener); } // F-6: joiners during drain delivery too — stamped behind and delivered by the drain loop, never stamped seen
      else listeners.set(listener, notifyQueued || notifying ? notifyGen - 1 : notifyGen); // F-5: subscribing during notification must not be stamped at the in-flight generation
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
