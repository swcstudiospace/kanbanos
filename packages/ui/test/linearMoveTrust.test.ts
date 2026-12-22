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
  it("F-7: fresh mount never trusts persisted overrides; polluted entries stay draft-only", () => {
    expect(initialTrustedOverrides({ done: "Duplicate" })).toEqual({});
    expect(initialTrustedOverrides({ done: "Shipped" })).toEqual({});
    expect(initialTrustedOverrides({ done: "Canceled", failed: "Done" })).toEqual({});
    expect(initialTrustedOverrides(undefined)).toEqual({});
  });
  it("F-1: save trusts only edited columns; unedited seeded entries are discarded, prior trusted base kept", () => {
    const saved = overridesFromDraft({ done: "Duplicate", running: "Shipping", backlog: " " });
    expect(saved).toEqual({ done: "Duplicate", running: "Shipping" });
    // Saving an unrelated (edited) column does not re-confirm the polluted 'done' seed.
    expect(trustedOverridesAfterSave(saved, new Set(["running"]))).toEqual({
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
  it("F-1: save persists only edited columns plus prior trusted base; clearing an edited column still removes it", () => {
    const draft = { done: "Duplicate", running: "Shipping", backlog: "Todo+" };
    expect(persistedOverridesAfterSave(draft, new Set(["running"]))).toEqual({
      running: "Shipping",
    });
    expect(persistedOverridesAfterSave(draft, new Set(["backlog"]), { running: "Shipping" })).toEqual({
      running: "Shipping",
      backlog: "Todo+",
    });
    // Clearing an edited column removes it from persisted storage too.
    expect(persistedOverridesAfterSave({ running: " " }, new Set(["running"]), { running: "Shipping" })).toEqual({});
    // Save without edits keeps the prior trusted (persisted) base: no-edit save
    // must not destroy the saved mapping (F-6).
    expect(persistedOverridesAfterSave({ done: "Shipped" }, new Set(), { done: "Shipped" })).toEqual({ done: "Shipped" });
    // No-edit save on a fresh mount (trusted base empty) preserves the persisted
    // draft seed: clicking Save confirms the visible mapping instead of
    // deleting it from localStorage (F-16).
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
    ).toEqual({});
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
    // Reload: a fresh mount does NOT trust the persisted map (F-7 fail-closed),
    // so the plan falls back to the column default until an explicit in-session
    // save; a no-edit save re-confirms the draft seed instead of deleting it (F-16).
    expect(planLinearColumnMove("done", linear, initialTrustedOverrides(saved))).toMatchObject({
      targetState: "Done",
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
    expect(planLinearColumnMove("done", linear, afterSwitch)).toMatchObject({ targetState: "Done" });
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
  it("F-1: drag-path wiring — BoardPage executes no persisted overrides (defaults only)", () => {
    installStorage();
    writeLinearColumnStateOverrides("/repo", "ws-1", { done: "Shipped" });
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    // BoardPage's drag/keyboard path intentionally passes NO columnStateOverrides
    // (defaults only, F-7/F-8): the persisted mapping stays on disk for the
    // task-window editor but must not redirect a drag, so the plan targets the
    // column default even though a saved override exists.
    expect(readLinearColumnStateOverrides("/repo", "ws-1")).toEqual({ done: "Shipped" });
    expect(planLinearColumnMove("done", linear)).toMatchObject({ targetState: "Done" });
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
  it("save failure: throwing/unavailable storage returns false (no fake saved state)", () => {
    vi.stubGlobal("window", {
      localStorage: { getItem: () => null, setItem: () => { throw new Error("quota"); } },
    });
    expect(writeLinearColumnStateOverrides("/a", undefined, { done: "Shipped" })).toBe(false);
  });
});
