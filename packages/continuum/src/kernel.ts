import { ContinuumError, GuardRefusedError, IllegalTransitionError } from "#continuum/errors";

/**
 * Typed finite-state-machine kernel.
 *
 * A machine is data: a state list, an event list, and a transition table.
 * Anything not listed in the table is an illegal transition and is refused by
 * throwing IllegalTransitionError — the idiom of the repo's one explicit FSM,
 * packages/auth/src/state-machine.ts, generalised. `transition` is a pure
 * function: it never mutates the snapshot it is given, and a refused
 * transition changes nothing.
 *
 * A transition definition carries:
 * - a target: a static `to`, or `resolveTo` computed from the machine's data
 *   (the continuum's RESUME needs this: the target is the phase the node was
 *   held from, recorded in the data at HOLD/BLOCK time);
 * - an optional `guard`: returning `false` or a reason string refuses the
 *   transition with GuardRefusedError; a guard may also throw a more specific
 *   ContinuumError, which propagates unchanged;
 * - an optional `updateData`: the data the machine carries after the
 *   transition;
 * - an optional `action`: an action tag emitted between the exit actions of
 *   the source state and the entry actions of the target state. Entry/exit
 *   actions are declared as data on the definition (`enterActions` /
 *   `exitActions`); the kernel returns the ordered tags and never executes
 *   them, which keeps the transition function pure.
 */

export interface MachineSnapshot<S extends string, D> {
  readonly state: S;
  readonly data: D;
}

export interface TransitionDef<S extends string, E extends string, D, Ctx> {
  readonly from: S;
  readonly event: E;
  readonly to?: S;
  readonly resolveTo?: (snapshot: MachineSnapshot<S, D>, ctx: Ctx) => S;
  readonly guard?: (snapshot: MachineSnapshot<S, D>, ctx: Ctx) => boolean | string;
  readonly updateData?: (snapshot: MachineSnapshot<S, D>, ctx: Ctx) => D;
  readonly action?: string;
}

export interface MachineDefinition<S extends string, E extends string, D, Ctx> {
  readonly states: readonly S[];
  readonly events: readonly E[];
  /** Terminal states have no way out; defining a transition out of one is an invalid definition. */
  readonly terminal?: readonly S[];
  readonly transitions: readonly TransitionDef<S, E, D, Ctx>[];
  readonly enterActions?: Readonly<Partial<Record<S, readonly string[]>>>;
  readonly exitActions?: Readonly<Partial<Record<S, readonly string[]>>>;
}

export interface TransitionOutcome<S extends string, E extends string, D> {
  readonly from: S;
  readonly event: E;
  readonly to: S;
  /** Ordered action tags: exit actions of `from`, the transition's own action, entry actions of `to`. */
  readonly actions: readonly string[];
  readonly snapshot: MachineSnapshot<S, D>;
}

export interface Machine<S extends string, E extends string, D, Ctx> {
  readonly states: readonly S[];
  readonly events: readonly E[];
  readonly terminal: readonly S[];
  /** The listed target for a (state, event) pair, or undefined when the pair is not in the table. Dynamic targets report undefined here; use `transition` to resolve them. */
  listedTarget(state: S, event: E): S | undefined;
  isListed(state: S, event: E): boolean;
  legalEvents(state: S): readonly E[];
  transition(snapshot: MachineSnapshot<S, D>, event: E, ctx: Ctx): TransitionOutcome<S, E, D>;
}

export function defineMachine<S extends string, E extends string, D, Ctx>(
  definition: MachineDefinition<S, E, D, Ctx>,
): Machine<S, E, D, Ctx> {
  const { states, events } = definition;
  const terminal = definition.terminal ?? [];
  const stateSet = new Set<string>(states);
  const eventSet = new Set<string>(events);
  const terminalSet = new Set<string>(terminal);

  for (const state of terminal) {
    if (!stateSet.has(state)) {
      throw new ContinuumError("invalid_definition", `terminal state is not in the state list`);
    }
  }

  const table = new Map<string, TransitionDef<S, E, D, Ctx>>();
  for (const def of definition.transitions) {
    if (!stateSet.has(def.from)) {
      throw new ContinuumError("invalid_definition", `transition source is not in the state list`);
    }
    if (!eventSet.has(def.event)) {
      throw new ContinuumError("invalid_definition", `transition event is not in the event list`);
    }
    if (terminalSet.has(def.from)) {
      throw new ContinuumError(
        "invalid_definition",
        `terminal state "${def.from}" must not have outgoing transitions`,
      );
    }
    if ((def.to === undefined) === (def.resolveTo === undefined)) {
      throw new ContinuumError(
        "invalid_definition",
        `transition for event "${def.event}" must set exactly one of "to" / "resolveTo"`,
      );
    }
    if (def.to !== undefined && !stateSet.has(def.to)) {
      throw new ContinuumError("invalid_definition", `transition target is not in the state list`);
    }
    const key = `${def.from}\u0000${def.event}`;
    if (table.has(key)) {
      throw new ContinuumError(
        "invalid_definition",
        `duplicate transition for event "${def.event}" in state "${def.from}"`,
      );
    }
    table.set(key, def);
  }

  function lookup(state: S, event: E): TransitionDef<S, E, D, Ctx> | undefined {
    // Map lookup, not property access: untrusted runtime values such as
    // "__proto__" can never resolve through a prototype chain.
    return table.get(`${state}\u0000${event}`);
  }

  function actionsFor(
    actions: Readonly<Partial<Record<S, readonly string[]>>> | undefined,
    state: S,
  ): readonly string[] {
    // Own-property lookup only, like `lookup` above: a state named e.g.
    // "toString" with no declared actions must not inherit Object.prototype
    // members (which are not iterable action lists).
    if (actions === undefined || !Object.hasOwn(actions, state)) {
      return [];
    }
    return actions[state] ?? [];
  }

  return {
    states,
    events,
    terminal,
    listedTarget(state, event) {
      return lookup(state, event)?.to;
    },
    isListed(state, event) {
      return lookup(state, event) !== undefined;
    },
    legalEvents(state) {
      return events.filter((event) => lookup(state, event) !== undefined);
    },
    transition(snapshot, event, ctx) {
      const def = lookup(snapshot.state, event);
      if (def === undefined) {
        throw new IllegalTransitionError(snapshot.state, event, states, events);
      }
      if (def.guard !== undefined) {
        const verdict = def.guard(snapshot, ctx);
        if (verdict !== true) {
          throw new GuardRefusedError(
            snapshot.state,
            event,
            typeof verdict === "string" ? verdict : "guard refused the transition",
            states,
            events,
          );
        }
      }
      const to = def.to ?? (def.resolveTo as NonNullable<typeof def.resolveTo>)(snapshot, ctx);
      if (!stateSet.has(to)) {
        throw new IllegalTransitionError(snapshot.state, event, states, events);
      }
      const data = def.updateData !== undefined ? def.updateData(snapshot, ctx) : snapshot.data;
      const actions: string[] = [
        ...actionsFor(definition.exitActions, snapshot.state),
        ...(def.action !== undefined ? [def.action] : []),
        ...actionsFor(definition.enterActions, to),
      ];
      return {
        from: snapshot.state,
        event,
        to,
        actions,
        snapshot: { state: to, data },
      };
    },
  };
}
