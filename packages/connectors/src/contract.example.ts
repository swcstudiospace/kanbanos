import { aggregateSlashCommands, ConnectorRegistry } from "./index.js";
import type { ConnectorAdapter } from "./index.js";

/** Boot sequence: build the registry from the locked adapters, probe once, and merge slash commands. */
export async function bootConnectors(adapters: readonly ConnectorAdapter[], repoRoot: string): Promise<number> {
  const registry = new ConnectorRegistry({
    adapters,
    repoRoot,
    onWarning: (warning) => console.warn(`connector warning: ${warning.kind}`),
  });
  const snapshot = await registry.refresh();
  // A disable request from any surface is recorded and ignored.
  registry.requestDisable("realm", "cli:--disable-realm");
  const { commands } = aggregateSlashCommands(snapshot, { builtinNames: new Set(["help", "mcp"]) });
  return commands.length;
}
