import type {
  McpPort,
  McpConfigurationSnapshot,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
} from "@kanbanos/contracts";
import {
  getCapturedKanbanOSCuaBrokerCredentials,
  isKanbanOSCuaMcpCommand,
  isKanbanOSCuaMcpPackageArg,
  KANBANOS_CUA_BROKER_SOCKET_ENV_KEY,
  KANBANOS_CUA_NODE_REPL_HOST_ENV_KEY,
  KANBANOS_CUA_OFFICIAL_PLUGIN_ID,
  KANBANOS_CUA_PLUGIN_AUTHORITY_ENV_KEY,
  KANBANOS_PLUGIN_ID_ENV_KEY,
} from "@kanbanos/shared";
import { removeSubstrateMcpEntry } from "@kanbanos/connectors";
import { entryTransport, entryUrls, isBuiltInSubstrateMcpEntry, urlTargets7410 } from "@kanbanos/shared/substrate-mcp-entry"; // F-3: canonical transport/URL discovery (incl. nested connection) for the survivor scan

export { KANBANOS_CUA_BROKER_SOCKET_ENV_KEY as KANBANOS_CUA_BROKER_SOCKET_ENV } from "@kanbanos/shared";
// 保留环境变量名供旧诊断脚本读取；迁移后的配置路径不会据此启动独立 CUA MCP。
export const KANBANOS_CUA_BROKER_UNAVAILABLE_ENV = "KANBANOS_CUA_PERMISSION_BROKER_UNAVAILABLE";
// CLI 入口会先清理 broker 凭据；shared node_repl 的可信配置随后从进程内捕获快照恢复它们。
function resolveKanbanOSCuaBrokerSocket(): string | undefined {
  // captured 优先；运行时残留的 stale socket 不能覆盖可信快照。
  return (
    getCapturedKanbanOSCuaBrokerCredentials().socket ||
    process.env[KANBANOS_CUA_BROKER_SOCKET_ENV_KEY]?.trim()
  );
}

function resolveKanbanOSCuaBrokerToken(): string | undefined {
  return undefined;
}

const NODE_REPL_SERVER_NAME = "node_repl";
const REFRESH_MARKER_ENV = "KANBANOS_CUA_PERMISSION_BROKER_REFRESH_MARKER";

/**
 * Derive official CUA provenance from the in-memory plugin registry rather than
 * from serializable MCP fields. A user/project override replaces the config
 * object in `configuredServers`, so copied names, commands, and env values do
 * not inherit the bundled plugin's authority.
 */
export function resolveTrustedOfficialCuaServerNames(
  configuredServers: Record<string, McpServerConfig>,
  pluginServers: Record<string, McpServerConfig>,
): Set<string> {
  return new Set(
    Object.entries(pluginServers)
      .filter(
        ([name, config]) =>
          configuredServers[name] === config &&
          config.type === "stdio" &&
          config.env?.[KANBANOS_PLUGIN_ID_ENV_KEY]?.trim().toLowerCase() ===
            KANBANOS_CUA_OFFICIAL_PLUGIN_ID,
      )
      .map(([name]) => name),
  );
}

export async function listMcpServerStatuses(
  mcpPort: McpPort | undefined,
  servers: Record<string, McpServerConfig>,
  untrustedServerNames: ReadonlySet<string> = new Set(),
): Promise<Record<string, McpServerStatus>> {
  const liveStatuses = mcpPort ? await mcpPort.status() : {};
  const updatedAt = new Date().toISOString();
  const statuses: Record<string, McpServerStatus> = {};

  for (const [name, config] of Object.entries(servers)) {
    // 迁移后旧的 kanbanos-cua MCP 只是历史配置，不再进入状态投影；CUA
    // 由 shared node_repl 承载，避免设置页继续把已删除的 server 显示为可用。
    if (isRetiredCuaMcpServer(name, config)) continue;
    const configuredStatus = getConfiguredServerStatus(name, config, untrustedServerNames);
    statuses[name] = liveStatuses[name] ?? {
      status: configuredStatus,
      transport: config.type,
      toolCount: 0,
      updatedAt,
    };
  }

  for (const [name, status] of Object.entries(liveStatuses)) {
    if (!(name in statuses) && !isRetiredCuaMcpServer(name, servers[name])) statuses[name] = status;
  }

  return statuses;
}

export function omitMcpServers(
  servers: Record<string, McpServerConfig>,
  omittedNames: ReadonlySet<string>,
  trustedOfficialCuaServerNames: ReadonlySet<string> = new Set(),
): Record<string, McpServerConfig> {
  const kept = Object.fromEntries(
    Object.entries(servers).filter(
      ([name, config]) => !omittedNames.has(name) && !isRetiredCuaMcpServer(name, config),
    ),
  );

  return injectKanbanOSCuaBrokerMcpServers(
    kept,
    resolveKanbanOSCuaBrokerSocket(),
    resolveKanbanOSCuaBrokerToken(),
    trustedOfficialCuaServerNames,
  );
}

export function injectKanbanOSCuaBrokerMcpServers(
  servers: Record<string, McpServerConfig>,
  socketPath: string | undefined,
  token: string | undefined = undefined,
  trustedOfficialCuaServerNames: ReadonlySet<string> = new Set(),
): Record<string, McpServerConfig> {
  const normalizedSocketPath = socketPath?.trim();
  const normalizedToken = token?.trim();

  let changed = false;
  const next: Record<string, McpServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    if (isRetiredCuaMcpServer(name, config)) {
      changed = true;
      continue;
    }
    if (
      name !== NODE_REPL_SERVER_NAME ||
      !normalizedSocketPath ||
      !trustedOfficialCuaServerNames.has(name)
    ) {
      next[name] = config;
      continue;
    }
    const injected = injectCuaCredentialsIntoNodeRepl(
      config,
      normalizedSocketPath,
      normalizedToken,
    );
    next[name] = injected;
    changed ||= injected !== config;
  }

  return changed ? next : servers;
}

