import { describe, expect, it } from "vitest";

import { RealmRefusal } from "../src/errors.js";
import {
  REALM_ENV_KEY,
  REALM_OFF_BANNER,
  RUNTIME_ENV_KEY,
  applyRealmEnvOverlay,
  assertRealmPortsAllowed,
  normalizeRuntimeEnv,
  parseRealmModeEnv,
  realmModeEnvValue,
  recordRealmDisableAttempts,
  resolveRealmEnvOverlay,
  resolveRealmMode,
} from "../src/mode.js";

const active = { kind: "active" } as const;
const failed = { kind: "creation_failed", reason: "realm up refused: REALM_NOT_ACTIVE" } as const;
const nonGit = { kind: "non_git_workspace" } as const;

describe("resolveRealmMode fail-closed semantics", () => {
  it("is `on` only when provisioning produced an active Realm", () => {
    expect(resolveRealmMode({}, active).mode).toBe("on");
  });

  it("maps a Realm creation failure to read_only, never to off", () => {
    const resolution = resolveRealmMode({}, failed);
    expect(resolution.mode).toBe("read_only");
    expect(resolution.offHonoured).toBe(false);
    expect(resolution.banner).toBeUndefined();
  });

  it("maps a non-git workspace to read_only", () => {
    expect(resolveRealmMode({}, nonGit).mode).toBe("read_only");
  });

  it("maps an unsupported platform to read_only", () => {
    expect(
      resolveRealmMode({}, { kind: "unsupported_platform", reason: "Realm is Linux-only" }).mode,
    ).toBe("read_only");
  });
});

