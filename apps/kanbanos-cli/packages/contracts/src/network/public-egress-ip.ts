import { BlockList, isIP } from "node:net";

export type IpAddressVersion = 0 | 4 | 6;

export interface PublicEgressIpBlockReason {
  reason: string;
  version: IpAddressVersion;
}

interface BlockedIpRange {
  address: string;
  family: "ipv4" | "ipv6";
  prefix: number;
  reason: string;
}

const BLOCKED_IP_RANGES: BlockedIpRange[] = [
  { address: "0.0.0.0", family: "ipv4", prefix: 8, reason: "unspecified IPv4 address" },
  { address: "10.0.0.0", family: "ipv4", prefix: 8, reason: "private IPv4 address" },
  { address: "127.0.0.0", family: "ipv4", prefix: 8, reason: "loopback IPv4 address" },
  {
    address: "100.64.0.0",
    family: "ipv4",
    prefix: 10,
    reason: "carrier-grade NAT IPv4 address",
  },
  { address: "169.254.0.0", family: "ipv4", prefix: 16, reason: "link-local IPv4 address" },
  { address: "172.16.0.0", family: "ipv4", prefix: 12, reason: "private IPv4 address" },
  { address: "192.168.0.0", family: "ipv4", prefix: 16, reason: "private IPv4 address" },
  {
    address: "192.0.0.0",
    family: "ipv4",
    prefix: 24,
    reason: "IETF protocol assignment IPv4 address",
  },
  { address: "198.18.0.0", family: "ipv4", prefix: 15, reason: "benchmark IPv4 address" },
  { address: "192.0.2.0", family: "ipv4", prefix: 24, reason: "documentation IPv4 address" },
  { address: "198.51.100.0", family: "ipv4", prefix: 24, reason: "documentation IPv4 address" },
  { address: "203.0.113.0", family: "ipv4", prefix: 24, reason: "documentation IPv4 address" },
  { address: "224.0.0.0", family: "ipv4", prefix: 4, reason: "multicast IPv4 address" },
  { address: "240.0.0.0", family: "ipv4", prefix: 4, reason: "reserved IPv4 address" },
  { address: "::", family: "ipv6", prefix: 128, reason: "unspecified IPv6 address" },
  { address: "::1", family: "ipv6", prefix: 128, reason: "loopback IPv6 address" },
  { address: "fc00::", family: "ipv6", prefix: 7, reason: "unique-local IPv6 address" },
  { address: "fec0::", family: "ipv6", prefix: 10, reason: "site-local IPv6 address" },
  { address: "fe80::", family: "ipv6", prefix: 10, reason: "link-local IPv6 address" },
  { address: "ff00::", family: "ipv6", prefix: 8, reason: "multicast IPv6 address" },
  // 0100::/8 discard-only (RFC 6666); config-service classifyIpv6Groups
  // already blocks it — keep both classifiers in agreement (F-6).
  { address: "0100::", family: "ipv6", prefix: 8, reason: "discard-only IPv6 address" },
  { address: "2001:db8::", family: "ipv6", prefix: 32, reason: "documentation IPv6 address" },
];

const BLOCKED_PUBLIC_EGRESS_RANGES = BLOCKED_IP_RANGES.map((range) => {
  const blockList = new BlockList();
  blockList.addSubnet(range.address, range.prefix, range.family);
  return { ...range, blockList };
});

export function normalizeIpAddressLiteral(value: string): string {
  // F-1: trailing-dot stripping is an FQDN rule for names/IPv4 only. A
  // colon-bearing (IPv6) value keeps its dots: `fe80::1.` is not the same
  // host identity as `fe80::1` (URL hostnames preserve the dot, and the
  // dotted group must fail IPv6 parsing instead of canonicalizing away).
  const lowered = value.toLowerCase();
  const undotted = lowered.includes(":") ? lowered : lowered.replace(/\.+$/, "");
  return undotted.replace(/^\[|\]$/g, "");
}

/** F-5: IPv4-shorthand candidate grammar — each dot part is decimal/octal digits or a 0x-prefixed hex number. Plain hex words (`deadbeef`, `1e2`) are DNS labels, never IP candidates. */
function isIpv4ShorthandCandidate(value: string): boolean {
  return (
    value !== "" &&
    value.split(".").every((part) => /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(part))
  );
}

