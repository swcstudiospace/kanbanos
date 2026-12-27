import { lookup as defaultDnsLookup } from "node:dns/promises";
import http from "node:http";
import {
  createHttpClientError,
  getIpAddressVersion,
  getPublicEgressIpBlockReason,
  normalizeIpAddressLiteral,
} from "@kanbanos/contracts";

export type DnsLookupAddress = { address: string; family: number };
export type DnsLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<DnsLookupAddress[]>;

type NodeLookupFunction = NonNullable<http.RequestOptions["lookup"]>;

interface PublicEgressLookupOptions {
  signal?: AbortSignal;
}

export function defaultPublicDnsLookup(): DnsLookup {
  return defaultDnsLookup;
}

export async function assertPublicEgressDestination(
  url: URL,
  dnsLookup: DnsLookup,
  options: PublicEgressLookupOptions = {},
): Promise<DnsLookupAddress[]> {
  return resolvePublicEgressAddresses(url, url.hostname, dnsLookup, options);
}

export function createPublicEgressLookup(
  url: string,
  dnsLookup: DnsLookup,
  egressOptions: PublicEgressLookupOptions = {},
): NodeLookupFunction {
  return (hostname, lookupOptions, callback) => {
    const done = typeof lookupOptions === "function" ? lookupOptions : callback;
    const wantsAll =
      typeof lookupOptions === "object" &&
      lookupOptions !== null &&
      "all" in lookupOptions &&
      (lookupOptions as { all?: unknown }).all === true;

    if (!done) return;

    resolvePublicEgressAddresses(new URL(url), hostname, dnsLookup, egressOptions).then(
      (addresses) => {
        // Round-2 F-3 (same class as the undici Agent lookup): honor a
        // family-constrained lookup instead of returning the first
        // pinned address regardless of the requested family.
        // F-7: dns.lookup also accepts a bare numeric family argument
        // (lookup(host, 4, cb)); honor it like the options-object form.
        const wantedFamily =
          typeof lookupOptions === "number" && (lookupOptions === 4 || lookupOptions === 6)
            ? lookupOptions
            : typeof lookupOptions === "object" &&
                lookupOptions !== null &&
                ((lookupOptions as { family?: unknown }).family === 4 ||
                  (lookupOptions as { family?: unknown }).family === 6)
              ? (lookupOptions as { family: number }).family
              : undefined;
        const filtered = wantedFamily
          ? addresses.filter((entry) => entry.family === wantedFamily)
          : addresses;
        if (filtered.length === 0) {
          (done as (error: NodeJS.ErrnoException) => void)(
            createEgressBlockedError(url, "HTTP public egress DNS lookup returned no addresses"),
          );
          return;
        }
        if (wantsAll) {
          (
            done as (error: NodeJS.ErrnoException | null, addresses: DnsLookupAddress[]) => void
          )(null, filtered);
          return;
        }
        const first = filtered[0];
        if (!first) {
          (done as (error: NodeJS.ErrnoException) => void)(
            createEgressBlockedError(url, "HTTP public egress DNS lookup returned no addresses"),
          );
          return;
        }
        (
          done as (
            error: NodeJS.ErrnoException | null,
            address: string,
            family: number,
          ) => void
        )(null, first.address, first.family);
      },
      (error: unknown) => {
        (done as (error: NodeJS.ErrnoException) => void)(toLookupError(error));
      },
    );
  };
}

async function resolvePublicEgressAddresses(
  url: URL,
  hostnameValue: string,
  dnsLookup: DnsLookup,
  options: PublicEgressLookupOptions,
): Promise<DnsLookupAddress[]> {
  const hostname = normalizeHostname(hostnameValue);
  if (hostname.length === 0) {
    throw createEgressBlockedError(url.toString(), "HTTP public egress requires a hostname");
  }

  const hostReason = getBlockedHostnameReason(hostname);
  if (hostReason) {
    throw createEgressBlockedError(url.toString(), hostReason);
  }

  const ipVersion = getIpAddressVersion(hostname);
  const addresses =
    ipVersion === 0
      ? await lookupDnsAddresses(hostname, dnsLookup, options.signal)
      : [{ address: hostname, family: ipVersion }];

  if (addresses.length === 0) {
    throw createEgressBlockedError(
      url.toString(),
      `HTTP public egress DNS lookup returned no addresses for ${hostname}`,
    );
  }

  for (const address of addresses) {
    const blockedAddress = getBlockedIpReason(address.address);
    if (blockedAddress) {
      throw createEgressBlockedError(
        url.toString(),
        `HTTP public egress blocked ${hostname} because it resolved to a non-public address`,
      );
    }
  }

  return addresses;
}

