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
  // The ACTIVATE entry happened in the record and was authored by a different
  // actor than the lander, so its id resolves as LAND evidence. (The author
  // citing their own entry would not: an actor may not manufacture its own
  // LAND evidence.) A bare assertion string would not resolve either.
  continuum.send("wave-2", "LAND", { actor: "reviewer", evidenceRef: activate.id });
  const replayed = replayContinuum(continuum.entries(), {
    clock: () => "2026-12-30T00:00:00.000Z",
    authenticateActor: (actor) => actor,
  });
  return {
    phase: replayed.get("wave-2")?.state ?? continuum.phaseOf("wave-2"),
    entries: continuum.entries().length,
  };
}
