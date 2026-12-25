/**
 * Canonical substrate MCP-entry discrimination (single source; connectors and
 * adapters both import from here so strip/removal/live-check paths cannot drift).
 * Hostname spelling is deliberately irrelevant: any entry targeting port 7410
 * may resolve to loopback via hosts/DNS and reach a 7410 squatter, so it is
 * treated as built-in regardless of literal host or bearer presence.
 *
 * Config-level (`isBuiltInSubstrateMcpEntry`): an entry is substrate when a
 * parseable/authority port targets 7410 (any protocol — ws/wss/http/https/sse),
 * it bears the substrate token (any nested shape). A URL-less explicit-remote
 * entry (http/https/sse/ws/…) with no 7410 URL and no bearer proves no built-in
 * target, so removal keeps it (a legitimate user URL-less http entry).
 * A URL-less entry with unspecified/custom transport (headers-only, or a
 * stdio-like entry omitting `type`) proves no remote target and is substrate
 * only via its bearer. `isProvablyLiveSubstrateMcpEntry` is fail-closed for
 * revocation proof: a URL-less connected/connecting projection over an
 * explicit remote transport counts as still live (it cannot be distinguished
 * from the pooled 7410 connection during reconcile lag), as does any
 * bearer-bearing entry regardless of a distinct URL. A stdio command, a command-based
 * local proxy, or a non-7410 URL under any alternate field name proves a
 * distinct target only when NO alternate URL field (url/serverUrl/endpoint/
 * urlPath — blank fields skipped) targets 7410.
 */
export const SUBSTRATE_TOKEN_ENV_VAR_NAME = "SUBSTRATE_TOKEN";

const URL_FIELDS = ["url", "serverUrl", "endpoint", "urlPath", "href"] as const;

/** F-12: nested `connection:{url/type/...}` is an alternate entry shape (the
 *  mcp-config survivor scan already treated connection.url/href as URL
 *  sources) — predicate, survivor scan and live check all read URLs/transport
 *  through these helpers so the sources cannot drift. */
/** F-39: a kept-by-reference non-plain entry may carry a prototype accessor
 *  that throws after disposal. Reads must never escape the predicates —
 *  a throw is reported so callers fail closed (drop / still-live) instead
 *  of throwing or treating the field as absent. */
