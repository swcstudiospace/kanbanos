/* oxlint-disable eslint(max-lines) -- Provider/Model 的原子配置生命周期共享一次 Repository 更新边界，拆开会重复顺序与规范化逻辑。 */
import type {
  ModelConfigRules,
  ModelId,
  ProviderConfig,
  ProviderId,
  ProviderTemplateId,
  ProviderConfigRule,
  ProviderTemplateLocale,
} from "./config/index.js";
import {
  ApiKeyAccessConfig,
  ModelConfig,
  ProviderConfigMap,
  ProviderConfig as ProviderConfigValue,
  ProviderTemplateMap,
  resolveProviderTemplateName,
} from "./config/index.js";
import { resolveOwnedOrder } from "./owned-order.js";
import { LOCAL_TEMPLATE_ID } from "./resolver.js";
import type { ModelSelection } from "@kanbanos/shared/model-selection";
import type { ProviderConfigSnapshot, ProviderSource } from "./sources.js";

export interface ProviderConfigLayerSnapshot {
  readonly revision: string;
  readonly providers: ProviderConfigMap;
  readonly providerTemplates?: ProviderTemplateMap;
  readonly models: ModelConfigRules;
  readonly providerOrder?: readonly ProviderId[];
  readonly defaultModelSelection?: ModelSelection;
}

export interface ProviderConfigLayerUpdate {
  readonly providers: ProviderConfigMap;
  readonly providerTemplates?: ProviderTemplateMap;
  readonly models: ModelConfigRules;
  readonly providerOrder?: readonly ProviderId[];
  readonly defaultModelSelection?: ModelSelection;
}

export interface PersonalProviderConfigRepository extends ProviderSource<ProviderConfigLayerSnapshot> {
  update(
    transform: (current: ProviderConfigLayerSnapshot) => ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerSnapshot>;
}

export interface ProviderConfigServiceDependencies {
  readonly kanbanosBuiltinSource: ProviderSource<ProviderConfigLayerSnapshot>;
  readonly personalRepository: PersonalProviderConfigRepository;
}

export interface PersonalProviderCreation {
  readonly providerId: ProviderId;
}

export interface CreatePersonalProviderInput {
  readonly templateId?: ProviderTemplateId;
  readonly providerName?: string;
  readonly locale?: ProviderTemplateLocale;
  readonly initialConfig?: ProviderConfig;
}

/** Facade 提供的 Host 内部成员事实；不得接受 Renderer 自报的模型名单。 */
export interface ProviderModelMembership {
  readonly providerId: ProviderId;
  readonly inheritedModelIds: readonly ModelId[];
  readonly personalRevision: string;
  /** 在 Personal 事务内检查发布快照未过期，不触发网络请求。 */
  readonly assertCurrent: () => void;
}

function assertMembershipCurrent(
  membership: ProviderModelMembership | undefined,
  providerId: ProviderId,
  current: ProviderConfigLayerSnapshot,
): void {
  if (!membership) return;
  membership.assertCurrent();
  if (membership.providerId !== providerId || membership.personalRevision !== current.revision) {
    throw new Error("Provider Settings membership revision conflict");
  }
}

/** Personal 根记录只是覆盖层，不是 Provider 存在性的依据；仅继承 Provider 可按需创建覆盖。 */
function writableProviderOverlay(
  builtin: ProviderConfigLayerSnapshot,
  current: ProviderConfigLayerSnapshot,
  providerId: ProviderId,
): ProviderConfig {
  const provider = current.providers.get(providerId);
  if (provider) return provider;
  if (builtin.providers.has(providerId)) return new ProviderConfigValue({});
  // 已删除的自定义/模板实例没有继承 Provider 身份，迟到操作不能把它复活。
  throw new Error(`Provider 不存在: ${providerId}`);
}

function parseIpv4Groups(hostname: string): readonly number[] | null {
  let candidate = hostname;
  // Canonicalize IPv4 shorthand (octal/hex/integer/short forms) via the
  // WHATWG URL parser before decimal parsing (F-3 anticipated this class):
  // `0177.0.0.1` must classify as 127.0.0.1, not decimal 177.0.0.1.
  // F-5: mirror contracts' shorthand grammar so hex words (`deadbeef`,
  // `1e2`) stay DNS labels in both classifiers, never IP candidates.
  if (
    candidate !== "" &&
    candidate.split(".").every((part) => /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(part))
  ) {
    try {
      const canonical = new URL(`http://${candidate}`).hostname.toLowerCase().replace(/\.+$/, "");
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(canonical)) candidate = canonical;
    } catch {
      // Keep the original candidate; the decimal parse below decides.
    }
  }
  const parts = candidate.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function parseIpv6Groups(hostnameRaw: string): readonly number[] | null {
  let hostname = hostnameRaw;
  // F-1: mirror contracts — dotted tails use the IPv4-shorthand grammar only.
  const dottedTail = hostname.match(
    /((?:0[xX][0-9a-fA-F]+|[0-9]+)(?:\.(?:0[xX][0-9a-fA-F]+|[0-9]+)){3})$/,
  );
  if (dottedTail) {
    const tail = dottedTail[1];
    const tailIndex = dottedTail.index;
    if (tail === undefined || tailIndex === undefined) return null;
    const octets = parseIpv4Groups(tail);
    if (!octets || tailIndex === 0 || hostname[tailIndex - 1] !== ":") return null;
    const [o0, o1, o2, o3] = octets;
    if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) return null;
    const hi = ((o0 << 8) | o1).toString(16);
    const lo = ((o2 << 8) | o3).toString(16);
    hostname = `${hostname.slice(0, tailIndex)}${hi}:${lo}`;
  }
  const halves = hostname.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (half === "") return [];
    const groups = half
      .split(":")
      .map((group) => (/^[0-9a-fA-F]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN));
    return groups.every((group) => !Number.isNaN(group)) ? groups : null;
  };
  const left = parseHalf(halves[0] ?? "");
  const right = halves.length === 2 ? parseHalf(halves[1] ?? "") : null;
  if (!left || (halves.length === 2 && !right)) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - (right?.length ?? 0);
  return missing >= 1 ? [...left, ...Array<number>(missing).fill(0), ...(right ?? [])] : null;
}

function classifyIpv4Octets(octets: readonly number[]): "blocked" | "local" | "other" {
  const [a, b, c] = octets as [number, number, number, number];
  if (
    a === 0 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    (a === 198 && (b === 18 || b === 19))
  ) {
    return "blocked";
  }
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    ? "local"
    : "other";
}

function classifyIpv6Groups(groups: readonly number[]): "blocked" | "local" | "other" {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Combine the base-prefix classification with every embedded
  // classification and take the strictest (blocked > local > other):
  // an ISATAP/NAT64/6to4 embedding of a public IPv4 under a blocked
  // prefix (e.g. fe80::5efe:808:808, ff00::5efe:808:808,
  // 0100::5efe:808:808, fd00::5efe:808:808) must not classify as
  // other/public solely on the embedded address.
  // Base-prefix classifications and embedding classifications are kept in
  // separate lists and combined explicitly at the strictest-wins check
  // below (F-6), never aliased into one mutable array.
  const classifications: ReturnType<typeof classifyIpv4Octets>[] = [];
  const embeddedClassifications: ReturnType<typeof classifyIpv4Octets>[] = [];
  const isUnspecified = groups.every((group) => group === 0);
  const isLoopback =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1;
  if (isUnspecified) {
    // F-15: :: is blocked on both axes (contracts ranges it unspecified);
    // its embedded 0.0.0.0 is not classified separately.
    classifications.push("blocked");
  } else if (isLoopback) {
    // F-15: ::1 is local on the config axis (usable loopback endpoint)
    // while contracts blocks it on the public-egress axis; its embedded
    // 0.0.0.1 is deliberately not classified here so the axes stay
    // explicitly distinct instead of aliasing one classifier's verdict.
    classifications.push("local");
  } else {
    // Base-prefix classification.
    const isEc2Metadata =
      g0 === 0xfd00 &&
      g1 === 0x0ec2 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0 &&
      g6 === 0 &&
      g7 === 0x254;
    if (
      (g0 & 0xffc0) === 0xfe80 ||
      (g0 & 0xffc0) === 0xfec0 ||
      (g0 & 0xff00) === 0xff00 ||
      (g0 & 0xff00) === 0x0100 ||
      (g0 === 0x2001 && g1 === 0x0db8) ||
      isEc2Metadata
    ) {
      classifications.push("blocked");
    } else if ((g0 & 0xfe00) === 0xfc00) {
      classifications.push("local");
    } else {
      classifications.push("other");
    }
    // One embedding table (F-10) for the three ::/96-family forms that
    // embed an IPv4 in the low 32 bits, mirroring contracts'
    // getEmbeddedIpv4BlockReason: IPv4-compatible ::/96 (g5=0),
    // IPv4-mapped ::ffff:0:0/96 (g5=0xffff), and IPv4-translated
    // ::ffff:0:0/96 SIIT (g4=0xffff, g5=0). The forms are mutually
    // exclusive; a single table keeps config-service and contracts from
    // diverging on which embeddings classify.
    const low32Embeddings: readonly boolean[] = [
      g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0,
      g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff,
      g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0,
    ];
    if (low32Embeddings.some(Boolean)) {
      embeddedClassifications.push(classifyIpv4Octets([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]));
    }
  }
  // Transitional embeddings can overlap (e.g. 6to4 2002:a9fe:a9fe:0:0:5efe:808:808
  // embeds a blocked relay in g1,g2 and a public ISATAP tail in g6,g7), so
  // classify every applicable embedding instead of returning on the first branch.
  if (!isUnspecified && !isLoopback) {
    // ISATAP identifier ::0:5efe:a.b.c.d embeds an IPv4 tunnel target; an
    // overlapping transitional form (e.g. a 6to4 prefix) can carry a blocked
    // ISATAP IPv4 even under a global-unicast prefix, so always classify it.
    // F-15: under ordinary global unicast the low 64 bits are a SLAAC
    // IID; only classify ISATAP there for 6to4, avoiding over-blocking
    // legitimate IPv6 providers whose IID tail resembles 0:5efe:a.b.c.d.
    if (g4 === 0 && g5 === 0x5efe && ((g0 & 0xe000) !== 0x2000 || g0 === 0x2002)) {
      embeddedClassifications.push(classifyIpv4Octets([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]));
    }
    // NAT64 well-known 64:ff9b::/96 embeds the IPv4 target in the low 32 bits;
    // on a translation network the dispatcher dials that embedded address, so
    // e.g. 64:ff9b::a9fe:a9fe must classify like 169.254.169.254, not "other".
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      embeddedClassifications.push(classifyIpv4Octets([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]));
    }
    // NAT64 local-use 64:ff9b:1::/48 embeds the IPv4 target at bits 48-79
    // (RFC 6052 /48 layout: g3 is its high 16 bits, g4 its low 16 bits).
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
      embeddedClassifications.push(classifyIpv4Octets([g3 >> 8, g3 & 255, g4 >> 8, g4 & 255]));
    }
    // 6to4 2002::/16 embeds the IPv4 relay in g1,g2; a relay that is a blocked
    // or local IPv4 must not classify as a public "other" IPv6 address.
    if (g0 === 0x2002) {
      embeddedClassifications.push(classifyIpv4Octets([g1 >> 8, g1 & 255, g2 >> 8, g2 & 255]));
    }
    // F-8: 2001::/32 is ordinary global unicast; no Teredo embedding check.
  }
  const combinedClassifications = [...classifications, ...embeddedClassifications];
  if (combinedClassifications.includes("blocked")) return "blocked";
  if (combinedClassifications.includes("local")) return "local";
  return "other";
}

/**
 * Local-endpoint rule shared by the server and the onboarding UI (single copy,
 * exported): only literal loopback/private IPs or `localhost`/`*.localhost`
 * names may be persisted for the local template, regardless of which client
 * calls createPersonalProvider. Other names (.local/.home.arpa/DNS) are
 * rejected because their resolution is attacker-controllable (mDNS/DNS can
 * point them at blocked internal addresses) and cannot be re-checked here.
 * `localhost` is OS-defined loopback, so resolution cannot smuggle fetches
 * off-machine; fetch-time callers must still refuse redirects (see
 * fetchLocalProviderUrl) because a local endpoint can 3xx elsewhere.
 */
function stripHostDecorations(hostnameRaw: string): string {
  // URL.hostname is already bracketless/lowercase for IPv6; strip brackets
  // only as a pair (never independently) and all trailing FQDN dots, so
  // resolvers normalizing `localhost..` cannot diverge from classification.
  let hostname = hostnameRaw.toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.+$/, "");
  return hostname;
}

/** F-67: URL.pathname keeps percent-encoding, so /v1/%2e%2e%2fadmin passes the
 * literal prefix test yet a downstream percent-decoding server normalizes it
 * outside the allowlist. Reject encoded separators/backslashes and any
 * dot-segment that only appears after (repeated) decoding. */
function decodePathFully(pathname: string): string | null {
  // F-4: decode only valid %XX sequences; a bare % or %25 (literal percent
  // in a model name) stays literal instead of failing closed as traversal.
  // Still changing after 32 rounds of valid decoding fails closed (null).
  let decoded = pathname;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < 32; i += 1) {
    let next: string;
    try {
      // F-4: decode %-byte runs as UTF-8 (fatal) instead of per-byte
      // String.fromCharCode, which corrupts multi-byte sequences and
      // lets %ff / overlong forms (%c0%ae) smuggle past control checks
      // divergently from downstream decoders. Invalid UTF-8 fails closed.
      next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        const bytes = new Uint8Array(run.length / 3);
        for (let j = 0; j < bytes.length; j += 1) {
          bytes[j] = parseInt(run.slice(j * 3 + 1, j * 3 + 3), 16);
        }
        return decoder.decode(bytes);
      });
    } catch {
      return null;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return /%[0-9a-f]{2}/i.test(decoded) ? null : decoded;
}

function hasEncodedPathTraversal(pathname: string): boolean {
  if (pathname.includes("\\")) return true;
  // Match the allowlist against the fully decoded path (see
  // assertValidLocalHost), so only encodings that become a "." / ".."
  // segment after (repeated) decoding — including via encoded separators,
  // backslashes, or ";params" — are traversal. Encoded dots/separators
  // inside a segment (e.g. a model name with %2e, %2f, %5c, %20, ;) stay
  // legitimate because the decoded path is what is allowlist-checked.
  const decoded = decodePathFully(pathname);
  // A decoded backslash (%5c) inside a segment is legitimate (e.g. a
  // model name): the segment check below treats "\" as a separator, so
  // only a "." / ".." segment it creates is traversal — mirroring the
  // guardedFetch pin layer.
  if (decoded === null || /[\u0000-\u001f\u007f]/.test(decoded)) return true;
  return decoded
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => {
      const bare = segment.split(";")[0] ?? segment;
      return bare === "." || bare === "..";
    });
}

