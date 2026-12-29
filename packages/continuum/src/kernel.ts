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

function assertNoDuplicates(values: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new ContinuumError("invalid_definition", `duplicate ${label} in machine definition`);
    }
    seen.add(value);
  }
}

function copyActions<S extends string>(
  actions: Readonly<Partial<Record<S, readonly string[]>>> | undefined,
  stateSet: ReadonlySet<string>,
  label: string,
): Readonly<Partial<Record<S, readonly string[]>>> {
  if (actions === undefined) {
    return Object.create(null) as Partial<Record<S, readonly string[]>>;
  }
  const copy: Partial<Record<S, readonly string[]>> = Object.create(null);
  for (const state of Object.keys(actions) as S[]) {
    if (!stateSet.has(state)) {
      throw new ContinuumError("invalid_definition", `${label} key is not in the state list`);
    }
    copy[state] = Object.freeze([...(actions[state] ?? [])]);
  }
  return Object.freeze(copy);
}

export function defineMachine<S extends string, E extends string, D, Ctx>(
  definition: MachineDefinition<S, E, D, Ctx>,
): Machine<S, E, D, Ctx> {
  // Copy (and freeze) everything the caller handed in, so later mutation of
  // the definition cannot change the machine's law after validation.
  const states = Object.freeze([...definition.states]) as readonly S[];
  const events = Object.freeze([...definition.events]) as readonly E[];
  const terminal = Object.freeze([...(definition.terminal ?? [])]) as readonly S[];
  const stateSet = new Set<string>(states);
  const eventSet = new Set<string>(events);
  const terminalSet = new Set<string>(terminal);

  assertNoDuplicates(states, "state");
  assertNoDuplicates(events, "event");
  assertNoDuplicates(terminal, "terminal state");

  for (const state of terminal) {
    if (!stateSet.has(state)) {
      throw new ContinuumError("invalid_definition", `terminal state is not in the state list`);
    }
  }

  const enterActions = copyActions(definition.enterActions, stateSet, "enterActions");
  const exitActions = copyActions(definition.exitActions, stateSet, "exitActions");

  // Nested maps, never a joined string key: separator-joined keys are not
  // injective for runtime-controlled state/event strings containing the
  // separator, so a lookup could resolve a transition the caller is not in.
  const table = new Map<string, Map<string, TransitionDef<S, E, D, Ctx>>>();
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
    let byEvent = table.get(def.from);
    if (byEvent === undefined) {
      byEvent = new Map<string, TransitionDef<S, E, D, Ctx>>();
      table.set(def.from, byEvent);
    }
    if (byEvent.has(def.event)) {
      throw new ContinuumError(
        "invalid_definition",
        `duplicate transition for event "${def.event}" in state "${def.from}"`,
      );
    }
    byEvent.set(def.event, Object.freeze({ ...def }));
  }

  function lookup(state: S, event: E): TransitionDef<S, E, D, Ctx> | undefined {
    // Map lookup, not property access: untrusted runtime values such as
    // "__proto__" can never resolve through a prototype chain.
    return table.get(state)?.get(event);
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
      const rawData = def.updateData !== undefined ? def.updateData(snapshot, ctx) : snapshot.data;
      // Never hand back the input snapshot's own data: mutating the outcome
      // (including array or nested members) would otherwise mutate the
      // snapshot it was derived from. Deep-copy the data when aliased.
      const cloneValue = (value: unknown, seen: Map<object, unknown>): unknown => {
        if (value === null || typeof value !== "object") {
          return value;
        }
        if (seen.has(value)) {
          return seen.get(value);
        }
        if (Array.isArray(value)) {
          const copy: unknown[] = [];
          copy.length = value.length;
          seen.set(value, copy);
          for (const key of Object.keys(value)) {
            Object.defineProperty(copy, key, {
              value: cloneValue((value as unknown as Record<string, unknown>)[key], seen),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          return copy;
        }
        if (value instanceof Date) {
          const copy = new Date(value.getTime());
          seen.set(value, copy);
          return copy;
        }
        if (value instanceof Map) {
          const copy = new Map<unknown, unknown>();
          seen.set(value, copy);
          for (const [k, v] of value) {
            copy.set(cloneValue(k, seen), cloneValue(v, seen));
          }
          return copy;
        }
        if (value instanceof Set) {
          const copy = new Set<unknown>();
          seen.set(value, copy);
          for (const v of value) {
            copy.add(cloneValue(v, seen));
          }
          return copy;
        }
        // Built-ins with internal slots cannot be cloned via
        // Object.create(proto); clone them through their own constructors
        // (or, for uncloneable handles, keep the reference). Everything
        // else — plain objects and class instances alike — is cloned
        // below with its prototype preserved, so a class-instance datum
        // is never handed back by reference.
        if (value instanceof RegExp) {
          const copy = new RegExp(value.source, value.flags);
          copy.lastIndex = value.lastIndex;
          seen.set(value, copy);
          return copy;
        }
        if (ArrayBuffer.isView(value)) {
          const copy =
            value instanceof DataView
              ? new DataView(
                  (value.buffer as ArrayBuffer).slice(
                    value.byteOffset,
                    value.byteOffset + value.byteLength,
                  ),
                )
              : (value as unknown as { slice(): unknown }).slice();
          seen.set(value, copy);
          return copy;
        }
        if (value instanceof ArrayBuffer) {
          const copy = value.slice(0);
          seen.set(value, copy);
          return copy;
        }
        if (value instanceof Error) {
          const copy = Object.create(Object.getPrototypeOf(value) as object) as Error;
          seen.set(value, copy);
          for (const key of Reflect.ownKeys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (descriptor !== undefined && "value" in descriptor) {
              Object.defineProperty(copy, key, {
                ...descriptor,
                value: cloneValue(descriptor.value, seen),
              });
            } else if (descriptor !== undefined) {
              Object.defineProperty(copy, key, descriptor);
            }
          }
          return copy;
        }
        if (value instanceof String) {
          const copy = new String(value.valueOf());
          seen.set(value, copy);
          return copy;
        }
        if (value instanceof Number) {
          const copy = new Number(value.valueOf());
          seen.set(value, copy);
          return copy;
        }
        if (value instanceof Boolean) {
          const copy = new Boolean(value.valueOf());
          seen.set(value, copy);
          return copy;
        }
        if (
          value instanceof Promise ||
          value instanceof WeakMap ||
          value instanceof WeakSet ||
          Object.getPrototypeOf(value) === BigInt.prototype ||
          Object.getPrototypeOf(value) === Symbol.prototype
        ) {
          return value;
        }
        const proto = Object.getPrototypeOf(value) as object | null;
        const copy = Object.create(proto) as Record<string | symbol, unknown>;
        seen.set(value, copy);
        const record = value as Record<string | symbol, unknown>;
        for (const key of Reflect.ownKeys(record)) {
          if (Object.getOwnPropertyDescriptor(record, key)?.enumerable) {
            Object.defineProperty(copy, key, {
              value: cloneValue(record[key], seen),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        return copy;
      };
      const data =
        rawData !== null && typeof rawData === "object"
          ? (cloneValue(rawData, new Map()) as D)
          : rawData;
      const actions: string[] = [
        ...actionsFor(exitActions, snapshot.state),
        ...(def.action !== undefined ? [def.action] : []),
        ...actionsFor(enterActions, to),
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
