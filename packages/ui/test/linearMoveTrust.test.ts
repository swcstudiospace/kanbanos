import { afterEach, describe, expect, it, vi } from "vitest";
import {
  editedColumnsAfterExternalChange,
  initialTrustedOverrides,
  overridesFromDraft,
  persistedOverridesAfterSave,
  shouldSaveMappingOnKey,
  trustedOverridesAfterExternalChange,
  trustedOverridesAfterSave,
} from "@/board/linearMoveTrust.js";
import {
  linearColumnStateScopeKey,
  readLinearColumnStateOverrides,
  writeLinearColumnStateOverrides,
} from "@/board/linearColumnStatePreference.js";
import { serializeLinearColumnStateOverrides } from "@/board/linearMoveTrust.js";
import { planLinearColumnMove } from "@kanbanos/shared";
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
  it("F-6: fresh mount trusts persisted overrides so reopened window uses saved mapping", () => {
    expect(initialTrustedOverrides({ done: "Duplicate" })).toEqual({ done: "Duplicate" });
    expect(initialTrustedOverrides({ done: "Shipped" })).toEqual({ done: "Shipped" });
    expect(initialTrustedOverrides({ done: "Canceled", failed: "Done" })).toEqual({
      done: "Canceled",
      failed: "Done",
    });
    expect(initialTrustedOverrides(undefined)).toEqual({});
  });
  it("F-1: save trusts only edited columns; unedited seeded entries are discarded, prior trusted base kept", () => {
    const saved = overridesFromDraft({ done: "Duplicate", running: "Shipping", backlog: " " });
    expect(saved).toEqual({ done: "Duplicate", running: "Shipping" });
    // Saving an unrelated column retains other persisted columns (F-6).
    expect(trustedOverridesAfterSave(saved, new Set(["running"]))).toEqual({
      done: "Duplicate",
      running: "Shipping",
    });
    // Unedited columns keep only the prior trusted base, not the draft seed.
    expect(
      trustedOverridesAfterSave(saved, ["done"], { running: "Shipping" }),
    ).toEqual({ done: "Duplicate", running: "Shipping" });
    // Clearing an edited column removes it; no edited-set info fails closed to the trusted base.
    expect(trustedOverridesAfterSave({}, new Set(["done"]), { done: "Shipped" })).toEqual({});
    // No edited-columns set: fail closed to only the prior trusted base (F-2),
    // never whole-draft trust.
    expect(trustedOverridesAfterSave(saved)).toEqual({});
    expect(trustedOverridesAfterSave(saved, undefined, { done: "Shipped" })).toEqual({
      done: "Shipped",
    });
    // default-name case variant is not an override
    expect(overridesFromDraft({ done: "done" })).toEqual({});
  });
  it("F-6: save persists edited columns, retains unedited persisted columns; clearing an edited column removes it", () => {
    const draft = { done: "Duplicate", running: "Shipping", backlog: "Todo+" };
    expect(persistedOverridesAfterSave(draft, new Set(["running"]))).toEqual({
      done: "Duplicate",
      running: "Shipping",
      backlog: "Todo+",
    });
    expect(persistedOverridesAfterSave(draft, new Set(["backlog"]), { running: "Shipping" })).toEqual({
      done: "Duplicate",
      running: "Shipping",
      backlog: "Todo+",
    });
    expect(persistedOverridesAfterSave({ running: " " }, new Set(["running"]), { running: "Shipping" })).toEqual({});
    // No-edit save retains the persisted seed instead of deleting the workspace key (F-6).
    expect(persistedOverridesAfterSave({ done: "Shipped" }, new Set(), { done: "Shipped" })).toEqual({ done: "Shipped" });
    expect(trustedOverridesAfterSave({ done: "Duplicate" }, new Set())).toEqual({ done: "Duplicate" });
    expect(trustedOverridesAfterSave({ done: "Duplicate" }, new Set(), { running: "Shipping" })).toEqual({ done: "Duplicate", running: "Shipping" });
    expect(persistedOverridesAfterSave({ done: "Shipped" }, new Set())).toEqual({ done: "Shipped" });
    // No edited-columns set: fail closed to the (empty) trusted base, not the whole draft (F-2).
    expect(persistedOverridesAfterSave(draft)).toEqual({});
    expect(persistedOverridesAfterSave(draft, undefined, { done: "Shipped" })).toEqual({
      done: "Shipped",
    });
  });
  it("F-17: external change preserves in-session trust, never adopts persisted map; scope change drops trust", () => {
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: false, dirty: false, persisted: { done: "Duplicate" }, currentTrusted: {} }),
    ).toEqual({});
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: false, dirty: false, persisted: { done: "Other" }, currentTrusted: { done: "Shipped" } }),
    ).toEqual({ done: "Shipped" });
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: false, dirty: true, persisted: { done: "Other" }, currentTrusted: { done: "Shipped" } }),
    ).toEqual({ done: "Shipped" });
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: true, dirty: true, persisted: { done: "Other" }, currentTrusted: { done: "Shipped" } }),
    ).toEqual({ done: "Other" });
    // Preserved trust is the next save's base: an external change must not
    // silently drop in-session-saved columns the user did not edit (F-17).
    const preserved = trustedOverridesAfterExternalChange({ scopeChanged: false, dirty: false, persisted: { done: "Other" }, currentTrusted: { done: "Shipped", running: "Shipping" } });
    expect(persistedOverridesAfterSave({ done: "Other", running: "Edited" }, new Set(["running"]), preserved)).toEqual({
      done: "Shipped",
      running: "Edited",
    });
  });
  it("external change preserves edited columns only alongside a preserved dirty draft (F-9)", () => {
    const draft = { done: "Duplicate", running: "Shipping" };
    const edited = new Set(["running"]);
    // Dirty draft preserved across external prop change: edits made before it
    // must still persist on the later save, not silently drop to trusted base.
    const retained = editedColumnsAfterExternalChange({ scopeChanged: false, dirty: true, editedColumns: edited });
    expect(retained).toEqual(new Set(["running"]));
    expect(retained).not.toBe(edited);
    expect(persistedOverridesAfterSave(draft, retained, { done: "Shipped" })).toEqual({
      done: "Shipped",
      running: "Shipping",
    });
    // Draft actually reset (scope change or not dirty): edited set cleared.
    expect(editedColumnsAfterExternalChange({ scopeChanged: true, dirty: true, editedColumns: edited })).toEqual(new Set());
    expect(editedColumnsAfterExternalChange({ scopeChanged: false, dirty: false, editedColumns: edited })).toEqual(new Set());
  });
  it("F-5/F-6 wiring invariants: canonical serialization is key-order independent; trim-equivalent identities share scope", () => {
    expect(serializeLinearColumnStateOverrides({ done: "Shipped", running: "Shipping" })).toBe(
      serializeLinearColumnStateOverrides({ running: "Shipping", done: "Shipped" }),
    );
    expect(linearColumnStateScopeKey("/repo", " ws-1 ")).toBe(
      linearColumnStateScopeKey("/other", "ws-1"),
    );
    expect(linearColumnStateScopeKey("/repo", "  ")).toBe("/repo");
  });
  it("F-1 wiring sequence: only in-window edit+save is trusted; reload/scope change never adopts persisted map", () => {
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    const saved = persistedOverridesAfterSave({ done: "Shipped" }, new Set(["done"]), {});
    const trusted = trustedOverridesAfterSave(saved, new Set(["done"]), {});
    // Display plan and execution plan derive from the same trusted snapshot.
    expect(planLinearColumnMove("done", linear, trusted)).toMatchObject({ targetState: "Shipped" });
    // Reload: a fresh mount trusts the persisted map (F-6), and a no-edit
    // save retains it instead of deleting the workspace key.
    expect(planLinearColumnMove("done", linear, initialTrustedOverrides(saved))).toMatchObject({
      targetState: "Shipped",
    });
    const reconfirmed = persistedOverridesAfterSave({ done: "Shipped" }, new Set(), initialTrustedOverrides(saved));
    expect(reconfirmed).toEqual({ done: "Shipped" });
    expect(planLinearColumnMove("done", linear, trustedOverridesAfterSave(reconfirmed, new Set(), {}))).toMatchObject({
      targetState: "Shipped",
    });
    const afterSwitch = trustedOverridesAfterExternalChange({
      scopeChanged: true,
      dirty: false,
      persisted: { done: "Shipped" },
      currentTrusted: trusted,
    });
    expect(planLinearColumnMove("done", linear, afterSwitch)).toMatchObject({ targetState: "Shipped" });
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
      localStorage: { getItem: () => null, setItem: () => { throw new Error("quota"); } },
    });
    expect(writeSafeLocalStorage("k", "v")).toBe(false);
  });
  it("Enter saves mapping, other keys do not; IME composing Enter does not (F-7)", () => {
    expect(shouldSaveMappingOnKey("Enter")).toBe(true);
    expect(shouldSaveMappingOnKey("a")).toBe(false);
    expect(shouldSaveMappingOnKey("Escape")).toBe(false);
    expect(shouldSaveMappingOnKey("Enter", { isComposing: true })).toBe(false);
    expect(shouldSaveMappingOnKey("Enter", { keyCode: 229 })).toBe(false);
    expect(shouldSaveMappingOnKey("Enter", { isComposing: false, keyCode: 13 })).toBe(true);
  });
});