function assertValidLocalHost(
  value: string,
  options: { allowAnyPath?: boolean; allowAnyPort?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  const hostname = stripHostDecorations(parsed.hostname);
  const ipv4 = parseIpv4Groups(hostname);
  const ipv6 = !ipv4 && hostname.includes(":") ? parseIpv6Groups(hostname) : null;
  const classification = ipv4
    ? classifyIpv4Octets(ipv4)
    : hostname.includes(":")
      ? ipv6
        ? classifyIpv6Groups(ipv6)
        : "blocked"
      : "name";
  // Bare `localhost` and `*.localhost` names are allowed (F-9): RFC 6761
  // reserves the whole `.localhost` tree for loopback, and fetch-time
  // pinning restricts `*.localhost` resolutions to loopback only
  // (127/8 and ::1 in pinFetchTarget — not merely 'local', which also
  // includes private LAN ranges a spoofed DNS answer could claim), so a
  // name resolving off-machine fails closed there instead of being
  // dialed. API keys stay restricted to bare `localhost`/literal
  // loopback (see isLoopbackLocalBaseUrl).
  const isLocalName = hostname === "localhost" || hostname.endsWith(".localhost");
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !hostname ||
    hostname.includes("%") ||
    parsed.username ||
    parsed.password ||
    hostname === "metadata.google.internal" ||
    hostname === "metadata" ||
    hostname === "instance-data" ||
    classification === "blocked" ||
    !(isLocalName || classification === "local")
  ) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  // F-53/F-4: a literal private/loopback host alone is not enough — any
  // port/path would let a guided/imported endpoint aim the backend at
  // internal admin services trusting localhost/LAN. Restrict newly saved
  // local endpoints to well-known local-inference ports and API path
  // prefixes. The effective port includes the scheme default, so an
  // absent port (http 80 / https 443) and an explicit :80/:443 (which URL
  // normalizes away) cannot bypass the allowlist.
  const LOCAL_INFERENCE_PORTS = new Set([
    1234, 4000, 4891, 5000, 5001, 7860, 8000, 8080, 11434, 39281,
  ]);
  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!options.allowAnyPort && !LOCAL_INFERENCE_PORTS.has(effectivePort)) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  if (hasEncodedPathTraversal(parsed.pathname)) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  // Match the allowlist against the fully decoded path, not the raw
  // encoded pathname, so encoded traversal cannot hide outside it.
  // Strict (save/import/guided) bases must name a versioned inference
  // prefix or exactly `/api`; the empty root and `/api/<anything>` (e.g.
  // `/api/admin-action`) are not saveable bases. Persisted bases are
  // grandfathered at fetch time via assertValidLocalHost's allowAny*
  // options instead (see assertValidPersistedLocalBaseUrl).
  const decodedPath = decodePathFully(parsed.pathname) ?? parsed.pathname;
  const localPath = decodedPath.replace(/\/+$/, "");
  if (
    !options.allowAnyPath &&
    !/^(\/(v1|v1beta|anthropic|openai))(\/.*)?$/.test(localPath) &&
    localPath !== "/api"
  ) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  // F-8: normalize the returned URL to the fully decoded path the
  // allowlist was checked against, so a saved base's persisted
  // pathname cannot differ (encoded separators) from the checked path.
  parsed.pathname = decodedPath === "" ? "/" : decodedPath;
  return parsed;
}

export function assertValidLocalBaseUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = assertValidLocalHost(value);
  } catch {
    // F-5: host+path-only label — the raw value may embed credentials/query.
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
}

/**
 * Fetch-time validation for already-persisted local base URLs: host must
 * still be bare `localhost` or a literal local (loopback/private) address
 * (blocked/link-local/metadata targets stay rejected) and the path must
 * not traverse, but any port/path is grandfathered so providers persisted
 * before the save-time allowlist (e.g. http://localhost:1337/v1,
 * http://127.0.0.1:9000/v1) keep working instead of hard-breaking at
 * fetch time. New saves/imports still go through the strict
 * assertValidLocalBaseUrl above; fetch-time callers additionally pin the
 * request origin and configured base path.
 */
export function assertValidPersistedLocalBaseUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = assertValidLocalHost(value, { allowAnyPath: true, allowAnyPort: true });
  } catch {
    // F-5: host+path-only label — the raw value may embed credentials/query.
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  return parsed;
}

/** Canonical form shared with the UI: origin + pathname with trailing slashes stripped. */
export function normalizeLocalBaseUrl(value: string): string | null {
  try {
    // Strict save-time validation (inference ports + versioned prefixes):
    // this is the guided-save/onboarding path, so grandfathered persisted
    // forms (custom/default port, root, /api/*) return null here while
    // fetch-time persisted validation still allows them.
    const parsed = assertValidLocalHost(value);
    if (parsed.search || parsed.hash) return null;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname === "" ? "/" : pathname}`;
  } catch {
    return null;
  }
}

/**
 * Non-local providers must never point at loopback/private/link-local or
 * metadata targets: only blocked hosts were rejected before, so an imported
 * bundle or a non-local createPersonalProvider could aim the backend at
 * internal services (127.0.0.0/8, 10/8, 172.16/12, 192.168/16, localhost).
 */
function assertNotBlockedBaseUrl(value: string | null | undefined): void {
  if (!value) return;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // F-51: fail closed — an unparseable baseUrl must not silently pass.
    throw new Error(`供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  const hostname = stripHostDecorations(parsed.hostname);
  const isLocalName = hostname === "localhost" || hostname.endsWith(".localhost");
  // F-51: mDNS/single-label/internal suffixes are attacker-controllable via
  // DNS rebinding to loopback/link-local; public providers require an FQDN.
  // F-7: ".home"/".corp"/".localdomain" are private-LAN suffixes that must
  // not fall through as public DNS.
  // F-3: single-label (non-IP) hosts are rejected here so save-time matches
  // the fetch-time public-egress hook, which blocks them before DNS
  // resolution — a bare-hostname public provider could never be fetched.
  // (Dotless numeric IPv4 forms parse as IPs above and are unaffected.)
  const isSingleLabelName =
    !hostname.includes(":") && !parseIpv4Groups(hostname) && !hostname.includes(".");
  const isDnsControlledName =
    !hostname.includes(":") &&
    !parseIpv4Groups(hostname) &&
    (hostname.endsWith(".local") ||
      hostname === "home.arpa" ||
      hostname.endsWith(".home.arpa") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".lan") ||
      hostname.endsWith(".home") ||
      hostname.endsWith(".corp") ||
      hostname.endsWith(".localdomain"));
  if (
    hostname === "metadata.google.internal" ||
    hostname === "metadata" ||
    hostname === "instance-data" ||
    isLocalName ||
    isSingleLabelName ||
    isDnsControlledName ||
    hostname.includes("%") ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error(`供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
  const ipv4 = parseIpv4Groups(hostname);
  const classification = ipv4
    ? classifyIpv4Octets(ipv4)
    : hostname.includes(":")
      ? (() => {
          const groups = parseIpv6Groups(hostname);
          return groups ? classifyIpv6Groups(groups) : "blocked";
        })()
      : "name";
  if (classification === "blocked" || classification === "local") {
    throw new Error(`供应商 baseUrl 无效: ${urlLabelForError(value)}`);
  }
}

/**
 * Fetch-time guard for local providers: re-validate the target host and refuse
 * redirects entirely (`redirect: "error"`) so a permitted local endpoint cannot
 * 3xx the backend request to a public or link-local/metadata target. Callers
 * that must follow a redirect must re-validate each hop via
 * assertValidLocalRedirectTarget instead of default following.
 */
export interface PinnedAddress {
  readonly address: string;
  readonly family: number;
}

export interface ProviderFetchOptions {
  /**
   * Per-hop destination check (e.g. DNS/public-egress) applied to the
   * initial URL and every redirect target, literal IPs included. Returning
   * addresses pins the connection to them (F-70). A void return is a
   * validate-only hook honored only for literal-IP (and bare localhost
   * without a dispatcher factory) targets, which fetch plain with no
   * addresses to pin. For DNS names there is no plain-fetch fallback:
   * omitting the hook, returning void/empty, or supplying addresses
   * without createPinnedDispatcher+pinnedFetch all fail closed in
   * pinFetchTarget, because plain fetch would re-resolve DNS at connect
   * time (TOCTOU rebinding to loopback/private addresses). A void/empty
   * return for bare localhost *with* a dispatcher factory likewise
   * fails closed (no fallback loopback pin); only a missing hook falls
   * back to the OS loopback pair for localhost. Addresses returned for
   * `localhost`/`*.localhost` names must be loopback only (127/8, ::1),
   * not merely 'local' (private LAN ranges stay rejected there).
   */
  readonly assertDestination?: (
    url: URL,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<PinnedAddress[] | void> | PinnedAddress[] | void;
  /**
   * F-2: configured local base path (e.g. "/v1" from the provider baseURL).
   * Local redirects — and the initial local request when set — must stay
   * under this path, not merely under any allowlisted inference prefix or a
   * broad /api/* path, so a local endpoint cannot 307 credentials/body to a
   * different same-origin admin path. "" or "/" (root base) has no
   * configured path to pin to (F-4): deriving the pin from the initial
   * request's first segment is tautological for that request and only
   * constrains later redirects relative to the first hop; it must not be
   * presented as a configured pin. Undefined derives the pin from the
   * current/initial request path's first segment ("/" for a root request,
   * failing closed) so local redirects cannot escape it (F-4).
   */
  readonly configuredBasePath?: string;
  /**
   * Origin redirect hops are pinned to (defaults to the initial request
   * origin). Cross-origin redirects are rejected outright — not followed
   * with stripped headers/body — because custom provider headers and
   * method/content-type are not covered by sensitive-header stripping, so
   * a compromised provider could otherwise aim the backend at any public
   * host. The sole documented exception lives in guardedFetch (GitLab Duo
   * rewrite), which validates the *initial* SDK URL before calling here;
   * hops must still stay on that initial origin.
   */
  readonly configuredOrigin?: string;
  /**
   * Build a fetch dispatcher (e.g. undici Agent) whose connect lookup pins
   * the connection to `addresses` while the URL keeps the original hostname,
   * preserving TLS SNI/certificate verification and virtual-host routing.
   * Without it, HTTPS DNS targets fail closed instead of rewriting the
   * hostname to an IP literal (which breaks SNI/cert checks).
   */
  readonly createPinnedDispatcher?: (
    target: URL,
    addresses: readonly PinnedAddress[],
  ) => Promise<unknown> | unknown;
  /**
   * F-5: fetch implementation that honors `dispatcher` (undici fetch).
   * Spec-compliant global fetch may drop the `dispatcher` init field, which
   * would silently lose DNS pinning; when a dispatcher is present this is
   * used instead of global fetch.
   */
  readonly pinnedFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 无 dispatcher（字面量 IP 等无需钉 DNS）时的出口；缺省为 global fetch。 */
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * F-5/F-6: dispatch through the caller-supplied pinnedFetch when a
 * dispatcher is carried. There is deliberately no dynamic `undici`
 * import fallback: this module is also imported by the browser/UI
 * bundle, where a per-hop bundler-dependent import would fail (or
 * resolve differently) at runtime. Callers that create pinned
 * dispatchers must supply pinnedFetch (model-execution does);
 * pinFetchTarget fails closed at pin time when they do not, and this
 * throw is the backstop so global fetch can never silently drop the
 * dispatcher and re-resolve unpinned.
 */
async function dispatchFetch(
  url: string,
  init: RequestInit,
  options: ProviderFetchOptions,
): Promise<Response> {
  const dispatcher = (init as RequestInit & { dispatcher?: unknown }).dispatcher;
  if (dispatcher !== undefined) {
    // F-7: dispatchFetch never spools for redirect replay — that is
    // normalizeProviderInit's job, and every in-repo caller reaches here
    // with redirect overridden to "manual" (follow-mode loops, already
    // spool-wrapped) or manual/error passthrough. A follow-mode streaming
    // body here bypassed normalizeProviderInit (only possible via direct
    // pinFetchTarget callers); fail closed instead of silently losing
    // replay when the Request-flattening below copies source.body.
    {
      const redirectMode = (init as RequestInit).redirect ?? "follow";
      const bodyValue = (init as RequestInit).body as unknown;
      // F-1: a plain init with a stream body and no explicit method is
      // body-bearing by intent (normalizeProviderInit spools it); it must
      // not be read as GET here or the follow-mode guard is bypassed and
      // the Request-flattening below loses the body on redirect replay.
      const method =
        (init as RequestInit).method?.toUpperCase() ??
        (bodyValue instanceof ReadableStream ? "POST" : "GET");
      if (
        redirectMode === "follow" &&
        bodyValue instanceof ReadableStream &&
        method !== "GET" &&
        method !== "HEAD"
      ) {
        throw new Error("供应商请求 body 无法重放: 流式 body 未经重放预处理");
      }
    }
    // F-9: undici fetch reads dispatcher from a plain init object, not an
    // expando on a Request; flatten Request inputs so pinning is not lost.
    if (typeof Request !== "undefined" && init instanceof Request) {
      // F-4: pass the Request itself (dispatcher attached as expando) to
      // pinnedFetch. Flattening it with plain.body = init.body hands over
      // a stream locked/disturbed by this Request, which undici cannot
      // read; undici fetch extracts the body from a Request input/init
      // through its internal state instead. Extension expandos
      // (scheduler/priority/window/duplex/proxy) ride along on the object.
      try {
        (init as RequestInit & { dispatcher?: unknown }).dispatcher = dispatcher;
      } catch {
        // Read-only accessor; withInitOverrides already attached it.
      }
      // F-4 (round 2): hand pinnedFetch a plain init carrying the
      // spool-wrapped body and dispatcher — never the Request itself:
      // undici fetch treats a Request passed as init as a RequestInit
      // dictionary, copying/teeing its body stream instead of consuming
      // it through internal state, and the dispatcher expando can be lost.
      if (!options.pinnedFetch)
        throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${urlLabelForError(url)}`);
      const source = init as Request & Record<string, unknown>;
      const plainInit: RequestInit & Record<string, unknown> = {
        method: source.method,
        // F-10: copy headers so pinnedFetch cannot mutate the caller's
        // shared Headers instance through the flattened init.
        headers: new Headers(source.headers),
        signal: source.signal ?? undefined,
        redirect: source.redirect,
        credentials: source.credentials,
        cache: source.cache,
        mode: source.mode,
        referrer: source.referrer,
        referrerPolicy: source.referrerPolicy,
        integrity: source.integrity,
        keepalive: source.keepalive,
        dispatcher,
      };
      const bodyValue = source.body ?? undefined;
      if (bodyValue != null) plainInit.body = bodyValue;
      for (const key of ["scheduler", "priority", "window", "proxy", "duplex"] as const) {
        const value = source[key];
        if (value !== undefined && plainInit[key] === undefined)
          (plainInit as Record<string, unknown>)[key] = value;
      }
      for (const key of Object.keys(source)) {
        // F-6: never copy a caller-forged dispatcher/duplex expando; the pinned
        // dispatcher above and the stream-derived duplex below win.
        if (key === "dispatcher" || key === "duplex") continue;
        if (!(key in plainInit)) plainInit[key] = source[key];
      }
      if (bodyValue instanceof ReadableStream && plainInit.duplex === undefined) {
        plainInit.duplex = "half";
      }
      if ((plainInit as { dispatcher?: unknown }).dispatcher !== dispatcher) {
        throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${urlLabelForError(url)}`);
      }
      return options.pinnedFetch(url, plainInit as RequestInit);
    }
    if (options.pinnedFetch) return options.pinnedFetch(url, init);
    throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${urlLabelForError(url)}`);
  }
  // 缺省 global fetch 必须以 `fetch(...)` 形式调用；`(a ?? fetch)(...)` 在部分运行时会抛 Illegal invocation。
  return options.fetchImpl ? options.fetchImpl(url, init) : fetch(url, init);
}

