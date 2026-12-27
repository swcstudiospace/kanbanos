import type { RealmSessionState } from "./state.js";

/**
 * Lease + GC reconciliation (spec: "Lifecycle, lease, GC"). The plan function is pure —
 * injected clock readings and store contents in, actions out — so boot-time reconcile is
 * fully testable without a daemon. Realm itself has no lease or idle TTL (gap 5 / UR-5);
 * these rows are KanbanOS's alone.
 */

export interface RealmLeaseRecord {
  readonly sessionId: string;
  readonly workspaceKey: string;
  readonly worktreePath: string;
  readonly realmSessionId: string;
  /** Window Host pid that owns the lease, with its start time (the provably-gone owner rule). */
  readonly ownerPid: number;
  readonly ownerStartedAt: string;
  readonly leasedAt: string;
  readonly heartbeatAt: string;
  /** `terminal` once the KanbanOS session has ended; GC may then remove the worktree. */
  readonly sessionState: "active" | "terminal";
  /** The user chose to keep this worktree; GC holds the row and never removes the tree. */
  readonly keepWorktree?: boolean;
  /**
   * Set by GC after it downed the Realm and retained the worktree. A held row keeps the
   * tree from being classified as an orphan. An owner that resumes or ends the session
   * writes the row without it; a later heartbeat also supersedes it.
   */
  readonly heldAt?: string;
}