/** Shared zone-stripping parse used by both helpers so they agree on zone-id literals. */
function parseIpLiteral(value: string): {
  bare: string;
  version: IpAddressVersion;
  ipv6Groups: readonly number[] | null;
} {
  const normalized = normalizeIpAddressLiteral(value);
  // Zone ids (%eth0, incl. URL-encoded %25eth0) classify by the bare
  // address for every literal family (F-6): a non-IPv6 value such as
  // `127.0.0.1%eth0` must not fall through as a DNS name in callers that
  // key locality off the parsed version.
  const zoneless = normalized.replace(/%25/gi, "%").split("%")[0] ?? "";
  if (zoneless.includes(":")) {
    const ipv6Groups = parseIpv6Groups(zoneless);
    // F-5: only a parseable IPv6 literal is version 6. An unparseable
    // colon-bearing value is not an IPv6 literal (malformed DNS-like
    // colon labels must not be misclassified as IP literals by
    // version-keyed callers); report version 0 and let hostname
    // validation reject it. The block reason below still fails closed.
    return { bare: zoneless, version: ipv6Groups ? 6 : 0, ipv6Groups };
  }
  // Canonicalize IPv4 shorthand (octal/hex/integer/short forms such as
  // `0177.0.0.1`, `0x7f.1`, `2130706433`) via the WHATWG URL parser, which
  // serializes them to a dotted quad (F-3). Restrict to the shorthand
  // alphabet so ordinary DNS names are never rewritten.
  let bare = zoneless;
  if (isIpv4ShorthandCandidate(bare)) {
    try {
      const canonical = new URL(`http://${bare}`).hostname.toLowerCase().replace(/\.+$/, "");
      if (isIP(canonical) === 4) {
        bare = canonical;
      }
    } catch {
      // Keep the bare value; its version stays 0 below.
    }
  }
  // F-3: agree with config-service parseIpv4Groups, which canonicalizes
  // dotless numeric forms (`2130706433`, `0x08080808`) to a dotted quad.
  // Reporting version 0 here made version-keyed callers classify the same
  // host differently (single-label vs public IPv4) than config-service.
  // A dotless loopback still blocks via the canonical quad below.
  const version = isIP(bare) as IpAddressVersion;
  return { bare, version, ipv6Groups: null };
}

export function getIpAddressVersion(value: string): IpAddressVersion {
  // F-2: a dotless numeric label (`2130706433`, `0x08080808`) canonicalizes
  // via the URL parser to a dotted quad and is dialed as that literal, so
  // it must report version 4 — agreeing with config-service
  // parseIpv4Groups/isIpLiteralHost — instead of 0, which made
  // version-keyed callers treat it as a single-label DNS name while the
  // block reason still blocked/public-classified the canonical quad.
  // Plain hex words (`deadbeef`) are not shorthand candidates and stay 0.
  const { version } = parseIpLiteral(value);
  return version;
}

/** WHATWG-canonical compressed text for parsed groups (F-1): always a
 * spelling BlockList range checks accept, regardless of the input form. */