function isIpLiteralHost(hostnameRaw: string): boolean {
  const hostname = stripHostDecorations(hostnameRaw);
  return Boolean(parseIpv4Groups(hostname)) || hostname.includes(":");
}

/**
 * F-2: bounded spool for redirect replay of streaming bodies. The body is
 * passed through to fetch untouched (no tee up front, so an unread branch
 * never buffers a copy of every chunk); chunks are only recorded into this
 * spool up to MAX_REPLAYABLE_STREAM_BODY_BYTES, after which recording stops
 * and replay fails closed instead of growing memory without bound.
 */
const MAX_REPLAYABLE_STREAM_BODY_BYTES = 8 * 1024 * 1024;

interface StreamBodyReplaySpool {
  chunks: Uint8Array[];
  byteLength: number;
  overflowed: boolean;
  ended: boolean;
  failed: boolean;
  cancelled: boolean;
  reader: ReadableStreamDefaultReader<Uint8Array>;
}

function appendToReplaySpool(spool: StreamBodyReplaySpool, chunk: Uint8Array): void {
  if (spool.overflowed) return;
  const copy = new Uint8Array(chunk);
  if (spool.byteLength + copy.byteLength > MAX_REPLAYABLE_STREAM_BODY_BYTES) {
    spool.overflowed = true;
    spool.chunks.length = 0;
    spool.byteLength = 0;
    return;
  }
  spool.chunks.push(copy);
  spool.byteLength += copy.byteLength;
}

/** Wrap a streaming body so fetch pulls it directly while the spool records a bounded copy for replay. */
function wrapStreamBodyForReplay(source: ReadableStream<Uint8Array>): {
  body: ReadableStream<Uint8Array>;
  spool: StreamBodyReplaySpool;
} {
  if (source.locked) throw new Error("供应商请求 body 已被消费");
  const reader = source.getReader();
  const spool: StreamBodyReplaySpool = {
    chunks: [],
    byteLength: 0,
    overflowed: false,
    ended: false,
    failed: false,
    cancelled: false,
    reader,
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (spool.cancelled) {
        try {
          controller.close();
        } catch {
          // Already closed/errored by the consumer; nothing to do.
        }
        return;
      }
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (error) {
        spool.failed = true;
        controller.error(error);
        return;
      }
      if (result.done) {
        spool.ended = true;
        controller.close();
        return;
      }
      appendToReplaySpool(spool, result.value);
      controller.enqueue(result.value);
    },
    async cancel(reason) {
      spool.cancelled = true;
      await reader.cancel(reason);
    },
  });
  return { body, spool };
}

/** Native Request merge (F-75): preserves every RequestInit field; streaming bodies pass through spool-wrapped for bounded redirect replay (F-2). */
function normalizeProviderInit(
  url: string,
  init: RequestInit | Request,
): { init: RequestInit; reusableBody?: StreamBodyReplaySpool } {
  if (typeof Request === "undefined" || !(init instanceof Request)) {
    const plain = init as RequestInit;
    const method = plain.method?.toUpperCase();
    // F-14: spool decision is redirect-mode independent — the fetch loops
    // force `manual` before dispatch (or pass through), and pin/rebuild
    // hops may rebuild the init, so every streaming body is spool-wrapped
    // here instead of trusting the caller-supplied redirect value.
    // F-9: an undefined method with a stream body is a body-bearing
    // request by intent (fetch would default it to GET and error), so
    // spool it too instead of keying only on an explicit method.
    if (plain.body instanceof ReadableStream && method !== "GET" && method !== "HEAD") {
      const wrapped = wrapStreamBodyForReplay(plain.body as ReadableStream<Uint8Array>);
      return {
        init: { ...plain, body: wrapped.body, duplex: "half" } as RequestInit & { duplex: "half" },
        reusableBody: wrapped.spool,
      };
    }
    return { init: plain };
  }
  if (init.bodyUsed) throw new Error("供应商请求 body 已被消费");
  const sourceBody: unknown = init.body ?? undefined;
  // F-14: spool regardless of caller redirect mode (see plain branch).
  const needsSpool =
    sourceBody instanceof ReadableStream && init.method !== "GET" && init.method !== "HEAD";
  // F-1: never rebuild via `new Request(url, request)` / `new Request(request, …)`:
  // constructing a Request from another Request tees its stream body, and the
  // unread tee branch buffers every chunk the fetch branch pulls, unbounded —
  // the spool bound cannot cap a branch it never sees. When nothing must
  // change (same URL, no spool), pass the caller's Request through untouched.
  if (!needsSpool && url === init.url) {
    return { init: init as unknown as RequestInit };
  }
  let reusableBody: StreamBodyReplaySpool | undefined;
  let body: unknown = sourceBody;
  if (needsSpool) {
    // Wrap the source stream directly (single pass-through reader, bounded
    // spool); the plain rebuild below feeds fetch from the wrapper only.
    const wrapped = wrapStreamBodyForReplay(sourceBody as ReadableStream<Uint8Array>);
    reusableBody = wrapped.spool;
    body = wrapped.body;
  }
  const plainInit: RequestInit & { [key: string]: unknown } = {
    method: init.method,
    headers: init.headers,
    signal: init.signal ?? undefined,
    redirect: init.redirect,
    credentials: init.credentials,
    cache: init.cache,
    mode: init.mode,
    referrer: init.referrer,
    referrerPolicy: init.referrerPolicy,
    integrity: init.integrity,
    keepalive: init.keepalive,
  };
  if (body !== undefined) plainInit.body = body as RequestInit["body"];
  if (body instanceof ReadableStream) plainInit.duplex = "half";
  // F-2: return the plain init (never `new Request(url, plainInit)`):
  // constructing a Request from a stream body locks/disturbs that stream,
  // so a second pin/redirect rebuild passing `request.body` onward tears
  // it. A plain init passes the (spool-wrapped) stream through untouched
  // as the single consumer, and fetch(url, plainInit) honors `url`.
  for (const key of ["scheduler", "priority", "window", "proxy", "duplex"] as const) {
    try {
      const value = (init as unknown as Record<string, unknown>)[key];
      if (value !== undefined && plainInit[key] === undefined)
        (plainInit as Record<string, unknown>)[key] = value;
    } catch {
      // Read-only accessor; skip.
    }
  }
  if (reusableBody) plainInit.duplex = "half";
  return { init: plainInit as RequestInit, reusableBody };
}

/** Apply init overrides without flattening a Request: rebuild via the
 * Request constructor (preserving body/unknown fields) and re-attach any
 * dispatcher offset, which undici reads from the init object itself. */
function withInitOverrides(
  init: RequestInit,
  overrides: RequestInit & { dispatcher?: unknown },
): RequestInit {
  if (typeof Request === "undefined" || !(init instanceof Request)) {
    const merged = { ...init, ...overrides } as RequestInit & { dispatcher?: unknown };
    // Explicit body stripping on a plain init: drop the key entirely so no
    // downstream Request construction can inherit a body (F-2).
    if (
      Object.prototype.hasOwnProperty.call(overrides, "body") &&
      (overrides as RequestInit).body == null
    ) {
      delete merged.body;
    }
    return merged as RequestInit;
  }
  // F-2: `new Request(source, { body: undefined })` does not reliably clear
  // the source body, so a downgraded GET or cross-origin hop could retain
  // (and leak) it or throw "GET cannot have body". Rebuild from the URL
  // string with a plain init that never inherits the source body.
  if (
    Object.prototype.hasOwnProperty.call(overrides, "body") &&
    (overrides as RequestInit).body == null
  ) {
    const source = init as Request & { scheduler?: unknown; duplex?: unknown };
    const plainInit: RequestInit & { dispatcher?: unknown; [key: string]: unknown } = {
      method: overrides.method ?? source.method,
      headers: overrides.headers ?? source.headers,
      signal: overrides.signal ?? source.signal,
      redirect: overrides.redirect ?? source.redirect,
      credentials: overrides.credentials ?? source.credentials,
      cache: overrides.cache ?? source.cache,
      mode: overrides.mode ?? source.mode,
      referrer: overrides.referrer ?? source.referrer,
      referrerPolicy: overrides.referrerPolicy ?? source.referrerPolicy,
      integrity: overrides.integrity ?? source.integrity,
      keepalive: overrides.keepalive ?? source.keepalive,
    };
    for (const [key, value] of Object.entries(overrides)) {
      if (key !== "body" && !(key in plainInit)) plainInit[key] = value;
    }
    // F-9: preserve priority/window (standard fields outside the
    // whitelist) from overrides or the source Request instead of
    // silently dropping them on every body-strip hop.
    const sourceExt = source as Request & { priority?: unknown; window?: unknown };
    const overrideExt = overrides as RequestInit & { priority?: unknown; window?: unknown };
    const priority = overrideExt.priority ?? sourceExt.priority;
    if (priority !== undefined) (plainInit as Record<string, unknown>).priority = priority;
    const windowValue = overrideExt.window ?? sourceExt.window;
    if (windowValue !== undefined) plainInit.window = windowValue as RequestInit["window"];
    // F-2: return a plain init (never new Request(source.url,...)): the
    // source may carry a stream, and Request construction locks/disturbs
    // it. Dispatcher comes only from overrides, else the init's pinned
    // dispatcher; source expandos never overwrite it. No body is carried.
    for (const key of ["scheduler", "proxy"] as const) {
      const value =
        (overrides as unknown as Record<string, unknown>)[key] ??
        (source as unknown as Record<string, unknown>)[key];
      if (value !== undefined && plainInit[key] === undefined) plainInit[key] = value;
    }
    const pinnedDispatcher =
      overrides.dispatcher ?? (init as RequestInit & { dispatcher?: unknown }).dispatcher;
    if (pinnedDispatcher !== undefined) plainInit.dispatcher = pinnedDispatcher;
    return plainInit as RequestInit;
  }
  // F-1/F-2: return a plain init copied from the source Request's getters
  // — never `new Request(source.url, plainInit)`: passing `source.body`
  // through the Request constructor extracts/locks that stream, so a
  // second pin/redirect rebuild cannot consume it again. The plain init
  // carries the source/wrapper stream untouched (single consumer) and
  // fetch(pinnedUrl, plainInit) honors the pinned URL; later rebuilds
  // are plain spreads that never lock the stream.
  const source = init as Request & { scheduler?: unknown; duplex?: unknown };
  const hasBodyOverride = Object.prototype.hasOwnProperty.call(overrides, "body");
  const bodyValue = hasBodyOverride ? overrides.body : (source.body ?? undefined);
  const plainInit: RequestInit & { [key: string]: unknown } = {
    method: overrides.method ?? source.method,
    headers: overrides.headers ?? source.headers,
    signal: overrides.signal ?? source.signal ?? undefined,
    redirect: overrides.redirect ?? source.redirect,
    credentials: overrides.credentials ?? source.credentials,
    cache: overrides.cache ?? source.cache,
    mode: overrides.mode ?? source.mode,
    referrer: overrides.referrer ?? source.referrer,
    referrerPolicy: overrides.referrerPolicy ?? source.referrerPolicy,
    integrity: overrides.integrity ?? source.integrity,
    keepalive: overrides.keepalive ?? source.keepalive,
  };
  if (bodyValue != null) plainInit.body = bodyValue;
  for (const [key, value] of Object.entries(overrides)) {
    if (key !== "body" && !(key in plainInit)) plainInit[key] = value;
  }
  if (bodyValue instanceof ReadableStream) plainInit.duplex = "half";
  for (const key of ["scheduler", "priority", "window", "proxy"] as const) {
    const value =
      (overrides as unknown as Record<string, unknown>)[key] ??
      (source as unknown as Record<string, unknown>)[key];
    if (value !== undefined && plainInit[key] === undefined)
      (plainInit as Record<string, unknown>)[key] = value;
  }
  if (plainInit.duplex === undefined && source.duplex !== undefined)
    plainInit.duplex = source.duplex;
  const dispatcher = (init as RequestInit & { dispatcher?: unknown }).dispatcher;
  if (dispatcher !== undefined) plainInit.dispatcher = dispatcher;
  if (overrides.dispatcher !== undefined) plainInit.dispatcher = overrides.dispatcher;
  return plainInit as RequestInit;
}

/**
 * F-70 pinning: rewrite a DNS-name URL to the single validated IP literal
 * returned by assertDestination and carry the original authority in the
 * Host header, so fetch() cannot re-resolve to a different (rebound)
 * address. Literal-IP and bare-localhost targets are already pinned.
 */
/**
 * F-85: dispatchers created for one fetch (one per host+address set, reused
 * across that fetch's redirect hops) are owned by that fetch and closed in
 * its `finally`. Undici's graceful `close()` lets an in-flight streaming
 * body drain before sockets close, so it is started without awaiting it
 * here — awaiting before returning the Response would deadlock streaming
 * callers that cannot read the body yet.
 */
/** A manual redirect hop must free its socket before the next pinned hop reuses the per-request dispatcher pool; best-effort so it never masks the redirect. */
async function cancelRedirectResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort disposal.
  }
}

function closePinnedDispatchers(cache: Map<string, unknown> | undefined): void {
  if (!cache) return;
  for (const dispatcher of new Set(cache.values())) {
    try {
      const candidate = dispatcher as { close?: unknown; destroy?: unknown } | null;
      if (typeof candidate?.close === "function") {
        // Graceful close only; never chain destroy() after it — close()
        // settles only once in-flight/streaming sockets drain, and a
        // chained destroy() could then abort a pooled socket. destroy()
        // is reserved for dispatchers with no close() (error disposal,
        // where no request is in flight).
        void Promise.resolve((candidate.close as () => unknown)()).catch(() => undefined);
      } else if (typeof candidate?.destroy === "function") {
        void Promise.resolve((candidate.destroy as () => unknown)()).catch(() => undefined);
      }
    } catch {
      // Best-effort disposal; a broken close must not mask the fetch result.
    }
  }
}

/** F-5/F-85: defer dispatcher close until the response body is done or
 * cancelled. Eager close() on an Agent with an unread streaming body can
 * hang/leak its socket in a fire-and-forget promise and destroys pooled
 * keep-alive sockets a manual-redirect caller would reuse; the wrapped
 * body closes the dispatchers exactly once on completion/cancel. */
