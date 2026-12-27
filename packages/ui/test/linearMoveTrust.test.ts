import { afterEach, describe, expect, it, vi } from "vitest";
import {
  editedColumnsAfterExternalChange,
  initialTrustedOverrides,
  invalidUneditedSeedColumns,
  isInvalidOverrideValue,
  overridesFromDraft,
  persistedOverridesAfterSave,
  persistedRetentionBase,
  shouldSaveMappingOnKey,
  trustedOverridesAfterExternalChange,
  trustedOverridesAfterSave,
} from "@/board/linearMoveTrust.js";
import {
  linearColumnStateScopeKey,
  readInvalidLinearColumnStateOverrides,
  readLinearColumnStateOverrides,
  subscribeLinearColumnStateOverrides,
  writeLinearColumnStateOverrides,
} from "@/board/linearColumnStatePreference.js";
import { serializeLinearColumnStateOverrides } from "@/board/linearMoveTrust.js";
import { pickLinearStateId, planLinearColumnMove } from "@kanbanos/shared";
import { moveLinkedLinearIssues } from "@/board/linearIssueMove.js";
import { writeSafeLocalStorage } from "@/lib/browserEnvironment.js";

function installStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  vi.stubGlobal("window", { localStorage: storage });
  return { store, storage };
}
afterEach(() => vi.unstubAllGlobals());

