import { describePhase, type ContinuumPhase } from "@kanbanos/continuum";
import { cn } from "@/components/lib/utils.js";
import { PHASE_DOT_CLASS, PHASE_NAME } from "@/components/continuum/phase.js";

/**
 * A continuum phase rendered as a first-class object (W6): the phase dot in
 * its token colour, the phase's name as real text, and the phase's summary
 * (from @kanbanos/continuum's describePhase) as the tooltip. The DOM
 * carries `data-continuum-phase` so the phase is addressable by tests,
 * telemetry, and styling without re-deriving it from a local status.
 *
 * Colour is never the only channel: with `showLabel` the name is visible;
 * without it the name remains as screen-reader text.
 */
export function ContinuumPhaseMark({
  phase,
  label,
  showLabel = false,
  className,
}: {
  phase: ContinuumPhase;
  /** Visible label override (e.g. a surface's own localised name for the phase). */
  label?: string;
  showLabel?: boolean;
  className?: string;
}) {
  const name = label ?? PHASE_NAME[phase];
  return (
    <span
      className={cn("inline-flex shrink-0 items-center gap-1.5", className)}
      data-continuum-phase={phase}
      title={describePhase(phase).summary}
    >
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          PHASE_DOT_CLASS[phase],
          phase === "active" && "animate-pulse motion-reduce:animate-none",
        )}
      />
      {showLabel ? <span>{name}</span> : <span className="sr-only">{name}</span>}
    </span>
  );
}