function deferPinnedDispatcherCloseUntilBodyDone(
  response: Response,
  cache: Map<string, unknown> | undefined,
): Response {
  if (!cache || cache.size === 0 || !response.body) {
    closePinnedDispatchers(cache);
    return response;
  }
  // F-1: null-body statuses cannot be rebuilt via new Response(stream,{status});
  // return the original (preserving ok/statusText) and close immediately.
  if (
    (response.status >= 100 && response.status < 200) ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
  ) {
    void response.body?.cancel().catch(() => undefined);
    closePinnedDispatchers(cache);
    return response;
  }
  const sourceBody = response.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    closePinnedDispatchers(cache);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        reader ??= sourceBody.getReader();
        const result = await reader.read();
        if (result.done) {
          controller.close();
          closeOnce();
          return;
        }
        controller.enqueue(result.value);
      } catch (error) {
        closeOnce();
        controller.error(error);
      }
    },
    async cancel(reason) {
      closeOnce();
      try {
        await reader?.cancel(reason);
      } catch {
        // Best-effort; close already fired.
      }
    },
  });
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  // A constructed Response cannot carry these via init (url is ""); shadow
  // the prototype getters with the original values so manual-redirect
  // callers still see the final url/redirected/type.
  Object.defineProperties(wrapped, {
    url: { value: response.url, enumerable: true, configurable: true },
    redirected: { value: response.redirected, enumerable: true, configurable: true },
    type: { value: response.type, enumerable: true, configurable: true },
  });
  // F-1: a clone tees the wrapper stream; wrap clone bodies too so whichever
  // branch is consumed drives closeOnce (shared, exactly-once).
  const wrapCloneBody = (clone: Response): Response => {
    if (!clone.body) return clone;
    const cloneSource = clone.body;
    let cloneReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cloneBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          cloneReader ??= cloneSource.getReader();
          const result = await cloneReader.read();
          if (result.done) {
            controller.close();
            closeOnce();
            return;
          }
          controller.enqueue(result.value);
        } catch (error) {
          closeOnce();
          controller.error(error);
        }
      },
      async cancel(reason) {
        closeOnce();
        try {
          await cloneReader?.cancel(reason);
        } catch {}
      },
    });
    const wrappedClone = new Response(cloneBody, {
      status: clone.status,
      statusText: clone.statusText,
      headers: clone.headers,
    });
    Object.defineProperties(wrappedClone, {
      url: { value: clone.url, enumerable: true, configurable: true },
      redirected: { value: clone.redirected, enumerable: true, configurable: true },
      type: { value: clone.type, enumerable: true, configurable: true },
    });
    (wrappedClone as Response & { clone: () => Response }).clone = () =>
      wrapCloneBody(Response.prototype.clone.call(wrappedClone));
    return wrappedClone;
  };
  (wrapped as Response & { clone: () => Response }).clone = () =>
    wrapCloneBody(Response.prototype.clone.call(wrapped));
  return wrapped;
}

/** Host-only label for errors: never interpolates credentials, query, or a path that may embed a path-style credential (F-1/F-2). */
function urlLabelForError(value: string): string {
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(invalid URL)";
  }
}

async function pinFetchTarget(
  ...args: Parameters<typeof pinFetchTargetUnchecked>
): Promise<{ url: string; init: RequestInit; dispatcher?: unknown }> {
  try {
    return await pinFetchTargetUnchecked(...args);
  } catch (error) {
    if (error instanceof Error && args[0]) {
      // Hooks receive `new URL(rawUrl)`, so their errors embed the
      // normalized href (lowercased host, default port dropped,
      // encoding normalized), which may not contain the raw string
      // verbatim. Scrub both forms via the host+path-only label.
      const label = urlLabelForError(args[0]);
      const candidates = new Set<string>([args[0]]);
      try {
        const parsed = new URL(args[0]);
        candidates.add(parsed.href);
        candidates.add(
          `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`,
        );
      } catch {
        // Unparseable target: only the raw candidate above applies.
      }
      let message = error.message;
      for (const candidate of candidates) {
        if (candidate) message = message.split(candidate).join(label);
      }
      if (message !== error.message) throw new Error(message);
    }
    throw error;
  }
}

async function pinFetchTargetUnchecked(
  rawUrl: string,
  init: RequestInit,
  options: ProviderFetchOptions,
  pinOptions: {
    readonly requirePublicAddresses?: boolean;
    readonly requireLocalAddresses?: boolean;
    readonly dispatcherCache?: Map<string, unknown>;
    /**
     * F-7: effective per-hop signal for assertDestination (caller signal
     * combined with the hop deadline). Takes precedence over init.signal
     * so a Request rebuild that dropped the signal cannot lose
     * cancellation; not forwarded to the fetch itself, so a long
     * streaming body is not killed by the hop DNS deadline.
     */
    readonly hopSignal?: AbortSignal;
  } = {},
): Promise<{ url: string; init: RequestInit; dispatcher?: unknown }> {
  const hopSignal = pinOptions.hopSignal ?? init.signal ?? undefined;
  // F-6: a pinned dispatcher without a pinnedFetch can never be honored
  // (global fetch drops `dispatcher`) — fail closed at pin time instead
  // of attempting a bundler-dependent undici import per hop.
  // A dispatcher factory without pinnedFetch cannot pin; DNS-name targets
  // fail closed below instead of falling back to a plain fetch that
  // re-resolves DNS at connect time (TOCTOU rebinding).
  const parsed = new URL(rawUrl);
  const hostname = stripHostDecorations(parsed.hostname);
  // F-6: a zone-id suffix on a non-IPv6 literal (`127.0.0.1%eth0`) is not a
  // DNS name to resolve — fail closed instead of falling through to the
  // DNS branch, where it would be classified by name only.
  // F-17: any zone-id (IPv6 included) fails closed at pin time.
  if (hostname.includes("%")) {
    throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
  }
  // F-4: bare `localhost` is OS-defined loopback — hand it to fetch as-is
  // (trying all OS addresses) instead of resolving it to a single literal
  // (often ::1) that may not match the listening family, and never require
  // a pinned dispatcher for https://localhost. It always fails public.
  const isLocalhostName = hostname === "localhost" || hostname.endsWith(".localhost");
  if (isLocalhostName && pinOptions.requirePublicAddresses) {
    throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
  }
  // F-10: *.localhost without a hook/dispatcher factory hands to fetch as-is
  // (OS loopback) instead of failing closed in the DNS branch.
  if (
    hostname.endsWith(".localhost") &&
    !options.assertDestination &&
    !options.createPinnedDispatcher
  ) {
    const cleanInit =
      typeof Request !== "undefined" && init instanceof Request
        ? withInitOverrides(init, {})
        : { ...(init as RequestInit & { dispatcher?: unknown }) };
    delete (cleanInit as RequestInit & { dispatcher?: unknown }).dispatcher;
    return { url: rawUrl, init: cleanInit };
  }
  if (isIpLiteralHost(hostname) || isLocalhostName) {
    // F-1: literal IPs are already pinned, but a non-local fetch must still
    // refuse a literal loopback/private/blocked address here (defense in
    // depth beyond assertNotBlockedBaseUrl on the URL string).
    let canonicalLiteralHost: string | undefined;
    {
      const isV6 = hostname.includes(":");
      const probe = isV6
        ? parseIpv6Groups(hostname.split("%")[0] ?? hostname)
        : parseIpv4Groups(hostname);
      // F-13: canonical dialed form of the classified literal.
      canonicalLiteralHost = probe
        ? isV6
          ? `[${(probe as readonly number[]).map((g) => g.toString(16).padStart(4, "0")).join(":")}]`
          : (probe as readonly number[]).join(".")
        : undefined;
      const classification = probe
        ? isV6
          ? classifyIpv6Groups(probe)
          : classifyIpv4Octets(probe)
        : "blocked";
      // Defense in depth (unconditional): a blocked/unparseable literal is
      // refused even when no require* flag is set by the caller.
      if (classification === "blocked" && !isLocalhostName) {
        throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
      }
      if (pinOptions.requirePublicAddresses && (isLocalhostName || classification !== "other")) {
        throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
      }
      if (pinOptions.requireLocalAddresses && !isLocalhostName && classification !== "local") {
        throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
      }
    }
    // F-4: literal targets invoke a supplied hook too (validate-only void
    // passes; returned addresses are re-classified below). Localhost with a
    // dispatcher is handled by the pinning block that follows.
    if (hostname !== "localhost" && options.assertDestination) {
      const returned = await options.assertDestination(new URL(rawUrl), {
        signal: hopSignal,
      });
      for (const entry of returned ?? []) {
        if (!isIpLiteralHost(entry.address)) throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        const entryIsV6 = entry.address.includes(":");
        const entryProbe = entryIsV6
          ? parseIpv6Groups(stripHostDecorations(entry.address))
          : parseIpv4Groups(entry.address);
        if (!entryProbe) throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        // F-13: hook-returned addresses must equal the classified literal.
        const entryCanonical = entryIsV6
          ? `[${(entryProbe as readonly number[]).map((g) => g.toString(16).padStart(4, "0")).join(":")}]`
          : (entryProbe as readonly number[]).join(".");
        if (canonicalLiteralHost && entryCanonical !== canonicalLiteralHost) {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
        const entryClassification = entryIsV6
          ? classifyIpv6Groups(entryProbe)
          : classifyIpv4Octets(entryProbe);
        if (entryClassification === "blocked")
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        if (pinOptions.requirePublicAddresses && entryClassification !== "other") {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
        if (pinOptions.requireLocalAddresses && entryClassification !== "local") {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
      }
    } else if (
      hostname === "localhost" &&
      options.assertDestination &&
      !options.createPinnedDispatcher
    ) {
      const returned = await options.assertDestination(new URL(rawUrl), { signal: hopSignal });
      // F-8: an explicit empty address set fails closed like the
      // dispatcher/localhost branch; only a void validate-only hook passes.
      if (returned !== undefined && returned.length === 0) {
        throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
      }
      // Validate-only void passes (bare localhost is OS loopback), but any
      // addresses the hook did return must be loopback only — a hook
      // returning a LAN address must not be silently ignored here.
      for (const entry of returned ?? []) {
        if (!isIpLiteralHost(entry.address) || !isLoopbackHost(entry.address)) {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
      }
    }
    // F-8: bare localhost handed to global fetch re-resolves at connect
    // time (unpinned). When a pinned dispatcher is available, pin it to
    // the validated loopback addresses (from assertDestination, else the
    // OS loopback pair) while keeping the hostname in the URL.
    if (isLocalhostName && options.createPinnedDispatcher) {
      // F-3: fail closed at pin time like the DNS-name branch — a dispatcher
      // without pinnedFetch can never be honoured by global fetch.
      if (!options.pinnedFetch) {
        throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${urlLabelForError(rawUrl)}`);
      }
      const fallback: PinnedAddress[] = [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ];
      let pinnedAddresses: readonly PinnedAddress[] = fallback;
      if (options.assertDestination) {
        const returned = await options.assertDestination(new URL(rawUrl), {
          signal: hopSignal,
        });
        if (!returned || returned.length === 0) {
          throw new Error(`供应商请求 DNS 未钉住校验地址: ${rawUrl}`);
        }
        pinnedAddresses = returned;
      }
      // F-3: re-validate pinned addresses here too, as in the literal-IP
      // and DNS-name branches — a hook returning e.g. 169.254.169.254 for
      // localhost must fail closed instead of being dialed.
      for (const entry of pinnedAddresses) {
        if (!isIpLiteralHost(entry.address)) throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        const entryIsV6 = entry.address.includes(":");
        const entryProbe = entryIsV6
          ? parseIpv6Groups(stripHostDecorations(entry.address))
          : parseIpv4Groups(entry.address);
        if (!entryProbe) throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        const entryClassification = entryIsV6
          ? classifyIpv6Groups(entryProbe)
          : classifyIpv4Octets(entryProbe);
        if (entryClassification === "blocked")
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        if (pinOptions.requirePublicAddresses && entryClassification !== "other") {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
        if (pinOptions.requireLocalAddresses && entryClassification !== "local") {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
        if (!isLoopbackHost(entry.address)) {
          throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
        }
      }
      const cacheKey = `${parsed.protocol}//${parsed.host}|${pinnedAddresses
        .map((entry) => `${entry.address}/${entry.family}`)
        .join(",")}`;
      let dispatcher = pinOptions.dispatcherCache?.get(cacheKey);
      if (dispatcher === undefined) {
        dispatcher = await options.createPinnedDispatcher(new URL(rawUrl), pinnedAddresses);
        if (dispatcher === undefined || dispatcher === null) {
          throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${rawUrl}`);
        }
        pinOptions.dispatcherCache?.set(cacheKey, dispatcher);
      }
      return {
        url: rawUrl,
        dispatcher,
        init: withInitOverrides(init, { dispatcher } as RequestInit & { dispatcher: unknown }),
      };
    }
    // F-3: literal/localhost paths inject no pinned dispatcher here, so a
    // forged dispatcher expando must be stripped before dispatch.
    const stripForgedDispatcher = (value: RequestInit): RequestInit => {
      const clean =
        typeof Request !== "undefined" && value instanceof Request
          ? withInitOverrides(value, {})
          : { ...(value as RequestInit & { dispatcher?: unknown }) };
      delete (clean as RequestInit & { dispatcher?: unknown }).dispatcher;
      return clean;
    };
    // F-13: dial the canonical validated literal, never the raw shorthand.
    if (canonicalLiteralHost && !isLocalhostName) {
      const canonicalUrl = new URL(rawUrl);
      canonicalUrl.hostname = canonicalLiteralHost;
      const canonicalInit =
        typeof Request !== "undefined" &&
        init instanceof Request &&
        (init as Request).url !== canonicalUrl.toString()
          ? withInitOverrides(init, {})
          : init;
      return { url: canonicalUrl.toString(), init: stripForgedDispatcher(canonicalInit) };
    }
    return { url: rawUrl, init: stripForgedDispatcher(init) };
  }
  const hookPresent = typeof options.assertDestination === "function";
  if (!hookPresent) {
    // Fail closed: omitting assertDestination must never fall back to a
    // plain fetch for DNS names, which re-resolves at connect time
    // (TOCTOU rebinding to blocked addresses) past the hostname check.
    throw new Error(`供应商请求 DNS 未钉住校验地址: ${urlLabelForError(rawUrl)}`);
  }
  const addresses = await options.assertDestination!(new URL(rawUrl), {
    signal: hopSignal,
  });
  if (addresses === undefined || addresses.length === 0) {
    // Fail closed like the no-hook case: a void/empty hook supplies no
    // validated addresses to pin, so plain fetch would re-resolve DNS.
    throw new Error(`供应商请求 DNS 未钉住校验地址: ${rawUrl}`);
  }
  // F-82: re-validate every pinned address itself with the literal
  // classification, not only its parseability — for a non-local fetch a
  // hook returning a blocked/local address (169.254.169.254, 127.0.0.1,
  // fd00:ec2::254, …) must fail closed here instead of trusting the hook.
  for (const address of addresses) {
    if (!isIpLiteralHost(address.address)) throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    const isV6 = address.address.includes(":");
    const probe = isV6
      ? parseIpv6Groups(stripHostDecorations(address.address))
      : parseIpv4Groups(address.address);
    if (!probe) throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    const classification = isV6 ? classifyIpv6Groups(probe) : classifyIpv4Octets(probe);
    if (classification === "blocked") {
      throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    }
    if (pinOptions.requirePublicAddresses && classification !== "other") {
      throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    }
    if (pinOptions.requireLocalAddresses && classification !== "local") {
      throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    }
    // `*.localhost` (and bare localhost routed here) is loopback-only:
    // 'local' also includes private LAN ranges, so a spoofed DNS answer
    // for foo.localhost to e.g. 192.168.1.50 must fail closed, not dial.
    if (
      (hostname === "localhost" || hostname.endsWith(".localhost")) &&
      !isLoopbackHost(address.address)
    ) {
      throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    }
    // F-3: a DNS-name target on the local path must pin loopback-only;
    // 'local' includes private-LAN ranges a rebound answer could claim.
    if (pinOptions.requireLocalAddresses && !isLoopbackHost(address.address)) {
      throw new Error(`供应商请求 DNS 地址无效: ${rawUrl}`);
    }
  }
  if (!options.createPinnedDispatcher || !options.pinnedFetch) {
    // Addresses without a dispatcher/pinnedFetch cannot be pinned:
    // plain fetch would re-resolve DNS at connect time (rebinding).
    throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${rawUrl}`);
  }
  // Both factories are guaranteed present here: the guard above throws
  // when either is missing (fail-closed), so no second condition is needed.
  {
    // Keep the original hostname in the URL so TLS SNI/certificate
    // verification and HTTP virtual-host routing use the DNS authority;
    // the dispatcher pins the actual connection to the validated addresses.
    // F-85: reuse one dispatcher per host+address set across redirect hops
    // of this fetch instead of minting (and leaking) a new Agent per hop.
    const cacheKey = `${parsed.protocol}//${parsed.host}|${addresses
      .map((entry) => `${entry.address}/${entry.family}`)
      .join(",")}`;
    let dispatcher = pinOptions.dispatcherCache?.get(cacheKey);
    if (dispatcher === undefined) {
      dispatcher = await options.createPinnedDispatcher(new URL(rawUrl), addresses);
      if (dispatcher === undefined || dispatcher === null) {
        throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${rawUrl}`);
      }
      pinOptions.dispatcherCache?.set(cacheKey, dispatcher);
    }
    return {
      url: rawUrl,
      dispatcher,
      init: withInitOverrides(init, { dispatcher } as RequestInit & { dispatcher: unknown }),
    };
  }
  // Unreachable: missing dispatcher/pinnedFetch fails closed above.
  // Never rewrite the hostname to a literal IP (breaks TLS SNI/cert
  // and Host routing) and never fall back to unpinned plain fetch.
  throw new Error(`供应商请求 dispatcher 无法兑现 DNS 钉住: ${rawUrl}`);
}

