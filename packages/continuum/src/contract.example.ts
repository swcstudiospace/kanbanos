import { Continuum, replayContinuum } from "#continuum/index";
import type { ContinuumPhase } from "#continuum/index";

/**
 * Smallest end-to-end usage: a node is proposed, activated, lands with
 * evidence that resolves in the record, and the record replays back to the
 * same state.
 */
export function landANode(): { readonly phase: ContinuumPhase; readonly entries: number } {
  const continuum = new Continuum({ clock: () => "2026-12-30T00:00:00.000Z" });
  continuum.addNode("wave-2", "author");
  const activate = continuum.send("wave-2", "ACTIVATE", { actor: "author" });
  // The ACTIVATE entry itself is something that happened in the record, so
  // its id resolves as LAND evidence. A bare assertion string would not.
  continuum.send("wave-2", "LAND", { actor: "author", evidenceRef: activate.id });
  const replayed = replayContinuum(continuum.entries(), {
    clock: () => "2026-12-30T00:00:00.000Z",
  });
  return {
    phase: replayed.get("wave-2")?.state ?? continuum.phaseOf("wave-2"),
    entries: continuum.entries().length,
  };
}