function normalizeHostname(hostname: string): string {
  // F-12: normalizeIpAddressLiteral lowercases and strips trailing FQDN
  // dots (so METADATA.GOOGLE.INTERNAL. hits the exact-name block); also
  // fold %25 to % so zone-id detection is encoding-independent.
  // F-2: fold repeatedly until stable and fully percent-decode, so
  // double-encoded forms (`evil%2525.local` -> `evil%.local`,
  // `evil%2elocal` -> `evil.local`) cannot diverge from the suffix/zone
  // checks below while a downstream decoder expands them further.
  let normalized = normalizeIpAddressLiteral(hostname);
  // F-5: match the 32-round path bound; decode %uXXXX too and decode only
  // valid %XX sequences so a bare % stays (and blocks via the % check).
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < 32; i += 1) {
    // F-3: non-ASCII percent bytes / %uXXXX can never appear in a legit
    // (punycode) hostname; decoding them per-byte via fromCharCode
    // corrupts UTF-8 (e.g. overlong %c0%ae -> À®) and can bypass suffix
    // checks. Keep the % encoded so getBlockedHostnameReason fails closed.
    if (/%u[0-9a-f]{4}/i.test(normalized) && [...normalized.matchAll(/%u([0-9a-f]{4})/gi)].some((m) => parseInt(m[1] ?? "0", 16) > 127)) break;
    let decoded: string;
    try {
      const unfolded = normalized
        .replace(/%u([0-9a-f]{4})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/%25/gi, "%");
      decoded = unfolded.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        const bytes = new Uint8Array(run.length / 3);
        for (let j = 0; j < bytes.length; j += 1) bytes[j] = parseInt(run.slice(j * 3 + 1, j * 3 + 3), 16);
        return decoder.decode(bytes);
      });
    } catch {
      break;
    }
    if (decoded === normalized) break;
    normalized = decoded;
    if (i === 31 && /%[0-9a-f]{2}|%u[0-9a-f]{4}/i.test(normalized)) {
      // Still-encoded after the cap: keep the % so getBlockedHostnameReason
      // fails closed instead of classifying a half-decoded suffix.
      break;
    }
  }
  return normalizeIpAddressLiteral(normalized);
}

export function getBlockedHostnameReason(rawHostname: string): string | undefined {
  const hostname = normalizeHostname(rawHostname);
  // F-6/F-17: any zone-id suffix (IPv6 included) fails closed — a zoned
  // literal dials via the zone interface, outside the pinned address set,
  // even when the bare address classifies as public in contracts.
  if (hostname.includes("%")) {
    return `HTTP public egress blocked zone-id hostname ${hostname}`;
  }
  // F-4: suffix checks must not be bypassed by a trailing %zone fragment
  // (e.g. evil.local%25): also match the pre-% prefix, and reject any
  // decoded separator/control/semicolon character outright.
  const preZone = hostname.split("%")[0] ?? hostname;
  if (
    preZone.endsWith(".local") || preZone.endsWith(".lan") || preZone.endsWith(".internal") ||
    preZone.endsWith(".home") || preZone.endsWith(".corp") || preZone.endsWith(".localdomain") ||
    preZone.endsWith(".home.arpa") || preZone === "home.arpa" || preZone === "localhost" ||
    preZone.endsWith(".localhost") || preZone === "metadata.google.internal" ||
    preZone === "metadata" || preZone === "instance-data"
  ) {
    return `HTTP public egress blocked local hostname ${hostname}`;
  }
  if (/[\u0000-\u001f\u007f/\\;]/.test(hostname)) {
    return `HTTP public egress blocked invalid hostname ${hostname}`;
  }
  // F-5: a colon-bearing hostname that is not a parseable IPv6 literal
  // is an invalid hostname, not a DNS name to resolve.
  if (hostname.includes(":") && getIpAddressVersion(hostname) === 0) {
    return `HTTP public egress blocked invalid hostname ${hostname}`;
  }
  // Fail closed for single-label hostnames: they resolve via search
  // domains / the local resolver and are not public FQDNs. Dotless
  // numeric labels report IP version 4 in contracts (F-16), so key on
  // the label shape (no dot, no colon), not on version===0.
  // F-5: a dotless numeric IPv4 (e.g. `134744072` = 8.8.8.8) parses as an
  // IP in contracts, so it is not a single-label DNS name; its block
  // reason is decided by the IP classifier, not this hostname policy.
  if (
    !hostname.includes(".") &&
    !hostname.includes(":") &&
    getIpAddressVersion(hostname) === 0
  ) {
    return `HTTP public egress blocked single-label hostname ${hostname}`;
  }
  // Exact metadata names and private-LAN suffixes (incl. ".home", F-7) are blocked.
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "metadata.google.internal" ||
    hostname === "metadata" ||
    hostname === "instance-data" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".internal") ||
    hostname === "home.arpa" ||
    hostname.endsWith(".home.arpa") ||
    hostname.endsWith(".home") ||
    hostname.endsWith(".corp") ||
    hostname.endsWith(".localdomain")
  ) {
    return `HTTP public egress blocked local hostname ${hostname}`;
  }

  return undefined;
}

function getBlockedIpReason(address: string): string | undefined {
  return getPublicEgressIpBlockReason(address)?.reason;
}

function lookupDnsAddresses(
  hostname: string,
  dnsLookup: DnsLookup,
  signal: AbortSignal | undefined,
): Promise<DnsLookupAddress[]> {
  throwIfAborted(signal);
  const lookup = dnsLookup(hostname, { all: true, verbatim: true });
  if (!signal) return lookup;
  throwIfAborted(signal);

  // public egress 的 DNS 预检在真正建连前执行，也必须继承同一个请求超时/取消边界。
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    lookup.then(
      (addresses) => {
        signal.removeEventListener("abort", onAbort);
        resolve(addresses);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("HTTP request was cancelled");
}

function createEgressBlockedError(url: string, message: string): Error {
  return createHttpClientError({
    code: "egress_blocked",
    url,
    message,
  });
}

function toLookupError(error: unknown): NodeJS.ErrnoException {
  if (error instanceof Error) return error as NodeJS.ErrnoException;
  return new Error(String(error)) as NodeJS.ErrnoException;
}