export function isPublicProviderBaseUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.search || parsed.hash || parsed.username || parsed.password) return false;
    assertNotBlockedBaseUrl(parsed.origin + parsed.pathname);
    return true;
  } catch {
    return false;
  }
}

// F-4: a credential crossing strips every non-allowlisted header. A
// denylist keyed on credential keywords misses custom credential headers
// (e.g. X-Access-Key-Id), so only negotiation headers survive a crossing.
const CROSSING_ALLOWED_HEADERS = new Set(["accept", "accept-language"]);

function stripSensitiveHeaders(init: RequestInit): RequestInit {
  if (!init.headers) return init;
  const headers = new Headers(init.headers);
  for (const name of [...headers.keys()]) {
    if (!CROSSING_ALLOWED_HEADERS.has(name.toLowerCase())) headers.delete(name);
  }
  return withInitOverrides(init, { headers });
}

function nextInitAfterRedirect(
  currentInit: RequestInit,
  status: number,
  crossOrigin: boolean,
): RequestInit {
  let next = crossOrigin ? stripSensitiveHeaders(currentInit) : currentInit;
  const method = currentInit.method?.toUpperCase();
  const overrides: RequestInit = {};
  // F-2: never forward the body to a different origin on ANY redirect
  // status (307/308 preserve method natively; 301/302 preserve non-POST
  // methods such as PUT/PATCH/DELETE) — replaying it discloses request data.
  if (crossOrigin && [301, 302, 303, 307, 308].includes(status)) overrides.body = undefined;
  if (status === 303) {
    overrides.body = undefined;
    // Fetch redirect semantics preserve HEAD on 303 (only the body is
    // dropped); every other method becomes GET.
    if (method !== "HEAD") overrides.method = "GET";
  } else if ((status === 301 || status === 302) && method === "POST") {
    overrides.method = "GET";
    overrides.body = undefined;
  }
  if (Object.keys(overrides).length > 0) next = withInitOverrides(next, overrides);
  return next;
}

/**
 * F-3/F-2: drop a spool that will never be replayed and cancel its source
 * reader so a long-lived/infinite producer stops instead of being pulled
 * further; recorded chunks are released immediately.
 */
function discardReusableBody(spool: StreamBodyReplaySpool | undefined): void {
  if (!spool) return;
  spool.chunks.length = 0;
  spool.byteLength = 0;
  if (!spool.ended && !spool.cancelled) {
    spool.cancelled = true;
    void spool.reader.cancel().catch(() => undefined);
  }
}

/** F-21: on a successful return the request upload may still be streaming
 * to the server after headers arrive; release recorded chunks without
 * cancelling the reader, which could truncate the upload. */
function releaseReusableBody(spool: StreamBodyReplaySpool | undefined): void {
  if (!spool) return;
  spool.chunks.length = 0;
  spool.byteLength = 0;
}

/**
 * F-80/F-2: streaming bodies are pass-through spool-wrapped in
 * normalizeProviderInit, so no per-hop tee is needed here any more; this is
 * kept as a pass-through retained by the fetch loops.
 */
function teeReusableStreamBody(
  init: RequestInit,
  reusableBody: StreamBodyReplaySpool | undefined,
): { init: RequestInit; reusableBody: StreamBodyReplaySpool | undefined } {
  return { init, reusableBody };
}

/**
 * F-2: drain any bytes the redirecting hop did not consume into the bounded
 * spool. Returns false when replay is impossible (overflow, source error,
 * or the consumer cancelled the stream mid-body).
 */
async function drainReusableBodyForReplay(spool: StreamBodyReplaySpool): Promise<boolean> {
  if (spool.overflowed || spool.failed || spool.cancelled) return false;
  while (!spool.ended) {
    let result: Awaited<ReturnType<typeof spool.reader.read>>;
    try {
      result = await spool.reader.read();
    } catch {
      spool.failed = true;
      return false;
    }
    if (result.done) {
      spool.ended = true;
      break;
    }
    appendToReplaySpool(spool, result.value);
    if (spool.overflowed) return false;
  }
  return spool.ended && !spool.overflowed && !spool.failed && !spool.cancelled;
}

function streamFromSpoolChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[index] as Uint8Array;
      index += 1;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
}

/**
 * F-80: on a method-preserving redirect (307/308, or 301/302 non-POST)
 * replay swaps in a fresh spool-wrapped stream built from the bounded
 * spool; on a downgrade to GET (303, or POST 301/302; HEAD stays HEAD on
 * 303) the body is dropped and must never be re-added. A body that overflowed
 * the spool bound (or was cancelled mid-stream) fails closed here rather
 * than replaying a truncated copy.
 */
async function initAfterRedirectWithReplay(
  currentInit: RequestInit,
  status: number,
  crossOrigin: boolean,
  reusableBody: StreamBodyReplaySpool | undefined,
): Promise<{ init: RequestInit; reusableBody: StreamBodyReplaySpool | undefined }> {
  const next = nextInitAfterRedirect(currentInit, status, crossOrigin);
  const method = currentInit.method?.toUpperCase();
  // 303 drops the body for every method (HEAD stays HEAD, others become
  // GET in nextInitAfterRedirect); POST 301/302 likewise downgrades to GET.
  const dropsBody = status === 303 || ((status === 301 || status === 302) && method === "POST");
  if (dropsBody) {
    discardReusableBody(reusableBody);
    return { init: next, reusableBody: undefined };
  }
  if (crossOrigin && [301, 302, 303, 307, 308].includes(status)) {
    discardReusableBody(reusableBody);
    return { init: next, reusableBody: undefined };
  }
  if (reusableBody) {
    const replayable = await drainReusableBodyForReplay(reusableBody);
    if (!replayable) {
      discardReusableBody(reusableBody);
      throw new Error("供应商请求 body 无法重放: 流式 body 超过重放上限或已被消费");
    }
    const wrapped = wrapStreamBodyForReplay(streamFromSpoolChunks(reusableBody.chunks));
    return {
      init: withInitOverrides(next, { body: wrapped.body }),
      reusableBody: wrapped.spool,
    };
  }
  return { init: next, reusableBody };
}

/** Explicit inference-prefix allowlist for root/empty configured bases. */
const LOCAL_INFERENCE_PREFIXES = ["/v1", "/v1beta", "/anthropic", "/openai"] as const;

function inferencePrefixForPath(pathname: string): string | null {
  const decoded = decodePathFully(pathname);
  if (decoded === null) return null;
  const normalized = decoded.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const prefix of LOCAL_INFERENCE_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return prefix;
  }
  return null;
}

/**
 * A root/empty configured base has no configured path to pin to, so the
 * pin is derived from the reference path's first segment (an inference
 * prefix when it matches the allowlist, otherwise the segment itself —
 * e.g. `/custom`, `/tenantA`, or `/chat` for a root base whose SDK
 * appends `/chat/completions`). Derivation fails closed to "/" (which
 * only matches a root path) for an empty/dot reference segment and for
 * the generic `/api` family, which a root/undefined base must not pin
 * to. Non-root configured bases pin to themselves unchanged.
 */
function resolveConfiguredBasePathPin(
  configuredBasePath: string,
  referencePathname: string,
): string {
  const decodedBase = decodePathFully(configuredBasePath);
  if (decodedBase === null) return "/";
  const base = decodedBase.replace(/\/+$/, "");
  if (base !== "") return base;
  const decodedRef = decodePathFully(referencePathname);
  if (decodedRef === null) return "/";
  const firstSegment =
    decodedRef
      .replace(/\\/g, "/")
      .split("/")
      .find((segment) => segment !== "") ?? "";
  const bareFirstSegment = firstSegment.split(";")[0] ?? firstSegment;
  if (
    firstSegment === "" ||
    bareFirstSegment === "api" ||
    bareFirstSegment === "." ||
    bareFirstSegment === ".."
  ) {
    return "/";
  }
  return inferencePrefixForPath(referencePathname) ?? `/${firstSegment}`;
}

function isPathUnderConfiguredBasePin(targetPathname: string, pin: string): boolean {
  const decodedTarget = decodePathFully(targetPathname);
  if (decodedTarget === null) return false;
  const target = decodedTarget.replace(/\\/g, "/").replace(/\/+$/, "");
  if (pin === "/") return target === "";
  return target === pin || target.startsWith(`${pin}/`);
}

/** F-7: per-hop deadline combined with the caller's effective signal. */
const PIN_HOP_DEADLINE_MS = 30_000;
function hopDeadlineSignal(init: RequestInit): AbortSignal | undefined {
  const caller = init.signal ?? undefined;
  const deadline =
    typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(PIN_HOP_DEADLINE_MS)
      : undefined;
  if (caller && deadline && typeof AbortSignal.any === "function") {
    return AbortSignal.any([caller, deadline]);
  }
  // F-9: AbortSignal.any unavailable — forward caller aborts onto a
  // controller tied to the deadline instead of silently losing it.
  if (caller && deadline) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(caller.reason);
    if (caller.aborted) controller.abort(caller.reason);
    else caller.addEventListener("abort", onAbort, { once: true });
    deadline.addEventListener("abort", () => controller.abort(deadline.reason), { once: true });
    return controller.signal;
  }
  return caller ?? deadline;
}

/** F-9: bound a dispatch (connect through headers) by the hop deadline
 * without killing a long streaming response body afterwards: the
 * deadline controller is cleared as soon as dispatchFetch resolves. */
async function dispatchWithHopDeadline(
  url: string,
  init: RequestInit,
  options: ProviderFetchOptions,
): Promise<Response> {
  const caller = init.signal ?? undefined;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("HTTP request was cancelled")),
    PIN_HOP_DEADLINE_MS,
  );
  const onAbort = () => controller.abort(caller?.reason);
  if (caller?.aborted) controller.abort(caller.reason);
  else caller?.addEventListener("abort", onAbort, { once: true });
  const signal =
    caller && typeof AbortSignal.any === "function"
      ? AbortSignal.any([caller, controller.signal])
      : controller.signal;
  try {
    return await dispatchFetch(url, withInitOverrides(init, { signal }), options);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", onAbort);
  }
}

/**
 * Round-2 F-2: a pin derived from the initial request (undefined
 * configuredBasePath -> first segment) or from the broad inference
 * allowlist (root/empty base) is not a configured service boundary:
 * a same-origin sibling service on a shared/multi-tenant origin can
 * sit under it. Such pins still bound redirects, but a path-changing
 * hop under them is a credential crossing (strip sensitive headers,
 * do not replay the body) — only a defined non-root configured base
 * (e.g. /tenantA/v1) establishes the deeper boundary that retains them.
 */
function isDerivedBasePathPin(configuredBasePath: string | undefined): boolean {
  if (configuredBasePath === undefined) return true;
  const decoded = decodePathFully(configuredBasePath);
  if (decoded === null) return true;
  const base = decoded.replace(/\/+$/, "");
  // F-11: a bare single-segment base (`/v1`, `/api`, `/anthropic`) is a
  // shared inference family, not a tenant/service boundary — a sibling
  // admin operation under it (`/v1/chat` -> `/v1/admin-action`) must be a
  // credential crossing like a derived pin. Only a multi-segment base
  // (e.g. `/tenant/v1`) establishes the deeper boundary.
  return base === "" || /^\/[^/]+$/.test(base);
}

function normalizedPathnameForPin(pathname: string): string {
  const decoded = decodePathFully(pathname);
  return (decoded ?? pathname).replace(/\\/g, "/").replace(/\/+$/, "");
}

export function assertValidLocalRedirectTarget(
  currentUrl: string,
  location: string,
  configuredBasePath?: string,
  configuredOrigin?: string,
): string {
  const resolved = new URL(location, currentUrl);
  if (resolved.username || resolved.password) {
    throw new Error("本地供应商重定向无效");
  }
  // F-84/F-3: pin redirects to the configured origin only (current hop
  // origin by default). Pathname may change (trailing-slash
  // canonicalization, sibling inference path) and a query or fragment may
  // be present — assertValidLocalHost below revalidates scheme, port, host
  // class and the inference-path prefix for every hop.
  const current = new URL(currentUrl);
  const pinnedOrigin = normalizeOriginForPin(configuredOrigin ?? current.origin);
  if (normalizeOriginForPin(resolved.origin) !== pinnedOrigin) {
    throw new Error("本地供应商重定向无效");
  }
  assertValidLocalHost(resolved.origin + resolved.pathname, {
    allowAnyPath: true,
    allowAnyPort: true,
  });
  // F-2: when a configured base path is known, the redirect must stay under
  // it — the broad inference prefixes above would let a local endpoint 307
  // (with Authorization/body replayed, crossOrigin=false) to a different
  // same-origin admin path such as /api/<admin-action> outside the base.
  // F-4: an undefined pin must not bypass pinning — derive it from the
  // current request path (first segment, or "/" for a root request).
  const pin =
    configuredBasePath !== undefined
      ? resolveConfiguredBasePathPin(configuredBasePath, current.pathname)
      : resolveConfiguredBasePathPin("", current.pathname);
  if (!isPathUnderConfiguredBasePin(resolved.pathname, pin)) {
    throw new Error("本地供应商重定向无效");
  }
  return resolved.toString();
}

