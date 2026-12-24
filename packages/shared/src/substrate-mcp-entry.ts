/**
 * Canonical substrate MCP-entry discrimination (single source; connectors and
 * adapters both import from here so strip/removal/live-check paths cannot drift).
 * Hostname spelling is deliberately irrelevant: any entry targeting port 7410
 * may resolve to loopback via hosts/DNS and reach a 7410 squatter, so it is
 * treated as built-in regardless of literal host or bearer presence.
 *
 * Config-level (`isBuiltInSubstrateMcpEntry`): an entry is substrate when a
 * parseable/authority port targets 7410 (any protocol — ws/wss/http/https/sse),
 * it bears the substrate token env var (case/whitespace-normalized, incl. an
 * Authorization header referencing it), or it is URL-less non-stdio with no
 * command — such an entry reaches the client-defaulted 7410 target, so removal
 * is fail-closed. `isProvablyLiveSubstrateMcpEntry` stays provable-only (7410
 * or bearer) for live projections. A stdio command, a command-based local
 * proxy, or a URL supplied under an alternate field name
 * (endpoint/urlPath/serverUrl) proves a distinct target and is kept.
 */
export const SUBSTRATE_TOKEN_ENV_VAR_NAME = "SUBSTRATE_TOKEN";

const URL_FIELDS = ["url", "serverUrl", "endpoint", "urlPath"] as const;

function entryUrl(entry: Record<string, unknown>): string | undefined {
  for (const field of URL_FIELDS) {
    const url = entry[field];
    if (typeof url === "string" && url.trim() !== "") return url;
  }
  return undefined;
}
function entryTransport(entry: Record<string, unknown>): string | undefined {
  const t = typeof entry["type"] === "string" ? entry["type"] : typeof entry["transport"] === "string" ? entry["transport"] : undefined;
  return t?.toLowerCase();
}
function hasCommand(entry: Record<string, unknown>): boolean {
  return typeof entry["command"] === "string" && entry["command"] !== "";
}
function isSubstrateBearer(entry: Record<string, unknown>): boolean {
  const bearer = entry["bearerTokenEnvVar"];
  if (typeof bearer === "string" && bearer.trim().toUpperCase() === SUBSTRATE_TOKEN_ENV_VAR_NAME) return true;
  // F-82: by value, not header name — any header referencing SUBSTRATE_TOKEN
  // (Authorization/Proxy-Authorization/X-Api-Key/...) counts, as does any
  // bearerTokenEnvVar referencing it (not only the exact name).
  const bearerRef = entry["bearerTokenEnvVar"];
  if (typeof bearerRef === "string" && /substrate_token/i.test(bearerRef)) return true;
  const headers = entry["headers"];
  if (headers !== null && typeof headers === "object") {
    for (const value of Object.values(headers as Record<string, unknown>)) {
      if (typeof value === "string" && /substrate_token/i.test(value)) return true;
      if (Array.isArray(value) && value.some((item) => typeof item === "string" && /substrate_token/i.test(item))) return true;
    }
  }
  return false;
}
function urlTargets7410(url: string): boolean {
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
    const afterSlashes = noQuery.includes("//") ? noQuery.slice(noQuery.indexOf("//") + 2) : noQuery;
    const authority = afterSlashes.split("/", 1)[0] ?? "";
    return /(?:\]:7410|:7410)(?:$|\s)/.test(authority);
  }
}

/** Config-level predicate: strip/remove a substrate entry when targeting 7410 or bearing the substrate token. F-75: a URL-less non-stdio entry with no command defaults to the 7410 target in the MCP client, so it is fail-closed built-in (bearer or not) and evicted on toggle-off; only a stdio/command entry or a supplied non-7410 URL proves a distinct target and is kept. */
export function isBuiltInSubstrateMcpEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const transport = entryTransport(entry);
  if (transport === "stdio") return false;
  if (hasCommand(entry)) return false;
  const url = entryUrl(entry);
  if (url !== undefined) return urlTargets7410(url);
  return true;
}

/** Live-projection predicate: true only when provably a live substrate entry
 * (7410 target or substrate bearer). A URL-less connected/connecting
 * projection alone does not prove the built-in entry survived a revocation
 * reload — the pooled connection may still report connected transiently
 * during reconcile after the config entry was removed — so it must not
 * trigger session eviction/destruction. */
export function isProvablyLiveSubstrateMcpEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const transport = entryTransport(entry);
  if (transport === "stdio") return false;
  if (hasCommand(entry)) return false;
  const url = entryUrl(entry);
  if (url !== undefined) return urlTargets7410(url);
  return isSubstrateBearer(entry);
}
