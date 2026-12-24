/**
 * Canonical substrate MCP-entry discrimination (single source; connectors and
 * adapters both import from here so strip/removal/live-check paths cannot drift).
 * Hostname spelling is deliberately irrelevant: any entry targeting port 7410
 * may resolve to loopback via hosts/DNS and reach a 7410 squatter, so it is
 * treated as built-in regardless of literal host or bearer presence.
 */
export const SUBSTRATE_TOKEN_ENV_VAR_NAME = "SUBSTRATE_TOKEN";

function entryUrl(entry: Record<string, unknown>): string | undefined {
  const url = typeof entry["url"] === "string" ? entry["url"] : typeof entry["serverUrl"] === "string" ? entry["serverUrl"] : undefined;
  // A blank URL proves no distinct target (it defaults like a missing URL).
  return url !== undefined && url.trim() !== "" ? url : undefined;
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
  const transport = entryTransport(entry);
  if (transport === "stdio") return false;
  const url = entryUrl(entry);
  if (url !== undefined) return urlTargets7410(url);
  if (entry["bearerTokenEnvVar"] === SUBSTRATE_TOKEN_ENV_VAR_NAME) return true;
  // Fail closed: a URL-less entry that cannot prove a distinct target
  // defaults to the 7410 substrate address (e.g. after the bearer strip
  // leaves {type:'http'}), so revocation must evict it. The only URL-less
  // shape proving a distinct target is a stdio command (handled above).
  if (transport !== undefined) return true;
  return !(typeof entry["command"] === "string" && entry["command"] !== "");
}

/** Live-projection predicate: fail closed for URL-less live entries.
 * True when the entry targets 7410, bears SUBSTRATE_TOKEN, or is a URL-less
 * non-stdio projection reporting a live status (connected/connecting):
 * the real listMcpServers shape carries no URL/port, so a still-connected
 * URL-less entry cannot be distinguished from a failed revocation and
 * must trigger retry/evict. A parseable distinct-port URL, stdio, and
 * terminal statuses (disconnected/disabled/failed) prove unreachable. */
export function isProvablyLiveSubstrateMcpEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const transport = entryTransport(entry);
  if (transport === "stdio") return false;
  const url = entryUrl(entry);
  if (url !== undefined) return urlTargets7410(url);
  if (entry["bearerTokenEnvVar"] === SUBSTRATE_TOKEN_ENV_VAR_NAME) return true;
  const status = typeof entry["status"] === "string" ? entry["status"].toLowerCase() : undefined;
  return status === "connected" || status === "connecting";
}