export async function fetchLocalProviderUrl(
  input: string | URL,
  init: RequestInit | Request = {},
  options: ProviderFetchOptions = {},
): Promise<Response> {
  const url = input.toString();
  const parsed = new URL(url);
  if (parsed.username || parsed.password) {
    throw new Error("本地供应商 baseUrl 无效");
  }
  // Fetch-time: grandfather persisted local bases on any port/path (host
  // class and traversal still checked; origin + configured base path pin
  // below). Strict save-time allowlists live in assertValidLocalBaseUrl.
  assertValidLocalHost(parsed.origin + parsed.pathname, {
    allowAnyPath: true,
    allowAnyPort: true,
  });
  // F-3: honor a configured origin on the local path (initial request and,
  // via assertValidLocalRedirectTarget below, every redirect hop).
  if (
    options.configuredOrigin &&
    normalizeOriginForPin(parsed.origin) !== normalizeOriginForPin(options.configuredOrigin)
  ) {
    throw new Error(`本地供应商请求 origin 与配置不一致: ${parsed.origin}`);
  }
  // F-4: always pin local fetches — derive the pin from the initial path's
  // first segment when the caller supplied none, instead of allowing any
  // inference prefix or skipping the check (and later redirect hops).
  // F-6: undefined derives from the inference allowlist, not the
  // initial path's first segment (tautological for the initial request).
  const localBasePathPin =
    options.configuredBasePath !== undefined
      ? resolveConfiguredBasePathPin(options.configuredBasePath, parsed.pathname)
      : resolveConfiguredBasePathPin("", parsed.pathname);
  if (!isPathUnderConfiguredBasePin(parsed.pathname, localBasePathPin)) {
    throw new Error("本地供应商 baseUrl 无效");
  }
  const normalized = normalizeProviderInit(url, init);
  const dispatcherCache = new Map<string, unknown>();
  let closeTransferred = false;
  const finish = (response: Response): Response => {
    closeTransferred = true;
    return deferPinnedDispatcherCloseUntilBodyDone(response, dispatcherCache);
  };
  // F-3: outer-scoped so the finally below cancels the unread tee branch
  // on success, error, and every early return.
  let reusableBody = normalized.reusableBody;
  try {
    const redirectMode = normalized.init.redirect ?? "follow";
    if (redirectMode === "error" || redirectMode === "manual") {
      // F-70 (local): pin DNS-name targets (e.g. *.localhost if ever admitted)
      // to the validated address from assertDestination, rewriting to the IP
      // literal with the original Host header; literal-IP/bare-localhost
      // targets are already pinned inside pinFetchTarget.
      const pinned = await pinFetchTarget(url, normalized.init, options, {
        requireLocalAddresses: true,
        dispatcherCache,
        hopSignal: hopDeadlineSignal(normalized.init),
      });
      return finish(
        await dispatchWithHopDeadline(
          pinned.url,
          withInitOverrides(pinned.init, { redirect: redirectMode }),
          options,
        ),
      );
    }
    let current = url;
    // F-1: never spread a Request into a plain object (loses method/headers/body/signal).
    let currentInit: RequestInit = normalized.init;
    for (let hop = 0; hop <= 5; hop += 1) {
      // F-11: honor cancellation between hops, not only inside assertDestination.
      if (currentInit.signal?.aborted) {
        throw currentInit.signal.reason instanceof Error
          ? currentInit.signal.reason
          : new Error("HTTP request was cancelled");
      }
      const teed = teeReusableStreamBody(currentInit, reusableBody);
      currentInit = teed.init;
      reusableBody = teed.reusableBody;
      const pinned = await pinFetchTarget(current, currentInit, options, {
        requireLocalAddresses: true,
        dispatcherCache,
        hopSignal: hopDeadlineSignal(currentInit),
      });
      const response = await dispatchWithHopDeadline(
        pinned.url,
        withInitOverrides(pinned.init, { redirect: "manual" }),
        options,
      );
      if (![301, 302, 303, 307, 308].includes(response.status)) return finish(response);
      const location = response.headers.get("location");
      if (!location) return finish(response);
      await cancelRedirectResponseBody(response);
      if (hop === 5) throw new Error("本地供应商重定向过多");
      const previousUrl = current;
      current = assertValidLocalRedirectTarget(
        current,
        location,
        options.configuredBasePath,
        options.configuredOrigin ?? parsed.origin,
      );
      // Per-hop credential crossing: judged against the previous hop (not
      // the original URL), on origin + normalized pathname + query string,
      // so a same-pathname query change (?admin=1) or a later hop returning
      // to the original pathname cannot retain Authorization / replay body.
      const normalizedPath = (value: string) =>
        decodePathFully(new URL(value).pathname)?.replace(/\/+$/, "") ?? "";
      // F-10: assertValidLocalRedirectTarget pins origin and configured base
      // path, so same-origin path/query changes are not credential crossings.
      void normalizedPath;
      const credentialCrossing =
        normalizeOriginForPin(new URL(current).origin) !==
          normalizeOriginForPin(new URL(previousUrl).origin) ||
        (isDerivedBasePathPin(options.configuredBasePath) &&
          (normalizedPathnameForPin(new URL(current).pathname) !==
            normalizedPathnameForPin(new URL(previousUrl).pathname) ||
            // F-3: a query-only change can select a sibling tenant/service on a shared origin.
            new URL(current).search !== new URL(previousUrl).search));
      const replay = await initAfterRedirectWithReplay(
        currentInit,
        response.status,
        credentialCrossing,
        reusableBody,
      );
      currentInit = replay.init;
      reusableBody = replay.reusableBody;
    }
    throw new Error("本地供应商重定向过多");
  } finally {
    if (closeTransferred) releaseReusableBody(reusableBody);
    else discardReusableBody(reusableBody);
    if (!closeTransferred) closePinnedDispatchers(dispatcherCache);
  }
}

/**
 * Single fetch entry for provider requests: re-validates the target at
 * fetch time and never lets fetch follow redirects unchecked — local
 * targets use fetchLocalProviderUrl's manual hops, non-local targets
 * re-check every hop via assertNotBlockedBaseUrl. Backend provider
 * fetches must call this instead of bare fetch(baseUrl).
 */
function normalizeOriginForPin(value: string): string {
  try {
    const parsedOrigin = new URL(value);
    parsedOrigin.hostname = parsedOrigin.hostname.replace(/\.+$/, "");
    return parsedOrigin.origin;
  } catch {
    return value;
  }
}

export async function fetchProviderUrl(
  templateId: string | undefined,
  input: string | URL,
  init: RequestInit | Request = {},
  options: ProviderFetchOptions = {},
): Promise<Response> {
  const url = input.toString();
  if (templateId === LOCAL_TEMPLATE_ID) return fetchLocalProviderUrl(url, init, options);
  const parsed = new URL(url);
  if (parsed.username || parsed.password) throw new Error("供应商 baseUrl 无效");
  assertNotBlockedBaseUrl(parsed.origin + parsed.pathname);
  if (hasEncodedPathTraversal(parsed.pathname)) throw new Error("供应商 baseUrl 无效");
  // F-2: an undecodable configured base path fails closed instead of
  // collapsing to an empty pin that skips initial/redirect path checks.
  const decodedConfiguredBasePath =
    options.configuredBasePath === undefined
      ? undefined
      : decodePathFully(options.configuredBasePath);
  if (options.configuredBasePath !== undefined && decodedConfiguredBasePath === null) {
    throw new Error("供应商 configuredBasePath 无效");
  }
  // F-2: a defined root/empty public base must not skip the path pin.
  // Mirror the local path: resolveConfiguredBasePathPin substitutes the
  // inference-prefix pin (or fail-closed "/") for an empty base, so the
  // initial request and every same-origin redirect hop stay under it
  // instead of replaying Authorization/body to any path on the origin.
  // F-4: undefined must not skip pinning (legacy callers) — derive the pin
  // from the initial path's first segment, exactly like the local path.
  // F-6: an undefined pin must not be derived tautologically from the
  // initial request's first segment (any same-origin path incl.
  // /api/admin would pass with full credentials); use the inference
  // allowlist for unconfigured/root bases exactly like configured "".
  const publicBasePathPin =
    options.configuredBasePath === undefined
      ? resolveConfiguredBasePathPin("", parsed.pathname)
      : resolveConfiguredBasePathPin(options.configuredBasePath, parsed.pathname);
  if (
    publicBasePathPin !== undefined &&
    !isPathUnderConfiguredBasePin(parsed.pathname, publicBasePathPin)
  ) {
    throw new Error(`供应商请求 path 与配置不一致: ${urlLabelForError(url)}`);
  }
  if (
    options.configuredOrigin &&
    normalizeOriginForPin(parsed.origin) !== normalizeOriginForPin(options.configuredOrigin)
  ) {
    throw new Error(`供应商请求 origin 与配置不一致: ${parsed.origin}`);
  }
  const normalized = normalizeProviderInit(url, init);
  const dispatcherCache = new Map<string, unknown>();
  let closeTransferred = false;
  const finish = (response: Response): Response => {
    closeTransferred = true;
    return deferPinnedDispatcherCloseUntilBodyDone(response, dispatcherCache);
  };
  // F-3: outer-scoped so the finally below cancels the unread tee branch
  // on success, error, and every early return.
  let reusableBody = normalized.reusableBody;
  try {
    if ((normalized.init.redirect ?? "follow") !== "follow") {
      const pinned = await pinFetchTarget(url, normalized.init, options, {
        requirePublicAddresses: true,
        dispatcherCache,
        hopSignal: hopDeadlineSignal(normalized.init),
      });
      return finish(await dispatchWithHopDeadline(pinned.url, pinned.init, options));
    }
    let current = url;
    // F-1: never spread a Request into a plain object (loses method/headers/body/signal).
    let currentInit: RequestInit = normalized.init;
    for (let hop = 0; hop <= 5; hop += 1) {
      // F-11: honor cancellation between hops, not only inside assertDestination.
      if (currentInit.signal?.aborted) {
        throw currentInit.signal.reason instanceof Error
          ? currentInit.signal.reason
          : new Error("HTTP request was cancelled");
      }
      const teed = teeReusableStreamBody(currentInit, reusableBody);
      currentInit = teed.init;
      reusableBody = teed.reusableBody;
      const pinned = await pinFetchTarget(current, currentInit, options, {
        requirePublicAddresses: true,
        dispatcherCache,
        hopSignal: hopDeadlineSignal(currentInit),
      });
      const response = await dispatchWithHopDeadline(
        pinned.url,
        withInitOverrides(pinned.init, { redirect: "manual" }),
        options,
      );
      if (![301, 302, 303, 307, 308].includes(response.status)) return finish(response);
      const location = response.headers.get("location");
      if (!location) return finish(response);
      await cancelRedirectResponseBody(response);
      if (hop === 5) throw new Error("供应商重定向过多");
      const resolved = new URL(location, current);
      if (resolved.username || resolved.password) throw new Error("供应商重定向无效");
      if (hasEncodedPathTraversal(resolved.pathname)) throw new Error("供应商重定向无效");
      assertNotBlockedBaseUrl(resolved.origin + resolved.pathname);
      // Bind every hop to the configured origin (initial request origin by
      // default; guardedFetch may pin explicitly). Cross-origin hops are
      // rejected rather than followed with stripped headers/body: custom
      // provider headers and method/content-type are not covered by
      // sensitive-header stripping, so following would let a compromised
      // provider aim the backend at any public host.
      const pinnedOrigin = normalizeOriginForPin(options.configuredOrigin ?? parsed.origin);
      const resolvedOrigin = normalizeOriginForPin(resolved.origin);
      if (resolvedOrigin !== pinnedOrigin) {
        throw new Error("供应商重定向无效");
      }
      if (
        publicBasePathPin !== undefined &&
        !isPathUnderConfiguredBasePin(resolved.pathname, publicBasePathPin)
      ) {
        throw new Error("供应商重定向无效");
      }
      // F-1: judge the crossing against the same normalized pinned origin
      // as the pin above, not the previous hop's raw spelling — explicit
      // default ports (:443) and trailing-dot hosts URL-normalize to the
      // pinned origin, so a cosmetic same-origin 307/308 keeps credentials.
      const crossOrigin = resolvedOrigin !== pinnedOrigin;
      // Round-2 F-2: under a derived/root pin (undefined configuredBasePath
      // or a root base resolved to the inference allowlist), a
      // path-changing same-origin hop may be a sibling service on a
      // shared origin — treat it as a credential crossing so sensitive
      // headers are stripped and the spooled body is not replayed.
      // A same-origin 303 downgrades to GET/HEAD and drops the body, so
      // it is not a credential crossing: retain Authorization like the
      // Request-preservation behaviour, unlike a method-preserving
      // 307/308 that replays the body to the sibling path.
      const credentialCrossing =
        crossOrigin ||
        (response.status !== 303 &&
          isDerivedBasePathPin(options.configuredBasePath) &&
          (normalizedPathnameForPin(resolved.pathname) !==
            normalizedPathnameForPin(new URL(current).pathname) ||
            resolved.search !== new URL(current).search));
      current = resolved.toString();
      const replay = await initAfterRedirectWithReplay(
        currentInit,
        response.status,
        credentialCrossing,
        reusableBody,
      );
      currentInit = replay.init;
      reusableBody = replay.reusableBody;
    }
    throw new Error("供应商重定向过多");
  } finally {
    if (closeTransferred) releaseReusableBody(reusableBody);
    else discardReusableBody(reusableBody);
    if (!closeTransferred) closePinnedDispatchers(dispatcherCache);
  }
}

/** True only for bare `localhost` or a literal loopback IP (shared with the UI key-harvest guard). */
export function isLoopbackLocalBaseUrl(value: string): boolean {
  try {
    return isLoopbackHost(new URL(value).hostname);
  } catch {
    return false;
  }
}

function isLoopbackHost(hostnameRaw: string): boolean {
  const hostname = stripHostDecorations(hostnameRaw);
  if (hostname === "localhost") return true;
  const ipv4 = parseIpv4Groups(hostname);
  if (ipv4) return ipv4[0] === 127;
  if (!hostname.includes(":")) return false;
  const groups = parseIpv6Groups(hostname);
  if (!groups) return false;
  if (groups.every((group, index) => group === (index === 7 ? 1 : 0))) return true;
  const [g0, g1, g2, g3, g4, g5, g6] = groups as unknown as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // IPv4-compatible ::/96 and IPv4-mapped ::ffff:0:0/96 embed in g6/g7
  // with g4=0; IPv4-translated ::ffff:0:0/96 SIIT has g4=0xffff, g5=0
  // (mirrors classifyIpv6Groups/contracts, so guards agree).
  return (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0)) &&
    g6 >> 8 === 127
  );
}

