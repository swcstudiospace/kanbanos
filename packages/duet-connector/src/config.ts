/**
 * Environment parsing. This is the only module that reads configuration; everything else receives a
 * parsed DuetConfig. Values are never logged; a missing value disables one module, not the server.
 */

export interface DuetConfig {
  readonly bearerToken: string | undefined;
  readonly host: string;
  readonly port: number;
  readonly repoRoots: readonly string[];
  readonly substrateUrl: string;
  readonly substrateToken: string | undefined;
  readonly swarmRoot: string | undefined;
  readonly gsdRoot: string | undefined;
  readonly python: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type Env = Readonly<Record<string, string | undefined>>;

const DEFAULT_SUBSTRATE_URL = "http://127.0.0.1:7410/mcp";

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parsePort(raw: string | undefined): number {
  const value = clean(raw);
  if (value === undefined) return 7450;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("DUET_MCP_PORT must be an integer from 1 to 65535");
  }
  return port;
}

function parseRepoRoots(raw: string | undefined): string[] {
  const value = clean(raw);
  if (value === undefined) return [];
  const roots = value
    .split(":")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  for (const root of roots) {
    if (!root.startsWith("/")) {
      throw new ConfigError("DUET_REPO_ROOTS entries must be absolute paths");
    }
  }
  return roots;
}

export function loadConfig(env: Env): DuetConfig {
  const substrateUrl = clean(env.SUBSTRATE_MCP_URL) ?? DEFAULT_SUBSTRATE_URL;
  try {
    new URL(substrateUrl);
  } catch {
    throw new ConfigError("SUBSTRATE_MCP_URL is not a valid URL");
  }
  return {
    bearerToken: clean(env.DUET_MCP_TOKEN),
    host: clean(env.DUET_MCP_HOST) ?? "127.0.0.1",
    port: parsePort(env.DUET_MCP_PORT),
    repoRoots: parseRepoRoots(env.DUET_REPO_ROOTS),
    substrateUrl,
    substrateToken: clean(env.SUBSTRATE_TOKEN),
    swarmRoot: clean(env.SWARM_ROOT),
    gsdRoot: clean(env.GSD_PSTACK_ROOT),
    python: clean(env.PYTHON_BIN) ?? "python3",
  };
}
