import { CONNECTOR_IDS } from "./contract.js";
import type { ConnectorId, ConnectorSnapshot } from "./contract.js";

/** Default precedence when two connectors register the same bare command name. */
export const DEFAULT_PRECEDENCE: readonly ConnectorId[] = ["core", "ultrathink", "swarm", "substrate", "realm", "cosmo"];

/**
 * Command names with a designated owner regardless of precedence. Realm itself registers only `realm-*`
 * commands; `/realm` (status/attach/detach) is implemented by Swarm's code-registered command, while
 * Ultrathink ships a markdown copy. Until a Realm-owned `/realm` exists, Swarm owns the bare name and
 * the Ultrathink copy stays reachable as `ultrathink:realm`.
 */
export const DEFAULT_OWNERSHIP: Readonly<Record<string, ConnectorId>> = { realm: "swarm" };

export interface AggregateOptions {
  /** Names of KanbanOS built-in slash commands. A connector command never shadows one. */
  readonly builtinNames: ReadonlySet<string>;
  readonly precedence?: readonly ConnectorId[];
  readonly ownership?: Readonly<Record<string, ConnectorId>>;
}

export interface AggregatedCommand {
  /** Always unique: `<connector>:<name>`. */
  readonly qualified: string;
  /** Bare `/name` alias; absent when the bare name belongs to a KanbanOS built-in or a higher-ranked connector. */
  readonly bare?: string;
  readonly connector: ConnectorId;
  readonly description?: string;
  /** Origin of the winning surface entry for this connector/name, when the surface reports it. */
  readonly source?: "code" | "markdown";
  /** False when the owning connector is unavailable or at an unpinned version; the command stays listed with the reason. */
  readonly available: boolean;
  readonly unavailableReason?: string;
}

export interface CollisionReport {
  readonly name: string;
  readonly winner: ConnectorId;
  readonly losers: readonly ConnectorId[];
  readonly reason: "ownership" | "precedence";
}

export interface AggregateResult {
  readonly commands: readonly AggregatedCommand[];
  readonly collisions: readonly CollisionReport[];
  /** Bare names that were withheld because a KanbanOS built-in already owns them. */
  readonly shadowedBuiltins: readonly string[];
}

/**
 * Merges connector slash commands into one deterministic table. Nothing is silently shadowed: every
 * command stays reachable as `<connector>:<name>`, collisions are reported, and commands of an
 * unavailable connector are listed as unavailable instead of disappearing.
 */
export function aggregateSlashCommands(snapshot: ConnectorSnapshot, options: AggregateOptions): AggregateResult {
  const precedence = options.precedence ?? DEFAULT_PRECEDENCE;
  const ownership = options.ownership ?? DEFAULT_OWNERSHIP;
  const rank = (id: ConnectorId): number => {
    const index = precedence.indexOf(id);
    return index === -1 ? precedence.length : index;
  };

  const providers = new Map<string, ConnectorId[]>();
  for (const id of CONNECTOR_IDS) {
    for (const command of snapshot[id].surface.slashCommands) {
      const list = providers.get(command.name) ?? [];
      if (!list.includes(id)) list.push(id);
      providers.set(command.name, list);
    }
  }

  const bareOwner = new Map<string, ConnectorId>();
  const collisions: CollisionReport[] = [];
  const shadowed: string[] = [];
  for (const [name, ids] of [...providers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (options.builtinNames.has(name)) {
      shadowed.push(name);
      continue;
    }
    const designated = ownership[name];
    const byPrecedence = [...ids].sort((a, b) => rank(a) - rank(b));
    const ranked =
      designated !== undefined && ids.includes(designated)
        ? [designated, ...byPrecedence.filter((id) => id !== designated)]
        : byPrecedence;
    // 修复：裸名必须指向可用的命令。原逻辑把裸名给所有权/优先级胜者却不看可用性，
    // 不可用（unavailable/version_mismatch）的胜者占着裸名，可用的落选者反而没有裸名。
    // 改为按 所有权→优先级 顺序取第一个可用者；全部不可用时不分配裸名（仍保留 qualified 名）。
    const isAvailable = (id: ConnectorId): boolean => {
      const state = snapshot[id].status.state;
      return state !== "unavailable" && state !== "version_mismatch" && state !== "disabled";
    };
    const bareWinner = ranked.find(isAvailable);
    const winner = bareWinner ?? ranked[0];
    if (winner === undefined) continue;
    if (bareWinner !== undefined) bareOwner.set(name, bareWinner);
    if (ids.length > 1) {
      collisions.push({
        name,
        winner,
        losers: ids.filter((id) => id !== winner).sort((a, b) => rank(a) - rank(b)),
        reason: designated !== undefined && ids.includes(designated) ? "ownership" : "precedence",
      });
    }
  }

  const commands: AggregatedCommand[] = [];
  for (const id of CONNECTOR_IDS) {
    const { status, surface } = snapshot[id];
    // A mismatched pin is unvetted code: its commands stay listed but are not usable until the pin is restored.
    const available = status.state !== "unavailable" && status.state !== "version_mismatch" && status.state !== "disabled";
    for (const command of surface.slashCommands) {
      commands.push({
        qualified: `${id}:${command.name}`,
        ...(bareOwner.get(command.name) === id ? { bare: command.name } : {}),
        connector: id,
        ...(command.description === undefined ? {} : { description: command.description }),
        ...(command.source === undefined ? {} : { source: command.source }),
        available,
        ...(available ? {} : { unavailableReason: status.reasons.join("; ") || `${id} is ${status.state === "version_mismatch" ? "at an unpinned version" : status.state === "disabled" ? "disabled" : "unavailable"}` }),
      });
    }
  }
  commands.sort((a, b) => a.qualified.localeCompare(b.qualified));
  return { commands, collisions, shadowedBuiltins: shadowed };
}
