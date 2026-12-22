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
  it("fresh mount never trusts persisted overrides, polluted values included", () => {
    expect(initialTrustedOverrides({ done: "Duplicate" })).toEqual({});
    expect(initialTrustedOverrides({ done: "Shipped" })).toEqual({});
    expect(initialTrustedOverrides(undefined)).toEqual({});
  });
  it("save trusts only columns edited in this window, never untouched seeded entries", () => {
    const saved = overridesFromDraft({ done: "Duplicate", running: "Shipping", backlog: " " });
    expect(saved).toEqual({ done: "Duplicate", running: "Shipping" });
    // Saving unrelated running column must not launder untouched polluted done.
    expect(trustedOverridesAfterSave(saved, new Set(["running"]))).toEqual({ running: "Shipping" });
    // Editing done authorises exactly that column; prior trusted entries accumulate.
    expect(
      trustedOverridesAfterSave(saved, ["done"], { running: "Shipping" }),
    ).toEqual({ done: "Duplicate", running: "Shipping" });
    // Clearing an edited column removes its trust; no edited-set info trusts nothing new.
    expect(trustedOverridesAfterSave({}, new Set(["done"]), { done: "Shipped" })).toEqual({});
    expect(trustedOverridesAfterSave(saved)).toEqual({});
    // default-name case variant is not an override
    expect(overridesFromDraft({ done: "done" })).toEqual({});
  });
  it("save persists only edited columns over prior trusted base; unedited seeded entries are dropped from storage (F-7)", () => {
    const draft = { done: "Duplicate", running: "Shipping", backlog: "Todo+" };
    // Unrelated edit: polluted seeded done/backlog must not be written back.
    expect(persistedOverridesAfterSave(draft, new Set(["running"]))).toEqual({ running: "Shipping" });
    // Prior trusted columns survive a later save even when not re-edited.
    expect(persistedOverridesAfterSave(draft, new Set(["backlog"]), { running: "Shipping" })).toEqual({
      running: "Shipping",
      backlog: "Todo+",
    });
    // Clearing an edited column removes it from persisted storage too.
    expect(persistedOverridesAfterSave({ running: " " }, new Set(["running"]), { running: "Shipping" })).toEqual({});
    // No edits at all: saving still cleans polluted seeded entries out of storage.
    expect(persistedOverridesAfterSave(draft, new Set())).toEqual({});
    expect(persistedOverridesAfterSave(draft)).toEqual({});
  });
  it("external change never adopts persisted; scope change resets trust", () => {
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: false, dirty: false, persisted: { done: "Duplicate" }, currentTrusted: {} }),
    ).toEqual({});
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: false, dirty: true, persisted: { done: "Other" }, currentTrusted: { done: "Shipped" } }),
    ).toEqual({ done: "Shipped" });
    expect(
      trustedOverridesAfterExternalChange({ scopeChanged: true, dirty: true, persisted: { done: "Other" }, currentTrusted: { done: "Shipped" } }),
    ).toEqual({});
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
  it("F-1/F-7 wiring sequence: save-then-move snapshot is the saved trusted map; task switch (scope change) drops prior task trust so move falls back to defaults", () => {
    const linear = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
    const saved = persistedOverridesAfterSave({ done: "Shipped" }, new Set(["done"]), {});
    const trusted = trustedOverridesAfterSave(saved, new Set(["done"]), {});
    // Display plan and execution plan derive from the same trusted snapshot.
    expect(planLinearColumnMove("done", linear, trusted)).toMatchObject({ targetState: "Shipped" });
    const afterSwitch = trustedOverridesAfterExternalChange({
      scopeChanged: true,
      dirty: false,
      persisted: { done: "Shipped" },
      currentTrusted: trusted,
    });
    expect(planLinearColumnMove("done", linear, afterSwitch)).toMatchObject({ targetState: "Done" });
  });
  it("F-4 contract: writeSafeLocalStorage reports success/failure instead of void", () => {
    installStorage();
    expect(writeSafeLocalStorage("k", "v")).toBe(true);
    vi.stubGlobal("window", {
      localStorage: { getItem: () => null, setItem: () => { throw new Error("quota"); } },
    });
    expect(writeSafeLocalStorage("k", "v")).toBe(false);
  });
  it("Enter saves mapping, other keys do not", () => {
    expect(shouldSaveMappingOnKey("Enter")).toBe(true);
    expect(shouldSaveMappingOnKey("a")).toBe(false);
    expect(shouldSaveMappingOnKey("Escape")).toBe(false);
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