export interface LeaseStore {
  list(): Promise<readonly RealmLeaseRecord[]>;
  put(record: RealmLeaseRecord): Promise<void>;
  remove(sessionId: string): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** Heartbeats renew every 30 s (spec); three missed renewals expire the lease. */
export const LEASE_HEARTBEAT_MS = 30_000;
export const LEASE_TTL_MS = 90_000;

export function isLeaseExpired(
  lease: RealmLeaseRecord,
  now: Date,
  ttlMs: number = LEASE_TTL_MS,
): boolean {
  const heartbeat = Date.parse(lease.heartbeatAt);
  // An unparseable heartbeat cannot prove the owner is alive: treat it as expired.
  if (Number.isNaN(heartbeat)) return true;
  return now.getTime() - heartbeat > ttlMs;
}

/** Held: GC already retained this worktree and no heartbeat has arrived since. */
function isLeaseHeld(lease: RealmLeaseRecord): boolean {
  return lease.heldAt !== undefined && !(Date.parse(lease.heartbeatAt) > Date.parse(lease.heldAt));
}

export type ReconcileAction =
  | {
      readonly kind: "keep";
      readonly sessionId: string;
      readonly worktreePath: string;
      readonly reason: string;
    }
  | {
      readonly kind: "down_realm";
      readonly sessionId: string;
      readonly worktreePath: string;
      readonly reason: string;
    }
  | {
      readonly kind: "remove_worktree";
      readonly sessionId?: string;
      readonly worktreePath: string;
      readonly reason: string;
    }
  | {
      readonly kind: "retain_worktree";
      readonly sessionId: string;
      readonly worktreePath: string;
      readonly reason: string;
    }
  | {
      readonly kind: "drop_lease";
      readonly sessionId: string;
      readonly worktreePath: string;
      readonly reason: string;
    };

export interface ReconcilePlanInput {
  readonly now: Date;
  readonly leases: readonly RealmLeaseRecord[];
  /** Worktree directories actually present under the `.kanbanos-worktrees` parents. */
  readonly observedWorktreePaths: readonly string[];
  readonly ttlMs?: number;
}

/**
 * Pure reconciliation plan. Rules (spec): a fresh lease is kept untouched; an expired
 * lease on a terminal session is downed and its worktree removed (unless the user kept
 * it); an expired lease on a non-terminal session (or a kept worktree) is downed, the
 * worktree is RETAINED and the row is held — GC never deletes possibly-unmerged work; a
 * held row plans only retention; a worktree with no lease row is an orphan and is removed.
 */
export function planReconciliation(input: ReconcilePlanInput): readonly ReconcileAction[] {
  const ttlMs = input.ttlMs ?? LEASE_TTL_MS;
  const actions: ReconcileAction[] = [];
  const leasedPaths = new Set(input.leases.map((lease) => lease.worktreePath));

  for (const lease of input.leases) {
    if (!isLeaseExpired(lease, input.now, ttlMs)) {
      actions.push({
        kind: "keep",
        sessionId: lease.sessionId,
        worktreePath: lease.worktreePath,
        reason: "lease is fresh",
      });
      continue;
    }
    if (isLeaseHeld(lease)) {
      actions.push({
        kind: "retain_worktree",
        sessionId: lease.sessionId,
        worktreePath: lease.worktreePath,
        reason: "lease is held; worktree stays until the session is resumed or ended",
      });
      continue;
    }
    if (lease.sessionState === "terminal") {
      actions.push({
        kind: "down_realm",
        sessionId: lease.sessionId,
        worktreePath: lease.worktreePath,
        reason: "lease expired and session is terminal",
      });
      // 修复：保留 worktree 时不能删除租约行，否则下次对账会把它当成孤儿目录删掉。
      if (lease.keepWorktree === true) {
        actions.push({
          kind: "retain_worktree",
          sessionId: lease.sessionId,
          worktreePath: lease.worktreePath,
          reason: "user kept this worktree",
        });
      } else {
        actions.push({
          kind: "remove_worktree",
          sessionId: lease.sessionId,
          worktreePath: lease.worktreePath,
          reason: "expired terminal session worktree",
        });
        actions.push({
          kind: "drop_lease",
          sessionId: lease.sessionId,
          worktreePath: lease.worktreePath,
          reason: "lease expired and session is terminal",
        });
      }
    } else {
      actions.push({
        kind: "down_realm",
        sessionId: lease.sessionId,
        worktreePath: lease.worktreePath,
        reason: "lease expired; owner presumed gone",
      });
      actions.push({
        kind: "retain_worktree",
        sessionId: lease.sessionId,
        worktreePath: lease.worktreePath,
        reason: "session was not terminal; worktree may hold unmerged work",
      });
    }
  }

  for (const path of input.observedWorktreePaths) {
    if (!leasedPaths.has(path)) {
      actions.push({
        kind: "remove_worktree",
        worktreePath: path,
        reason: "orphan worktree: no lease row",
      });
    }
  }
  return actions;
}

export interface ReconcileEffects {
  /** Tears the Realm down (best-effort `RealmCliClient.down`). */
  downRealm(lease: RealmLeaseRecord): Promise<void>;
  /** Removes a session worktree directory (never the user's own workspace tree). */
  removeWorktree(worktreePath: string): Promise<void>;
}

export interface ReconcileResult {
  readonly actions: readonly ReconcileAction[];
  readonly failures: readonly { readonly action: ReconcileAction; readonly message: string }[];
}

/**
 * Applies a plan through the injected store/effects. `retain_worktree` persists `heldAt`
 * on the row. A failed `down` or removal keeps that session's lease row (unheld), so the next boot retries instead of losing track of a live
 * sandbox; a failed `down` also skips that session's worktree removal, because the
 * Realm may still be live. Failures are reported, never swallowed.
 */
export async function reconcileRealmLeases(
  store: LeaseStore,
  clock: Clock,
  observedWorktreePaths: readonly string[],
  effects: ReconcileEffects,
): Promise<ReconcileResult> {
  const leases = await store.list();
  const bySession = new Map(leases.map((lease) => [lease.sessionId, lease]));
  const now = clock.now();
  const actions = planReconciliation({ now, leases, observedWorktreePaths });
  const failures: { action: ReconcileAction; message: string }[] = [];
  const failedSessions = new Set<string>();

  for (const action of actions) {
    try {
      if (action.kind === "down_realm") {
        const lease = bySession.get(action.sessionId);
        if (lease !== undefined) await effects.downRealm(lease);
      } else if (action.kind === "remove_worktree") {
        // A session whose `down` just failed may still be live in the Realm:
        // removing its worktree would delete the tree out from under a running
        // sandbox. Orphan removals carry no sessionId and always run.
        if (action.sessionId === undefined || !failedSessions.has(action.sessionId)) {
          await effects.removeWorktree(action.worktreePath);
        }
      } else if (action.kind === "retain_worktree") {
        const lease = bySession.get(action.sessionId);
        // A failed `down` leaves the row unheld so the next pass retries it.
        if (lease !== undefined && !isLeaseHeld(lease) && !failedSessions.has(action.sessionId)) {
          await store.put({ ...lease, heldAt: now.toISOString() });
        }
      } else if (action.kind === "drop_lease") {
        if (!failedSessions.has(action.sessionId)) await store.remove(action.sessionId);
      }
    } catch (error) {
      if (action.sessionId !== undefined) failedSessions.add(action.sessionId);
      failures.push({ action, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { actions, failures };
}

/** In-memory store for tests and for hosts that persist rows themselves. */
export function createMemoryLeaseStore(initial: readonly RealmLeaseRecord[] = []): LeaseStore {
  const rows = new Map(initial.map((record) => [record.sessionId, record]));
  return {
    list: async () => [...rows.values()],
    put: async (record) => {
      rows.set(record.sessionId, record);
    },
    remove: async (sessionId) => {
      rows.delete(sessionId);
    },
  };
}

export type { RealmSessionState };