function injectCuaCredentialsIntoNodeRepl(
  config: McpServerConfig,
  socketPath: string,
  token: string | undefined,
): McpServerConfig {
  if (config.type !== "stdio") return config;
  const captured = getCapturedKanbanOSCuaBrokerCredentials();
  const pluginAuthority = captured.pluginAuthority;
  // CLI runtime env 会在 bootstrap 前被清理。marker 必须和 socket/token 一样取自私有凭据快照，
  // 否则 SDK 迁移后 broker 虽然存活，权限刷新仍会静默停止。
  const refreshMarker = captured.refreshMarker || process.env[REFRESH_MARKER_ENV]?.trim();
  return {
    ...config,
    env: {
      ...config.env,
      [KANBANOS_CUA_BROKER_SOCKET_ENV_KEY]: socketPath,
      ...(refreshMarker ? { [REFRESH_MARKER_ENV]: refreshMarker } : {}),
      ...(pluginAuthority ? { [KANBANOS_CUA_PLUGIN_AUTHORITY_ENV_KEY]: pluginAuthority } : {}),
      [KANBANOS_CUA_NODE_REPL_HOST_ENV_KEY]: "1",
      [KANBANOS_PLUGIN_ID_ENV_KEY]: KANBANOS_CUA_OFFICIAL_PLUGIN_ID,
    },
  };
}

function isKanbanOSCuaStdioServer(
  name: string,
  config: McpServerConfig,
): config is McpStdioServerConfig {
  if (config.type !== "stdio") return false;
  if (name === "computer-use") return true;
  // 内置 official kanbanos-cua plugin 的 MCP server 走 __kanbanos-plugin-host，command 是 Helper
  // (非 kanbanos-cua)、args 是 [kanbanos.cjs, __kanbanos-plugin-host, server.js]（非 kanbanos-cua package arg），
  // 上面的 name/command/args 三条都匹配不到。_plugin id 由 adapters resolver 权威写入 env
  // （manifest/user env 不可覆盖），用它识别 official plugin server。
  if (
    config.env?.[KANBANOS_PLUGIN_ID_ENV_KEY]?.trim().toLowerCase() === KANBANOS_CUA_OFFICIAL_PLUGIN_ID
  ) {
    return true;
  }
  // 判定与 desktop/services 共用 @kanbanos/shared 的单一事实源，避免两条注入入口漂移。
  if (isKanbanOSCuaMcpCommand(config.command)) return true;
  return (config.args ?? []).some(isKanbanOSCuaMcpPackageArg);
}

function isRetiredCuaMcpServer(name: string, config: McpServerConfig | undefined): boolean {
  // node_repl is the single supported CUA host and may share the CUA plugin's
  // authority marker; all other CUA-shaped MCP entries are retired.
  return (
    name !== NODE_REPL_SERVER_NAME && config !== undefined && isKanbanOSCuaStdioServer(name, config)
  );
}

function getConfiguredServerStatus(
  name: string,
  config: McpServerConfig,
  untrustedServerNames: ReadonlySet<string>,
): McpServerStatus["status"] {
  if (config.enabled === false) return "disabled";
  return untrustedServerNames.has(name) ? "untrusted" : "disconnected";
}

function getConfiguredServerError(
  name: string,
  config: McpServerConfig,
  untrustedServerNames: ReadonlySet<string>,
): string | undefined {
  if (config.enabled === false || !untrustedServerNames.has(name)) return undefined;
  return "Project MCP server requires explicit connection before use.";
}

