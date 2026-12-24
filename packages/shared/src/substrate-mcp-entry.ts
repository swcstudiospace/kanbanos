/**
 * Canonical substrate MCP-entry discrimination (single source; connectors and
 * adapters both import from here so strip/removal/live-check paths cannot drift).
 * Hostname spelling is deliberately irrelevant: any entry targeting port 7410
 * may resolve to loopback via hosts/DNS and reach a 7410 squatter, so it is
 * treated as built-in regardless of literal host or bearer presence.
 */
export const SUBSTRATE_TOKEN_ENV_VAR_NAME = "SUBSTRATE_TOKEN";

function entryUrl(entry: Record<string, unknown>): string | undefined {
  return typeof entry["url"] === "string" ? entry["url"] : typeof entry["serverUrl"] === "string" ? entry["serverUrl"] : undefined;
}
function entryTransport(entry: Record<string, unknown>): string | undefined {
  const t = typeof entry["type"] === "string" ? entry["type"] : typeof entry["transport"] === "string" ? entry["transport"] : undefined;
  return t?.toLowerCase();
}
function urlTargets7410(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.port === "7410";
  } catch {
    // Unparseable: only a colon-introduced authority port (`:7410`/`]:7410`)
    // proves a 7410 target. A bare substring (path `/7410`, query, userinfo)
    // must not evict a provably distinct user entry.
    return /(?:^|:|\])7410(?:$|[\/?#\s])/.test(url);
  }
}

/** Config-level predicate: strip/remove a substrate entry if it may reach 7410. */
export function isBuiltInSubstrateMcpEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (entryTransport(entry) === "stdio") return false;
  const url = entryUrl(entry);
  if (url !== undefined) return urlTargets7410(url);
  if (entry["bearerTokenEnvVar"] === SUBSTRATE_TOKEN_ENV_VAR_NAME) return true;
  return false; // URL-less http config cannot prove a 7410 target (provable-only): kept
}

/** Live-projection predicate: fail closed. URL-less projections (the real
 * listMcpServers shape carries no URL/port) cannot distinguish the built-in
 * 7410 entry from a distinct-port user entry, so a still-present URL-less
 * entry counts as live unless its status proves it non-live
 * (disconnected/disabled/failed/untrusted). Treating it as revoked would
 * leave a prepared session talking to whoever owns 7410. */
export function isProvablyLiveSubstrateMcpEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (entryTransport(entry) === "stdio") return false;
  const url = entryUrl(entry);
  if (url !== undefined) return urlTargets7410(url);
  if (entry["bearerTokenEnvVar"] === SUBSTRATE_TOKEN_ENV_VAR_NAME) return true;
  const status = typeof entry["status"] === "string" ? entry["status"].toLowerCase() : undefined;
  if (status === "disconnected" || status === "disabled" || status === "failed" || status === "untrusted") {
    return false;
  }
  return true; // URL-less connected/connecting (or status-less) projection: removal unproved, fail closed
}