/** Validate the effective (post-overlay) config of a local-template provider; a missing baseUrl is invalid, not a pass. */
function assertValidLocalProviderConfig(config: ProviderConfig): void {
  const baseUrl = config.api?.baseUrl;
  if (typeof baseUrl !== "string" || !baseUrl) {
    throw new Error(`本地供应商 baseUrl 无效: ${urlLabelForError(String(baseUrl ?? ""))}`);
  }
  // Strict save-time validation on every production save path
  // (replacePersonalConfig/createPersonalProvider/savePersonalProviderOverlay):
  // inference-port allowlist + versioned-prefix rules. Grandfathered
  // persisted bases remain fetchable via assertValidPersistedLocalBaseUrl.
  assertValidLocalBaseUrl(baseUrl);
  // An optional API key synthesised for a keyless local template is only
  // persisted/sent to loopback endpoints; a guided/imported private-LAN
  // endpoint must not be able to harvest a reused key.
  const access = config.access;
  if (access?.type === "api-key" && access.apiKey) {
    if (!isLoopbackHost(new URL(baseUrl).hostname)) {
      throw new Error(`本地供应商 API Key 仅可用于 loopback 端点: ${urlLabelForError(baseUrl)}`);
    }
  }
}

export class ProviderConfigService implements ProviderSource<ProviderConfigSnapshot> {
  readonly #kanbanosBuiltinSource: ProviderSource<ProviderConfigLayerSnapshot>;
  readonly #personalRepository: PersonalProviderConfigRepository;
  readonly #listeners = new Set<(reason: string) => void>();
  readonly #sourceDisposers: Array<() => void>;
  #disposed = false;

  constructor(dependencies: ProviderConfigServiceDependencies) {
    this.#kanbanosBuiltinSource = dependencies.kanbanosBuiltinSource;
    this.#personalRepository = dependencies.personalRepository;
    this.#sourceDisposers = [
      this.#kanbanosBuiltinSource.onDidChange((reason) => this.#emit(`kanbanosBuiltin:${reason}`)),
      this.#personalRepository.onDidChange((reason) => this.#emit(`personal:${reason}`)),
    ];
  }

  async read(): Promise<ProviderConfigSnapshot> {
    this.#assertNotDisposed();
    const [kanbanosBuiltin, personal] = await Promise.all([
      this.#kanbanosBuiltinSource.read(),
      this.#personalRepository.read(),
    ]);
    return Object.freeze({
      revision: JSON.stringify([kanbanosBuiltin.revision, personal.revision]),
      kanbanosBuiltinRevision: kanbanosBuiltin.revision,
      personalRevision: personal.revision,
      kanbanosBuiltinProviders: kanbanosBuiltin.providers,
      kanbanosBuiltinProviderTemplates:
        kanbanosBuiltin.providerTemplates ?? ProviderTemplateMap.empty(),
      personalProviders: personal.providers,
      kanbanosBuiltinModelRules: kanbanosBuiltin.models,
      personalModels: personal.models,
      personalProviderOrder: personal.providerOrder ?? [],
    });
  }

  onDidChange(listener: (reason: string) => void): () => void {
    this.#assertNotDisposed();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** 仅供版本迁移或事实源 cutover 原子替换完整 Personal Overlay。 */
  async replacePersonalConfig(
    config: ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    // 全量导入/分发与字段编辑不同；新信封未带默认选择时必须清除，不能继承接收端旧值。
    return this.#personalRepository.update((current) => {
      for (const rule of config.providers.rules()) {
        // Validate the runtime-effective config (template overlay wins for
        // baseUrl at fetch time) for every rule, not only self-declared
        // `local` ones: a bundle mislabelling a local rule with another
        // templateId must not skip validation and smuggle a blocked
        // baseUrl past the non-local check.
        const template = rule.templateId
          ? (config.providerTemplates?.get(rule.templateId) ??
            kanbanosBuiltin.providerTemplates?.get(rule.templateId) ??
            // Template may live only in the existing personal layer.
            current.providerTemplates?.get(rule.templateId))
          : undefined;
        // No throw on a missing template (regression): validate the raw
        // rule config below instead of aborting the whole import.
        const effective = template ? template.config.overlay(rule.config) : rule.config;
        // F-74: local rules/templates legitimately carry loopback/private
        // baseUrls that assertNotBlockedBaseUrl rejects; validate them via
        // the local branch below instead of throwing before it runs.
        if (rule.templateId === LOCAL_TEMPLATE_ID) {
          const localTemplate =
            config.providerTemplates?.get(LOCAL_TEMPLATE_ID) ??
            kanbanosBuiltin.providerTemplates?.get(LOCAL_TEMPLATE_ID) ??
            current.providerTemplates?.get(LOCAL_TEMPLATE_ID);
          assertValidLocalProviderConfig(
            localTemplate ? localTemplate.config.overlay(rule.config) : rule.config,
          );
        } else {
          // F-9: only the effective baseUrl is authoritative (template
          // overlay resolved inside the update from config/current first,
          // then the pre-read built-in snapshot).
          assertNotBlockedBaseUrl(effective.api?.baseUrl);
        }
      }
      return config;
    });
  }

  async savePersonalProviderOverlay(
    providerId: ProviderId,
    config: ProviderConfig,
    membership?: ProviderModelMembership,
    metadata?: Pick<ProviderConfigRule, "providerName" | "templateId" | "enabled">,
  ): Promise<ProviderConfigLayerSnapshot> {
    assertNonEmptyId("providerId", providerId);
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, providerId, current);
      const builtin = kanbanosBuiltin.providers.get(providerId);
      const currentPersonal = current.providers.get(providerId);
      const currentEffectiveProviders = kanbanosBuiltin.providers.overlay(current.providers);
      // 账号总禁用已撤销；在公共写入边界拒绝新操作，避免隐藏 UI 后仍能写出无效状态。
      if (builtin?.access?.type === "zhipu-account" && metadata?.enabled === false) {
        throw new Error(`Account Provider 不允许禁用: ${providerId}`);
      }
      if (builtin?.access?.type === "zhipu-account" && config.access !== undefined) {
        // 通用保存入口只解析 ProviderConfig，曾绕过 Personal Source Schema，
        // 允许固定 Account Provider 的 access 被写盘，直到下次读取才整份拒绝。
        throw new Error(
          `固定 Account Provider 的 Access 只能由 KanbanOS Built-in Config 声明: ${providerId}`,
        );
      }
      // 普通保存曾同时承担创建语义，删除后的迟到保存可以凭空复活 Overlay。
      // 创建已经是明确的领域操作，普通保存只更新现有配置，不存在即拒绝。
      if (!currentPersonal && !builtin) {
        throw new Error(`Personal Provider 尚未创建: ${providerId}`);
      }
      let normalized = config;
      if (builtin) {
        if (normalized.group != null && normalized.group !== builtin.group) {
          throw new Error(`Personal Overlay 不能改写 Built-in Provider group: ${providerId}`);
        }
        normalized = normalized.withoutGroup();
      } else {
        const group = normalized.group ?? currentPersonal?.group;
        if (group !== "standard-personal") {
          throw new Error(`Personal-only Provider 必须使用 standard-personal group: ${providerId}`);
        }
        normalized = normalized.overlay(new ProviderConfigValue({ group }));
      }
      const membershipBaseline =
        builtin ?? resolveTemplateBaseline(kanbanosBuiltin, current.providers, providerId);
      const next = normalized.withModelMembershipFrom(
        // 普通 Provider 保存也保留动态成员顺序；不能改名称时又按静态名单删掉已保存的调序。
        normalizePersonalProviderMembership(
          currentPersonal,
          membershipBaseline,
          membership?.inheritedModelIds,
        ),
      );
      // F-3: reject only an actual templateId change on the personal rule
      // being written (persisted personal rule is local, caller metadata
      // changes it away). Cross-source disagreement — built-in vs personal
      // rule, or a templateId carried on the config object (never written
      // to the rule) — is legitimate persisted state and must not block an
      // unrelated overlay save.
      const personalRuleTemplateId = current.providers.getRule(providerId)?.templateId;
      if (
        personalRuleTemplateId === LOCAL_TEMPLATE_ID &&
        metadata?.templateId !== undefined &&
        metadata.templateId !== LOCAL_TEMPLATE_ID
      ) {
        throw new Error(`本地供应商不能改为其他模板: ${providerId}`);
      }
      const validationTemplateId =
        metadata?.templateId === LOCAL_TEMPLATE_ID
          ? LOCAL_TEMPLATE_ID
          : (personalRuleTemplateId ??
            kanbanosBuiltin.providers.getRule(providerId)?.templateId ??
            metadata?.templateId);
      if (validationTemplateId === LOCAL_TEMPLATE_ID) {
        const localTemplate =
          kanbanosBuiltin.providerTemplates?.get(LOCAL_TEMPLATE_ID) ??
          current.providerTemplates?.get(LOCAL_TEMPLATE_ID);
        const baseline = builtin ?? localTemplate?.config ?? membershipBaseline;
        if (!baseline) throw new Error(`Provider Template 不存在: ${LOCAL_TEMPLATE_ID}`);
        assertValidLocalProviderConfig(baseline.overlay(next));
      } else {
        const effective = membershipBaseline ? membershipBaseline.overlay(next) : next;
        assertNotBlockedBaseUrl(effective.api?.baseUrl);
      }
      const currentRule = current.providers.getRule(providerId);
      const providers = current.providers.setRule({
        ...currentRule,
        providerId,
        ...(metadata?.templateId === undefined ? {} : { templateId: metadata.templateId }),
        ...(metadata?.enabled === undefined ? {} : { enabled: metadata.enabled }),
        ...(metadata?.providerName === undefined
          ? {}
          : { providerName: metadata.providerName?.trim() || null }),
        config: next,
      });
      const nextEffectiveProviders = kanbanosBuiltin.providers.overlay(providers);
      // 旧版本可能已经留下重名 Provider。全量校验会让这些历史问题阻断
      // 任意无关 Provider 的保存；这里仅禁止本次名称变更新引入重名。
      assertProviderLabelMutationIsUnique(
        providerId,
        currentEffectiveProviders,
        nextEffectiveProviders,
      );
      return {
        providers,
        models: current.models,
        providerOrder: current.providerOrder,
      };
    });
  }

  async createPersonalProvider(
    input: CreatePersonalProviderInput = {},
  ): Promise<PersonalProviderCreation> {
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    const templateId = input.templateId?.trim();
    const template = templateId ? kanbanosBuiltin.providerTemplates?.get(templateId) : undefined;
    if (templateId && !template) throw new Error(`Provider Template 不存在: ${templateId}`);
    if (input.initialConfig?.group !== undefined) {
      throw new Error("initialConfig 不能包含 group");
    }
    if (input.initialConfig?.builtinModelIds !== undefined) {
      throw new Error("initialConfig 不能包含 builtinModelIds");
    }
    if (templateId === LOCAL_TEMPLATE_ID) {
      if (!template) throw new Error(`Provider Template 不存在: ${templateId}`);
      // Validate the persisted-effective baseUrl (template merged with initialConfig),
      // so omitting baseUrl cannot fall back to an unvalidated template default.
      const effective = template.config.overlay(input.initialConfig ?? new ProviderConfigValue({}));
      assertValidLocalProviderConfig(effective);
      const templateAccessType = template.config.access?.type;
      const effectiveAccessType = effective.access?.type;
      if (templateAccessType && effectiveAccessType && effectiveAccessType !== templateAccessType) {
        throw new Error("initialConfig access 类型与模板不一致");
      }
      // A keyless local template may still carry an optional api-key access for
      // endpoints that require one; that shape is allowed here.
    } else {
      // Validate the effective (template-merged) baseUrl, not only the
      // caller-supplied override, so a non-local template cannot smuggle a
      // loopback/private default past creation.
      const effective = template
        ? template.config.overlay(input.initialConfig ?? new ProviderConfigValue({}))
        : input.initialConfig;
      assertNotBlockedBaseUrl(effective?.api?.baseUrl);
    }
    let createdProviderId: ProviderId | undefined;
    await this.#updatePersonal((current) => {
      const occupied = new Set([...kanbanosBuiltin.providers.keys(), ...current.providers.keys()]);
      const providerId = nextPersonalProviderId(occupied, templateId);
      createdProviderId = providerId;
      const effectiveProviders = resolvePersonalProviderBaselines(
        kanbanosBuiltin,
        current.providers,
      );
      const label = nextPersonalProviderLabel(
        input.providerName ??
          (template && templateId
            ? resolveProviderTemplateName(templateId, template, input.locale ?? "en-US")
            : "new-provider"),
        effectiveProviders,
      );
      const initial = input.initialConfig ?? new ProviderConfigValue();
      // Fail closed inside the transaction too: re-resolve the local
      // template from built-in or personal templates and re-validate the
      // persisted-effective config, so a local create whose template was
      // only resolved via a fallback (or not at all) cannot skip the check.
      if (templateId === LOCAL_TEMPLATE_ID) {
        const localTemplate = template ?? current.providerTemplates?.get(LOCAL_TEMPLATE_ID);
        if (!localTemplate) throw new Error(`Provider Template 不存在: ${LOCAL_TEMPLATE_ID}`);
        assertValidLocalProviderConfig(localTemplate.config.overlay(initial));
      }
      const providers = current.providers.setRule({
        providerId,
        ...(templateId ? { templateId } : {}),
        providerName: label,
        config: new ProviderConfigValue({
          group: "standard-personal",
          access: templateId ? undefined : new ApiKeyAccessConfig(),
          personalModelIds: [],
          modelOrder: [],
        }).overlay(initial),
      });
      return {
        providers,
        models: current.models,
        providerOrder: appendCurrentProviderOrder(
          kanbanosBuiltin.providers,
          providers,
          current.providerOrder,
          providerId,
        ),
      };
    });
    if (!createdProviderId) throw new Error("Personal Provider 创建失败");
    return Object.freeze({ providerId: createdProviderId });
  }

  deletePersonalProvider(providerId: ProviderId): Promise<ProviderConfigLayerSnapshot> {
    assertNonEmptyId("providerId", providerId);
    return this.#updatePersonal((current) => ({
      providers: current.providers.delete(providerId),
      models: current.models.deleteExactForProvider(providerId),
      providerOrder: current.providerOrder?.filter((candidate) => candidate !== providerId),
    }));
  }

  async reorderPersonalProviders(
    providerIds: readonly ProviderId[],
  ): Promise<ProviderConfigLayerSnapshot> {
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => ({
      providers: current.providers,
      models: current.models,
      providerOrder: normalizeProviderOrder(
        kanbanosBuiltin.providers,
        current.providers,
        providerIds,
      ),
    }));
  }

  async reorderPersonalModels(
    providerId: ProviderId,
    modelIds: readonly ModelId[],
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    assertNonEmptyId("providerId", providerId);
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, providerId, current);
      const builtinProvider =
        kanbanosBuiltin.providers.get(providerId) ??
        resolveTemplateBaseline(kanbanosBuiltin, current.providers, providerId);
      const provider = writableProviderOverlay(kanbanosBuiltin, current, providerId);
      const modelOrder = normalizeModelOrder(
        membership?.inheritedModelIds ?? builtinProvider?.builtinModelIds ?? [],
        provider.personalModelIds ?? [],
        modelIds,
      );
      return {
        providers: current.providers.set(providerId, provider.withModelOrder(modelOrder)),
        models: current.models,
        providerOrder: current.providerOrder,
      };
    });
  }

  async addPersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    config: ModelConfig,
    membership?: ProviderModelMembership,
    useRecommendedConfig?: boolean,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const normalizedModelId = normalizeId("modelId", modelId);
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      const provider = writableProviderOverlay(kanbanosBuiltin, current, normalizedProviderId);
      const builtinModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(kanbanosBuiltin, current.providers, normalizedProviderId);
      if (builtinModelIds.includes(normalizedModelId)) {
        throw new Error(`Model 已存在: ${normalizedProviderId}/${normalizedModelId}`);
      }
      const currentModelIds = provider.personalModelIds ?? [];
      if (currentModelIds.includes(normalizedModelId)) {
        throw new Error(`Model 已存在: ${normalizedProviderId}/${normalizedModelId}`);
      }
      return {
        providers: current.providers.set(
          normalizedProviderId,
          provider.withPersonalModelIds([...currentModelIds, normalizedModelId]).withModelOrder(
            // 添加不能重新按成员名单排序，否则会丢掉用户已经保存的顺序。
            normalizeModelOrder(
              builtinModelIds,
              [...currentModelIds, normalizedModelId],
              provider.modelOrder ?? [],
            ),
          ),
        ),
        models: current.models.setExact(
          normalizedProviderId,
          normalizedModelId,
          config.overlay(new ModelConfig({ enabled: true })),
          useRecommendedConfig,
        ),
        providerOrder: current.providerOrder,
      };
    });
  }

  async renamePersonalModel(
    providerId: ProviderId,
    currentModelId: ModelId,
    nextModelId: ModelId,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const currentId = normalizeId("modelId", currentModelId);
    const nextId = normalizeId("modelId", nextModelId);
    if (currentId === nextId) return this.#personalRepository.read();
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      const provider = current.providers.get(normalizedProviderId);
      const builtinModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(kanbanosBuiltin, current.providers, normalizedProviderId);
      // 继承归属保护适用于 Facade 和底层直接调用，不能只在有动态上下文时检查。
      if (builtinModelIds.includes(currentId))
        throw new Error(`Built-in Model 不能重命名: ${normalizedProviderId}/${currentId}`);
      if (!provider?.personalModelIds?.includes(currentId)) {
        throw new Error(`Personal Model 不存在: ${normalizedProviderId}/${currentId}`);
      }
      if (provider.personalModelIds.includes(nextId)) {
        throw new Error(`Model 已存在: ${normalizedProviderId}/${nextId}`);
      }
      if (builtinModelIds.includes(nextId)) {
        throw new Error(`Model 已存在: ${normalizedProviderId}/${nextId}`);
      }
      const modelIds = provider.personalModelIds.map((modelId) =>
        modelId === currentId ? nextId : modelId,
      );
      const requestedOrder = (provider.modelOrder ?? []).map((modelId) =>
        modelId === currentId ? nextId : modelId,
      );
      return {
        providers: current.providers.set(
          normalizedProviderId,
          provider
            .withPersonalModelIds(modelIds)
            .withModelOrder(normalizeModelOrder(builtinModelIds, modelIds, requestedOrder)),
        ),
        models: current.models.renameExactModel(normalizedProviderId, currentId, nextId),
        providerOrder: current.providerOrder,
      };
    });
  }

  async setPersonalModelEnabled(
    providerId: ProviderId,
    modelId: ModelId,
    enabled: boolean,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const id = normalizeId("providerId", providerId);
    const model = normalizeId("modelId", modelId);
    if (typeof enabled !== "boolean") throw new Error("Model enabled 必须是 boolean");
    const builtin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, id, current);
      const provider = current.providers.get(id);
      const inherited =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(builtin, current.providers, id);
      if (!inherited.includes(model) && !provider?.personalModelIds?.includes(model)) {
        throw new Error(`Model 不存在: ${id}/${model}`);
      }
      // 启停曾复用完整草稿保存，可能覆盖其他编辑或被固定配置完整性阻挡。
      // 在事务内只修改最新 enabled；不改变模式、成员和其他模型字段。
      const config = (current.models.getExact(id, model) ?? new ModelConfig({})).overlay(
        new ModelConfig({ enabled }),
      );
      return {
        providers: current.providers,
        models: current.models.setExact(id, model, config),
        providerOrder: current.providerOrder,
      };
    });
  }

  /** Model 编辑弹窗的唯一写入边界：成员、顺序、精确 Rule 在同一次 Repository update 中提交。 */
  async savePersonalModelDraft(
    providerId: ProviderId,
    originalModelId: ModelId,
    nextModelId: ModelId,
    config: ModelConfig,
    expectedPersonalRevision: string,
    useRecommendedConfig?: boolean,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const originalId = normalizeId("modelId", originalModelId);
    const nextId = normalizeId("modelId", nextModelId);
    const kanbanosBuiltin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      if (current.revision !== expectedPersonalRevision) {
        throw new Error(
          `Personal Provider Config revision conflict: expected ${expectedPersonalRevision}, current ${current.revision}`,
        );
      }
      const recommended =
        useRecommendedConfig ??
        current.models.getExactRule(normalizedProviderId, originalId)?.type !==
          "manual-provider-model";
      const provider = current.providers.get(normalizedProviderId);
      const builtinModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(kanbanosBuiltin, current.providers, normalizedProviderId);
      const builtinSet = new Set(builtinModelIds);
      if (originalId !== nextId && builtinSet.has(originalId)) {
        throw new Error(`Built-in Model 不能重命名: ${normalizedProviderId}/${originalId}`);
      }
      if (originalId !== nextId && builtinSet.has(nextId)) {
        throw new Error(`Model 已存在: ${normalizedProviderId}/${nextId}`);
      }
      const personalModelIds = provider?.personalModelIds ?? [];
      const originalExists = builtinSet.has(originalId) || personalModelIds.includes(originalId);
      if (!originalExists) {
        throw new Error(`Model 不存在: ${normalizedProviderId}/${originalId}`);
      }
      if (originalId !== nextId && (personalModelIds.includes(nextId) || builtinSet.has(nextId))) {
        throw new Error(`Model 已存在: ${normalizedProviderId}/${nextId}`);
      }

      let providers = current.providers;
      let models = current.models;
      if (originalId !== nextId) {
        if (!provider?.personalModelIds?.includes(originalId)) {
          throw new Error(`Personal Model 不存在: ${normalizedProviderId}/${originalId}`);
        }
        const modelIds = provider.personalModelIds.map((modelId) =>
          modelId === originalId ? nextId : modelId,
        );
        const requestedOrder = (provider.modelOrder ?? []).map((modelId) =>
          modelId === originalId ? nextId : modelId,
        );
        providers = providers.set(
          normalizedProviderId,
          provider
            .withPersonalModelIds(modelIds)
            .withModelOrder(normalizeModelOrder(builtinModelIds, modelIds, requestedOrder)),
        );
        models = models.renameExactModel(normalizedProviderId, originalId, nextId);
      }
      models =
        recommended && isStructurallyEmpty(config.toJSON())
          ? models.deleteExact(normalizedProviderId, nextId)
          : models.setExact(normalizedProviderId, nextId, config, recommended);
      return { providers, models, providerOrder: current.providerOrder };
    });
  }

  async deletePersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const normalizedModelId = normalizeId("modelId", modelId);
    const builtin = await this.#kanbanosBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      const provider = current.providers.get(normalizedProviderId);
      const inherited =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(builtin, current.providers, normalizedProviderId);
      if (inherited.includes(normalizedModelId))
        throw new Error(`Built-in Model 不能删除: ${normalizedProviderId}/${normalizedModelId}`);
      if (!provider?.personalModelIds?.includes(normalizedModelId)) {
        throw new Error(`Personal Model 不存在: ${normalizedProviderId}/${normalizedModelId}`);
      }
      return {
        providers: current.providers.set(
          normalizedProviderId,
          provider
            .withPersonalModelIds(
              provider.personalModelIds.filter((candidate) => candidate !== normalizedModelId),
            )
            .withModelOrder(
              normalizeModelOrder(
                inherited,
                provider.personalModelIds.filter((candidate) => candidate !== normalizedModelId),
                provider.modelOrder ?? [],
              ),
            ),
        ),
        models: current.models.deleteExact(normalizedProviderId, normalizedModelId),
        providerOrder: current.providerOrder,
      };
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const dispose of this.#sourceDisposers.splice(0)) dispose();
    this.#listeners.clear();
  }

  #updatePersonal(
    transform: (current: ProviderConfigLayerSnapshot) => ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    return this.#personalRepository.update((current) => ({
      // Provider/Model/排序只修改自己的成员，不能因共用文件清掉默认选择。
      defaultModelSelection: current.defaultModelSelection,
      ...transform(current),
    }));
  }

  #emit(reason: string): void {
    if (this.#disposed) return;
    for (const listener of this.#listeners) listener(reason || "changed");
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error("ProviderConfigService 已 dispose");
  }
}

