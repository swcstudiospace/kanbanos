import type { DuetConfig } from "../config.js";
import type { ProcessRunner } from "../exec.js";
import type { SubstrateUpstream, UpstreamTool } from "../substrate.js";
import { SCRIPT_TOOLS } from "./scripts.js";
import { substrateToolDefs } from "./substrate.js";
import type { ToolContext, ToolDef } from "./types.js";

/** A tool as the server lists it: its definition plus the reason it cannot run now, if any. */
export interface ListedTool {
  readonly def: ToolDef;
  readonly unavailable: string | undefined;
}

export interface Catalog {
  list(): Promise<readonly ListedTool[]>;
  get(name: string): Promise<ListedTool | undefined>;
  readonly context: ToolContext;
}

export interface CatalogOptions {
  readonly config: DuetConfig;
  readonly run: ProcessRunner;
  readonly substrate: SubstrateUpstream | undefined;
  readonly now?: () => number;
  /** How long a successful substrate tools/list stays cached. */
  readonly substrateCacheMs?: number;
}

const DEFAULT_CACHE_MS = 60_000;

export function createCatalog(options: CatalogOptions): Catalog {
  const now = options.now ?? Date.now;
  const cacheMs = options.substrateCacheMs ?? DEFAULT_CACHE_MS;
  const context: ToolContext = {
    config: options.config,
    run: options.run,
    substrate: options.substrate,
  };

  let cached: { at: number; tools: UpstreamTool[] } | undefined;

  const upstreamTools = async (): Promise<UpstreamTool[] | undefined> => {
    if (options.substrate === undefined) return undefined;
    if (cached !== undefined && now() - cached.at < cacheMs) return cached.tools;
    try {
      const tools = await options.substrate.listTools();
      cached = { at: now(), tools };
      return tools;
    } catch {
      return undefined;
    }
  };

  const build = async (): Promise<ListedTool[]> => {
    const substrate = substrateToolDefs(await upstreamTools());
    const all = [...substrate, ...SCRIPT_TOOLS];
    return all.map((def) => ({ def, unavailable: def.unavailableReason(context) }));
  };

  return {
    context,
    async list() {
      return build();
    },
    async get(name) {
      const listed = await build();
      return listed.find((entry) => entry.def.name === name);
    },
  };
}
