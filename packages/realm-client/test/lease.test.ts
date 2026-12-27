import { describe, expect, it } from "vitest";

import {
  createMemoryLeaseStore,
  isLeaseExpired,
  planReconciliation,
  reconcileRealmLeases,
  type RealmLeaseRecord,
} from "../src/lease.js";

const NOW = new Date("2026-12-17T00:10:00.000Z");

function lease(overrides: Partial<RealmLeaseRecord> = {}): RealmLeaseRecord {
  return {
    sessionId: "s1",
    workspaceKey: "/repo/app",
    worktreePath: "/repo/app.kanbanos-worktrees/s1",
    realmSessionId: "abc123",
    ownerPid: 42,
    ownerStartedAt: "2026-12-17T00:00:00.000Z",
    leasedAt: "2026-12-17T00:00:00.000Z",
    heartbeatAt: "2026-12-17T00:09:30.000Z",
    sessionState: "active",
    ...overrides,
  };
}

const expired = { heartbeatAt: "2026-12-17T00:00:00.000Z" };

describe("isLeaseExpired", () => {
  it("expires after the TTL and treats an unparseable heartbeat as expired", () => {
    expect(isLeaseExpired(lease(), NOW)).toBe(false);
    expect(isLeaseExpired(lease(expired), NOW)).toBe(true);
    expect(isLeaseExpired(lease({ heartbeatAt: "not-a-date" }), NOW)).toBe(true);
  });
});

describe("planReconciliation", () => {
  it("keeps a fresh lease untouched", () => {
    const actions = planReconciliation({
      now: NOW,
      leases: [lease()],
      observedWorktreePaths: [lease().worktreePath],
    });
    expect(actions.map((a) => a.kind)).toEqual(["keep"]);
  });

  it("downs and removes an expired lease on a terminal session", () => {
    const actions = planReconciliation({
      now: NOW,
      leases: [lease({ ...expired, sessionState: "terminal" })],
      observedWorktreePaths: [],
    });
    expect(actions.map((a) => a.kind)).toEqual(["down_realm", "remove_worktree", "drop_lease"]);
  });

  it("retains the worktree of an expired lease on a non-terminal session (never deletes unmerged work)", () => {
    const actions = planReconciliation({
      now: NOW,
      leases: [lease(expired)],
      observedWorktreePaths: [],
    });
    expect(actions.map((a) => a.kind)).toEqual(["down_realm", "retain_worktree"]);
  });

  it("retains a user-kept worktree even for a terminal session", () => {
    const actions = planReconciliation({
      now: NOW,
      leases: [lease({ ...expired, sessionState: "terminal", keepWorktree: true })],
      observedWorktreePaths: [],
    });
    expect(actions.map((a) => a.kind)).toEqual(["down_realm", "retain_worktree"]);
  });

  it("applies normal expiry rules again once a heartbeat supersedes the hold", () => {
    const actions = planReconciliation({
      now: NOW,
      leases: [
        lease({ heldAt: "2026-12-17T00:00:00.000Z", heartbeatAt: "2026-12-17T00:05:00.000Z" }),
      ],
      observedWorktreePaths: [],
    });
    expect(actions.map((a) => a.kind)).toEqual(["down_realm", "retain_worktree"]);
  });

  it("negative: an orphan worktree with no lease row is planned for removal", () => {
    const actions = planReconciliation({
      now: NOW,
      leases: [],
      observedWorktreePaths: ["/repo/app.kanbanos-worktrees/ghost"],
    });
    expect(actions).toEqual([
      {
        kind: "remove_worktree",
        worktreePath: "/repo/app.kanbanos-worktrees/ghost",
        reason: "orphan worktree: no lease row",
      },
    ]);
  });
});

describe("reconcileRealmLeases", () => {
  it("applies the plan through the injected effects and drops the lease", async () => {
    const store = createMemoryLeaseStore([lease({ ...expired, sessionState: "terminal" })]);
    const downed: string[] = [];
    const removed: string[] = [];
    const result = await reconcileRealmLeases(
      store,
      { now: () => NOW },
      ["/repo/app.kanbanos-worktrees/ghost"],
      {
        downRealm: async (record) => {
          downed.push(record.sessionId);
        },
        removeWorktree: async (path) => {
          removed.push(path);
        },
      },
    );
    expect(result.failures).toEqual([]);
    expect(downed).toEqual(["s1"]);
    expect(removed).toEqual([
      "/repo/app.kanbanos-worktrees/s1",
      "/repo/app.kanbanos-worktrees/ghost",
    ]);
    expect(await store.list()).toEqual([]);
  });

  it("keeps the lease row when a down fails, so the next boot retries", async () => {
    const store = createMemoryLeaseStore([lease({ ...expired, sessionState: "terminal" })]);
    const result = await reconcileRealmLeases(store, { now: () => NOW }, [], {
      downRealm: async () => {
        throw new Error("daemon unreachable");
      },
      removeWorktree: async () => undefined,
    });
    expect(result.failures.map((f) => f.action.kind)).toContain("down_realm");
    expect((await store.list()).map((r) => r.sessionId)).toEqual(["s1"]);
  });

  it("does not remove the worktree of a session whose down failed, but still removes orphans", async () => {
    const store = createMemoryLeaseStore([lease({ ...expired, sessionState: "terminal" })]);
    const removed: string[] = [];
    const result = await reconcileRealmLeases(
      store,
      { now: () => NOW },
      ["/repo/app.kanbanos-worktrees/ghost"],
      {
        downRealm: async () => {
          throw new Error("daemon unreachable");
        },
        removeWorktree: async (path) => {
          removed.push(path);
        },
      },
    );
    expect(result.failures.map((f) => f.action.kind)).toContain("down_realm");
    expect(removed).toEqual(["/repo/app.kanbanos-worktrees/ghost"]);
    expect((await store.list()).map((r) => r.sessionId)).toEqual(["s1"]);
  });

  it.each([
    ["an interrupted session", {}],
    ["a user-kept worktree", { sessionState: "terminal", keepWorktree: true } as const],
  ])("never removes the retained worktree of %s on a later pass", async (_label, overrides) => {
    const record = lease({ ...expired, ...overrides });
    const store = createMemoryLeaseStore([record]);
    const downed: string[] = [];
    const removed: string[] = [];
    const effects = {
      downRealm: async (row: RealmLeaseRecord) => {
        downed.push(row.sessionId);
      },
      removeWorktree: async (path: string) => {
        removed.push(path);
      },
    };
    for (let pass = 0; pass < 2; pass++) {
      await reconcileRealmLeases(store, { now: () => NOW }, [record.worktreePath], effects);
    }
    expect(removed).toEqual([]);
    expect(downed).toEqual(["s1"]);
    expect(await store.list()).toEqual([{ ...record, heldAt: NOW.toISOString() }]);
  });

  it("does not hold a retained row whose down failed, so the next pass retries it", async () => {
    const store = createMemoryLeaseStore([lease(expired)]);
    await reconcileRealmLeases(store, { now: () => NOW }, [], {
      downRealm: async () => {
        throw new Error("daemon unreachable");
      },
      removeWorktree: async () => undefined,
    });
    expect(await store.list()).toEqual([lease(expired)]);
  });
});