function isStructurallyEmpty(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.length === 0;
  return Object.values(value).every(isStructurallyEmpty);
}

function assertProviderLabelMutationIsUnique(
  providerId: ProviderId,
  currentProviders: ProviderConfigMap,
  nextProviders: ProviderConfigMap,
): void {
  const currentLabel = currentProviders.getRule(providerId)?.providerName?.trim();
  const nextLabel = nextProviders.getRule(providerId)?.providerName?.trim();
  const currentKey = currentLabel?.toLocaleLowerCase();
  const nextKey = nextLabel?.toLocaleLowerCase();
  if (!nextKey || nextKey === currentKey) return;
  for (const candidate of nextProviders.rules()) {
    const candidateId = candidate.providerId;
    if (candidateId === providerId) continue;
    if (candidate.providerName?.trim().toLocaleLowerCase() === nextKey) {
      throw new Error(`Provider 名称已存在: ${nextLabel}`);
    }
  }
}

function normalizePersonalProviderMembership(
  personal: ProviderConfig | undefined,
  builtin: ProviderConfig | undefined,
  inheritedModelIds?: readonly ModelId[],
): ProviderConfig | undefined {
  if (!personal) return undefined;
  const builtinModelIds = uniqueInOrder(inheritedModelIds ?? builtin?.builtinModelIds ?? []);
  const builtinSet = new Set(builtinModelIds);
  const personalModelIds = uniqueInOrder(personal.personalModelIds ?? []).filter(
    (modelId) => !builtinSet.has(modelId),
  );
  let normalized = personal.withPersonalModelIds(personalModelIds);
  if (personal.modelOrder !== undefined && personal.modelOrder !== null) {
    normalized = normalized.withModelOrder(
      normalizeModelOrder(builtinModelIds, personalModelIds, personal.modelOrder),
    );
  }
  return normalized;
}

function assertNonEmptyId(label: string, value: string): void {
  if (!value.trim()) throw new Error(`${label} 不能为空`);
}

function normalizeId(label: string, value: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} 不能为空`);
  return normalized;
}

function uniqueInOrder<T extends string>(values: readonly T[]): T[] {
  const result: T[] = [];
  for (const value of values) if (!result.includes(value)) result.push(value);
  return result;
}

function normalizeProviderOrder(
  _kanbanosBuiltinProviders: ProviderConfigMap,
  personalProviders: ProviderConfigMap,
  requested: readonly ProviderId[],
): ProviderId[] {
  const personalIds = personalProviders
    .entries()
    .filter(([, config]) => config.group === "standard-personal")
    .map(([providerId]) => providerId);
  return [...resolveOwnedOrder([], personalIds, requested)];
}

function appendCurrentProviderOrder(
  kanbanosBuiltinProviders: ProviderConfigMap,
  personalProviders: ProviderConfigMap,
  currentOrder: readonly ProviderId[] | undefined,
  addedProviderId: ProviderId,
): ProviderId[] {
  const current = normalizeProviderOrder(
    kanbanosBuiltinProviders,
    personalProviders,
    currentOrder ?? [],
  );
  return normalizeProviderOrder(kanbanosBuiltinProviders, personalProviders, [
    ...current.filter((providerId) => providerId !== addedProviderId),
    addedProviderId,
  ]);
}

function normalizeModelOrder(
  builtinModelIds: readonly ModelId[],
  personalModelIds: readonly ModelId[],
  requested: readonly ModelId[],
): ModelId[] {
  return [...resolveOwnedOrder(builtinModelIds, personalModelIds, requested)];
}

function nextPersonalProviderId(
  occupied: ReadonlySet<ProviderId>,
  templateId?: ProviderTemplateId,
): ProviderId {
  const base = templateId ? normalizeProviderIdSeed(templateId) : "new-provider";
  if (!occupied.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
}

function normalizeProviderIdSeed(value: string): string {
  return (
    value
      .trim()
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "new-provider"
  );
}

function resolvePersonalProviderBaselines(
  kanbanosBuiltin: ProviderConfigLayerSnapshot,
  personalProviders: ProviderConfigMap,
): ProviderConfigMap {
  const personal = personalProviders.mapConfigs((config, _id, rule) => {
    const template = rule.templateId
      ? kanbanosBuiltin.providerTemplates?.get(rule.templateId)
      : undefined;
    return template ? template.config.overlay(config) : config;
  });
  return kanbanosBuiltin.providers.overlay(personal);
}

function resolveTemplateBaseline(
  builtin: ProviderConfigLayerSnapshot,
  providers: ProviderConfigMap,
  providerId: ProviderId,
): ProviderConfig | undefined {
  const templateId = providers.getRule(providerId)?.templateId;
  return templateId ? builtin.providerTemplates?.get(templateId)?.config : undefined;
}

function resolveProviderBuiltinModelIds(
  builtin: ProviderConfigLayerSnapshot,
  personalProviders: ProviderConfigMap,
  providerId: ProviderId,
): readonly ModelId[] {
  return (
    builtin.providers.get(providerId)?.builtinModelIds ??
    resolveTemplateBaseline(builtin, personalProviders, providerId)?.builtinModelIds ??
    []
  );
}

function nextPersonalProviderLabel(seed: string, providers: ProviderConfigMap): string {
  const base = seed.trim() || "new-provider";
  const labels = new Set(
    providers
      .rules()
      .map((provider) => provider.providerName?.trim().toLocaleLowerCase())
      .filter((label): label is string => Boolean(label)),
  );
  if (!labels.has(base.toLocaleLowerCase())) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!labels.has(candidate.toLocaleLowerCase())) return candidate;
  }
}