function canonicalIpv6Text(groups: readonly number[]): string {
  const expanded = groups.map((group) => group.toString(16).padStart(4, "0")).join(":");
  try {
    return new URL(`http://[${expanded}]`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return expanded;
  }
}

export function getPublicEgressIpBlockReason(value: string): PublicEgressIpBlockReason | undefined {
  const { bare: normalized, version: parsedVersion, ipv6Groups } = parseIpLiteral(value);
  // Block classification keys off the canonicalized bare literal, not the
  // public version: a dotless numeric label reports version 0 (above) yet
  // its canonical quad must still block when non-public.
  const version = (isIP(normalized) as IpAddressVersion) || parsedVersion;
  // F-5: an unparseable colon-bearing value fails closed here (version 0
  // agrees with getIpAddressVersion, which no longer reports 6 for it).
  if (normalized.includes(":") && !ipv6Groups) {
    return { reason: "unparseable IPv6 address", version: 0 };
  }
  if (version === 0) {
    return { reason: "not an IP address", version };
  }

  const family = version === 4 ? "ipv4" : "ipv6";
  // BlockList 按 CIDR 匹配时能覆盖 IPv4-mapped IPv6，
  // 避免手写正则漏掉 ::ffff:7f00:1 这类标准化后的 loopback 表示。
  // F-4: check BlockList against the canonical group form so dotted-tail
  // forms (`::ffff:0177.0.0.1`) parse identically in the range and embedded
  // branches instead of depending on BlockList accepting the raw string.
  // F-1: do not hand BlockList the expanded, unpadded text
  // (`64:ff9b:0:0:0:0:a9fe:a9fe`): acceptance of that spelling is not
  // guaranteed across Node parsers, so feed it the WHATWG-canonical
  // compressed serialized form instead (the spelling range checks were
  // already proven against), derived only from the parsed groups.
  const blockListValue =
    version === 6 && ipv6Groups ? canonicalIpv6Text(ipv6Groups) : normalized;
  for (const range of BLOCKED_PUBLIC_EGRESS_RANGES) {
    if (range.blockList.check(blockListValue, family)) {
      return { reason: range.reason, version };
    }
  }

  if (version === 6) {
    const embedded = getEmbeddedIpv4BlockReason(normalized);
    if (embedded) return { reason: embedded, version };
  }

  // F-2: zone-id check runs AFTER range/embedded checks so a zoned
  // blocked literal (e.g. fe80::1%eth0) reports its specific range
  // reason; a zoned public literal still blocks as zone-id (F-7).
  if (normalizeIpAddressLiteral(value).includes("%")) {
    return { reason: "zone-id IP address", version };
  }
  return undefined;
}

/**
 * Parse a dotted-quad tail the way config-service parseIpv4Groups does:
 * canonicalize IPv4 shorthand (octal `0177` → 127) via the WHATWG URL
 * parser before decimal parsing, so both classifiers agree (F-3).
 */
function parseDottedTailOctets(tail: string): readonly number[] | null {
  let candidate = tail;
  if (isIpv4ShorthandCandidate(candidate)) {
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

/** Parse an IPv6 literal (incl. dotted tail) into 8 groups, or null. */
function parseIpv6Groups(value: string): readonly number[] | null {
  let hostname = value;
  // F-1: dotted tails use the IPv4-shorthand grammar only (decimal/octal
  // digits or 0x-prefixed hex), so bare hex words (`dead.beef.…`) are not
  // mistaken for a dotted quad; they then fail group parsing fail-closed.
  const dottedTail = hostname.match(
    /((?:0[xX][0-9a-fA-F]+|[0-9]+)(?:\.(?:0[xX][0-9a-fA-F]+|[0-9]+)){3})$/,
  );
  if (dottedTail) {
    const tailIndex = dottedTail.index;
    if (tailIndex === undefined) return null;
    const octets = parseDottedTailOctets(dottedTail[1]);
    if (!octets) return null;
    if (tailIndex === 0 || hostname[tailIndex - 1] !== ":") return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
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

/**
 * NAT64 (64:ff9b::/96, 64:ff9b:1::/48) and 6to4 (2002::/16) embed an IPv4
 * target that a translation/relay network dials instead of the IPv6 form;
 * BlockList CIDR checks do not unwrap them (unlike ::ffff: mapped forms),
 * so classify the embedded IPv4 against the blocked IPv4 ranges.
 */
function getEmbeddedIpv4BlockReason(value: string): string | undefined {
  const groups = parseIpv6Groups(value);
  if (!groups) return undefined;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number, number, number, number, number, number, number, number,
  ];
  // Collect every applicable embedding instead of else-if: forms can overlap
  // (e.g. 6to4 2002:a9fe:a9fe:0:0:5efe:808:808 carries both a blocked 6to4
  // relay in g1,g2 and a public ISATAP tail in g6,g7), so a blocked embedded
  // IPv4 in any form must block the address.
  const candidates: (readonly number[])[] = [];
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    candidates.push([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    candidates.push([g3 >> 8, g3 & 255, g4 >> 8, g4 & 255]);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    // IPv4-compatible ::/96 (deprecated) embeds IPv4 in the low 32 bits;
    // config-service classifies this embedding, so block here too (F-6).
    // F-15: :: (unspecified) and ::1 (loopback) are excluded explicitly —
    // both are already range-blocked above, and their embedded 0.0.0.0 /
    // 0.0.0.1 must not be reclassified here (config-service keeps ::1 as
    // local-only; the public-egress axis stays blocked via the ranges).
    const isUnspecifiedOrLoopback =
      (g6 === 0 && g7 === 0) || (g6 === 0 && g7 === 1);
    if (!isUnspecifiedOrLoopback) {
      candidates.push([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
    }
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    // IPv4-mapped ::ffff:0.0.0.0/96 embeds IPv4 in the low 32 bits;
    // mirrored here (not left to BlockList alone) so a shorthand dotted
    // tail (0177 → 127, F-3) classifies by the canonicalized groups.
    candidates.push([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    // IPv4-translated ::ffff:0:0/96 (SIIT) embeds IPv4 in the low 32 bits.
    candidates.push([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
  }
  // ISATAP identifier ::0:5efe:a.b.c.d embeds an IPv4 tunnel target.
  // F-15: only classify it under a non-global-unicast or 6to4 prefix.
  // Under ordinary global unicast the low 64 bits are a SLAAC IID, and
  // an IID tail coincidentally forming a blocked IPv4 (e.g.
  // 2606:...:0:5efe:7f00:1) must not over-block a legitimate provider.
  if (g4 === 0 && g5 === 0x5efe && ((g0 & 0xe000) !== 0x2000 || g0 === 0x2002)) {
    candidates.push([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
  }
  if (g0 === 0x2002) {
    candidates.push([g1 >> 8, g1 & 255, g2 >> 8, g2 & 255]);
  }
  // F-8: 2001::/32 is ordinary global unicast for legitimately allocated
  // addresses; do not block the prefix or its XOR-obfuscated fields.
  for (const octets of candidates) {
    const ipv4 = octets.join(".");
    for (const range of BLOCKED_PUBLIC_EGRESS_RANGES) {
      if (range.family === "ipv4" && range.blockList.check(ipv4, "ipv4")) {
        return range.reason;
      }
    }
  }
  return undefined;
}
