/**
 * KanbanOS session state for a Realm (spec: "Session state machine"). This is a projection
 * over the daemon's five lifecycle states plus KanbanOS-side states the daemon does not
 * have (`busy`, `suspended`, `reconnecting`); the daemon stays the lifecycle truth.
 */
export type RealmSessionState =
  | "provisioning"
  | "ready"
  | "busy"
  | "suspended"
  | "reconnecting"
  | "failed"
  | "tearing_down";

/** The daemon's lifecycle states, frozen in agent-realm `src/core/states.ts`. */
export type RealmDaemonState = "unbound" | "connecting" | "active" | "error" | "stopping";

const TRANSITIONS: Readonly<Record<RealmSessionState, readonly RealmSessionState[]>> = {
  provisioning: ["ready", "failed", "tearing_down"],
  ready: ["busy", "suspended", "failed", "tearing_down"],
  busy: ["ready", "suspended", "failed", "tearing_down"],
  suspended: ["reconnecting", "tearing_down"],
  reconnecting: ["ready", "failed", "tearing_down"],
  failed: ["provisioning", "tearing_down"],
  tearing_down: [],
};

export function canTransitionRealmState(from: RealmSessionState, to: RealmSessionState): boolean {
  return (TRANSITIONS[from] as readonly string[]).includes(to);
}

/**
 * Projects a daemon state onto the session state. `unbound` maps to `failed`: a session
 * that was attached and now reports `unbound` has lost its sandbox. (A session that has
 * not called `up` yet is `provisioning` locally and never consults this mapping.)
 */
export function mapDaemonState(state: RealmDaemonState): RealmSessionState {
  switch (state) {
    case "connecting":
      return "provisioning";
    case "active":
      return "ready";
    case "stopping":
      return "tearing_down";
    case "error":
    case "unbound":
      return "failed";
  }
}

export function isRealmDaemonState(value: string): value is RealmDaemonState {
  return (
    value === "unbound" ||
    value === "connecting" ||
    value === "active" ||
    value === "error" ||
    value === "stopping"
  );
}