describe("linearMoveTrust", () => {
  it("fresh mount never trusts persisted overrides (display-only seed; edit+save required)", () => {
    expect(initialTrustedOverrides({ done: "Duplicate" })).toEqual({});
    expect(initialTrustedOverrides({ done: "Shipped" })).toEqual({});
    expect(initialTrustedOverrides({ done: "Canceled", failed: "Done" })).toEqual({});
    expect(initialTrustedOverrides(undefined)).toEqual({});
  });
  it("F-1: save trusts only edited columns; unedited seeded entries are discarded, prior trusted base kept", () => {
    const saved = overridesFromDraft({ done: "Duplicate", running: "Shipping", backlog: " " });
    expect(saved).toEqual({ done: "Duplicate", running: "Shipping" });
    // F-12: with no prior trusted base, saving one column must not adopt
    // unedited draft-seed columns wholesale.
    expect(trustedOverridesAfterSave(saved, new Set(["running"]), {})).toEqual({
      running: "Shipping",
    });
    // Mount/scope seed retained via the trusted base (initialTrustedOverrides).
    expect(trustedOverridesAfterSave(saved, new Set(["running"]), { done: "Duplicate" })).toEqual({
      done: "Duplicate",
      running: "Shipping",
    });
    // Unedited columns keep only the prior trusted base, not the draft seed.
    expect(trustedOverridesAfterSave(saved, ["done"], { running: "Shipping" })).toEqual({
      done: "Duplicate",
      running: "Shipping",
    });
    // Clearing an edited column removes it; no edited-set info fails closed to the trusted base.
    expect(trustedOverridesAfterSave({}, new Set(["done"]), { done: "Shipped" })).toEqual({});
    // No edited-columns set: fail closed to only the prior trusted base (F-2),
    // never whole-draft trust.
    expect(trustedOverridesAfterSave(saved, undefined, {})).toEqual({});
    expect(trustedOverridesAfterSave(saved, undefined, { done: "Shipped" })).toEqual({
      done: "Shipped",
    });
    // default-name case variant is not an override
    expect(overridesFromDraft({ done: "done" })).toEqual({});
  });
  it("F-6: save persists edited columns, retains unedited persisted columns; clearing an edited column removes it", () => {
    const draft = { done: "Duplicate", running: "Shipping", backlog: "Todo+" };
    // F-12: no trusted base => only the edited column is persisted/trusted;
    // unedited draft seeds are not adopted.
    expect(persistedOverridesAfterSave(draft, new Set(["running"]), {})).toEqual({
      running: "Shipping",
    });
    // Trusted base (mount seed) retained for unedited columns only.
    expect(
      persistedOverridesAfterSave(draft, new Set(["backlog"]), { running: "Shipping" }),
    ).toEqual({
      running: "Shipping",
      backlog: "Todo+",
    });
    expect(
      persistedOverridesAfterSave({ running: " " }, new Set(["running"]), { running: "Shipping" }),
    ).toEqual({});
    // No-edit save retains the trusted base (seeded from persisted on mount) instead of deleting the workspace key (F-6).
    expect(
      persistedOverridesAfterSave({ done: "Shipped" }, new Set(), { done: "Shipped" }),
    ).toEqual({ done: "Shipped" });
    // Empty edited set fails closed to the trusted base like the undefined-set
    // path: a stale/externally-changed draft seed is never re-trusted wholesale (F-9).
    expect(trustedOverridesAfterSave({ done: "Duplicate" }, new Set(), {})).toEqual({});
    expect(
      trustedOverridesAfterSave({ done: "Duplicate" }, new Set(), { running: "Shipping" }),
    ).toEqual({ running: "Shipping" });
    expect(persistedOverridesAfterSave({ done: "Shipped" }, new Set(), {})).toEqual({});
    // No edited-columns set: fail closed to the (empty) trusted base, not the whole draft (F-2).
    expect(persistedOverridesAfterSave(draft, undefined, {})).toEqual({});
    expect(persistedOverridesAfterSave(draft, undefined, { done: "Shipped" })).toEqual({
      done: "Shipped",
    });
  });
  it("external change never adopts persisted map as execution trust; scope change clears trust", () => {
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: false,
        dirty: false,
        persisted: { done: "Duplicate" },
        currentTrusted: {},
      }),
    ).toEqual({});
    // F-1/F-2 (round 2): clean reseed drops trust the external change
    // altered — Move must not execute the stale trusted name.
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: false,
        dirty: false,
        persisted: { done: "Other" },
        currentTrusted: { done: "Shipped" },
      }),
    ).toEqual({});
    // F-25: a dirty draft preserves in-session confirmed trust (no silent reversion).
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: false,
        dirty: true,
        persisted: { done: "Other" },
        currentTrusted: { done: "Shipped" },
      }),
    ).toEqual({ done: "Shipped" });
    // Clean change keeps trust only where it still equals persisted.
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: false,
        dirty: false,
        persisted: { done: "Shipped", running: "Other" },
        currentTrusted: { done: "Shipped", running: "Shipping" },
      }),
    ).toEqual({ done: "Shipped" });
    // F-2: case/whitespace/NFD-only external changes retain trust (canonical equality).
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: false,
        dirty: false,
        persisted: { done: "SHIPPED", running: "Ship  ping" },
        currentTrusted: { done: "Shipped", running: "Ship ping" },
      }),
    ).toEqual({ done: "Shipped", running: "Ship ping" });
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: false,
        dirty: false,
        persisted: { done: "Cafe\u0301" },
        currentTrusted: { done: "Café" },
      }),
    ).toEqual({ done: "Café" });
    expect(
      trustedOverridesAfterExternalChange({
        scopeChanged: true,
        dirty: true,
        persisted: { done: "Other" },
        currentTrusted: { done: "Shipped" },
      }),
    ).toEqual({});
    // F-24: invalid override on a non-target column does not block an unrelated move.
    const linearF24 = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    expect(
      planLinearColumnMove(
        "backlog",
        linearF24,
        { running: "x".repeat(101) },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Backlog" });
  });
  it("external change preserves edited columns only alongside a preserved dirty draft (F-9)", () => {
    const draft = { done: "Duplicate", running: "Shipping" };
    const edited = new Set(["running"]);
    // Dirty draft preserved across external prop change: edits made before it
    // must still persist on the later save, not silently drop to trusted base.
    const retained = editedColumnsAfterExternalChange({
      scopeChanged: false,
      dirty: true,
      editedColumns: edited,
    });
    expect(retained).toEqual(new Set(["running"]));
    expect(retained).not.toBe(edited);
    expect(persistedOverridesAfterSave(draft, retained, { done: "Shipped" })).toEqual({
      done: "Shipped",
      running: "Shipping",
    });
    // Draft actually reset (scope change or not dirty): edited set cleared.
    expect(
      editedColumnsAfterExternalChange({ scopeChanged: true, dirty: true, editedColumns: edited }),
    ).toEqual(new Set());
    expect(
      editedColumnsAfterExternalChange({
        scopeChanged: false,
        dirty: false,
        editedColumns: edited,
      }),
    ).toEqual(new Set());
  });
  it("F-5/F-6 wiring invariants: canonical serialization is key-order independent; trim-equivalent identities share scope", () => {
    expect(serializeLinearColumnStateOverrides({ done: "Shipped", running: "Shipping" })).toBe(
      serializeLinearColumnStateOverrides({ running: "Shipping", done: "Shipped" }),
    );
    // F-7: same trimmed identity on a different path is a different scope.
    expect(linearColumnStateScopeKey("/repo", " ws-1 ")).toBe(
      linearColumnStateScopeKey("/repo", "ws-1"),
    );
    expect(linearColumnStateScopeKey("/repo", " ws-1 ")).not.toBe(
      linearColumnStateScopeKey("/other", "ws-1"),
    );
    expect(linearColumnStateScopeKey("/repo", "  ")).toBe(linearColumnStateScopeKey("/repo", ""));
    expect(linearColumnStateScopeKey("/repo", "  ")).not.toBe(
      linearColumnStateScopeKey("/repo", "ws-1"),
    );
    // Namespaced pair: a blank-identity path never collides with an identity text.
    expect(linearColumnStateScopeKey("/repo", " /repo ")).not.toBe(
      linearColumnStateScopeKey("/repo", "  "),
    );
  });
  it("F-1 wiring sequence: only in-window edit+save is trusted; reload/scope change never adopts persisted map", () => {
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    const saved = persistedOverridesAfterSave({ done: "Shipped" }, new Set(["done"]), {});
    const trusted = trustedOverridesAfterSave(saved, new Set(["done"]), {});
    // Display plan and execution plan derive from the same trusted snapshot.
    expect(
      planLinearColumnMove("done", linear, trusted, { allowColumnStateOverrides: true }),
    ).toMatchObject({ targetState: "Shipped" });
    // F-23: without the explicit opt-in the shared planner ignores overrides.
    expect(planLinearColumnMove("done", linear, trusted)).toMatchObject({ targetState: "Done" });
    // Reload: fresh mount does NOT trust the persisted mapping (default until edit+save).
    expect(
      planLinearColumnMove("done", linear, initialTrustedOverrides(saved), {
        allowColumnStateOverrides: true,
      }),
    ).toMatchObject({ targetState: "Done" });
    const reconfirmed = persistedOverridesAfterSave({ done: "Shipped" }, new Set(), saved);
    expect(reconfirmed).toEqual({ done: "Shipped" });
    expect(
      planLinearColumnMove(
        "done",
        linear,
        trustedOverridesAfterSave(reconfirmed, new Set(), saved),
        {
          allowColumnStateOverrides: true,
        },
      ),
    ).toMatchObject({ targetState: "Shipped" });
    const afterSwitch = trustedOverridesAfterExternalChange({
      scopeChanged: true,
      dirty: false,
      persisted: { done: "Shipped" },
      currentTrusted: trusted,
    });
    expect(
      planLinearColumnMove("done", linear, afterSwitch, { allowColumnStateOverrides: true }),
    ).toMatchObject({ targetState: "Done" });
    // Switching to a scope with no saved mapping falls back to the column default.
    const afterSwitchToUnmapped = trustedOverridesAfterExternalChange({
      scopeChanged: true,
      dirty: false,
      persisted: {},
      currentTrusted: trusted,
    });
    expect(planLinearColumnMove("done", linear, afterSwitchToUnmapped)).toMatchObject({
      targetState: "Done",
    });
  });
  it("F-4 contract: writeSafeLocalStorage reports success/failure instead of void", () => {
    installStorage();
    expect(writeSafeLocalStorage("k", "v")).toBe(true);
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
      },
    });
    expect(writeSafeLocalStorage("k", "v")).toBe(false);
    // Blocked/denied storage: merely accessing window.localStorage throws,
    // so getSafeLocalStorage() is null in a browser env — that is failure,
    // not the SSR/no-window legacy no-op success (F-2).
    vi.stubGlobal(
      "window",
      Object.defineProperty({}, "localStorage", {
        get() {
          throw new Error("denied");
        },
      }),
    );
    expect(writeSafeLocalStorage("k", "v")).toBe(false);
    vi.unstubAllGlobals();
    // F-3: no storage at all (SSR/no-window) keeps legacy no-op success for
    // fire-and-forget callers; persistence-requiring writer still fails closed.
    expect(writeSafeLocalStorage("k", "v")).toBe(true);
    // F-6 (round 2): the persistence-required writer fails with no storage.
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(false);
    vi.stubGlobal("window", { localStorage: { getItem: () => null } });
    expect(writeSafeLocalStorage("k", "v")).toBe(false);
  });
  it("F-22: invalid edited name (>100/control) is not a clear — prior trusted override preserved", () => {
    const long = "x".repeat(101);
    expect(
      persistedOverridesAfterSave({ done: long }, new Set(["done"]), { done: "Shipped" }),
    ).toEqual({ done: "Shipped" });
    expect(
      persistedOverridesAfterSave({ done: "Ship\nped" }, new Set(["done"]), { done: "Shipped" }),
    ).toEqual({ done: "Shipped" });
    expect(
      trustedOverridesAfterSave({ done: long }, new Set(["done"]), { done: "Shipped" }),
    ).toEqual({ done: "Shipped" });
    // Intentional clear (blank) and default-name variant still remove it.
    expect(
      persistedOverridesAfterSave({ done: " " }, new Set(["done"]), { done: "Shipped" }),
    ).toEqual({});
    expect(
      persistedOverridesAfterSave({ done: "done" }, new Set(["done"]), { done: "Shipped" }),
    ).toEqual({});
  });
  it("F-23/F-26: EMPTY_OVERRIDES snapshot is frozen; boolean writer is void-compatible", () => {
    installStorage();
    const empty = readLinearColumnStateOverrides("/missing");
    expect(Object.isFrozen(empty)).toBe(true);
    expect(readLinearColumnStateOverrides("/missing")).toBe(empty);
    const fireAndForget: (k: string, v: string) => void = writeSafeLocalStorage;
    expect(() => fireAndForget("k", "v")).not.toThrow();
    expect(writeSafeLocalStorage("k", "v")).toBe(true);
    // F-25: non-empty cached per-scope objects are frozen too, so a consumer
    // mutating a snapshot cannot corrupt later reads.
    expect(writeLinearColumnStateOverrides("/frozen", undefined, { done: "Shipped" })).toBe(true);
    const frozen = readLinearColumnStateOverrides("/frozen");
    expect(Object.isFrozen(frozen)).toBe(true);
    try {
      (frozen as Record<string, string>).done = "Hacked";
    } catch {
      /* strict-mode frozen assignment may throw */
    }
    expect(readLinearColumnStateOverrides("/frozen")).toEqual({ done: "Shipped" });
  });
  it("F-25/F-28: plan and writer fail closed on invalid intended overrides", () => {
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    expect(
      planLinearColumnMove(
        "done",
        linear,
        { done: "x".repeat(101) },
        {
          allowColumnStateOverrides: true,
        },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove(
        "done",
        linear,
        { done: "Ship\nped" },
        {
          allowColumnStateOverrides: true,
        },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    installStorage();
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "x".repeat(101) })).toBe(false);
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
  });
  it("pickLinearStateId matches NFC/NFD variants via the canonical key", () => {
    const nfd = "Cafe\u0301";
    const states = [{ id: "s-nfd", name: nfd }];
    // linearStateNameKey NFC-normalizes both sides (same key as normalization /
    // conflict detection), so an NFC target matches an NFD state name instead
    // of failing closed as state-not-available.
    expect(pickLinearStateId(states, "Café")).toBe("s-nfd");
    expect(pickLinearStateId(states, nfd)).toBe("s-nfd");
    expect(pickLinearStateId([{ id: "s-nfc", name: "Café" }], nfd)).toBe("s-nfc");
    expect(pickLinearStateId([{ id: "s1", name: "Done" }], " done ")).toBe("s1");
    // Cross-column case-variant intent fails closed in the planner.
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    expect(
      planLinearColumnMove(
        "done",
        linear,
        { done: "canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
  });
  it("moveLinkedLinearIssues counts only confirmed writes for partial/cancelled (F-4)", async () => {
    const linked = [
      { source: "linear" as const, id: "SPE-1", identifier: "SPE-1" },
      { source: "linear" as const, id: "SPE-2", identifier: "SPE-2" },
    ];
    const setup = (onMutationJson: (n: number) => unknown) => {
      let mutations = 0;
      let cancelled = false;
      const fetchImpl = (async (_url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? "{}") as {
          query?: string;
          variables?: { id?: string };
        };
        if (body.query?.includes("issueUpdate")) {
          mutations += 1;
          const n = mutations;
          return {
            ok: true,
            json: async () => {
              const value = onMutationJson(n);
              return value;
            },
          };
        }
        return {
          ok: true,
          json: async () => ({
            data: {
              issue: {
                id: `issue-${body.variables?.id ?? ""}`,
                team: { states: { nodes: [{ id: "s-done", name: "Done" }] } },
              },
            },
          }),
        };
      }) as typeof fetch;
      return {
        fetchImpl,
        mutations: () => mutations,
        setCancelled: () => {
          cancelled = true;
        },
        isCancelled: () => cancelled,
      };
    };
    const run = (s: ReturnType<typeof setup>) =>
      moveLinkedLinearIssues({
        column: "done",
        linkedIssues: linked,
        getToken: async () => "tok",
        fetchImpl: s.fetchImpl,
        isCancelled: s.isCancelled,
      });
    // F-1: body-parse throw on a dispatched target may already have landed
    // server-side — best-effort partial (callers refresh), and the second
    // target is never attempted.
    {
      const s = setup(() => {
        throw new Error("bad json");
      });
      await expect(run(s)).resolves.toEqual({ status: "partial" });
      expect(s.mutations()).toBe(1);
    }
    // F-3 (review): a lone target whose body parse throws is unknown, not
    // partial — no "only some moved" claim / onMoved for a possibly-failed move.
    {
      const s = setup(() => {
        throw new Error("bad json");
      });
      await expect(
        moveLinkedLinearIssues({
          column: "done",
          linkedIssues: linked.slice(0, 1),
          getToken: async () => "tok",
          fetchImpl: s.fetchImpl,
          isCancelled: s.isCancelled,
        }),
      ).rejects.toThrow("bad json");
      expect(s.mutations()).toBe(1);
    }
    // success !== true with cancellation landing during the body read: zero
    // confirmed writes, so this rejects rather than reporting partial.
    {
      const s = setup(() => {
        s.setCancelled();
        return { data: { issueUpdate: { success: false } } };
      });
      await expect(run(s)).rejects.toThrow("did not succeed");
      expect(s.mutations()).toBe(1);
    }
    // One confirmed write, then cancellation: partial, no further mutation.
    {
      const s = setup(() => {
        s.setCancelled();
        return { data: { issueUpdate: { success: true } } };
      });
      await expect(run(s)).resolves.toEqual({ status: "partial" });
      expect(s.mutations()).toBe(1);
    }
  });
  it("Enter saves mapping, other keys do not; IME composing Enter does not (F-7)", () => {
    expect(shouldSaveMappingOnKey("Enter")).toBe(true);
    expect(shouldSaveMappingOnKey("a")).toBe(false);
    expect(shouldSaveMappingOnKey("Escape")).toBe(false);
    expect(shouldSaveMappingOnKey("Enter", { isComposing: true })).toBe(false);
    expect(shouldSaveMappingOnKey("Enter", { keyCode: 229 })).toBe(false);
    expect(shouldSaveMappingOnKey("Enter", { isComposing: false, keyCode: 13 })).toBe(true);
    // F-33: non-composing Enter reporting 229 still saves.
    expect(shouldSaveMappingOnKey("Enter", { isComposing: false, keyCode: 229 })).toBe(true);
  });
  it("F-22/F-23/F-24: dirty retention uses latest prop (no resurrection); non-string invalid aligns with shared", () => {
    expect(
      persistedRetentionBase({ dirty: true, persisted: {}, persistedSeed: { done: "Shipped" } }),
    ).toEqual({});
    expect(
      persistedRetentionBase({
        dirty: false,
        persisted: { done: "Other" },
        persistedSeed: { done: "Shipped" },
      }),
    ).toEqual({ done: "Shipped" });
    expect(isInvalidOverrideValue(undefined)).toBe(false);
    expect(isInvalidOverrideValue(42)).toBe(true);
    expect(isInvalidOverrideValue("x".repeat(101))).toBe(true);
    expect(isInvalidOverrideValue("\t")).toBe(true);
    expect(isInvalidOverrideValue("   ")).toBe(false);
    expect(invalidUneditedSeedColumns({ done: "x".repeat(101) }, new Set())).toEqual(["done"]);
    expect(invalidUneditedSeedColumns({ done: "x".repeat(101) }, new Set(["done"]))).toEqual([]);
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    expect(
      planLinearColumnMove("done", linear, { done: 42 } as never, {
        allowColumnStateOverrides: true,
      }),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove("backlog", linear, { done: 42 } as never, {
        allowColumnStateOverrides: true,
      }),
    ).toMatchObject({ ok: true, targetState: "Backlog" });
  });
});