function readField(
  obj: Record<string, unknown>,
  key: PropertyKey,
): { threw: boolean; value: unknown } {
  try {
    // F-9: never invoke accessors — a flipping getter (clean now, token
    // later on the by-reference entry) must fail closed here, since the
    // entry may be handed out by reference after a clean verdict.
    for (let o: object | null = obj; o !== null; o = Object.getPrototypeOf(o)) {
      const d = Object.getOwnPropertyDescriptor(o, key);
      if (d !== undefined) {
        if (!("value" in d)) return { threw: true, value: undefined };
        return { threw: false, value: d.value };
      }
    }
    return { threw: false, value: undefined };
  } catch {
    return { threw: true, value: undefined };
  }
}
function connectionRecord(entry: Record<string, unknown>): {
  rec: Record<string, unknown> | undefined;
  threw: boolean;
} {
  const r = readField(entry, "connection");
  if (r.threw) return { rec: undefined, threw: true };
  const conn = r.value;
  return {
    rec:
      conn !== null && (typeof conn === "object" || typeof conn === "function") && !Array.isArray(conn)
        ? (conn as Record<string, unknown>)
        : undefined,
    threw: false,
  };
}
function entryUrlsInternal(entry: Record<string, unknown>): { urls: string[]; threw: boolean } {
  const urls: string[] = [];
  let threw = false;
  const collect = (rec: Record<string, unknown>) => {
    for (const field of URL_FIELDS) {
      const r = readField(rec, field);
      if (r.threw) {
        threw = true;
        continue;
      }
      if (typeof r.value === "string" && r.value.trim() !== "") urls.push(r.value.trim());
    }
  };
  collect(entry);
  const connR = connectionRecord(entry);
  if (connR.threw) threw = true;
  // F-7: walk nested connection.connection chains to the same depth (4) as
  // entryTransportInternal — a parseable non-7410 URL in a deeper connection
  // proves a distinct target and must not read as URL-less explicit-remote.
  // F-5: unbounded (cycle-guarded) walk — a fixed depth cap is evadable by
  // nesting deeper; a revisited node fail-closes via threw.
  const seenConn = new Set<object>([entry]);
  let nested = connR.rec;
  while (nested !== undefined) {
    if (seenConn.has(nested)) { threw = true; break; }
    seenConn.add(nested);
    collect(nested);
    const r = readField(nested, "connection");
    if (r.threw) { threw = true; break; }
    nested =
      r.value !== null && (typeof r.value === "object" || typeof r.value === "function") && !Array.isArray(r.value)
        ? (r.value as Record<string, unknown>)
        : undefined;
  }
  return { urls, threw };
}
export function entryUrls(entry: Record<string, unknown>): string[] {
  return entryUrlsInternal(entry).urls;
}
function entryTransportInternal(entry: Record<string, unknown>): {
  transport: string | undefined;
  threw: boolean;
} {
  const connR = connectionRecord(entry);
  let threw = connR.threw;
  const candidates = [
    readField(entry, "type"),
    readField(entry, "transport"),
    connR.rec !== undefined ? readField(connR.rec, "type") : { threw: false, value: undefined },
    connR.rec !== undefined
      ? readField(connR.rec, "transport")
      : { threw: false, value: undefined },
  ];
  // F-3: follow deeper nested connection chains (connection.connection…) so a
  // remote transport spelled there cannot survive the survivor scan.
  // F-5: unbounded (cycle-guarded) walk to match entryUrlsInternal.
  const seenConn = new Set<object>([entry]);
  if (connR.rec !== undefined) seenConn.add(connR.rec);
  let nested = connR.rec;
  while (nested !== undefined) {
    const r = readField(nested, "connection");
    if (r.threw) { threw = true; break; }
    const nextRec = r.value !== null && (typeof r.value === "object" || typeof r.value === "function") && !Array.isArray(r.value) ? (r.value as Record<string, unknown>) : undefined;
    if (nextRec !== undefined) {
      if (seenConn.has(nextRec)) { threw = true; break; }
      seenConn.add(nextRec);
      candidates.push(readField(nextRec, "type"), readField(nextRec, "transport"));
    }
    nested = nextRec;
  }
  for (const c of candidates) {
    if (c.threw) {
      threw = true;
      continue;
    }
    if (typeof c.value === "string" && c.value.trim() !== "")
      return { transport: c.value.trim().toLowerCase(), threw };
  }
  return { transport: undefined, threw };
}
export function entryTransport(entry: Record<string, unknown>): string | undefined {
  return entryTransportInternal(entry).transport;
}
function hasCommandInternal(entry: Record<string, unknown>): { has: boolean; threw: boolean } {
  const r = readField(entry, "command");
  if (r.threw) return { has: false, threw: true };
  return { has: typeof r.value === "string" && r.value.trim() !== "", threw: false };
}
function hasCommand(entry: Record<string, unknown>): boolean {
  return hasCommandInternal(entry).has;
}
const REMOTE_TRANSPORTS = new Set([
  "http",
  "https",
  "sse",
  "ws",
  "wss",
  "websocket",
  "streamable-http",
  "streamable_http",
  "streamablehttp",
]);
export interface SubstrateTokenMatchOptions {
  /** Actual SUBSTRATE_TOKEN value(s); a bearer carrying the literal value counts. */
  readonly tokenValues?: Iterable<string>;
  /** Env map the MCP client expands; a var alias whose value is the token counts. */
  readonly envVarValues?: Record<string, string | undefined>;
}
const tokenValuesCache = new WeakMap<object, string[]>();
function materializeTokenValues(opts?: SubstrateTokenMatchOptions): string[] | undefined {
  const tv = opts?.tokenValues;
  if (!tv) return undefined;
  if (Array.isArray(tv)) return tv;
  if (typeof tv === "object") {
    // F-5: only self-iterators (one-shot generators, whose [Symbol.iterator]()
    // returns themselves) may be cached — they cannot be replayed. Re-iterable
    // collections (Set/array-likes) are spread fresh so tokens added after a
    // first call (rotation) are seen instead of matching a stale snapshot.
    let selfIterator = false;
    try { selfIterator = tv[Symbol.iterator]?.() === (tv as unknown); } catch { selfIterator = false; }
    if (!selfIterator) return [...tv];
    const hit = tokenValuesCache.get(tv);
    if (hit !== undefined) return hit;
    const arr = [...tv];
    tokenValuesCache.set(tv, arr);
    return arr;
  }
  return [...tv];
}
// F-4: encoded forms of a token count as references, mirroring the deep
// scrub in bootstrap mcp-config.ts (base64/base64url/hex/url-encoded/reversed
// and separator-split forms) so canonical predicate, removal, and revocation
// scans cannot drift. Pure-JS encode/decode (no Node Buffer) for renderer use.
const B64_STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
function b64EncodeBytes(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2];
    out += B64_STD[a >> 2];
    out += B64_STD[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? "=" : B64_STD[(((b & 15) << 2) | ((c ?? 0) >> 6)) & 63];
    out += c === undefined ? "=" : B64_STD[c & 63];
  }
  return out;
}
function b64DecodeToString(s: string): string | null {
  const clean = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (clean.length % 4 === 1) return null;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4);
    const vals = [...chunk].map((ch) => B64_STD.indexOf(ch));
    if (vals.some((v) => v < 0)) return null;
    const pad = chunk.length < 4 ? 4 - chunk.length : 0;
    const n = ((vals[0] ?? 0) << 18) | ((vals[1] ?? 0) << 12) | ((vals[2] ?? 0) << 6) | (vals[3] ?? 0);
    bytes.push((n >> 16) & 255);
    if (pad < 2) bytes.push((n >> 8) & 255);
    if (pad < 1) bytes.push(n & 255);
  }
  try { return utf8Decoder.decode(new Uint8Array(bytes)); } catch { return null; }
}
const compactAlnumShared = (v: string): string => v.replace(/[^A-Za-z0-9]/g, "");
interface TokenForms { token: string; forms: string[]; compactForms: string[]; reversed: string; byteLength: number; compactToken: string; compactEncodedForms: string[] }
// F-7: no module-level cache — reversible encodings of a token must not be
// retained after revocation/rotation in long-lived renderer memory. Forms
// are computed per call and dropped with the call frame.
function computeTokenForms(t: string): TokenForms {
  const bytes = utf8Encoder.encode(t);
  const std = b64EncodeBytes(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  let uri = "";
  try { uri = encodeURIComponent(t); } catch { uri = ""; }
  const reversed = Array.from(t).reverse().join("");
  const forms = [std, std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), hex, hex.toUpperCase(), uri].filter((f) => f !== ""); // F-26: upper-case hex is the same encoding — include it so literal/compact checks match any case
  return { token: t, forms, compactForms: [...new Set([compactAlnumShared(t), ...forms.map(compactAlnumShared)])].filter((f) => f !== ""), reversed, byteLength: bytes.length, compactToken: compactAlnumShared(t), compactEncodedForms: [...new Set(forms.map(compactAlnumShared))].filter((f) => f !== "") };
}
function decodedContainsToken(decoded: string, entries: TokenForms[]): boolean {
  // F-24/F-25: no length floor (F-3 fail-closed) — a short token's
  // encoded/decoded form must still match; gating to >=8 bytes let
  // base64(prefix+shortToken) with no length validation evade the scan.
  return entries.some((tf) => decoded.includes(tf.token) || decoded.includes(tf.reversed) || tf.forms.some((f) => decoded.includes(f)));
}
function tokenScalarMatches(value: string, tokenValues: string[]): boolean {
  const entries = tokenValues.filter((t) => t !== "").map(computeTokenForms);
  if (entries.length === 0) return false;
  const literalHit = (s: string): boolean =>
    entries.some((tf) => s.includes(tf.token) || s.includes(tf.reversed) || tf.forms.some((f) => s.includes(f))); // F-24/F-25: encoded forms at any token length (no F-14 >=8-byte floor)
  if (literalHit(value)) return true;
  // F-8: normalize/scan once per scalar, not once per token; candidate
  // decodes are computed once and checked against all tokens (no
  // token x match x token blowup on large values with many long runs).
  const nfkc = /[^\x00-\x7f]/.test(value) ? value.normalize("NFKC") : value;
  if (nfkc !== value && literalHit(nfkc)) return true;
  const compact = compactAlnumShared(value);
  const compactNfkc = nfkc !== value ? compactAlnumShared(nfkc) : compact;
  const reversedCompact = Array.from(compactNfkc).reverse().join("");
  const compactHit = (s: string): boolean => { const ls = s.toLowerCase(); return entries.some((tf) => (tf.compactToken !== "" && s.includes(tf.compactToken)) || tf.compactEncodedForms.some((f) => s.includes(f) || ls.includes(f.toLowerCase()))); }; // F-25 any length; F-26 case-folded so separator-split upper/mixed-case hex matches the lower-case hex form
  if (compactHit(compact) || compactHit(compactNfkc) || compactHit(reversedCompact)) return true;
  if (value.includes("%")) {
    try { const dec = decodeURIComponent(value); if (dec !== value && decodedContainsToken(dec, entries)) return true; } catch { /* not url-encoded */ }
  }
  // F-14: encoded-form scans run only for >=8-byte tokens, are indexed
  // once per token set (single alternation + per-decode cache) instead of
  // rescanning every token/form per candidate, and dedupe decode slices —
  // no token x match x offset x token blowup on large values.
  const longEntries = entries; // F-25: decoded b64/hex scans cover ALL tokens — excluding <8-byte tokens let base64/hex(prefix+shortToken) evade
  if (longEntries.length === 0) return false;
  const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const decodedRe = new RegExp(longEntries.flatMap((tf) => [escRe(tf.token), escRe(tf.reversed), ...tf.forms.map(escRe)]).join("|"));
  const decodedCache = new Map<string, boolean>();
  const decodedHit = (dec: string): boolean => { let hit = decodedCache.get(dec); if (hit === undefined) { hit = decodedRe.test(dec); decodedCache.set(dec, hit); } return hit; };
  const minLongByteLen = Math.min(...longEntries.map((tf) => tf.byteLength));
  const minB64Len = Math.max(4, Math.ceil(minLongByteLen / 3) * 4); // F-25: no 8-char floor for short tokens
  // F-52: separator-split base64 of prefix+token matches neither compactHit (token-alone forms) nor the fragmented original runs below — strip separators, decode from each fragment boundary (offsets 0-3), and test the decoded text.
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
          if (slice.length < Math.max(4, minB64Len)) continue;
          const dec = b64DecodeToString(slice);
          if (dec !== null && utf8Encoder.encode(dec).length >= minLongByteLen && decodedHit(dec)) return true;
        }
      }
    }
  }
  const seenSlices = new Set<string>();
  for (const match of nfkc.matchAll(/[A-Za-z0-9+/=_-]{4,}/g)) { // F-35: {8,} missed base64(prefix+shortToken) runs under 8 chars; minB64Len below still bounds slices
    const cand = match[0];
    if (cand.length < minB64Len) continue;
    for (let off = 0; off < Math.min(4, cand.length); off += 1) {
      const rest = cand.slice(off);
      const slice = rest.slice(0, Math.floor(rest.length / 4) * 4);
      if (slice.length < minB64Len || seenSlices.has(slice)) continue;
      seenSlices.add(slice);
      const dec = b64DecodeToString(slice);
      if (dec !== null && utf8Encoder.encode(dec).length >= minLongByteLen && decodedHit(dec)) return true; // F-15: byte-length gate (char length undercounts multibyte tokens)
    }
  }
  // F-15: byte-accurate hex check — search token byte forms in the raw
  // decoded bytes (latin1 projection), trying BOTH odd-nibble alignments,
  // so multibyte tokens round-trip regardless of UTF-8 validity around
  // them (a non-fatal UTF-8 decode would replace/split their bytes).
  const toLatin1 = (bytes: Uint8Array): string => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return s; };
  const byteNeedles = longEntries.flatMap((tf) => {
    const enc = (s: string): string => toLatin1(utf8Encoder.encode(s));
    return [enc(tf.token), enc(tf.reversed), ...tf.forms.map((f) => enc(f))];
  }).filter((n) => n !== "");
  for (const match of nfkc.matchAll(/[0-9a-fA-F]{4,}/g)) { // F-25: {16,} missed hex(prefix+shortToken); the minLongByteLen*2 check below still bounds work per token set
    const run = match[0];
    if (run.length < minLongByteLen * 2) continue;
    // F-33: try BOTH nibble alignments regardless of parity — an even-length
    // run can still carry the token at an odd nibble offset (extra hex char
    // on both sides), which the parity-gated [run] decode would miss.
    const alignments = [run, run.slice(1), run.slice(0, -1)];
    for (const cand of alignments) {
      if (cand.length < minLongByteLen * 2) continue;
      const bytes = new Uint8Array(cand.length >> 1);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(cand.slice(i * 2, i * 2 + 2), 16);
      const haystack = toLatin1(bytes); // F-34: build the latin1 projection once per alignment, not once per needle
      if (byteNeedles.some((n) => haystack.includes(n))) return true;
      const dec = utf8Decoder.decode(bytes);
      if (utf8Encoder.encode(dec).length >= minLongByteLen && decodedHit(dec)) return true;
    }
  }
  return false;
}
function tokenValueMatches(value: string, opts?: SubstrateTokenMatchOptions): boolean {
  const tokenValues = materializeTokenValues(opts); // F-5: materialize a one-shot Iterable once (cached) — re-iterating/spreading per env entry exhausted generators (alias matches silently failed) and was quadratic
  if (tokenValues && tokenValues.length > 0 && tokenScalarMatches(value, tokenValues)) return true;
  if (opts?.envVarValues) {
    const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tokenSet = tokenValues ? new Set(tokenValues) : undefined;
    for (const [name, v] of Object.entries(opts.envVarValues)) {
      if (!v || !(tokenSet && tokenSet.has(v))) continue;
      // F-4: alias names match only as exact values or $NAME/${NAME}
      // expansions — never whole-identifier words in prose. Bare $NAME
      // counts at any length: the $ prefix marks an expansion the MCP
      // client will expand to the token, even for 1-3 char aliases.
      if (value === name || value.includes(`\${${name}}`)) return true;
      if (new RegExp(`\\$\\{?${escapeRe(name)}(?![A-Za-z0-9_])`).test(value)) return true;
    }
  }
  return false;
}
const CREDENTIAL_KEY_RE =
  /(?:bearer|auth|token|credential|secret|connection|api[-_]?key|password|^env$|^headers$)/i; // F-3: nested connection credential fields count
