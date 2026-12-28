import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  createDynamicMcpConfigSource,
  type McpConfigurationSourceOptions,
} from "@kanbanos/adapters/mcp";
import { resolvePath, type ConfigResult } from "@kanbanos/adapters/config";
import { discoverWorkspaceHookConfigPathsAsync } from "@kanbanos/shared/workspace-hook-discovery";
import type { AgentRuntimeConfig } from "@kanbanos/core";
import type { Logger, McpServerConfig, PluginLoadOutcome } from "@kanbanos/contracts";
import { mcpConfigKey } from "@kanbanos/contracts";
import type { KanbanOSAppOptions } from "./types.js";
import { getPluginStorageRoot } from "./paths.js";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS } from "./official-plugin-definitions.js";
import { resolveEffectiveMcpConfiguration } from "../mcp-config.js";
import {
  injectNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./node-repl-browser-broker.js";

/** True only for plain data — safe to structuredClone (no functions/class instances). */
function isPlainData(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== "object") return typeof value !== "function";
  // F-47: cycle guard (like containsNonPlain) — a circular plain entry is
  // still plain data; structuredClone handles cycles, so treat revisits as
  // plain instead of recursing unboundedly.
  // F-2: `seen` holds only ancestors (pruned on exit), so a shared DAG node
  // reached again via a sibling branch is re-checked (prototype/children)
  // instead of inheriting an earlier branch's verdict.
  if (seen.has(value)) return true;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      // Extra own keys (symbol/non-enumerable/non-index) are dropped by
      // structuredClone, so such arrays are not plain-cloneable.
      if (Reflect.ownKeys(value).some((k) => k !== "length" && !(typeof k === "string" && /^(0|[1-9]\d*)$/.test(k)))) return false;
      return value.every((v) => isPlainData(v, seen));
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    // Symbol-keyed, non-enumerable, or accessor props are dropped/altered
    // by structuredClone — not plain-cloneable even if values look plain.
    return Reflect.ownKeys(value).every((k) => {
      if (typeof k === "symbol") return false;
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (desc === undefined || !desc.enumerable || !("value" in desc)) return false;
      return isPlainData(desc.value, seen);
    });
  } finally { seen.delete(value); }
}

/** True when any nested value is non-plain (function/class/live handle). Such inputs bypass the prepare memo (F-9): mcpConfigKey is JSON-content only, so a same-JSON handler swap must not serve the cached result. */
function containsNonPlain(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === "function") return true;
  if (value === null || typeof value !== "object") return false;
  // F-2: ancestor-only `seen` (pruned on exit) so shared DAG nodes are
  // re-checked on every branch instead of inheriting an earlier verdict.
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.some((v) => containsNonPlain(v, seen)) || Reflect.ownKeys(value).some((k) => typeof k === "symbol" ? true : k !== "length" && !/^(0|[1-9]\d*)$/.test(k) && containsNonPlain((value as unknown as Record<PropertyKey, unknown>)[k], seen));
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return true;
    return Reflect.ownKeys(value).some((k) => { try { return containsNonPlain((value as unknown as Record<PropertyKey, unknown>)[k], seen); } catch { return true; } });
  } finally { seen.delete(value); }
}