describe("the dev-only KANBANOS_REALM=off switch", () => {
  it("is honoured in a development runtime, with the banner, even when provisioning failed", () => {
    const resolution = resolveRealmMode(
      { KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "development" },
      failed,
    );
    expect(resolution.mode).toBe("off");
    expect(resolution.offHonoured).toBe(true);
    expect(resolution.banner).toBe(REALM_OFF_BANNER);
  });

  it("is ignored in a production runtime", () => {
    const resolution = resolveRealmMode(
      { KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "production" },
      active,
    );
    expect(resolution.mode).toBe("on");
    expect(resolution.offHonoured).toBe(false);
    expect(resolution.notes.join(" ")).toMatch(/ignored/);
  });

  it("is ignored when the runtime env is unset (fallback is production) or test", () => {
    expect(resolveRealmMode({ KANBANOS_REALM: "off" }, active).mode).toBe("on");
    expect(
      resolveRealmMode({ KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "test" }, active).mode,
    ).toBe("on");
    expect(resolveRealmMode({ KANBANOS_REALM: "off" }, failed).mode).toBe("read_only");
  });

  it("never turns a failed provision into off outside development", () => {
    expect(
      resolveRealmMode({ KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "production" }, failed).mode,
    ).toBe("read_only");
  });

  it("normalizeRuntimeEnv falls back to production for unknown values", () => {
    expect(normalizeRuntimeEnv(undefined)).toBe("production");
    expect(normalizeRuntimeEnv("staging")).toBe("production");
    expect(normalizeRuntimeEnv(" Development ")).toBe("development");
  });

  it("parses only the canonical KANBANOS_REALM values, trimmed and lower-cased", () => {
    expect(parseRealmModeEnv(" on ")).toBe("on");
    expect(parseRealmModeEnv("READ_ONLY")).toBe("read_only");
    expect(parseRealmModeEnv("off")).toBe("off");
    expect(parseRealmModeEnv("")).toBeUndefined();
    expect(parseRealmModeEnv("yes")).toBeUndefined();
    expect(parseRealmModeEnv(undefined)).toBeUndefined();
    for (const mode of ["on", "read_only", "off"] as const) {
      expect(parseRealmModeEnv(realmModeEnvValue(mode))).toBe(mode);
    }
  });

  it("honours an explicit read_only request in every runtime, even with an active Realm, by default and on honourExplicitReadOnly:true", () => {
    for (const runtime of ["production", "development", "test"]) {
      const resolution = resolveRealmMode(
        { KANBANOS_REALM: "read_only", KANBANOS_RUNTIME_ENV: runtime },
        active,
        { honourExplicitReadOnly: true },
      );
      expect(resolution.mode).toBe("read_only");
      expect(resolution.offHonoured).toBe(false);
    }
  });

  it("F-3: explicit read_only pins read_only by default (no production opt-in needed); only honourExplicitReadOnly:false falls through", () => {
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, active).mode).toBe("read_only");
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, failed).mode).toBe("read_only");
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, active).notes.join(" ")).toMatch(
      /read-only session/,
    );
    expect(
      resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, { honourExplicitReadOnly: false })
        .mode,
    ).toBe("on");
    expect(
      resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, { honourExplicitReadOnly: false })
        .notes.join(" "),
    ).toMatch(/fall-through/);
    expect(
      resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, { honourExplicitReadOnly: true })
        .mode,
    ).toBe("read_only");
  });

  it("never lets an explicit on request widen past an unproven provision", () => {
    const resolution = resolveRealmMode({ KANBANOS_REALM: "on" }, failed);
    expect(resolution.mode).toBe("read_only");
    expect(resolution.notes.join(" ")).toMatch(/KANBANOS_REALM=on requested.*fail closed/);
    expect(resolveRealmMode({ KANBANOS_REALM: "on" }, active).mode).toBe("on");
  });

  it("ignores and reports an unknown KANBANOS_REALM value", () => {
    const resolution = resolveRealmMode({ KANBANOS_REALM: "sometimes" }, active);
    expect(resolution.mode).toBe("on");
    expect(resolution.notes.join(" ")).toMatch(/KANBANOS_REALM=sometimes ignored/);
  });

  it("routes the env overlay through the same owner: off only in development, read_only/on canonical, the rest stripped", () => {
    const devOff = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
    });
    expect(devOff.offHonoured).toBe(true);
    expect(devOff.banner).toBe(REALM_OFF_BANNER);
    expect(devOff.envOverlay[REALM_ENV_KEY]).toBe("off");

    const prodOff = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "production",
    });
    expect(prodOff.offHonoured).toBe(false);
    expect(prodOff.envOverlay[REALM_ENV_KEY]).toBeUndefined();
    expect(prodOff.notes.join(" ")).toMatch(/ignored/);

    expect(
      resolveRealmEnvOverlay({ KANBANOS_REALM: " READ_ONLY " }).envOverlay[REALM_ENV_KEY],
    ).toBe("read_only");
    // `on` is forwarded canonically; downstream mode still requires a
    // proven-active provision, so forwarding cannot widen.
    const onPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "on" });
    expect(onPlan.envOverlay[REALM_ENV_KEY]).toBe("on");
    expect(onPlan.notes.join(" ")).toMatch(/KANBANOS_REALM=on requested/);
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "on" }, onPlan)[REALM_ENV_KEY]).toBe("on");
    expect(applyRealmEnvOverlay({}, onPlan)[REALM_ENV_KEY]).toBe("on");
    expect(resolveRealmEnvOverlay({}).envOverlay[REALM_ENV_KEY]).toBeUndefined();
    expect(
      resolveRealmEnvOverlay({ KANBANOS_REALM: "bogus" }).envOverlay[REALM_ENV_KEY],
    ).toBeUndefined();
  });

  // Uses the shared `applyRealmEnvOverlay` the protocol entrypoint applies to
  // every per-session app env: the startup plan owns both Realm keys, so a
  // per-session `KANBANOS_REALM=off` + spoofed `KANBANOS_RUNTIME_ENV=development`
  // cannot resurrect in downstream tool spawns the off the startup plan stripped.
  it("F-1/F-4: prod off stripped at startup cannot be resurrected by a spoofed app env merge; runtime is canonicalised to the startup runtime", () => {
    const prodPlan = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "production",
    });
    expect(prodPlan.offHonoured).toBe(false);
    expect(prodPlan.runtimeEnv).toBe("production");

    const spoofedAppEnv = {
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
      UNRELATED: "kept",
    };
    const merged = applyRealmEnvOverlay({ ...spoofedAppEnv }, prodPlan);
    expect(merged[REALM_ENV_KEY]).toBeUndefined();
    expect(REALM_ENV_KEY in merged).toBe(false);
    expect(merged[RUNTIME_ENV_KEY]).toBe("production");
    expect(merged.UNRELATED).toBe("kept");

    const unknownPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "bogus" });
    const mergedUnknown = applyRealmEnvOverlay({ ...spoofedAppEnv }, unknownPlan);
    expect(REALM_ENV_KEY in mergedUnknown).toBe(false);
    expect(mergedUnknown[RUNTIME_ENV_KEY]).toBe("production");

    const readOnlyPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: " READ_ONLY " });
    expect(applyRealmEnvOverlay({ ...spoofedAppEnv }, readOnlyPlan)[REALM_ENV_KEY]).toBe(
      "read_only",
    );
  });

  it("caller read_only narrowing is preserved, caller on/off stripped, routed on forwarded; a missing plan pins production fail-closed", () => {
    const unsetPlan = resolveRealmEnvOverlay({});
    expect(unsetPlan.envOverlay[REALM_ENV_KEY]).toBeUndefined();
    for (const callerValue of ["read_only", " READ_ONLY "]) {
      const merged = applyRealmEnvOverlay({ KANBANOS_REALM: callerValue }, unsetPlan);
      expect(merged[REALM_ENV_KEY]).toBe("read_only");
      // F-3: the pin holds downstream by default; only an explicit
      // honourExplicitReadOnly:false falls through.
      expect(resolveRealmMode(merged, active).mode).toBe("read_only");
      expect(resolveRealmMode(merged, active, { honourExplicitReadOnly: true }).mode).toBe(
        "read_only",
      );
      expect(resolveRealmMode(merged, active, { honourExplicitReadOnly: false }).mode).toBe("on");
    }
    for (const callerValue of ["on", "off"]) {
      const merged = applyRealmEnvOverlay({ KANBANOS_REALM: callerValue }, unsetPlan);
      expect(REALM_ENV_KEY in merged).toBe(false);
    }
    // Case-variant owned keys cannot resurrect a stripped value.
    const variant = applyRealmEnvOverlay(
      { kanbanos_realm: "off", kanbanos_runtime_env: "development" },
      unsetPlan,
    );
    expect("kanbanos_realm" in variant).toBe(false);
    expect("kanbanos_runtime_env" in variant).toBe(false);
    expect(variant[RUNTIME_ENV_KEY]).toBe("production");
    // A startup-honoured read_only still pins every per-session env, and a
    // caller read_only narrows even a routed-on session.
    const readOnlyPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "read_only" });
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "on" }, readOnlyPlan)[REALM_ENV_KEY]).toBe(
      "read_only",
    );
    const onPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "on" });
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, onPlan)[REALM_ENV_KEY],
    ).toBe("read_only");
    // F-3: narrowing is monotonic — a caller `read_only` pin wins over a
    // honoured dev-only `off` plan (`read_only` is strictly safer than `off`).
    const devOffPlan = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
    });
    expect(devOffPlan.offHonoured).toBe(true);
    for (const callerEnv of [
      { KANBANOS_REALM: "read_only" },
      { KANBANOS_REALM: " READ_ONLY " },
      { kanbanos_realm: "read_only" },
    ]) {
      const mergedOff = applyRealmEnvOverlay(callerEnv, devOffPlan);
      expect(mergedOff[REALM_ENV_KEY]).toBe("read_only");
      expect(resolveRealmMode(mergedOff, active).mode).toBe("read_only");
      expect(resolveRealmMode(mergedOff, active, { honourExplicitReadOnly: true }).mode).toBe(
        "read_only",
      );
      expect(resolveRealmMode(mergedOff, active).offHonoured).toBe(false);
    }
    // Without the caller pin, the honoured dev-only `off` still applies.
    expect(applyRealmEnvOverlay({}, devOffPlan)[REALM_ENV_KEY]).toBe("off");
    expect(
      resolveRealmMode(applyRealmEnvOverlay({}, devOffPlan), active).mode,
    ).toBe("off");
    // A `read_only` case variant is honoured even when another variant comes first.
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_REALM: "on", kanbanos_realm: "read_only" },
        unsetPlan,
      )[REALM_ENV_KEY],
    ).toBe("read_only");

    // Routing threw before a plan existed: force read_only and pin
    // production fail-closed — the caller runtime was never proven at
    // startup, so even development/test must not survive.
    for (const callerRuntime of ["development", "test", " DEVELOPMENT "]) {
      const fallback = applyRealmEnvOverlay(
        { KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: callerRuntime },
        undefined,
      );
      expect(fallback[REALM_ENV_KEY]).toBe("read_only");
      expect(fallback[RUNTIME_ENV_KEY]).toBe("production");
      // F-3: the missing-plan pin holds downstream by default (it is not
      // equivalent to stripping to unset, which would resolve to `on`);
      // only an explicit honourExplicitReadOnly:false falls through.
      expect(resolveRealmMode(fallback, active).mode).toBe("read_only");
      expect(resolveRealmMode(fallback, active, { honourExplicitReadOnly: false }).mode).toBe("on");
      expect(resolveRealmMode(fallback, active, { honourExplicitReadOnly: true }).mode).toBe(
        "read_only",
      );
      expect(resolveRealmMode(fallback, failed, { honourExplicitReadOnly: true }).mode).toBe(
        "read_only",
      );
    }
    const fallbackVariant = applyRealmEnvOverlay(
      { kanbanos_runtime_env: "development" },
      undefined,
    );
    expect("kanbanos_runtime_env" in fallbackVariant).toBe(false);
    expect(fallbackVariant[RUNTIME_ENV_KEY]).toBe("production");
    const fallbackUnset = applyRealmEnvOverlay({}, undefined);
    expect(fallbackUnset[RUNTIME_ENV_KEY]).toBe("production");
  });

  it("F-2: recordRealmDisableAttempts (the unconditional recording decision the entrypoint calls outside the honoured-off branch) reaches the sink in both plugin and no-plugin sessions", () => {
    const devPlan = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
    });
    expect(devPlan.offHonoured).toBe(true);
    expect(devPlan.banner).toBe(REALM_OFF_BANNER);
    expect(devPlan.envOverlay[REALM_ENV_KEY]).toBe("off");

    const attempts = [
      { id: "other", source: "env:X" },
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
    ];
    const pluginRecorded: string[] = [];
    expect(
      recordRealmDisableAttempts(attempts, { record: (source) => pluginRecorded.push(source) }),
    ).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(pluginRecorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);

    const auditRecorded: string[] = [];
    expect(
      recordRealmDisableAttempts(attempts, { record: (source) => auditRecorded.push(source) }),
    ).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(auditRecorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
  });

  it("F-3: a throwing onRecorded does not abort recording or lose sink-recorded sources", () => {
    const sinkRecorded: string[] = [];
    const twoAttempts = [
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    expect(
      recordRealmDisableAttempts(twoAttempts, {
        record: (source) => sinkRecorded.push(source),
      }, {
        onRecorded: () => {
          throw new Error("callback failed");
        },
      }),
    ).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
    expect(sinkRecorded).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
  });

  it("refuses to build Realm ports for an off session", () => {
    expect(() => assertRealmPortsAllowed("off")).toThrow(RealmRefusal);
    expect(() => assertRealmPortsAllowed("on")).not.toThrow();
    expect(() => assertRealmPortsAllowed("read_only")).not.toThrow();
  });
});