/** Canonical bearer check (exported for toolkit live-check, F-11): handles
 *  string/callable/record entries; literal token values count via opts. */
export function isSubstrateBearerEntry(value: unknown, opts?: SubstrateTokenMatchOptions): boolean {
  if (typeof value === "string")
    return tokenValueMatches(value, opts) || /\$\{?SUBSTRATE_TOKEN(?![A-Za-z0-9_])/i.test(value);
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return isSubstrateBearer(value as Record<string, unknown>, opts);
  } catch {
    return true;
  } // F-39: throwing bearer accessor fail-closes
}
function isSubstrateBearer(
  entry: Record<string, unknown>,
  opts?: SubstrateTokenMatchOptions,
): boolean {
  // F-3: read via the no-invoke descriptor walk (readField), never directly —
  // a flipping accessor could return a clean value on this read and
  // SUBSTRATE_TOKEN on the later client read of the by-reference entry.
  // An accessor here fail-closes (true), matching the visit walk below.
  const bearerRead = readField(entry, "bearerTokenEnvVar");
  if (bearerRead.threw) return true;
  const bearerRef = bearerRead.value;
  if (typeof bearerRef === "string" && bearerRef.trim().toUpperCase() === SUBSTRATE_TOKEN_ENV_VAR_NAME)
    return true;
  // F-82: by value, not header name — any header referencing SUBSTRATE_TOKEN
  // (Authorization/Proxy-Authorization/X-Api-Key/...) counts, as does any
  // bearerTokenEnvVar referencing it (not only the exact name).
  if (
    typeof bearerRef === "string" &&
    (/substrate_token/i.test(bearerRef) || tokenValueMatches(bearerRef, opts))
  )
    return true;
  // F-4: only credential-carrying subtrees count — a description/prose field
  // merely mentioning substrate_token or an alias word is not a bearer.
  // Literal token values still count in credential contexts (headers/env/bearer*).
  // F-3: completed-clean memo + budget — a shared DAG node must not be re-walked on every sibling branch (exponential), and unbounded walks fail closed (true)
  let bearerBudget = 8192;
  const bearerDoneCredentialClean = new Set<object>();
  const bearerDonePlainClean = new Set<object>();
  const visit = (value: unknown, seen: Set<object>, credential: boolean): boolean => {
    // Expansions/literal values count in any field (args/url/command included);
    // a bare substrate_token word counts only in a credential context.
    if (typeof value === "string")
      return (
        tokenValueMatches(value, opts) ||
        /\$\{?SUBSTRATE_TOKEN(?![A-Za-z0-9_])/i.test(value) ||
        (credential && /substrate_token/i.test(value))
      );
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
    if (bearerDoneCredentialClean.has(value)) return false; // F-3: completed clean even in a credential context — clean in every context
    if (!credential && bearerDonePlainClean.has(value)) return false; // F-3: completed clean in a non-credential context
    if (seen.has(value)) return false;
    if (--bearerBudget < 0) return true; // F-3: budget exhausted — fail closed instead of re-walking a shared DAG indefinitely
    seen.add(value);
    try {
      if (value instanceof String) { // F-3(rev): boxed String carries its full text — the own-key walk below sees only single-character indices and misses the token/URL text
        const prim = String.prototype.valueOf.call(value);
        if (
          tokenValueMatches(prim, opts) ||
          /\$\{?SUBSTRATE_TOKEN(?![A-Za-z0-9_])/i.test(prim) ||
          (credential && /substrate_token/i.test(prim))
        )
          return true;
        return Reflect.ownKeys(value).some((k) => { // extra own props beyond indices/length are still client-readable
          if (k === "length" || (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k))) return false;
          const cred = credential || (typeof k === "string" && CREDENTIAL_KEY_RE.test(k));
          if (cred && typeof k === "string" && (/substrate_token/i.test(k) || tokenValueMatches(k, opts))) return true;
          const fd = Object.getOwnPropertyDescriptor(value, k);
          if (fd !== undefined && !("value" in fd)) return true; // F-9: accessor fail-closed
          let val: unknown;
          try { val = fd !== undefined && "value" in fd ? fd.value : (value as unknown as Record<PropertyKey, unknown>)[k]; } catch { return true; }
          return visit(val, seen, cred);
        });
      }
      if (Array.isArray(value)) {
        if (value.some((item) => visit(item, seen, credential))) return true;
        // F-2: extra own properties on an array (beyond indices/length) are
        // invisible to the element walk — e.g. arr.Authorization bearing the
        // token — so walk them like object keys, fail-closed on accessors.
        return Reflect.ownKeys(value).some((k) => {
          if (k === "length") return false;
          if (typeof k === "string" && /^(0|[1-9]\d*)$/.test(k) && Number(k) < value.length) return false;
          const cred = credential || (typeof k === "string" && CREDENTIAL_KEY_RE.test(k));
          if (
            cred &&
            typeof k === "string" &&
            (/substrate_token/i.test(k) || tokenValueMatches(k, opts))
          )
            return true;
          let val: unknown;
          const fd = Object.getOwnPropertyDescriptor(value, k);
          if (fd !== undefined && !("value" in fd)) return true; // F-9: accessor fail-closed, as below
          try {
            val = fd !== undefined && "value" in fd ? fd.value : (value as unknown as Record<PropertyKey, unknown>)[k];
          } catch {
            return true;
          }
          return visit(val, seen, cred);
        });
      }
      // F-2: Map/Set entries are invisible to key walks — a headers Map (or a
      // Set) holding "Authorization: Bearer <token>" must count, matching
      // containsTokenReference in mcp-config. On a miss, fall through to the
      // own-keys walk below for any extra own properties.
      if (value instanceof Map) {
        if (
          [...value.entries()].some(
            ([mk, mv]) =>
              visit(mk, seen, credential) ||
              visit(mv, seen, credential || (typeof mk === "string" && CREDENTIAL_KEY_RE.test(mk))),
          )
        )
          return true;
      } else if (value instanceof Set) {
        if ([...value.values()].some((item) => visit(item, seen, credential))) return true;
      }
      if (typeof value === "function") {
        return Reflect.ownKeys(value).some((k) => {
          if (k === "arguments" || k === "caller") return false;
          const cred = credential || (typeof k === "string" && CREDENTIAL_KEY_RE.test(k));
          if (
            cred &&
            typeof k === "string" &&
            (/substrate_token/i.test(k) || tokenValueMatches(k, opts))
          )
            return true;
          let val: unknown;
          const fd = Object.getOwnPropertyDescriptor(value, k);
          if (fd !== undefined && !("value" in fd)) return true; // F-9: accessor — fail closed without invoking (flipping getter TOCTOU)
          try {
            val = fd !== undefined && "value" in fd ? fd.value : (value as unknown as Record<PropertyKey, unknown>)[k];
          } catch {
            return true;
          }
          return visit(val, seen, cred);
        });
      }
      // F-13: walk ALL own keys (non-enumerable/symbol too, fail closed on
      // throwing getters) — an enumerable-only walk missed non-enumerable
      // Authorization headers bearing the token.
      for (const key of Reflect.ownKeys(value as Record<string, unknown>)) {
        const cred = credential || (typeof key === "string" && CREDENTIAL_KEY_RE.test(key));
        if (
          cred &&
          typeof key === "string" &&
          (/substrate_token/i.test(key) || tokenValueMatches(key, opts))
        )
          return true;
        let val: unknown;
        const fd = Object.getOwnPropertyDescriptor(value, key);
        if (fd !== undefined && !("value" in fd)) return true; // F-9: accessor — fail closed without invoking (flipping getter TOCTOU)
        try {
          val = fd !== undefined && "value" in fd ? fd.value : (value as Record<PropertyKey, unknown>)[key];
        } catch {
          return true;
        }
        if (visit(val, seen, cred)) return true;
      }
      return false;
    } finally {
      seen.delete(value);
      (credential ? bearerDoneCredentialClean : bearerDonePlainClean).add(value); // F-3: completed-node memo — a true verdict unwinds straight to the top call, so only clean completions are ever reused
    }
  };
  return visit(entry, new Set(), false);
}
export function urlTargets7410(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.port === "7410";
  } catch {
    // Unparseable (F-74): only the authority segment proves a 7410 target.
    // Strip query/fragment first so `:7410` appearing there (redirect
    // params etc.) of an otherwise distinct URL cannot misclassify it, then
    // require the port to terminate the authority (followed by whitespace
    // or end) — `user7410:`, `user:7410@host:9999`, and `host:7410.evil`
    // do not prove it.
    const noQuery = url.split(/[?#]/, 1)[0]!;
    const afterSlashes = noQuery.includes("//")
      ? noQuery.slice(noQuery.indexOf("//") + 2)
      : noQuery;
    // F-12: strip userinfo (`user@host:7410`) before the anchored regex.
    const authority = (afterSlashes.split("/", 1)[0] ?? "").split("@").pop() ?? "";
    // F-3: the host class must admit ':' so bare mapped-IPv6 spellings
    // (`::ffff:127.0.0.1:7410`, `0:0:0:0:0:ffff:7f00:1:7410`) match — the
    // port is the final `:7410` segment, still requiring a delimiter/end.
    return (
      /^(?:\[[^\]]+\]:7410|[A-Za-z0-9.:-]+:7410)(?:$|[\s/?#"')\]])/.test(authority) ||
      /^(?:\[[^\]]+\]:7410|[A-Za-z0-9.:-]+:7410)$/.test(authority)
    );
  }
}

/** Config-level predicate: strip/remove a substrate entry when targeting 7410 or bearing the substrate token. A URL-less entry (explicit-remote or unspecified transport) is built-in only via its bearer — the remote shape alone proves no 7410 target, so legitimate user URL-less http entries are kept on toggle-off. */
function urlTargetsBuiltIn7410(url: string): boolean {
  // F-3 (config-level removal only): any host targeting port 7410 may resolve
  // to loopback via hosts/DNS and reach a 7410 squatter, so host spelling
  // proves nothing for eviction.
  return urlTargets7410(url);
}
export function isLoopbackHost(rawHost: string): boolean {
  let h = rawHost.trim().toLowerCase();
  if (h.startsWith("[")) h = h.slice(1, h.endsWith("]") ? -1 : undefined);
  h = h.replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  // F-7: the whole 127/8 block is loopback — any dotted 127.x.y.z (and the
  // integer/hex/127.1 spellings of a 127/8 address) dials loopback.
  const oct = (s: string): boolean => /^\d{1,3}$/.test(s) && Number(s) <= 255;
  const dotted = h.split(".");
  if (dotted.length === 4 && dotted[0] === "127" && dotted.slice(1).every(oct)) return true;
  if (dotted.length === 2 && dotted[0] === "127" && oct(dotted[1])) return true;
  if (/^\d+$/.test(h)) { const n = Number(h); if (n <= 0xffffffff && (n >>> 24) === 127) return true; }
  if (/^0x[0-9a-f]+$/.test(h)) { const n = parseInt(h, 16); if (n <= 0xffffffff && (n >>> 24) === 127) return true; }
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (
    /^(?:0*:){5}ffff:(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|7f[0-9a-f]{2}:0*1)$/.test(h) ||
    /^::ffff:(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|7f[0-9a-f]{2}:0*1)$/.test(h)
  ) {
    const m = /127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (m === null) return true; // hex mapped form (7fxx:0001) with first byte 7f
    if ([m[1], m[2], m[3]].every((s) => s !== undefined && oct(s))) return true;
  }
  return false;
}
/** Provably-live 7410: only a loopback host proves the built-in target; a
 * distinct host on 7410 is a distinct user target for revocation proof
 * (config-level removal above remains any-host fail-closed). */
export function urlTargetsLoopback7410(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.port === "7410" && isLoopbackHost(parsed.hostname);
  } catch {
    if (!urlTargets7410(url)) return false;
    const noQuery = url.split(/[?#]/, 1)[0]!;
    const afterSlashes = noQuery.includes("//")
      ? noQuery.slice(noQuery.indexOf("//") + 2)
      : noQuery;
    const authority = (afterSlashes.split("/", 1)[0] ?? "").split("@").pop() ?? "";
    // F-3: bare IPv6 hosts contain ':' — the host is everything before the
    // final `:7410` port segment, not before the first ':'.
    const openIdx = authority.indexOf("[");
    const closeIdx = openIdx >= 0 ? authority.indexOf("]", openIdx) : -1;
    let host: string;
    if (openIdx >= 0 && closeIdx > openIdx) {
      host = authority.slice(openIdx, closeIdx + 1);
    } else {
      const bare = (authority.split(/[\s/?#]/, 1)[0] ?? "").replace(/["')\]]+$/, "");
      const portIdx = bare.lastIndexOf(":7410");
      host = portIdx > 0 ? bare.slice(0, portIdx) : bare;
    }
    return isLoopbackHost(host);
  }
}

export function isBuiltInSubstrateMcpEntry(
  value: unknown,
  opts?: SubstrateTokenMatchOptions,
): boolean {
  // F-1 (round3): a string-shaped entry (bare URL / bearer text) is substrate
  // when it targets 7410 (any host, config-level) or bears the token —
  // matching the toolkit live check, so toggle-off removal evicts it too.
  if (typeof value === "string") {
    const s = value.replace(/\u0000/g, "");
    return urlTargetsBuiltIn7410(s) || isSubstrateBearerEntry(s, opts);
  }
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const entry = value as Record<string, unknown>;
  // F-39: any throwing url/type/command/bearer accessor fail-closes to
  // built-in (drop) — never throw, never treat the unreadable field as absent.
  const safeBearer = (): boolean => {
    try {
      return isSubstrateBearer(entry, opts);
    } catch {
      return true;
    }
  };
  const transportR = entryTransportInternal(entry);
  const urlsR = entryUrlsInternal(entry);
  const commandR = hasCommandInternal(entry);
  if (transportR.threw || urlsR.threw || commandR.threw) return true;
  const transport = transportR.transport;
  // F-3: URL/bearer take precedence over a spurious `command` on http-shaped
  // entries — only a genuine stdio transport proves a distinct local target.
  const urls = urlsR.urls;
  if (urls.length > 0) {
    if (urls.some(urlTargetsBuiltIn7410)) return true;
    if (transport === "stdio") return false;
    // F-11/F-3: a distinct non-7410 URL bearing the substrate token is still
    // built-in for removal — bearer takes precedence over a spurious
    // `command` (matching isProvablyLiveSubstrateMcpEntry), so standalone
    // removeSubstrateMcpEntry (toggle-off) has no later scrub and keeping it
    // would present the long-lived token to its distinct target. Fail closed: evict.
    if (safeBearer()) return true;
    if (commandR.has) return false; // F-14: a command proves a distinct local target for a non-7410 URL — keep the legitimate distinct-port entry
    return false;
  }
  if (transport === "stdio") return false;
  if (safeBearer()) return true;
  // URL-less explicit-remote without a 7410 URL/bearer proves no built-in target.
  if (commandR.has) return false;
  return false;
}

/** Live-projection predicate (fail-closed revocation proof): true when a
 * live substrate entry cannot be ruled out — 7410 loopback target, any
 * substrate bearer (even under a distinct URL), or a URL-less
 * connected/connecting projection over an explicit remote transport. */
export function isProvablyLiveSubstrateMcpEntry(
  value: unknown,
  opts?: SubstrateTokenMatchOptions,
): boolean {
  // F-1 (round3): string-shaped entries count live on loopback-7410/bearer,
  // exactly as the toolkit live check treats them.
  if (typeof value === "string") {
    const s = value.replace(/\u0000/g, "");
    return urlTargets7410(s) || isSubstrateBearerEntry(s, opts); // F-3: any-host 7410 may resolve to loopback — provably live for revocation, matching config-level eviction
  }
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  const entry = value as Record<string, unknown>;
  // F-39: throwing status/url/type/command/bearer accessors fail closed to
  // still-live (never throw out of the revocation proof).
  const safeBearer = (): boolean => {
    try {
      return isSubstrateBearer(entry, opts);
    } catch {
      return true;
    }
  };
  const statusR = readField(entry, "status");
  if (statusR.threw) return true;
  const status = typeof statusR.value === "string" ? statusR.value.trim().toLowerCase() : undefined;
  const transportR = entryTransportInternal(entry);
  const urlsR = entryUrlsInternal(entry);
  const commandR = hasCommandInternal(entry);
  if (status !== undefined && status !== "connected" && status !== "connecting") return false;
  if (transportR.threw || urlsR.threw || commandR.threw) return true;
  const transport = transportR.transport;
  const urls = urlsR.urls;
  // F-3: a terminal/stale projection status proves the entry unreachable, so
  // it is not provably live even when it targets loopback 7410 or bears a token.
  if (urls.length > 0) {
    if (transport === "stdio") return false;
    if (status !== undefined && status !== "connected" && status !== "connecting") return false;
    return urls.some(urlTargets7410) || safeBearer(); // F-3: any-host 7410 counts live (hosts/DNS squatter), not loopback-only
  }
  if (status !== undefined && status !== "connected" && status !== "connecting") return false;
  if (transport === "stdio") return false;
  if (safeBearer()) return true;
  if (commandR.has) return false;
  // URL-less connected/connecting remote projections prove no 7410/bearer
  // target — a legitimate user URL-less http server would match this shape,
  // so URL-less live remote projections fail closed as still live.
  return (status === "connected" || status === "connecting") && transport !== undefined && REMOTE_TRANSPORTS.has(transport);
}