describe("linearColumnStatePreference (F-9)", () => {
  const KEY = "kanbanos-board-linear-column-states";
  it("round-trips per workspace; scope is the (trimmed identity, path) pair (F-7)", () => {
    installStorage();
    expect(writeLinearColumnStateOverrides("/repo", " ws-1 ", { done: "Shipped" })).toBe(true);
    // Same identity on a different path must NOT inherit the override (F-7).
    expect(readLinearColumnStateOverrides("/other", "ws-1")).toEqual({});
    expect(readLinearColumnStateOverrides("/repo", "ws-1")).toEqual({ done: "Shipped" });
    expect(writeLinearColumnStateOverrides("/repo", "  ", { backlog: "Todo+" })).toBe(true);
    expect(readLinearColumnStateOverrides("/repo")).toEqual({ backlog: "Todo+" });
    expect(readLinearColumnStateOverrides("/repo", "")).toEqual({ backlog: "Todo+" });
  });
  it("empty overrides delete the workspace key; other workspaces untouched", () => {
    const { store } = installStorage();
    writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" });
    writeLinearColumnStateOverrides("/b", undefined, { done: "Closed" });
    expect(writeLinearColumnStateOverrides("/a", undefined, {})).toBe(true);
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    expect(readLinearColumnStateOverrides("/b")).toEqual({ done: "Closed" });
    expect(JSON.parse(store.get(KEY) ?? "{}")).toEqual({
      [linearColumnStateScopeKey("/b")]: { done: "Closed" },
    });
  });
  it("normalizes on write and tolerates polluted/corrupt stored payloads on read", () => {
    installStorage({
      [KEY]: JSON.stringify({
        [linearColumnStateScopeKey("/a")]: { done: " Done ", bogus: "X", running: 42 },
      }),
    });
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    // F-24/F-28: non-string polluted value is retained as an invalid seed.
    expect(readInvalidLinearColumnStateOverrides("/a")).toMatchObject({ running: 42 });
    installStorage({ [KEY]: "not-json{" });
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    installStorage({ [KEY]: JSON.stringify(["x"]) });
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    installStorage({
      [KEY]: JSON.stringify({ [linearColumnStateScopeKey("/a")]: { done: "  Shipped " } }),
    });
    expect(readLinearColumnStateOverrides("/a")).toEqual({ done: "Shipped" });
  });
  it("__proto__ workspace key round-trips as own property (null-prototype record)", () => {
    const { store } = installStorage();
    expect(writeLinearColumnStateOverrides("/repo", "__proto__", { done: "Shipped" })).toBe(true);
    expect(readLinearColumnStateOverrides("/repo", "__proto__")).toEqual({ done: "Shipped" });
    const stored = JSON.parse(store.get(KEY) ?? "{}") as Record<string, unknown>;
    expect(
      Object.prototype.hasOwnProperty.call(stored, linearColumnStateScopeKey("/repo", "__proto__")),
    ).toBe(true);
    // A bare "__proto__" top-level key no longer matches any (identity,path)
    // pair scope (F-7), and must not pollute prototypes either.
    installStorage({ [KEY]: '{"__proto__":{"done":"Shipped"}}' });
    expect(readLinearColumnStateOverrides("/any", "__proto__")).toEqual({});
    expect(({} as Record<string, unknown>).done).toBeUndefined();
  });
  it("F-22: one refcounted storage listener serves all subscribers, removed by identity at zero", () => {
    const added: Array<{ type: string; fn: unknown }> = [];
    const removed: Array<{ type: string; fn: unknown }> = [];
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
      addEventListener: (type: string, fn: unknown) => void added.push({ type, fn }),
      removeEventListener: (type: string, fn: unknown) => void removed.push({ type, fn }),
    });
    const first = vi.fn();
    const second = vi.fn();
    const unsubFirst = subscribeLinearColumnStateOverrides(first);
    const unsubSecond = subscribeLinearColumnStateOverrides(second);
    expect(added).toHaveLength(1);
    expect(added[0]?.type).toBe("storage");
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    const onStorage = added[0]?.fn as (event: { key: string | null }) => void;
    onStorage({ key: "unrelated" });
    expect(first).toHaveBeenCalledTimes(1);
    onStorage({ key: KEY });
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    unsubFirst();
    expect(removed).toHaveLength(0);
    unsubSecond();
    expect(removed).toHaveLength(1);
    expect(removed[0]?.fn).toBe(added[0]?.fn);
  });
  it("save failure: throwing/unavailable storage returns false (no fake saved state)", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
      },
    });
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(false);
    // Blocked access (window.localStorage getter throws) must also report
    // failure up the chain, not a fake "saved" (F-2).
    vi.stubGlobal(
      "window",
      Object.defineProperty({}, "localStorage", {
        get() {
          throw new Error("denied");
        },
      }),
    );
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(false);
  });
  it("F-4: writing one scope preserves invalid seeds in other scopes verbatim", () => {
    const { store } = installStorage({
      [KEY]: JSON.stringify({
        [linearColumnStateScopeKey("/a")]: { done: "x".repeat(101), running: 42 },
        [linearColumnStateScopeKey("/b")]: { done: "Shipped" },
      }),
    });
    expect(writeLinearColumnStateOverrides("/b", undefined, { done: "Closed" })).toBe(true);
    expect(readInvalidLinearColumnStateOverrides("/a")).toEqual({
      done: "x".repeat(101),
      running: 42,
    });
    const raw = JSON.parse(store.get(KEY) ?? "{}") as Record<string, unknown>;
    expect(raw[linearColumnStateScopeKey("/a")]).toEqual({ done: "x".repeat(101), running: 42 });
    expect(readLinearColumnStateOverrides("/b")).toEqual({ done: "Closed" });
  });
  it("F-24: same-tab direct setItem on the same storage object is picked up on next read", () => {
    const { storage } = installStorage();
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(true);
    expect(readLinearColumnStateOverrides("/a")).toEqual({ done: "Shipped" });
    storage.setItem(KEY, JSON.stringify({ [linearColumnStateScopeKey("/a")]: { done: "Closed" } }));
    expect(readLinearColumnStateOverrides("/a")).toEqual({ done: "Closed" });
  });
});
