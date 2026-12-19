/**
 * Swarm roster loader: turns the pinned `connectors/swarm/agents.json` (`swarm.manifest.v1`) into the list of
 * subagents KanbanOS exposes, without throwing on a bad entry. A malformed agent is quarantined (reported with
 * its id and a reason) and every other agent still loads, so one broken manifest entry never hides the roster
 * (specs/five-tools-boot-runtime.md, Swarm). Pure: callers read the file and pass the text.
 */

export interface SwarmRosterEntry {
  /** Manifest id, e.g. `A01`. */
  readonly id: string;
  /** Lowercase slug, e.g. `a01-orchestrator`; the agent's callable name. */
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  /** Host tools the agent may use plus its registered swarm tool names, and the shared baseline tools. */
  readonly tools: readonly string[];
  /** Shared baseline skills every agent receives. */
  readonly skills: readonly string[];
  /** Per-agent skill directory relative to the swarm checkout. */
  readonly skillDir: string;
  readonly capabilities: readonly string[];
}

export interface SwarmQuarantinedEntry {
  readonly id: string;
  readonly reason: string;
}

export interface SwarmRoster {
  readonly agents: readonly SwarmRosterEntry[];
  readonly quarantined: readonly SwarmQuarantinedEntry[];
}

const SUPPORTED_SCHEMA = "swarm.manifest.v1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) return undefined;
  return value as string[];
}

/** `registered_tools` entries are tool descriptors (`{ name, owner, ... }` in swarm.manifest.v1); bare names are accepted too. */
function toolNames(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const item of value) {
    const name = isRecord(item) ? item["name"] : item;
    if (!nonEmpty(name)) return undefined;
    names.push(name);
  }
  return names;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Throws only when the manifest as a whole is unusable (not JSON, wrong schema, no agents array). */
export function parseSwarmRoster(manifestText: string): SwarmRoster {
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`swarm agents.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(manifest) || manifest["schema"] !== SUPPORTED_SCHEMA) {
    throw new Error(`swarm agents.json must declare schema ${SUPPORTED_SCHEMA}`);
  }
  const rawAgents = manifest["agents"];
  if (!Array.isArray(rawAgents)) throw new Error("swarm agents.json must contain an agents array");

  const baseline = isRecord(manifest["shared_baseline"]) ? manifest["shared_baseline"] : {};
  const baselineTools = stringList(baseline["tools"]) ?? [];
  const baselineSkills = stringList(baseline["skills"]) ?? [];

  const agents: SwarmRosterEntry[] = [];
  const quarantined: SwarmQuarantinedEntry[] = [];
  const seenSlugs = new Set<string>();
  rawAgents.forEach((raw, index) => {
    const id = isRecord(raw) && nonEmpty(raw["id"]) ? raw["id"] : `#${index}`;
    if (!isRecord(raw)) {
      quarantined.push({ id, reason: "entry is not an object" });
      return;
    }
    const { slug, name, description } = raw;
    if (!nonEmpty(raw["id"]) || !nonEmpty(slug) || !nonEmpty(name)) {
      quarantined.push({ id, reason: "missing id, slug or name" });
      return;
    }
    const hostTools = stringList(raw["tools"]);
    const registeredTools = toolNames(raw["registered_tools"]);
    const capabilities = stringList(raw["capabilities"]);
    if (hostTools === undefined || registeredTools === undefined || capabilities === undefined) {
      quarantined.push({ id, reason: "tools, registered_tools and capabilities must be string arrays" });
      return;
    }
    if (seenSlugs.has(slug)) {
      quarantined.push({ id, reason: `duplicate slug ${slug}` });
      return;
    }
    seenSlugs.add(slug);
    agents.push({
      id: raw["id"],
      slug,
      name,
      description: typeof description === "string" ? description : "",
      tools: [...new Set([...hostTools, ...registeredTools, ...baselineTools])],
      skills: [...baselineSkills],
      skillDir: `skills/${slug}`,
      capabilities,
    });
  });
  return { agents, quarantined };
}