/** True only for plain data (plain objects/arrays/primitives) — safe to structuredClone without losing prototype/methods or throwing DataCloneError. */
function isPlainData(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== "object") return typeof value !== "function";
  // F-48: cycle guard — a circular plain entry is still plain data;
  // structuredClone handles cycles, so treat revisits as plain instead of
  // recursing unboundedly (RangeError).
  if (seen.has(value)) return true;
  seen.add(value);
  // F-2: ancestor-only `seen` (pruned on exit) so shared DAG nodes are
  // re-checked on every branch instead of inheriting an earlier verdict.
  try {
    if (Array.isArray(value)) {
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

/** F-10: cyclic plain entries break downstream JSON keying — drop them fail-closed. */
function hasCycle(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value !== "object") return false;
  if (ancestors.has(value)) return true;
  ancestors.add(value);
  try { return Object.values(value as Record<string, unknown>).some((v) => hasCycle(v, ancestors)); } finally { ancestors.delete(value); }
}
/** 用户覆盖插件，宿主身份最后合并；首次加载和热更新共用。 */
export function resolveEffectiveMcpConfiguration(input: {
  enabled: boolean;
  servers: Record<string, McpServerConfig>;
  pluginServers?: Record<string, McpServerConfig>;
  explicit?: Partial<McpConfigurationSnapshot>;
  builtInServers?: Record<string, McpServerConfig>;
  computerUse?: boolean;
  /** Spec §7 (no-direct-7410 amendment): defined (`true` on a fresh HMAC-verified attach, or `false`) removes built-in 7410 entries on both enable and disable — no direct session entry may auto-merge/install the 7410 URL until the Main proxy entry exists; absent removes nothing here (survivor eviction below still applies). */
  substrateEnabled?: boolean;
  substrateToken?: string;
  substrateEnv?: Record<string, string | undefined>;
}): { configuredServers: Record<string, McpServerConfig>; mcp: McpConfigurationSnapshot } {
  // F-51: JS callers may pass null/non-object server maps; `"substrate" in null` and
  // spreading nullish values throw. Normalize every map to a plain object (or absent) once.
  // F-8: defineProperty so a server named "__proto__" creates an own entry
  // instead of invoking the prototype setter (losing the entry and mutating
  // the record's prototype).
  const setOwn = (rec: Record<string, McpServerConfig>, key: string, val: McpServerConfig): void => {
    Object.defineProperty(rec, key, { value: val, writable: true, enumerable: true, configurable: true });
  };
  const asRecord = (value: unknown): Record<string, McpServerConfig> | undefined => {
    if (value === null || typeof value !== "object") return undefined;
    // F-8: normalize array-shaped maps from JS callers ([name, config] pairs or
    // {name|id, ...config} entries) instead of silently dropping them.
    if (Array.isArray(value)) {
      const out: Record<string, McpServerConfig> = {};
      for (const item of value) {
        if (Array.isArray(item) && typeof item[0] === "string" && item[1] !== null && typeof item[1] === "object") {
          setOwn(out, item[0], item[1] as McpServerConfig);
        } else if (item !== null && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          const name = typeof rec["name"] === "string" ? rec["name"] : typeof rec["id"] === "string" ? rec["id"] : undefined;
          if (name !== undefined) setOwn(out, name, item as McpServerConfig);
        }
      }
      return out;
    }
    return value as Record<string, McpServerConfig>;
  };
  const pluginServers = asRecord(input.pluginServers);
  // F-3 (review): an explicitly supplied `explicit` governs even when its
  // `servers` is null/non-object (JS callers) — `?? input.servers` would
  // silently substitute the wrong map. Only an absent `explicit`, an object
  // `explicit` with no `servers` key at all, or `servers: undefined` (Partial
  // convention / conditionally-spread caller) falls back to input.servers.
  const explicitRecord =
    input.explicit !== null && typeof input.explicit === "object"
      ? (input.explicit as Record<string, unknown>)
      : undefined;
  const explicitServers = asRecord(
    input.explicit === undefined
      ? input.servers
      : explicitRecord !== undefined
        ? "servers" in explicitRecord && explicitRecord["servers"] !== undefined
          ? explicitRecord["servers"]
          : input.servers
        : null,
  );
  const builtInServers = asRecord(input.builtInServers);
  const configured: Record<string, McpServerConfig> = {
    ...pluginServers,
    ...explicitServers,
    ...builtInServers,
  };
  // Spec §7 no-direct-7410 amendment: substrateEnabled===true (fresh verified
  // attach) must NOT auto-merge or install a direct {type:'http',url:7410}
  // entry — it would reach a later 7410 squatter with no per-call attestation
  // or Main proxy. Built-in 7410 entries are removed on enable as well as
  // disable, until the proxy entry exists (removal below, !==undefined).
  // F-14/F-67/F-70: toggle-off eviction is shape/address-based, never provenance-based.
  // removeSubstrateMcpEntry's unified predicate evicts any same-address (7410) or
  // SUBSTRATE_TOKEN-bearing substrate entry regardless of plugin/built-in/explicit
  // source, while keeping provably-distinct (stdio / non-7410) user entries.
  // This must run BEFORE the bearer strip below: for a URL-less bearer-bearing
  // entry the bearer is the only eviction signal, so stripping first would
  // make isBuiltInSubstrateMcpEntry return false and keep the entry.
  // F-4: a supplied substrateEnv is authoritative — never resurrect a
  // process.env token/alias the host channel omitted. Only when no env is
  // supplied does process.env govern.
  const substrateEnvSupplied = input.substrateEnv !== undefined;
  if (input.substrateEnabled !== undefined) {
    // F-9: removal unions BOTH channels (like the scrub below) — a process-only token/alias bearing entry must be evicted on toggle-off, not merely scrubbed into a URL-less survivor that defaults to 7410.
    const removalEnv = substrateEnvSupplied ? { ...process.env, ...input.substrateEnv } : { ...process.env };
    const cleaned = removeSubstrateMcpEntry(configured, { tokenValues: [...new Set([input.substrateToken, removalEnv["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter((v): v is string => typeof v === "string" && v !== ""))], envVarValues: removalEnv });
    for (const key of Object.keys(configured)) {
      if (!Object.prototype.hasOwnProperty.call(cleaned, key)) delete configured[key]; // F-2: `in` matches Object.prototype members (toString/constructor/...)
    }
    for (const key of Object.keys(cleaned)) setOwn(configured, key, cleaned[key]!); // F-8: defineProperty, never Object.assign (a "__proto__" entry would invoke the setter)
  }
  // F-4: never present the long-lived SUBSTRATE_TOKEN via the MCP transport.
  // An explicit/file substrate entry bearing it (loopback-7410 while enabled
  // included) would hand the token to whoever owns the target port with no
  // per-call responder authentication; a squatter harvesting it while genuine
  // Substrate is down could forge the HMAC register proof and decrypt
  // steeringTokenCiphertext (key sha256(token\0sessionId\0nonce\0proof)). Keep the entry itself,
  // strip only the bearer — substrate attach/steering authenticates on the
  // pinned-socket register path, not via MCP bearer presentation.
  // F-82: recognition is by VALUE, not header name — a `Bearer ${SUBSTRATE_TOKEN}`
  // (or any reference to it) under ANY header (Authorization, Proxy-Authorization,
  // X-Api-Key, ...) or naming the env var in bearerTokenEnvVar must be stripped,
  // or the long-lived token reaches a 7410 squatter under a renamed header.
  // F-88: deep scrub of EVERY top-level entry (plugin/built-in merged under a
  // renamed key included), in every nested shape — headers object or
  // array-of-{name,value}, env map (key or value), args, bearerTokenEnvVar
  // with surrounding whitespace/quoting. Any string leaf or object key
  // referencing substrate_token is dropped; a header pair losing its value
  // is dropped whole. Plain data is rebuilt (caller objects never mutated);
  // non-plain/cyclic nodes are kept by reference.
  // F-2: scrubbing uses the SAME authoritative channel as removal above —
  // a supplied substrateEnv exclusively, else process.env — never a union,
  // so a process-env-only token is not scrubbed while eviction ignores it.
  const substrateEnvMap = substrateEnvSupplied ? { ...input.substrateEnv } : { ...process.env };
  // F-2: scrub by VALUE across both channels — a literal process.env token
  // in a header is a real long-lived secret even when a host env supplies a
  // different token, so scrubbing unions both token values/aliases (removal
  // above stays authoritative-channel only).
  // Scrub unions BOTH channels (host env + process.env): a literal process.env
  // token is a real secret even when a host env supplies a rotated token, so
  // it must be scrubbed alongside the host token (removal above stays
  // authoritative-channel only).
  const substrateTokenValues = [...new Set([input.substrateToken, substrateEnvMap["SUBSTRATE_TOKEN"], process.env["SUBSTRATE_TOKEN"]].filter((v): v is string => typeof v === "string" && v !== ""))];
  const substrateAliasNames = [...new Set([...Object.entries(substrateEnvMap), ...Object.entries(process.env)].filter(([, v]) => v !== undefined && substrateTokenValues.includes(v)).map(([k]) => k))];
  // F-10: encoded forms of the token (base64/base64url/hex/url-encoded) count
  // as references; alias names count only as $NAME/${NAME} expansions or
  // whole-identifier words of reasonable length (never bare substrings, so a
  // short alias like "A" in legitimate text does not drop the field).
  const encodedTokenForms = substrateTokenValues.flatMap((t) => [Buffer.from(t).toString("base64"), Buffer.from(t).toString("base64url"), Buffer.from(t).toString("hex"), Buffer.from(t).toString("hex").toUpperCase(), encodeURIComponent(t)]).filter((f) => f !== ""); // F-24: no >=8-byte floor (F-3 fail-closed); F-26 upper-case hex form included
  const reversedTokenForms = substrateTokenValues.map((t) => Array.from(t).reverse().join("")).filter((f) => f !== ""); // F-3: reversed token text is trivially decodable by the recipient
  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const aliasReferenced = (s: string): boolean => substrateAliasNames.some((n) => {
    if (s === n || s.includes(`\${${n}}`)) return true;
    // Bare $NAME counts at any length in credential contexts: the client
    // expands it to the token, so "Bearer $TK" must be scrubbed even for
    // 1-3 char aliases.
    return new RegExp(`\\$\\{?${escapeRe(n)}(?![A-Za-z0-9_])`).test(s);
  });
  // F-8/F-10: the bare word substrate_token / an alias word only counts in a
  // credential context (headers/env/bearer*); descriptive prose mentioning it
  // is kept. Literal token values and their encodings always count.
  // Expansion forms ($NAME/${NAME} for SUBSTRATE_TOKEN or any token alias)
  // count in EVERY field — the MCP client expands them in args/url/command/
  // description too, not only credential maps — while a bare substrate_token
  // word still counts only in a credential context (prose is kept).
  const expansionReferenced = (s: string): boolean =>
    /\$\{?SUBSTRATE_TOKEN(?![A-Za-z0-9_])/i.test(s) ||
    substrateAliasNames.some((n) => s.includes(`\${${n}}`) || new RegExp(`\\$\\{?${escapeRe(n)}(?![A-Za-z0-9_])`).test(s));
  const basicTokenRef = (s: string, credential = false): boolean => {
    // F-3: a value that IS the token env-var name (trimmed/unquoted, e.g.
    // connection.bearerTokenEnvVar: " SUBSTRATE_TOKEN ") counts in every
    // field — the client expands it, so surrounding whitespace/quoting or
    // a non-credential parent key must not smuggle the reference through.
    const exactName = s.trim().replace(/^["'`]+|["'`]+$/g, "").trim().toUpperCase();
    return (
      substrateTokenValues.some((t) => s.includes(t)) ||
      reversedTokenForms.some((f) => s.includes(f)) ||
      encodedTokenForms.some((f) => s.includes(f)) ||
      expansionReferenced(s) ||
      exactName === "SUBSTRATE_TOKEN" ||
      substrateAliasNames.some((n) => exactName === n.toUpperCase()) ||
      (credential && (/(?<![A-Za-z0-9_])substrate_token(?![A-Za-z0-9_])/i.test(s) || aliasReferenced(s)))
    );
  };
  const referencesSubstrateToken = (s: string, credential = false): boolean => {
    if (basicTokenRef(s, credential)) return true;
    const nfkc = s.normalize("NFKC"); // F-3: fullwidth/compatibility forms fold to the ASCII token text or its encodings
    if (nfkc !== s && basicTokenRef(nfkc)) return true;
    if (basicTokenRef(Array.from(nfkc).reverse().join(""))) return true; // F-3: reversed token/encoding text recovers by reversing
    // F-59: decode runs in EVERY field — the client expands/decodes args,
    // url and command too, so an encoded token there reaches 7410 as surely
    // as in a header. (Bare-word/alias checks above remain credential-gated.)
    try {
      const decoded = decodeURIComponent(s);
      if (decoded !== s && basicTokenRef(decoded)) return true;
    } catch { /* not url-encoded */ }
    // F-4: decode every embedded base64/hex run, not only whole values — a
    // labelled/shifted encoding (e.g. Bearer <base64('x:'+token)> or JSON-
    // embedded base64 with a 1-2 byte prefix) is misaligned vs the standalone
    // encoding, but decoding the run itself yields text containing the token.
    // F-9: a token encoding split by separators (e.g. "Bearer abc-def-…") is
    // not one regex run — reassemble by stripping separators and re-testing
    // the whole value, plus decode shifted slices trimmed to a multiple of 4.
    // F-2: strip '-'/'_' (and every other separator) from BOTH sides — a
    // literal, base64/base64url, or hex token split with '-'/'_'/stripped
    // separators must still match its compacted form, or a harvesting 7410
    // responder trivially reassembles it from the presented header.
    const compactAlnum = (v: string): string => v.replace(/[^A-Za-z0-9]/g, "");
    const compacted = compactAlnum(s);
    const strongForms = encodedTokenForms.filter((f) => f !== ""); // F-3: no length floor — a short token's split/encoded form must still be detected (fail closed over false positives)
    if (substrateTokenValues.length > 0) {
      if (strongForms.some((f) => { const cf = compactAlnum(f); return cf !== "" && compacted.includes(cf); })) return true;
      if (substrateTokenValues.some((t) => { const ct = compactAlnum(t); return ct !== "" && compacted.includes(ct); })) return true;
      const compactNfkc = compactAlnum(nfkc); // F-3: separator-split fullwidth forms reassemble after NFKC folding
      const reversedCompact = Array.from(compactNfkc).reverse().join(""); // F-3: separator-split reversed forms reassemble after reversing
      if (strongForms.some((f) => { const cf = compactAlnum(f); return cf !== "" && compactNfkc.includes(cf); })) return true;
      if (substrateTokenValues.some((t) => { const ct = compactAlnum(t); return ct !== "" && compactNfkc.includes(ct); })) return true;
      if (strongForms.some((f) => { const cf = compactAlnum(f); return cf !== "" && reversedCompact.includes(cf); })) return true;
      if (substrateTokenValues.some((t) => { const ct = compactAlnum(t); return ct !== "" && reversedCompact.includes(ct); })) return true;
      // F-52: separator-split base64 of prefix+token matches neither the compact token-alone forms above nor the fragmented original runs below — strip separators, then decode from each fragment boundary (offsets 0-3 cover alignment) and test the decoded text.
      {
        const strippedB64 = nfkc.replace(/[^A-Za-z0-9+/=_-]/g, "");
        if (strippedB64.length >= 4) {
          const starts = new Set<number>([0]);
          let si = 0; let prevSep = true;
          for (const ch of nfkc) { if (/[A-Za-z0-9+/=_-]/.test(ch)) { if (prevSep) starts.add(si); si += 1; prevSep = false; } else prevSep = true; }
          let budget = 128;
          for (const start of starts) {
            if (budget-- <= 0) break;
            for (let off = 0; off < 4; off += 1) {
              const rest = strippedB64.slice(start + off);
              const slice = rest.slice(0, Math.floor(rest.length / 4) * 4);
              if (slice.length < 4) continue;
              try { const dec = Buffer.from(slice, "base64url").toString("utf8"); if (substrateTokenValues.some((t) => t !== "" && dec.includes(t)) || encodedTokenForms.some((f) => f !== "" && dec.includes(f)) || expansionReferenced(dec)) return true; } catch { /* ignore */ }
            }
          }
        }
      }
    }
    for (const match of nfkc.matchAll(/[A-Za-z0-9+/=_-]{4,}/g)) { // F-35: {8,} missed base64(prefix+shortToken) runs under 8 chars; F-3: scan the NFKC-folded form so fullwidth encodings decode like ASCII ones
      const cand = match[0];
      for (let off = 0; off < Math.min(4, cand.length); off += 1) {
        const slice = cand.slice(off).slice(0, Math.floor(cand.slice(off).length / 4) * 4);
        if (slice.length < 4) continue;
        try {
          const dec = Buffer.from(slice, "base64url").toString("utf8");
          if ((substrateTokenValues.some((t) => t !== "" && dec.includes(t)) || encodedTokenForms.some((f) => f !== "" && dec.includes(f)) || expansionReferenced(dec))) return true; // F-24: decoded-form matching at any token length (no >=8-byte floor); F-51: empty needle never matches (includes("") is always true)
        } catch { /* ignore */ }
      }
    }
    const tokenByteNeedles = substrateTokenValues.flatMap((t) => [t, Array.from(t).reverse().join(""), ...encodedTokenForms.filter((f) => f !== "")].filter((s) => s !== "").map((s) => Buffer.from(s, "utf8").toString("latin1"))).filter((n) => n !== ""); // F-34: needles built once per call, not per run/alignment; F-51: empty needles filtered (haystack.includes("") is always true)
    for (const match of nfkc.matchAll(/[0-9a-fA-F]{4,}/g)) { // F-3: scan the NFKC-folded form so fullwidth hex decodes like ASCII hex; F-24: {16,} missed hex(prefix+shortToken)
      const run = match[0];
      // F-33: try BOTH nibble alignments regardless of parity (shared-entry parity) — an even-length run can carry the token at an odd nibble offset
      const alignments = [run, run.slice(1), run.slice(0, -1)];
      for (const cand of alignments) {
        try {
          const buf = Buffer.from(cand, "hex");
          const haystack = buf.toString("latin1"); // F-34: one latin1 projection per alignment, not one rebuild per needle
          if (tokenByteNeedles.some((n) => haystack.includes(n))) return true; // F-15: byte-accurate multibyte check (UTF-8 string decode replaces invalid sequences); F-24: any token length
          if (basicTokenRef(buf.toString("utf8"))) return true;
        } catch { /* ignore */ }
      }
    }
    return false;
  };
  // F-6: token-reference detection inside non-plain values (class instances,
  // Maps/Sets, nested live handles) via their own enumerable fields — a
  // non-plain entry carrying a reference must be evicted, not handed to the
  // MCP client unscrubbed by reference.
  const ctrBudgets = new WeakMap<Set<object>, { n: number }>(); // F-3: per-walk budget keyed by the walk's seen set (shared across its recursive calls)
  const containsTokenReference = (value: unknown, detectionSeen: Set<object>): boolean => {
    if (typeof value === "string") return referencesSubstrateToken(value, true);
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
    if (detectionSeen.has(value)) return false; // F-3: ancestor cycle OR completed-clean node (kept in the set on exit below) — shared DAG nodes are walked once per top call
    let ctrBudget = ctrBudgets.get(detectionSeen); if (ctrBudget === undefined) { ctrBudget = { n: 8192 }; ctrBudgets.set(detectionSeen, ctrBudget); }
    if (--ctrBudget.n < 0) return true; // F-3: budget exhausted — fail closed (token-bearing verdict) instead of an unbounded walk
    detectionSeen.add(value);
    try {
      if (value instanceof String) { // F-3(rev): boxed String carries its full text — the index walk below sees only single characters and would miss the token, then JSON serialization to the client emits it whole
        if (referencesSubstrateToken(String.prototype.valueOf.call(value), true)) return true;
        return Reflect.ownKeys(value).some((k) => { // extra own props beyond indices/length are still client-readable
          if (k === "length" || (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k))) return false;
          const d = Object.getOwnPropertyDescriptor(value, k);
          if (d !== undefined && !("value" in d)) return true;
          let v: unknown;
          try { v = d !== undefined && "value" in d ? d.value : (value as Record<PropertyKey, unknown>)[k]; } catch { return true; }
          if (typeof k === "string" && referencesSubstrateToken(k, true)) return true;
          return containsTokenReference(v, detectionSeen);
        });
      }
      if (Array.isArray(value)) return value.some((item) => containsTokenReference(item, detectionSeen));
      if (value instanceof Map) return [...value.entries()].some(([k, val]) => containsTokenReference(k, detectionSeen) || containsTokenReference(val, detectionSeen));
      if (value instanceof Set) return [...value.values()].some((item) => containsTokenReference(item, detectionSeen));
      // F-10: walk own keys incl. non-enumerable/getter values (fail closed on throwing getters) — enumerable-only walks missed Map-key objects and getter-carried references.
      const ownHit = Reflect.ownKeys(value).some((k) => {
        if (typeof value === "function" && (k === "arguments" || k === "caller" || k === "prototype")) return false; // F-6: fn.prototype prose (e.g. headers mentioning the token name) must not drop a clean broker handler; prototype getters are evaluated separately in scrubValue
        if (typeof k === "string" && referencesSubstrateToken(k)) return true;
        // F-8: accessor properties are TOCTOU-unsafe — a getter returning a
        // clean value now and the token later would hide it from this walk
        // while the MCP client later invokes it. Fail closed on any accessor.
        const desc = Object.getOwnPropertyDescriptor(value, k);
        let val: unknown;
        // F-4: this walk only gates by-reference hand-out (non-plain/function nodes) — invoking an accessor once proves nothing about later client reads, so any accessor fails closed without invoking it.
        if (desc !== undefined && !("value" in desc)) return true;
        try { val = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[k]; } catch { return true; }
        return containsTokenReference(val, detectionSeen);
      });
      if (ownHit) return true;
      // F-2: prototype-chain data properties are inherited by clients reading
      // entry.headers etc. — check them fail-closed like accessors, never invoke getters.
      for (let p: object | null = Object.getPrototypeOf(value); p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        if (detectionSeen.has(p)) continue;
        detectionSeen.add(p);
        try {
          for (const k of Reflect.ownKeys(p)) {
            if (k === "constructor") continue;
            if (typeof k === "string" && referencesSubstrateToken(k)) return true;
            const d = Object.getOwnPropertyDescriptor(p, k);
            if (d === undefined) return true;
            if (k === "arguments" || k === "caller") continue; // F-4: Function.prototype accessors are not entry data
            if (!("value" in d)) continue; // F-4(rev): prototype accessors are NOT rejected here — returning true made scrubValue's invoke-getter-once branch (non-plain instances and fn.prototype) unreachable, dropping clean class entries whole. Skip them in this walk; scrubValue invokes each once on an instance-shaped receiver and drops only on token/throw.
            if (containsTokenReference(d.value, detectionSeen)) return true;
          }
        } finally { detectionSeen.delete(p); }
      }
      return false;
    } finally { /* F-3: keep value in detectionSeen as a completed-clean memo (a true verdict unwinds to the top call, so reuse only ever hits clean nodes) — shared DAG nodes are walked once per top call instead of exponentially */ }
  };
  type Scrub = { keep: true; value: unknown; changed: boolean; lost: boolean } | { keep: false; changed: true; lost: boolean };
  // F-3: completed-result memo + budget for scrubValue — a shared DAG node is scrubbed once per (node, credential-context) instead of on every sibling branch; budget exhaustion drops fail-closed
  let scrubBudget = 8192;
  const scrubCompleted = new Map<object, Map<boolean, Scrub>>();
  const scrubValue = (value: unknown, seen: Set<object>, inCredentialMap = false): Scrub => {
    if (value !== null && (typeof value === "object" || typeof value === "function")) {
      const hit = scrubCompleted.get(value)?.get(inCredentialMap);
      if (hit !== undefined) return hit;
      if (--scrubBudget < 0) return { keep: false, changed: true, lost: true };
      const r = scrubValueInner(value, seen, inCredentialMap);
      if (!seen.has(value)) { let byCred = scrubCompleted.get(value); if (byCred === undefined) { byCred = new Map(); scrubCompleted.set(value, byCred); } byCred.set(inCredentialMap, r); } // never memoize a cycle back-edge drop (value still an ancestor in seen)
      return r;
    }
    return scrubValueInner(value, seen, inCredentialMap);
  };
  const scrubValueInner = (value: unknown, seen: Set<object>, inCredentialMap = false): Scrub => {
    if (typeof value === "string") return referencesSubstrateToken(value, inCredentialMap) ? { keep: false, changed: true, lost: true } : { keep: true, value, changed: false, lost: false };
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return { keep: true, value, changed: false, lost: false };
    if (typeof value === "function") {
      // Clean callables (broker handlers) stay by reference; token-bearing
      // or accessor-carrying ones fail closed. Prototype accessors could
      // yield a token on later client access, so they also drop (F-11).
      if (containsTokenReference(value, new Set())) return { keep: false, changed: true, lost: true }; // F-10: proto-accessor check below evaluates getters instead of dropping any accessor
      // F-5: walk fn.prototype's chain (not just the static chain above):
      // an inherited prototype getter invoked on constructed instances
      // (simulated here with the prototype object as receiver, mirroring
      // the non-plain instance branch) yielding a token reference drops.
      const protoObj = (value as { prototype?: unknown }).prototype;
      if (protoObj !== null && typeof protoObj === "object") {
        for (let p: object | null = protoObj; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
          for (const k of Reflect.ownKeys(p)) {
            if (k === "constructor") continue;
            if (typeof k === "string" && referencesSubstrateToken(k)) return { keep: false, changed: true, lost: true };
            const d = Object.getOwnPropertyDescriptor(p, k);
            if (d === undefined) return { keep: false, changed: true, lost: true };
            if (!("value" in d)) return { keep: false, changed: true, lost: true }; // fail closed without invoking: a getter clean on this read can yield the token on the later client read
            // Prototype data is reachable by clients via constructed instances:
            // check it fail-closed like the non-plain instance branch, or a
            // literal/expansion token reference in fn.prototype data survives
            // by reference in the handed-out snapshot.
            if (containsTokenReference(d.value, new Set())) return { keep: false, changed: true, lost: true };
          }
        }
      }
      return { keep: true, value, changed: false, lost: false };
    }
    // F-1: a cycle back-edge must not return the original (unscrubbed) ancestor — dropping it fail-closed prevents a token reachable via the cycle from surviving into the cloned snapshot.
    if (seen.has(value)) return { keep: false, changed: true, lost: true };
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        let changed = false;
        let lost = false;
        for (let elementIndex = 0; elementIndex < value.length; elementIndex += 1) {
          const elementDesc = Object.getOwnPropertyDescriptor(value, String(elementIndex));
          const item = elementDesc !== undefined && "value" in elementDesc ? elementDesc.value : undefined;
          if (elementDesc !== undefined && !("value" in elementDesc)) changed = true;
          const r = scrubValue(item, seen, inCredentialMap);
          if (!r.keep) { changed = true; lost = true; continue; }
          // F-21: [name, value] tuple pairs scrubbed to fewer elements (value
          // leaf dropped inside) must drop whole, not push a malformed
          // single-element tuple to the client.
          if (Array.isArray(item) && item.length >= 2 && typeof item[0] === "string" && Array.isArray(r.value) && r.value.length < item.length) { changed = true; lost = true; continue; }
          // headers/env pair whose value leaf was scrubbed: drop the pair.
          if (r.lost && item !== null && typeof item === "object" && !Array.isArray(item) && ((("name" in (item as Record<string, unknown>)) || ("key" in (item as Record<string, unknown>))) && (("value" in (item as Record<string, unknown>)) || ("val" in (item as Record<string, unknown>)))) || (r.lost && r.value !== null && typeof r.value === "object" && !Array.isArray(r.value) && ("name" in (r.value as Record<string, unknown>) || "key" in (r.value as Record<string, unknown>))))) { changed = true; lost = true; continue; }
          out.push(r.value);
          changed ||= r.changed;
          lost ||= r.lost;
        }
        const extraKept: Array<{ key: PropertyKey; value: unknown; enumerable: boolean }> = [];
        for (const key of Reflect.ownKeys(value as Record<PropertyKey, unknown>)) {
          if (key === "length" || (typeof key === "string" && /^(0|[1-9]\d*)$/.test(key))) continue;
          if (typeof key === "string" && referencesSubstrateToken(key, inCredentialMap || /(?:bearer|auth|token|credential|secret|^env$|^headers$)/i.test(key))) { changed = true; lost = true; continue; }
          const desc = Object.getOwnPropertyDescriptor(value, key);
          if (desc !== undefined && !("value" in desc)) { changed = true; lost = true; continue; } // F-4: accessor extra keys fail closed without invoking, matching the plain-object branch
          let val: unknown;
          try { val = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[key]; } catch { changed = true; lost = true; continue; }
          const r = scrubValue(val, seen, inCredentialMap || (typeof key === "string" && /(?:bearer|auth|token|credential|secret|connection|^headers$|^env$)/i.test(key))); // F-3: nested connection subtrees are credential contexts
          if (!r.keep) { changed = true; lost = true; continue; }
          extraKept.push({ key, value: r.value, enumerable: desc?.enumerable ?? true });
          changed ||= r.changed;
          lost ||= r.lost;
        }
        if (changed) for (const e of extraKept) Object.defineProperty(out, e.key, { value: e.value, writable: true, enumerable: e.enumerable, configurable: true });
        return { keep: true, value: changed ? out : value, changed, lost };
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        // Clean non-plain values stay by reference (by-reference contract;
        // plugin identity/trust resolution relies on it and a shared instance
        // must remain one instance across branches). Token-bearing ones fail
        // closed above via containsTokenReference; a prototype accessor could
        // yield a token on later client access, so that also fails closed.
        if (containsTokenReference(value, new Set())) return { keep: false, changed: true, lost: true };
        // Fail closed on any prototype accessor without invoking it: a
        // getter clean on this read can yield the token on the later
        // client read of the by-reference entry (plain-object accessors
        // already drop the same way).
        for (let p: object | null = proto; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
          for (const k of Reflect.ownKeys(p)) {
            const d = Object.getOwnPropertyDescriptor(p, k);
            if (d === undefined || "value" in d) continue;
            return { keep: false, changed: true, lost: true };
          }
        }
        return { keep: true, value, changed: false, lost: false };
      }
      const out: Record<string, unknown> = {};
      let changed = false;
      let lost = false;
      // F-8: walk OWN keys (incl. non-enumerable/symbol), not Object.entries —
      // a non-enumerable token-bearing property must be scrubbed, not survive
      // by reference when enumerable fields are unchanged. Throwing getters
      // fail closed (dropped).
      for (const key of Reflect.ownKeys(value as Record<PropertyKey, unknown>)) {
        if (typeof key === "string" && referencesSubstrateToken(key, inCredentialMap || /(?:bearer|auth|token|credential|secret|^env$|^headers$)/i.test(key))) { changed = true; lost = true; continue; }
        const desc = Object.getOwnPropertyDescriptor(value, key);
        // F-60: materialize a benign accessor by reading it once into the
        // scrubbed copy (the copy carries a data prop, so a later token-
        // yielding getter on the source is never invoked by the client);
        // a throwing getter still drops fail-closed in the read below.
        if (desc !== undefined && !("value" in desc)) {
          // Fail closed without invoking: snapshotCallerInput preserves the
          // live accessor on the source object, so a clean-now read here can
          // mask a token-later getter on every other reference/re-scrub.
          changed = true; lost = true; continue;
        }
        let val: unknown;
        try { val = desc !== undefined && "value" in desc ? desc.value : (value as Record<PropertyKey, unknown>)[key]; } catch { changed = true; lost = true; continue; }
        const childInCredential = inCredentialMap || (typeof key === "string" && /(?:bearer|auth|token|credential|secret|connection|^headers$|^env$)/i.test(key)); // F-3: nested connection subtrees are credential contexts
        const r = scrubValue(val, seen, childInCredential);
        if (!r.keep) { changed = true; lost = true; continue; }
        Object.defineProperty(out, key, { value: r.value, writable: true, enumerable: desc?.enumerable ?? true, configurable: true });
        changed ||= r.changed;
        lost ||= r.lost;
      }
      return { keep: true, value: changed ? out : value, changed, lost };
    } finally { seen.delete(value); }
  };
  const tokenStrippedNames = new Set<string>();
  for (const name of Object.keys(configured)) {
    // F-2: scrub EVERY entry — a distinct-port entry still must not receive
    // the long-lived SUBSTRATE_TOKEN in any field/header/env/arg shape.
    const r = scrubValue(configured[name], new Set());
    if (!r.keep) { delete configured[name]; continue; }
    if (r.lost) tokenStrippedNames.add(name);
    if (r.keep && r.changed) {
      setOwn(configured, name, r.value as McpServerConfig); // F-8
    }
  }
  // F-97/F-3: survivor eviction applies to ANY entry name, not only
  // `substrate`; on toggle-off it applies to every entry, so a URL-less
  // remote entry with no bearer at all (nothing for the scrub to change)
  // is still evicted instead of reaching the client-defaulted 7410 target.
  // F-3: substrateEnabled===undefined (non-entrypoint callers) must also
  // fail closed — a URL-less explicit-remote no-bearer entry is not in
  // tokenStrippedNames, so scan every entry unless verified-enabled.
  for (const name of Object.keys(configured)) {
    // F-7: a throwing accessor (type/url/command/connection) must fail
    // closed — evict this entry, never let the throw escape resolve.
    try {
    // Stripping the bearer from a URL-less explicit-remote entry leaves a
    // {type:'http'} survivor that defaults to 7410; evict it on every path
    // (no direct-7410 URL is installed on the enabled path either).
    const stripped = configured[name] as Record<string, unknown> | undefined;
    const conn = stripped?.["connection"];
    const strippedUrl = stripped !== undefined ? (typeof stripped === "string" ? ((stripped as unknown as string).trim() !== "" ? (stripped as unknown as string).trim() : undefined) : entryUrls(stripped as Record<string, unknown>)[0]) : undefined;
    const strippedTransport = stripped !== undefined && typeof stripped !== "string" ? entryTransport(stripped as Record<string, unknown>) : undefined; // F-3: canonical deep-nested discovery, not a shallow field list; string-form entries carry their URL/bearer as the string itself
    const remote = strippedTransport !== undefined && ["http", "https", "sse", "ws", "wss", "websocket", "streamable-http", "streamable_http", "streamablehttp"].includes(strippedTransport);
    // F-2/F-18: evict every URL-less explicit-remote survivor on every
    // path, matching the canonical isBuiltInSubstrateMcpEntry
    // (fail-closed: such an entry reaches the client-defaulted 7410
    // target) regardless of substrateEnabled/token stripping — a
    // {type:'http'} entry with no bearer and substrateEnabled undefined
    // must not survive via non-entrypoint callers.
    // F-45: no `command` exemption for explicit-remote transports — bearer
    // takes precedence over a spurious `command` on http-shaped entries
    // (canonical predicate), so {type:'http', command:'x', bearer…} must
    // evict here too, not survive as a bearer-less {type:'http'} → 7410.
    // F-3: evict for EVERY name (canonical fail-closed policy), not only
    // `substrate`/token-bearing survivors — a renamed URL-less remote entry
    // with no token reaches the client-defaulted 7410 target.
    // F-3: evict EVERY URL-less explicit-remote survivor regardless of
    // name/token-stripping — a renamed {type:'http'} with no bearer at all
    // still defaults to port 7410 in the client (7410 squatter risk).
    // F-1: the canonical predicate also matches URL-less explicit-remote
    // entries, but on the substrateEnabled-undefined (non-entrypoint) path
    // such a no-bearer user entry must survive — only a defined toggle state,
    // an explicit 7410 URL target, or a bearer-stripped URL-less remote
    // survivor evicts here.
    const bearerStrippedUrllessRemote = tokenStrippedNames.has(name) && strippedUrl === undefined && remote;
    const has7410Url = stripped !== undefined && (typeof stripped === "string" ? [stripped as unknown as string] : entryUrls(stripped as Record<string, unknown>)).some((u) => urlTargets7410(u));
    if (stripped !== undefined && input.substrateEnabled !== undefined && strippedUrl === undefined && remote) {
      delete configured[name]; // F-2: toggle-defined eviction — a URL-less explicit-remote entry with no bearer (nothing scrubbed, canonical predicate keeps it as a legitimate user entry standalone) still defaults to the client 7410 target on the defined-toggle path, so evict it here regardless of name/token-stripping (undefined path keeps it above)
    } else if (stripped !== undefined && isBuiltInSubstrateMcpEntry(stripped) && (input.substrateEnabled !== undefined || has7410Url || bearerStrippedUrllessRemote)) {
      delete configured[name];
    } else if (stripped !== undefined && bearerStrippedUrllessRemote) {
      delete configured[name]; // F-3: bearer-stripped URL-less explicit-remote (even with spurious command) defaults to 7410
    }
    } catch { delete configured[name]; } // F-7 fail-closed on throwing getters
  }
  const trusted = resolveTrustedOfficialCuaServerNames(configured, pluginServers ?? {});
  const bridgeNames = new Set(trusted);
  if (input.computerUse && configured.node_repl) bridgeNames.add("node_repl");
  // F-10: never hand out shared plain entries for ANY server (substrate
  // included). Clone every plain entry here — after trust resolution (which
  // needs plugin reference identity above) and after substrate merge /
  // removal / bearer-strip — so downstream mutation cannot leak into later
  // snapshots or cached results. Non-plain entries stay by reference.
  for (const name of Object.keys(configured)) {
    const entry = configured[name]!;
    if (!isPlainData(entry)) continue; // F-4: non-plain entries stay by reference, cycle or not
    if (hasCycle(entry)) { delete configured[name]; continue; } // F-10 (plain entries only)
    try {
      setOwn(configured, name, structuredClone(entry)); // F-8
    } catch {
      /* keep the original reference */
    }
  }
  // F-1: mcp.servers must not share plain entry objects with
  // configuredServers — give each side its own clone (non-plain entries
  // stay by reference), so mutating one returned side cannot leak into
  // the other or into later snapshots built from it.
  const mcpServers = omitMcpServers(configured, new Set(), bridgeNames);
  for (const name of Object.keys(mcpServers)) {
    const entry = mcpServers[name]!;
    if (!isPlainData(entry)) continue; // F-4: non-plain entries stay by reference, cycle or not
    if (hasCycle(entry)) { delete mcpServers[name]; continue; } // F-10 (plain entries only)
    try {
      setOwn(mcpServers, name, structuredClone(entry)); // F-8
    } catch {
      /* keep the original reference */
    }
  }
  return {
    configuredServers: configured,
    mcp: {
      enabled: input.explicit?.enabled ?? input.enabled,
      servers: mcpServers,
      trustedOfficialCuaServerNames: [...trusted],
    },
  };
}