// F-62: identity+fingerprint key cache for loader-owned server maps.
const memoRefIds = new WeakMap<object, number>();
let memoRefSeq = 0;
const memoRefId = (o: object): number => {
  let id = memoRefIds.get(o);
  if (id === undefined) { id = ++memoRefSeq; memoRefIds.set(o, id); }
  return id;
};
const memoKeyCache = new WeakMap<object, { fp: string; key: string }>();
function identityMemoKey(value: unknown, cacheIdentity?: object): string | null {
  if (value === null || typeof value !== "object") return null;
  // F-81: the fingerprint must cover NESTED content, not just top-level entry
  // references — an in-place nested mutation under the same map AND entry
  // references must change the fingerprint (F-5 content keying), or the memo
  // serves a stale snapshot. Plain data is serialized recursively (sorted
  // keys); only non-plain/cyclic nodes fall back to reference identity —
  // circular plain data then throws in mcpConfigKey below and the caller
  // bypasses the memo via safeKey() returning null.
  // F-89: per-call memo for completed (non-ancestral) nodes so shared/cyclic
  // sub-objects are not recomputed exponentially; `seen` holds only the
  // current ancestor path, so a back-edge falls back to reference identity
  // while the ancestor frame still serializes that node's fields.
  // F-5: completed-node reuse is keyed by the full ancestor path: a node
  // first completed under one ancestor chain must never serve a fingerprint
  // computed under a different chain (back-edge/truncation context differs).
  const completed = new Map<string, string>();
  let fpBudget = 8192; // bound total fingerprint work per call — adversarial shared DAGs must bypass memo, not re-walk exponentially on the hot path
  const completedKey = (v: object, seen: Set<object>): string =>
    `${[...seen].map((a) => memoRefId(a)).join(".")}|${memoRefId(v)}`;
  const ownDataEntries = (o: object): Array<[string, unknown]> => Reflect.ownKeys(o).filter((k): k is string => typeof k === "string" && (Object.getOwnPropertyDescriptor(o, k)?.enumerable ?? false)).map((k) => { const d = Object.getOwnPropertyDescriptor(o, k); return [k, d !== undefined && "value" in d ? d.value : `#acc${d?.get ? memoRefId(d.get) : 0}`] as [string, unknown]; }); // F-5: never invoke getters during fingerprinting — accessor identity only, so one read describes one snapshot
  const fingerprint = (v: unknown, seen: Set<object>): string => {
    if ((fpBudget -= 1) < 0) throw new Error("fingerprint budget exceeded"); // bypass memo (caller returns null) instead of unbounded re-walks
    if (typeof v === "function") {
      if (seen.has(v as object)) throw new Error("cyclic fingerprint"); // F-6: bypass memo instead of caching a truncated fp
      const fnKey = completedKey(v as object, seen);
      const hitFn = completed.get(fnKey);
      if (hitFn !== undefined) return hitFn;
      seen.add(v as object);
      try {
        const props = ownDataEntries(v)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, val]) => `${JSON.stringify(k)}=${fingerprint(val, seen)}`)
          .join(",");
        const fp = `#fn${memoRefId(v as object)}{${props}}`;
        completed.set(fnKey, fp); // same ancestor-path keying as objects: shared functions fingerprint once per path within this call
        return fp;
      } finally { seen.delete(v as object); }
    }
    if (v === null || typeof v !== "object") return v === undefined ? "#undef" : typeof v === "bigint" ? `#bigint:${v}` : typeof v === "number" ? (Number.isNaN(v) ? "#num:NaN" : v === Infinity ? "#num:Inf" : v === -Infinity ? "#num:-Inf" : Object.is(v, -0) ? "#num:-0" : `#num:${v}`) : typeof v === "string" ? `#str:${v.length}:${v}` : `#${typeof v}:${String(v)}`;
    if (seen.has(v)) throw new Error("cyclic fingerprint"); // F-6: bypass memo instead of caching a truncated fp
    const cacheKey = completedKey(v, seen);
    const hit = completed.get(cacheKey);
    if (hit !== undefined) return hit;
    seen.add(v);
    try {
      // F-7: symbol/non-enumerable/accessor own props are invisible to the
      // Object.entries walk below — mutating one must not hit the same fp.
      // Throwing bypasses the memo (caller falls back to full content key).
      const extraParts: string[] = [];
      for (const k of Reflect.ownKeys(v)) {
        if (Array.isArray(v) && k === "length") continue;
        const d = Object.getOwnPropertyDescriptor(v, k);
        // F-13 (round2): fingerprint symbol/non-enumerable/accessor own props WITHOUT invoking getters (descriptor ref-ids only) instead of throwing to memoBypass — a symbol-keyed broker handler field no longer forces full re-prepare (and snapshot identity churn) on every read.
        if (typeof k === "symbol") { extraParts.push(`#sym:${k.description ?? ""}=${d !== undefined && "value" in d ? fingerprint(d.value, seen) : `#acc${d?.get ? memoRefId(d.get) : 0}`}`); continue; }
        if (d === undefined) { extraParts.push(`${k}=#nodesc`); continue; }
        if (!("value" in d)) { extraParts.push(`${k}=#acc${d.get ? memoRefId(d.get) : 0}/${d.set ? memoRefId(d.set) : 0}`); continue; }
        if (!d.enumerable) extraParts.push(`${k}=${fingerprint(d.value, seen)}`);
        // F-14: enumerable custom string props on arrays are missed by both the index walk and extraParts — include them.
        else if (Array.isArray(v) && typeof k === "string" && !/^(0|[1-9]\d*)$/.test(k)) extraParts.push(`${k}=${fingerprint(d.value, seen)}`);
      }
      let fp: string;
      if (Array.isArray(v)) {
        fp = `[${v.map((item) => fingerprint(item, seen)).join(",")}]`;
      } else if (v instanceof Date) {
        const props = Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => `${JSON.stringify(k)}=${fingerprint(val, seen)}`).join(",");
        fp = `#date(${v.getTime()}){${props}}`;
      } else if (v instanceof RegExp) {
        const props = Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => `${JSON.stringify(k)}=${fingerprint(val, seen)}`).join(",");
        fp = `#regexp(${v.source}/${v.flags}){${props}}`;
      } else if (v instanceof Map) {
        const parts = [...v.entries()].map(([k, val]) => `${fingerprint(k, seen)}=${fingerprint(val, seen)}`).toSorted();
        fp = `#map{${parts.join(",")}}`;
      } else if (v instanceof Set) {
        const parts = [...v.values()].map((item) => fingerprint(item, seen)).toSorted();
        fp = `#set[${parts.join(",")}]`;
      } else {
        // F-89: non-plain objects fingerprint by reference identity PLUS their
        // own enumerable fields — in-place mutation of a class instance's
        // fields (same reference) must change the fingerprint, not serve a
        // stale prepared snapshot from the #id alone.
        const proto = Object.getPrototypeOf(v);
        const prefix = proto === null ? "#nullproto" : proto === Object.prototype ? "" : `#${memoRefId(v)}`;
        const props = ownDataEntries(v)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, val]) => `${JSON.stringify(k)}=${fingerprint(val, seen)}`)
          .join(",");
        fp = `${prefix}{${props}}`;
      }
      if (extraParts.length > 0) fp += `#extra{${extraParts.join(",")}}`; // F-13 (round2)
      completed.set(cacheKey, fp);
      return fp;
    } finally {
      seen.delete(v);
    }
  };
  let fp: string;
  try {
    fp = fingerprint(value, new Set());
  } catch { return null; }
  // F-3: retain only hashes in the long-lived cache — fp/key may embed
  // literal bearer values from caller server maps.
  const fpHash = createHash("sha256").update(fp).digest("hex");
  // F-58: cache by the ORIGINAL loader map identity when given — the
  // snapshot copy is freshly allocated per call, so keying by it never hit.
  const cacheObj = cacheIdentity ?? (value as object);
  const hit = memoKeyCache.get(cacheObj);
  if (hit !== undefined && hit.fp === fpHash) return hit.key;
  try {
    const key = createHash("sha256").update(mcpConfigKey(value)).digest("hex");
    memoKeyCache.set(cacheObj, { fp: fpHash, key });
    return key;
  } catch { return null; }
}

function safeClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/** F-17: single-read snapshot of a caller-owned input: every property is
 * read exactly once (descriptors) into a detached plain copy, so keying,
 * non-plain detection and resolveEffective all see the SAME values — a
 * getter/Proxy mutating between walks cannot make the memo key claim one
 * snapshot while resolve computed another. Non-plain nodes stay by
 * reference and flag nonPlain (memo bypass). */
function snapshotCallerInput(value: unknown, seen = new Map<object, { value: unknown; nonPlain: boolean; done?: boolean }>()): { value: unknown; nonPlain: boolean } {
  if (value === null || typeof value !== "object") return { value, nonPlain: typeof value === "function" };
  if (typeof value === "function") return { value, nonPlain: true };
  // F-6: a DAG-shared node hit returns the node's CURRENT nonPlain verdict,
  // which the owning frame updates in place on completion — a sibling branch
  // must not inherit a premature `nonPlain:false` from a partial copy.
  const hit = seen.get(value);
  if (hit !== undefined) return hit.done ? { value: hit.value, nonPlain: hit.nonPlain } : { value: hit.value, nonPlain: true }; // F-16: in-progress (circular ancestor) hit must not export premature nonPlain:false to a sibling frame
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      const entry: { value: unknown[]; nonPlain: boolean; done?: boolean } = { value: out, nonPlain: false };
      seen.set(value, entry);
      let nonPlain = false;
      for (let idx = 0; idx < value.length; idx += 1) { try { const d = Object.getOwnPropertyDescriptor(value, String(idx)); if (d === undefined) { out.length = idx + 1; nonPlain = true; } else if (!("value" in d)) throw new Error("accessor element"); else { const r = snapshotCallerInput(d.value, seen); out.push(r.value); nonPlain ||= r.nonPlain; } } catch { out.length = idx; out.push(undefined); nonPlain = true; } entry.nonPlain = nonPlain; }
      // F-5: copy extra own keys (non-index/symbol/non-enumerable) like object
      // keys and flag nonPlain — dropping them lost values downstream and let
      // later mutation serve a stale memo key computed on the stripped copy.
      for (const k of Reflect.ownKeys(value)) {
        if (k === "length" || (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k))) continue;
        nonPlain = true; entry.nonPlain = true;
        const desc = Object.getOwnPropertyDescriptor(value, k);
        const raw = desc !== undefined && "value" in desc ? desc.value : undefined;
        if (desc === undefined || !("value" in desc)) nonPlain = true;
        const r = snapshotCallerInput(raw, seen);
        Object.defineProperty(out, k, { value: r.value, writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
        nonPlain ||= r.nonPlain; entry.nonPlain = nonPlain;
      }
      entry.done = true;
      return { value: out, nonPlain };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      // F-29: non-plain nodes stay BY REFERENCE per the contract above.
      // Detaching via Object.create(proto)+own-key copies loses #private
      // state (methods throw on the copy), identity, and subclass
      // prototypes (Date/Map/Set bases) — breaking entries
      // resolveEffectiveMcpConfiguration deliberately keeps by reference.
      seen.set(value, { value, nonPlain: true, done: true });
      return { value, nonPlain: true };
    }
    const out: Record<string, unknown> = Object.create(proto) as Record<string, unknown>; // preserve a null prototype — {} would restore Object.prototype members the caller never had
    const entry: { value: Record<string, unknown>; nonPlain: boolean; done?: boolean } = { value: out, nonPlain: false };
    seen.set(value, entry);
    let nonPlain = false;
    for (const k of Reflect.ownKeys(value)) {
      // F-5: preserve enumerability (and copy symbol keys, flagged nonPlain
      // for memo purposes) — forcing enumerable:true exposed deliberately
      // non-enumerable fields in mcpConfigKey/JSON and the handed-out copy.
      // F-4: a throwing getter on one property must not drop the whole subtree — preserve siblings, flag nonPlain (memo bypass; structural failures still throw below).
      // F-1: preserve the key itself as a throwing accessor on the copy — dropping it made resolveEffectiveMcpConfiguration treat an explicit `servers`/`enabled` getter failure as "key absent" and silently substitute the file servers map. The throwing accessor makes downstream structural reads fail closed (last-good) while sibling keys survive.
      let desc: PropertyDescriptor | undefined;
      try {
        if (typeof k === "symbol") { nonPlain = true; entry.nonPlain = true; }
        desc = Object.getOwnPropertyDescriptor(value, k);
        if (desc === undefined) throw new Error("snapshotCallerInput: missing descriptor");
        // F-2: invoke a getter exactly once and materialize its value;
        // a throwing getter is caught below and preserved as a throwing
        // accessor on the copy so downstream fails closed to last-good.
        // F-4: never invoke/materialize an accessor into a clean-looking data property — preserve it as an accessor (flagged nonPlain) so downstream scrub fails closed on it exactly like containsTokenReference does for non-plain nodes, instead of trusting a one-time clean getter read that masks a later token-yielding flip from the memo fingerprint.
        if (!("value" in desc)) {
          // F-1: materialize a benign accessor exactly once into a detached data property (flagged nonPlain so the memo bypasses and every prepare re-snapshots once) — resolveEffective reads explicit.servers/enabled and spreads root maps directly, so a permanently throwing accessor breaks first creation on a benign getter. A throwing getter falls to the catch below, which preserves a throwing accessor so later reads fail closed to last-good.
          nonPlain = true; entry.nonPlain = true;
          if (desc.get === undefined) { Object.defineProperty(out, k, { get() { throw new Error("snapshotCallerInput: accessor not materialized"); }, set() { throw new Error("snapshotCallerInput: accessor not materialized"); }, enumerable: desc.enumerable ?? true, configurable: true }); continue; }
          const accSnap = snapshotCallerInput(desc.get.call(value), seen);
          Object.defineProperty(out, k, { value: accSnap.value, writable: true, enumerable: desc.enumerable ?? true, configurable: true });
          nonPlain ||= accSnap.nonPlain; entry.nonPlain = nonPlain;
          continue;
        }
        // F-2: non-enumerable data props are preserved below but invisible
        // to mcpConfigKey (JSON, enumerable keys only) — flag nonPlain so
        // the prepare memo bypasses instead of serving a stale snapshot
        // when such a field mutates in place (like symbol/accessor props).
        if (!desc.enumerable) { nonPlain = true; entry.nonPlain = true; }
        const rawValue = desc.value;
        const r = snapshotCallerInput(rawValue, seen);
        Object.defineProperty(out, k, { value: r.value, writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
        nonPlain ||= r.nonPlain;
      } catch (error) {
        nonPlain = true;
        try { Object.defineProperty(out, k, { get() { throw error; }, enumerable: desc?.enumerable ?? true, configurable: true }); } catch { /* keep nonPlain verdict */ }
      }
      entry.nonPlain = nonPlain;
    }
    entry.done = true;
    return { value: out, nonPlain };
  } catch (error) { throw error; } // F-4: structural snapshot failures fail the read instead of silently returning an empty subtree
}

export async function createAppMcpConfigurationSource(input: {
  options: KanbanOSAppOptions;
  configResult: ConfigResult;
  runtimeFeatures: AgentRuntimeConfig["runtimeFeatures"];
  pluginOutcome: PluginLoadOutcome;
  builtInMcpServers: Record<string, McpServerConfig>;
  cliStorageRoot: string;
  workingDirectory: string;
  getNodeReplBrowserBroker?: () => NodeReplBrowserBroker | undefined;
  logger: Logger;
}) {
  const { options, workingDirectory, configResult } = input;
  // app（包括 fork）拥有自己的连接；借用 child 由 runtime 工厂装配，不经过此入口。
  const projectPaths = await discoverWorkspaceHookConfigPathsAsync({
    workingDirectory,
    explicitProjectConfigPath: options.projectConfigPath,
    includeMissing: true,
  });
  const userPath = options.skipUserConfig ? undefined : configResult.sources.user.path;
  let prepareCache:
    | { serversKey: string; pluginServersKey: string; enabled: unknown; substrateEnabled: unknown; substrateProxyUrl: string | undefined; computerUse: unknown; explicitKey: string; builtInKey: string; substrateKey: string; result: ReturnType<typeof resolveEffectiveMcpConfiguration> }
    | undefined;
  const paths = projectPaths.map((ref) => ref.path);
  // MCP 的既有专用优先级是 user 覆盖 project，与配置来源标记无关。
  if (userPath) paths.push(userPath);
  const sourceOptions: McpConfigurationSourceOptions = {
    configPaths: paths,
    userConfigPath: userPath,
    fallbackPaths: {
      ...(userPath ? { [userPath]: join(resolvePath("~/"), ".agents", "mcp.json") } : {}),
      [join(workingDirectory, ".kanbanos", "config.json")]: join(
        workingDirectory,
        ".agents",
        "mcp.json",
      ),
    },
    pluginStorageRoot: options.pluginStorageRoot ?? getPluginStorageRoot(input.cliStorageRoot),
    pluginRoots: input.pluginOutcome.plugins,
    explicitServers: options.runtimeConfig?.mcp?.servers,
    workingDirectory,
    env: options.env,
    defaultEnabledPlugins: new Set(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS),
    logger: input.logger,
    prepare(servers, pluginServers, enabled) {
      // F-10: memoize on input identity + cheap getter values so frequent
      // getSnapshot reads do not redo full assembly when nothing changed.
      // substrateEnabled===true (live env getter: fresh verified attach for
      // this session) merges the bearer-less 7410 entry in
      // resolveEffectiveMcpConfiguration; false only removes it (§7).
      // F-2: prefer the live callback — an env getter is frozen when any
      // downstream plumbing spreads/clones `env`, losing a later attach flip.
      const substrateEnabled =
        typeof options.substrateEnabled === "function"
          ? options.substrateEnabled()
          : options.env?.["KANBANOS_SUBSTRATE_ENABLED"] === undefined
            ? undefined
            : options.env["KANBANOS_SUBSTRATE_ENABLED"] === "1";
      // F-1/F-3: memo key must cover BOTH host-env and process-env token
      // values (union, matching resolveEffectiveMcpConfiguration) plus the
      // alias names holding either — a rotation in either channel must not
      // serve the cached result, and neither value may be dropped by `??`.
      // F-1: the bearer scrub in resolveEffectiveMcpConfiguration unions
      // the authoritative channel with process.env (token value + alias
      // names from both), so the memo key must cover BOTH channels — a
      // process.env-only rotation must not hit the cached snapshot.
      const substrateEnvMap = options.env ?? process.env;
      // F-1: memo key must mirror resolveEffectiveMcpConfiguration's scrub,
      // which unions the authoritative channel with process.env token
      // values and alias names — a process-env alias rotation must not
      // serve the cached snapshot retaining a `${ALIAS}` header.
      const substrateTokenValues = [...new Set([substrateEnvMap["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter((v): v is string => typeof v === "string" && v !== ""))].toSorted();
      const substrateAliasNames = [...new Set([...Object.entries(substrateEnvMap), ...Object.entries(process.env)]
        .filter(([, v]) => v !== undefined && substrateTokenValues.includes(v))
        .map(([k]) => k))].toSorted();
      // F-7: hash credential values — the raw key is retained long-lived in
      // prepareCache, so it must never embed raw secrets (rotation still
      // changes the hash and invalidates).
      const substrateKey = createHash("sha256").update(JSON.stringify([substrateTokenValues, substrateAliasNames])).digest("hex"); // F-4: token/alias-relevant entries only — unrelated env churn must not invalidate the memo on every read
      const computerUse = input.runtimeFeatures?.computerUse === true;
      const substrateProxyUrl = options.substrateProxyUrl?.();
      const explicit = options.runtimeConfig?.mcp;
      // F-5: key every input by content (mcpConfigKey recomputed per read),
      // not by reference — in-place nested mutation under the same map
      // reference must invalidate, not serve the stale cached result.
      // F-39: compute non-plain first and guard keying — circular plain data
      // makes mcpConfigKey throw (infinite recursion); such inputs bypass
      // the memo instead of freezing config via the last-good fallback.
      // F-17: snapshot caller-owned explicit/builtIn ONCE; every later walk
      // (non-plain check, keys, resolve) reads only this detached copy.
      const explicitSnap = snapshotCallerInput(explicit);
      const builtInSnap = snapshotCallerInput(input.builtInMcpServers);
      const explicitInput = explicitSnap.value as typeof explicit;
      const builtInInput = builtInSnap.value as typeof input.builtInMcpServers;
      // F-3: single-read snapshot loader-owned maps too — fingerprint/keying/
      // resolve all read the detached copy, never a getter twice.
      const serversSnap = snapshotCallerInput(servers);
      const pluginServersSnap = snapshotCallerInput(pluginServers);
      const serversInput = serversSnap.value as typeof servers;
      const pluginServersInput = pluginServersSnap.value as typeof pluginServers;
      const hasNonPlainInput = serversSnap.nonPlain || pluginServersSnap.nonPlain || explicitSnap.nonPlain || builtInSnap.nonPlain;
      // F-6: hash every memo key retained in the long-lived prepareCache —
      // raw mcpConfigKey output can embed a literal bearer verbatim.
      const safeKey = (v: unknown): string | null => { try { return createHash("sha256").update(mcpConfigKey(v)).digest("hex"); } catch { return null; } };
      // F-62/F-81: servers/pluginServers come from the config-source loader,
      // which replaces the parsed maps wholesale on reload, so their content
      // keys are cached by identity + a DEEP content fingerprint (nested
      // in-place mutation under the same references still invalidates, F-5).
      // Caller-owned mutable inputs (explicit/builtInMcpServers) keep full
      // content keys (F-5).
      // Non-plain nodes survived snapshotCallerInput by reference: any
      // further fingerprint/key walk would re-read their getters and could
      // describe a different snapshot than resolveEffective reads below.
      // Bypass the memo (keys null) without re-reading fields after snapshot.
      const serversKey = hasNonPlainInput ? null : identityMemoKey(serversInput, servers); // F-11: unkeyable (symbol/non-enumerable/accessor) bypasses memo — JSON safeKey fallback is blind to such mutation
      const pluginServersKey = hasNonPlainInput ? null : identityMemoKey(pluginServersInput, pluginServers);
      const explicitKey = hasNonPlainInput ? null : safeKey(explicitInput);
      const builtInKey = hasNonPlainInput ? null : safeKey(builtInInput);
      const memoBypass = hasNonPlainInput || serversKey === null || pluginServersKey === null || explicitKey === null || builtInKey === null;
      const cache = prepareCache;
      let effective: ReturnType<typeof resolveEffectiveMcpConfiguration>;
      if (!memoBypass && cache && cache.serversKey === serversKey && cache.pluginServersKey === pluginServersKey && cache.enabled === enabled && cache.substrateEnabled === substrateEnabled && cache.substrateProxyUrl === substrateProxyUrl && cache.computerUse === computerUse && cache.explicitKey === explicitKey && cache.builtInKey === builtInKey && cache.substrateKey === substrateKey) {
        effective = cache.result;
      } else {
        effective = resolveEffectiveMcpConfiguration({
          enabled, servers: serversInput, pluginServers: pluginServersInput, explicit: explicitInput,
          builtInServers: builtInInput, computerUse, substrateEnabled, substrateProxyUrl,
          substrateToken: substrateEnvMap["SUBSTRATE_TOKEN"],
          substrateEnv: substrateEnvMap,
        });
        // F-8/F-1: clone configured entries ONCE on miss so cached result
        // never shares plain entries with handed-out snapshots.
        for (const [name, entry] of Object.entries(effective.configuredServers)) {
          if (isPlainData(entry)) Object.defineProperty(effective.configuredServers, name, { value: safeClone(entry), writable: true, enumerable: true, configurable: true });
        }
        if (!memoBypass) prepareCache = { serversKey: serversKey!, pluginServersKey: pluginServersKey!, enabled, substrateEnabled, substrateProxyUrl, computerUse, explicitKey: explicitKey!, builtInKey: builtInKey!, substrateKey, result: effective };
      }
      const broker =
        effective.mcp.servers.node_repl?.type === "stdio"
          ? input.getNodeReplBrowserBroker?.()
          : undefined;
      const mcp = broker
        ? { ...effective.mcp, servers: injectNodeReplBrowserBroker(effective.mcp.servers, broker) }
        : effective.mcp;
      // Never hand out the cached plain entries (mutation would leak into
      // later snapshots), but clone only plain data entries (any or missing type — F-10):
      // structuredClone of the whole snapshot throws DataCloneError on
      // function/class/live-instance entries (failing session creation) or
      // strips them to plain objects. Non-plain entries stay by reference.
      // 不能命名为 servers：与 prepare 的参数重复声明会让整个模块无法加载。
      const handedOutServers: Record<string, McpServerConfig> = {};
      for (const [name, entry] of Object.entries(mcp.servers)) {
        Object.defineProperty(handedOutServers, name, { value: isPlainData(entry) ? safeClone(entry) : entry, writable: true, enumerable: true, configurable: true });
      }
      // F-8: never mutate the cached `effective` on memo hits — configured
      // entries were cloned once when the cache entry was created (below,
      // on miss only); mutating per read broke entry identity for holders.
      // 返回给消费方的 trustedOfficialCuaServerNames 始终是数组（上游缺失时为空列表），保持既有返回契约；同时复制一份，避免泄漏缓存引用。
      return {
        ...mcp,
        servers: handedOutServers,
        trustedOfficialCuaServerNames: [...(mcp.trustedOfficialCuaServerNames ?? [])],
      };
    },
    // F-3: revision must also cover loader-owned servers/pluginServers (+enabled) — they can mutate/reload in place under the same loaded reference.
    prepareRevision(servers?: Record<string, McpServerConfig>, pluginServers?: Record<string, McpServerConfig>, enabled?: boolean) {
      const substrateEnabled =
        typeof options.substrateEnabled === "function"
          ? options.substrateEnabled()
          : options.env?.["KANBANOS_SUBSTRATE_ENABLED"] === undefined
            ? undefined
            : options.env["KANBANOS_SUBSTRATE_ENABLED"] === "1";
      // F-1: mirror prepare's memo key / resolveEffectiveMcpConfiguration's
      // scrub — UNION host-env and process.env token values and alias
      // names. A process.env-only rotation (or a process alias becoming
      // equal to a token) changes prepare output, so it must change the
      // revision or config-source's fast path serves the stale snapshot.
      const hostEnv = options.env ?? process.env;
      const substrateTokenArg = hostEnv["SUBSTRATE_TOKEN"]; // explicit substrateToken passed to resolveEffectiveMcpConfiguration by prepare — mirror its alias derivation even when env token values are otherwise empty
      const tokenValues = [...new Set([substrateTokenArg, hostEnv["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter((v): v is string => typeof v === "string" && v !== ""))].toSorted();
      const aliasTokenValues = [...new Set([...tokenValues, ...(substrateTokenArg ? [substrateTokenArg] : [])])];
      const aliasNames = [...new Set([...Object.entries(hostEnv), ...Object.entries(process.env)].filter(([, v]) => v !== undefined && aliasTokenValues.includes(v)).map(([k]) => k))].toSorted();
      let nonPlainFpBudget = 8192; // bound revision fingerprinting per prepareRevision call (shared-function DAGs must not re-walk exponentially)
      const nonPlainFpBudgetError = new Error("nonPlainFp budget exceeded"); // F-2: thrown (propagated past inner catches) -> fail-closed unique revision, never a constant "#budget" that collides beyond the cutoff
      let nonPlainFpBudgetSerial = 0;
      const nonPlainFp = (val: unknown, seen = new Set<object>()): string => {
        if ((nonPlainFpBudget -= 1) < 0) throw nonPlainFpBudgetError; // F-2: fail closed — a constant here lets snapshots differing only beyond the cutoff share a revision and serve stale
        if (typeof val === "function") {
          if (seen.has(val as object)) return `#fn${memoRefId(val as object)}`;
          seen.add(val as object);
          try {
            const props = Reflect.ownKeys(val as object).toSorted((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)).map((k) => { const d = Object.getOwnPropertyDescriptor(val, k); if (d !== undefined && !("value" in d)) return `${JSON.stringify(String(k))}=#accessor${d.get !== undefined && d.get !== null ? memoRefId(d.get as object) : 0}`; try { return `${JSON.stringify(String(k))}=${nonPlainFp(d !== undefined && "value" in d ? d.value : (val as unknown as Record<PropertyKey, unknown>)[k], seen)}`; } catch (e) { if (e === nonPlainFpBudgetError) throw e; return `${JSON.stringify(String(k))}=?`; } }).join(","); // F-5(rev): descriptor-based — never invoke accessors preserved by snapshotCallerInput; F-2: budget exhaustion propagates fail-closed
            let protoPart = "";
            try {
              const proto = (val as { prototype?: unknown }).prototype;
              if (proto !== null && typeof proto === "object") protoPart = `{${Reflect.ownKeys(proto).filter((k) => k !== "constructor").map((k) => { const d = Object.getOwnPropertyDescriptor(proto, k); if (d !== undefined && !("value" in d)) return `${String(k)}=#accessor${d.get !== undefined && d.get !== null ? memoRefId(d.get as object) : 0}`; try { return `${String(k)}=${nonPlainFp(d !== undefined && "value" in d ? d.value : (proto as Record<PropertyKey, unknown>)[k], seen)}`; } catch (e) { if (e === nonPlainFpBudgetError) throw e; return `${String(k)}=?`; } }).join(",")}}`; // F-5(rev): descriptor-based — never invoke prototype getters
            } catch (e) { if (e === nonPlainFpBudgetError) throw e; /* keep fn identity only */ }
            return `#fn${memoRefId(val as object)}{${props}}${protoPart}`;
          } catch (e) { if (e === nonPlainFpBudgetError) throw e; return `#fn${memoRefId(val as object)}`; } finally { seen.delete(val as object); }
        }
        if (val === null || typeof val !== "object") return typeof val === "bigint" ? `#bigint:${val}` : typeof val === "string" ? `#str:${val.length}:${val}` : `#${typeof val}:${String(val)}`;
        if (seen.has(val)) return `#id${memoRefId(val)}`;
        seen.add(val);
        try {
          if (val instanceof Map) return `#map${memoRefId(val)}{${[...val.entries()].map(([k, vv]) => `${nonPlainFp(k, seen)}=${nonPlainFp(vv, seen)}`).join(",")}}`;
          if (val instanceof Set) return `#set${memoRefId(val)}[${[...val.values()].map((item) => nonPlainFp(item, seen)).join(",")}]`;
          if (val instanceof Date) return `#date${memoRefId(val)}(${val.getTime()})`;
          const proto = Object.getPrototypeOf(val);
          const prefix = proto === Object.prototype || proto === null ? "" : `#id${memoRefId(val)}`;
          const props = Reflect.ownKeys(val).filter((k) => !(Array.isArray(val) && k === "length")).toSorted((a, b) => (String(a) < String(b) ? -1 : 1)).map((k) => { const d = Object.getOwnPropertyDescriptor(val, k); if (d !== undefined && !("value" in d)) return `${String(k)}=#accessor${d.get !== undefined && d.get !== null ? memoRefId(d.get as object) : 0}`; try { return `${String(k)}=${nonPlainFp(d !== undefined && "value" in d ? d.value : (val as Record<PropertyKey, unknown>)[k], seen)}`; } catch (e) { if (e === nonPlainFpBudgetError) throw e; return `${String(k)}=?`; } }).join(","); // F-5(rev): descriptor-based — snap.value preserves accessors without invoking; fingerprinting via val[k] re-invoked them on every revision check; F-2: budget propagates fail-closed
          return `${prefix}{${props}}`;
        } catch (e) { if (e === nonPlainFpBudgetError) throw e; return `#id${memoRefId(val)}`; } finally { seen.delete(val); }
      };
      const nonPlainFpFailClosed = (v: unknown): string => { try { return nonPlainFp(v); } catch (e) { if (e === nonPlainFpBudgetError) return `#budget-exhausted:${Date.now()}:${++nonPlainFpBudgetSerial}:${Math.random()}`; throw e; } }; // F-2: unique/never-matching revision on budget exhaustion (mirrors identityMemoKey returning null) so the fast path never serves stale beyond the cutoff
      const revOf = (v: unknown, cacheIdentity?: object): string => {
        // F-6: single-read snapshot FIRST (same snapshot prepare uses) —
        // never fingerprint/key the original caller maps: a throwing
        // fingerprint falling through to mcpConfigKey(v)/containsNonPlain(v)
        // would re-walk getters a second time (TOCTOU) and could report a
        // revision not matching the snapshot prepare computed.
        let snap: { value: unknown; nonPlain: boolean };
        try { snap = snapshotCallerInput(v); } catch {
          if (v !== null && typeof v === "object") return createHash("sha256").update(`unkeyable|${memoRefId(v as object)}`).digest("hex"); // F-2: STABLE sentinel — unique-per-call revisions force full prepare on every read (hot loop/DoS)
          return createHash("sha256").update(`unkeyable|${String(v)}`).digest("hex");
        }
        // F-15: an accessor anywhere in the plain walk means the revOf snapshot
        // and prepare's later snapshot are different single reads — a flipping
        // getter could match the revision while prepare computes different
        // content. Force a unique revision so the fast path never serves stale;
        // prepare still snapshots once and computes from that copy.
        const hasAccessorDeep = (val: unknown, seenAcc = new Set<object>()): boolean => {
          if (val === null || typeof val !== "object" || seenAcc.has(val)) return false;
          seenAcc.add(val);
          try {
            const protoAcc = Object.getPrototypeOf(val);
            if (!Array.isArray(val) && protoAcc !== Object.prototype && protoAcc !== null) return false;
            for (const k of Reflect.ownKeys(val)) {
              if (Array.isArray(val) && k === "length") continue;
              const d = Object.getOwnPropertyDescriptor(val, k);
              if (d !== undefined && !("value" in d)) return true;
              if (d !== undefined && "value" in d && hasAccessorDeep(d.value, seenAcc)) return true;
            }
            return false;
          } catch { return true; } finally { seenAcc.delete(val); }
        };
        if (hasAccessorDeep(v)) return createHash("sha256").update(`accessor|unique|${Date.now()}|${++nonPlainFpBudgetSerial}|${Math.random()}|${nonPlainFpFailClosed(snap.value)}`).digest("hex"); // unique per call: revOf snapshot and prepare's later snapshot are different reads of a flipping getter, so no stable revision may match
        if (snap.nonPlain) return createHash("sha256").update(`nonplain|${v !== null && typeof v === "object" ? memoRefId(v as object) : 0}|${nonPlainFpFailClosed(snap.value)}`).digest("hex");
        const memo = identityMemoKey(snap.value, cacheIdentity ?? (v !== null && typeof v === "object" ? v : undefined));
        if (memo !== null) return memo;
        if (v !== null && typeof v === "object") return createHash("sha256").update(`unkeyable|${memoRefId(v as object)}|${nonPlainFpFailClosed(snap.value)}`).digest("hex"); // F-2: stable snapshot fingerprint, never unique-per-call (except budget exhaustion, fail-closed)
        let key = "";
        try { key = mcpConfigKey(snap.value); } catch { return createHash("sha256").update(`unkeyable|${String(snap.value)}`).digest("hex"); }
        return createHash("sha256").update(key).digest("hex");
      };
      // F-1: prepare injects the node_repl broker (socketPath/token) from
      // input.getNodeReplBrowserBroker() on every call, so the revision
      // must read it too — otherwise the config-source fast path serves
      // the pre-broker snapshot after the broker appears/is replaced.
      // Fingerprint (socketPath/token + handler identities, so in-place
      // mutation also invalidates) is hashed, never embedding the raw
      // token; a throwing getter propagates so readRevision fails closed
      // (no fast path) instead of serving a stale snapshot.
      const broker = input.getNodeReplBrowserBroker?.();
      const brokerRevision = broker ? createHash("sha256").update(JSON.stringify([broker.socketPath, broker.token])).digest("hex") : null; // F-2: live-read the exact fields prepare injects (getter/prototype-backed included) — reference-identity fingerprinting missed in-place broker rotation and served a stale node_repl entry
      return JSON.stringify([substrateEnabled, options.substrateProxyUrl?.() ?? null, input.runtimeFeatures?.computerUse === true, tokenValues.map((v) => createHash("sha256").update(v).digest("hex")), aliasNames, revOf(options.runtimeConfig?.mcp), revOf(input.builtInMcpServers), enabled ?? null, revOf(servers, servers), revOf(pluginServers, pluginServers), brokerRevision]); // F-7: hashed token values only; F-3/F-5: loader-owned maps by their own identity
    },
  };
  // 同一进程内输入相同的会话共用一组 watcher 与读盘结果；prepare 仍按会话执行。
  return options.mcpConfigSourceRegistry
    ? options.mcpConfigSourceRegistry.acquire(sourceOptions)
    : createDynamicMcpConfigSource(sourceOptions);
}