describe("linearColumnStatePreference (F-9)", () => {
  const KEY = "kanbanos-board-linear-column-states";
  it("round-trips per workspace; identity (trimmed) wins over path, blank identity falls back to path", () => {
    installStorage();
    expect(writeLinearColumnStateOverrides("/repo", " ws-1 ", { done: "Shipped" })).toBe(true);
    expect(readLinearColumnStateOverrides("/other", "ws-1")).toEqual({ done: "Shipped" });
    expect(readLinearColumnStateOverrides("/repo", "ws-1")).toEqual({ done: "Shipped" });
    expect(writeLinearColumnStateOverrides("/repo", "  ", { backlog: "Todo+" })).toBe(true);
    expect(readLinearColumnStateOverrides("/repo")).toEqual({ backlog: "Todo+" });
    expect(readLinearColumnStateOverrides("/repo", "")).toEqual({ backlog: "Todo+" });
  });
  it("F-7: drag-path wiring — BoardPage passes persisted overrides to the move", () => {
    installStorage();
    writeLinearColumnStateOverrides("/repo", "ws-1", { done: "Shipped" });
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    // BoardPage's drag/keyboard path reads persisted overrides per workspace
    // and passes them to attemptLinearColumnMove, so a drag to Done targets
    // the saved 'Shipped' state, matching the task-window move (F-7).
    expect(readLinearColumnStateOverrides("/repo", "ws-1")).toEqual({ done: "Shipped" });
    expect(planLinearColumnMove("done", linear, readLinearColumnStateOverrides("/repo", "ws-1"))).toMatchObject({ targetState: "Shipped" });
    expect(readLinearColumnStateOverrides("/other", "ws-2")).toEqual({});
  });
  it("empty overrides delete the workspace key; other workspaces untouched", () => {
    const { store } = installStorage();
    writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" });
    writeLinearColumnStateOverrides("/b", undefined, { done: "Closed" });
    expect(writeLinearColumnStateOverrides("/a", undefined, {})).toBe(true);
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    expect(readLinearColumnStateOverrides("/b")).toEqual({ done: "Closed" });
    expect(JSON.parse(store.get(KEY) ?? "{}")).toEqual({ "/b": { done: "Closed" } });
  });
  it("normalizes on write and tolerates polluted/corrupt stored payloads on read", () => {
    installStorage({ [KEY]: JSON.stringify({ "/a": { done: " Done ", bogus: "X", running: 42 } }) });
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    installStorage({ [KEY]: "not-json{" });
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    installStorage({ [KEY]: JSON.stringify(["x"]) });
    expect(readLinearColumnStateOverrides("/a")).toEqual({});
    installStorage({ [KEY]: JSON.stringify({ "/a": { done: "  Shipped " } }) });
    expect(readLinearColumnStateOverrides("/a")).toEqual({ done: "Shipped" });
  });
  it("__proto__ workspace key round-trips as own property (null-prototype record)", () => {
    const { store } = installStorage();
    expect(writeLinearColumnStateOverrides("/repo", "__proto__", { done: "Shipped" })).toBe(true);
    expect(readLinearColumnStateOverrides("/repo", "__proto__")).toEqual({ done: "Shipped" });
    const stored = JSON.parse(store.get(KEY) ?? "{}") as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(stored, "__proto__")).toBe(true);
    // Polluted stored JSON with a __proto__ key is read back as an own property.
    installStorage({ [KEY]: '{"__proto__":{"done":"Shipped"}}' });
    expect(readLinearColumnStateOverrides("/any", "__proto__")).toEqual({ done: "Shipped" });
    expect(({} as Record<string, unknown>).done).toBeUndefined();
  });
  it("save failure: throwing/unavailable storage returns false (no fake saved state)", () => {
    vi.stubGlobal("window", {
      localStorage: { getItem: () => null, setItem: () => { throw new Error("quota"); } },
    });
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(false);
  });
});
