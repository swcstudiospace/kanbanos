/**
 * The continuum module's public contract: the types a caller must know to
 * use the FSM kernel and the Graph Phase Continuum correctly. Everything
 * else is internal. Behavioural law (pre/postconditions, refusal semantics)
 * is stated in CONTRACT.md beside this file.
 */
export type {
  ContinuumEntry,
  ContinuumEvent,
  ContinuumNodeData,
  ContinuumOptions,
  ContinuumPhase,
  ContinuumPhaseDescription,
  ContinuumSnapshot,
  ContinuumTransitionContext,
  SendInput,
} from "#continuum/continuum";
export type { ContinuumErrorCode } from "#continuum/errors";
export type {
  Machine,
  MachineDefinition,
  MachineSnapshot,
  TransitionDef,
  TransitionOutcome,
} from "#continuum/kernel";

export type {
  LoginChainContext,
  LoginChainData,
  LoginChainEvent,
  LoginChainFlow,
  LoginChainState,
} from "#continuum/login-chain";
export type {
  SessionLifecycleData,
  SessionLifecycleEvent,
  SessionLifecycleState,
  SessionLifecycleStateProperties,
  V4SessionPhase,
} from "#continuum/session-lifecycle";
export type {
  BridgeLinkContext,
  BridgeLinkData,
  BridgeLinkEvent,
  BridgeLinkState,
} from "#continuum/bridge-link";
export type {
  DispatchLifecycleContext,
  DispatchLifecycleData,
  DispatchLifecycleEvent,
  DispatchLifecycleState,
} from "#continuum/dispatch-lifecycle";
