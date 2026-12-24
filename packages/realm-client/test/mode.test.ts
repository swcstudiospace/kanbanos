import { describe, expect, it } from "vitest";

import { RealmRefusal } from "../src/errors.js";
import {
  REALM_DISABLE_CONNECTORS_ENV_KEY,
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

  it("honours an explicit read_only request in every runtime, even with an active Realm, on honourExplicitReadOnly:true", () => {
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

  it("F-6: explicit read_only falls through by default; only honourExplicitReadOnly:true honours it", () => {
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, active).mode).toBe("on");
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, failed).mode).toBe("read_only");
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, undefined).mode).toBe("on");
    expect(
      resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, { honourExplicitReadOnly: true })
        .mode,
    ).toBe("read_only");
    expect(
      resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, { honourExplicitReadOnly: false })
        .mode,
    ).toBe("on");
    expect(resolveRealmMode({ KANBANOS_REALM: "read_only" }, active).notes.join(" ")).toMatch(
      /fall-through/,
    );
    expect(
      resolveRealmMode({ KANBANOS_REALM: "read_only" }, active, { honourExplicitReadOnly: false })
        .offHonoured,
    ).toBe(false);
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

  it("F-5: conflicting on+off case variants never honour off via resolveRealmMode (fail-closed read_only); a lone variant off still honours in development", () => {
    // Canonical-on + variant-off: shared safest claim is off, and the
    // on+off conflict fails closed to read_only (same as the overlay).
    expect(
      resolveRealmMode(
        { KANBANOS_REALM: "on", kanbanos_realm: "off", KANBANOS_RUNTIME_ENV: "development" },
        active,
      ).mode,
    ).toBe("read_only");
    for (const env of [
      { KANBANOS_REALM: "off", kanbanos_realm: "on", kanbanos_runtime_env: "development" },
    ]) {
      for (const provision of [active, failed]) {
        const resolution = resolveRealmMode(env, provision);
        expect(resolution.mode).toBe("read_only");
        expect(resolution.offHonoured).toBe(false);
        expect(resolution.banner).toBeUndefined();
      }
      expect(resolveRealmMode(env, active).notes.join(" ")).toMatch(/conflicting on\/off/);
    }
    // F-5: variant-only off honours in development, aligned with overlay.
    expect(
      resolveRealmMode({ kanbanos_realm: "off", kanbanos_runtime_env: "development" }, active).mode,
    ).toBe("off");
  });

  it("F-4 round-3: pure off+unknown variant in development pins read_only in mode, overlay, and apply", () => {
    const env = {
      KANBANOS_REALM: "off",
      kanbanos_realm: "bogus",
      KANBANOS_RUNTIME_ENV: "development",
    };
    for (const provision of [active, failed]) {
      expect(resolveRealmMode(env, provision).mode).toBe("read_only");
      expect(resolveRealmMode(env, provision).offHonoured).toBe(false);
    }
    const plan = resolveRealmEnvOverlay(env);
    expect(plan.offHonoured).toBe(false);
    expect(plan.envOverlay[REALM_ENV_KEY]).toBe("read_only");
    const devOffPlan = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
    });
    expect(applyRealmEnvOverlay({ ...env }, devOffPlan)[REALM_ENV_KEY]).toBe("read_only");
    // F-5 round-4: a `;`-leading token is kept verbatim as one token and
    // joins with "," so it is never merged into the previous token.
    const unsetPlan = resolveRealmEnvOverlay({});
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_DISABLE_CONNECTORS: "swarm", kanbanos_disable_connectors: ";core" },
        unsetPlan,
      )[REALM_DISABLE_CONNECTORS_ENV_KEY],
    ).toBe("swarm,;core");
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_DISABLE_CONNECTORS: "swarm", kanbanos_disable_connectors: " ;core" },
        unsetPlan,
      )[REALM_DISABLE_CONNECTORS_ENV_KEY],
    ).toBe("swarm,;core");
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

  it("F-3: resolveRealmEnvOverlay reads all case variants via the shared safest-mode claim, agreeing with applyRealmEnvOverlay", () => {
    const variantReadOnly = resolveRealmEnvOverlay({ kanbanos_realm: "read_only" });
    expect(variantReadOnly.envOverlay[REALM_ENV_KEY]).toBe("read_only");
    expect(variantReadOnly.offHonoured).toBe(false);
    expect(applyRealmEnvOverlay({}, variantReadOnly)[REALM_ENV_KEY]).toBe("read_only");

    // F-5: variant-aware runtime: variant-only development honours off.
    const variantDevOff = resolveRealmEnvOverlay({
      kanbanos_realm: "off",
      kanbanos_runtime_env: "development",
    });
    expect(variantDevOff.offHonoured).toBe(true);
    expect(variantDevOff.envOverlay[REALM_ENV_KEY]).toBe("off");
    expect(variantDevOff.runtimeEnv).toBe("development");
    const canonicalOffVariantRuntime = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      kanbanos_runtime_env: "development",
    });
    expect(canonicalOffVariantRuntime.offHonoured).toBe(true);
    expect(canonicalOffVariantRuntime.runtimeEnv).toBe("development");

    const variantProdOff = resolveRealmEnvOverlay({
      kanbanos_realm: "off",
      KANBANOS_RUNTIME_ENV: "production",
    });
    expect(variantProdOff.offHonoured).toBe(false);
    expect(variantProdOff.envOverlay[REALM_ENV_KEY]).toBeUndefined();
    expect(variantProdOff.notes.join(" ")).toMatch(/ignored/);

    // Safest-mode precedence over variants (read_only > off > on).
    expect(
      resolveRealmEnvOverlay({ KANBANOS_REALM: "on", kanbanos_realm: "read_only" }).envOverlay[
        REALM_ENV_KEY
      ],
    ).toBe("read_only");
    // F-4: conflicting on+off variants fail closed to read_only in the
    // overlay too (same alsoOn guard as resolveRealmMode) — never honoured off.
    const variantOffOn = resolveRealmEnvOverlay({
      KANBANOS_REALM: "on",
      kanbanos_realm: "off",
      KANBANOS_RUNTIME_ENV: "development",
    });
    expect(variantOffOn.offHonoured).toBe(false);
    expect(variantOffOn.envOverlay[REALM_ENV_KEY]).toBe("read_only");
    expect(variantOffOn.notes.join(" ")).toMatch(/conflicting on\/off/);
    expect(applyRealmEnvOverlay({}, variantOffOn)[REALM_ENV_KEY]).toBe("read_only");
    // F-7: with a shared startup plugin, a caller read_only/off narrowing
    // must not diverge from the startup plugin's routed `on` mode.
    const onPlanF7 = resolveRealmEnvOverlay({ KANBANOS_REALM: "on" });
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, onPlanF7, {
        hasStartupRealmPlugin: true,
      })[REALM_ENV_KEY],
    ).toBe("on");
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "off" }, onPlanF7, {
        hasStartupRealmPlugin: true,
      })[REALM_ENV_KEY],
    ).toBe("on");

    // Runtime variants: a non-development claim wins (safest), so a
    // production variant beside a development one keeps `off` unhonoured.
    const mixedRuntime = resolveRealmEnvOverlay({
      kanbanos_realm: "off",
      KANBANOS_RUNTIME_ENV: "development",
      kanbanos_runtime_env: "production",
    });
    expect(mixedRuntime.runtimeEnv).toBe("production");
    expect(mixedRuntime.offHonoured).toBe(false);
    expect(mixedRuntime.envOverlay[REALM_ENV_KEY]).toBeUndefined();

    // Unknown variant values are still unset, and still reported.
    const unknownVariant = resolveRealmEnvOverlay({ kanbanos_realm: "bogus" });
    expect(unknownVariant.envOverlay[REALM_ENV_KEY]).toBeUndefined();
    expect(unknownVariant.notes.join(" ")).toMatch(/KANBANOS_REALM=bogus ignored/);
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

  it("F-5: no caller value is preserved (read_only/on/off stripped), routed values forwarded; a missing plan pins production fail-closed", () => {
    const unsetPlan = resolveRealmEnvOverlay({});
    expect(unsetPlan.envOverlay[REALM_ENV_KEY]).toBeUndefined();
    for (const callerValue of ["read_only", " READ_ONLY "]) {
      // F-5: a deliberate per-session read_only narrowing survives the overlay.
      const merged = applyRealmEnvOverlay({ KANBANOS_REALM: callerValue }, unsetPlan, {
        hasStartupRealmPlugin: false,
      });
      expect(merged[REALM_ENV_KEY]).toBe("read_only");
      expect(resolveRealmMode(merged, active, { honourExplicitReadOnly: true }).mode).toBe(
        "read_only",
      );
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
    // A startup-honoured read_only still pins every per-session env; a
    // caller read_only narrowing DOES survive a routed-on session (F-5).
    const readOnlyPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "read_only" });
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "on" }, readOnlyPlan)[REALM_ENV_KEY]).toBe(
      "read_only",
    );
    const onPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "on" });
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, onPlan, {
        hasStartupRealmPlugin: false,
      })[REALM_ENV_KEY],
    ).toBe("read_only");
    // F-4: omitted options still let a caller read_only narrowing win
    // (only explicit hasStartupRealmPlugin:true suppresses it).
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, onPlan)[REALM_ENV_KEY]).toBe(
      "read_only",
    );
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, unsetPlan)[REALM_ENV_KEY]).toBe(
      "read_only",
    );
    // F-5: a caller `read_only` narrowing also wins over a honoured
    // dev-only `off` plan, so the plain app env reflects the narrowing
    // instead of being overwritten back to `off`.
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
      const mergedOff = applyRealmEnvOverlay(callerEnv, devOffPlan, {
        hasStartupRealmPlugin: false,
      });
      expect(mergedOff[REALM_ENV_KEY]).toBe("read_only");
      expect(resolveRealmMode(mergedOff, active, { honourExplicitReadOnly: true }).mode).toBe(
        "read_only",
      );
      expect(
        resolveRealmMode(mergedOff, active, { honourExplicitReadOnly: true }).offHonoured,
      ).toBe(false);
    }
    expect(applyRealmEnvOverlay({}, devOffPlan)[REALM_ENV_KEY]).toBe("off");
    expect(resolveRealmMode(applyRealmEnvOverlay({}, devOffPlan), active).mode).toBe("off");
    // Caller case variants are never preserved either. Precedence is the
    // shared safest-mode rule over ALL variants (read_only > off > on,
    // as in perSessionRealmClaim): any read_only variant narrows, even
    // beside an `on` canonical/variant; empty variants are ignored and
    // neither narrow nor block narrowing.
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "on", kanbanos_realm: "read_only" }, unsetPlan, {
        hasStartupRealmPlugin: false,
      })[REALM_ENV_KEY],
    ).toBe("read_only");
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "read_only", kanbanos_realm: "on" }, unsetPlan, {
        hasStartupRealmPlugin: false,
      })[REALM_ENV_KEY],
    ).toBe("read_only");
    expect(
      applyRealmEnvOverlay({ kanbanos_realm: "on", Kanbanos_Realm: "read_only" }, unsetPlan, {
        hasStartupRealmPlugin: false,
      })[REALM_ENV_KEY],
    ).toBe("read_only");
    expect(
      applyRealmEnvOverlay({ kanbanos_realm: "read_only", Kanbanos_Realm: "" }, unsetPlan, {
        hasStartupRealmPlugin: false,
      })[REALM_ENV_KEY],
    ).toBe("read_only");
    expect(
      REALM_ENV_KEY in
        applyRealmEnvOverlay({ kanbanos_realm: "on", Kanbanos_Realm: "" }, unsetPlan),
    ).toBe(false);

    // F-4/F-5 round-2: off+on mixed variants claim off (read_only > off >
    // on). The overlay synthesises read_only for a routed-on plan only
    // with an explicit no-startup-plugin caller; omitted/true keeps the
    // routed `on` the shared startup plugin was built with.
    const mixedOffOn = { KANBANOS_REALM: "on", kanbanos_realm: "off" };
    expect(
      applyRealmEnvOverlay(mixedOffOn, onPlan, { hasStartupRealmPlugin: false })[REALM_ENV_KEY],
    ).toBe("read_only");
    expect(applyRealmEnvOverlay(mixedOffOn, onPlan)[REALM_ENV_KEY]).toBe("on");
    expect(
      applyRealmEnvOverlay(mixedOffOn, onPlan, { hasStartupRealmPlugin: true })[REALM_ENV_KEY],
    ).toBe("on");
    expect(applyRealmEnvOverlay(mixedOffOn, undefined)[REALM_ENV_KEY]).toBe("read_only");
    expect(applyRealmEnvOverlay(mixedOffOn, devOffPlan)[REALM_ENV_KEY]).toBe("off");
    expect(REALM_ENV_KEY in applyRealmEnvOverlay(mixedOffOn, unsetPlan)).toBe(false);

    // Routing threw before a plan existed: force read_only and pin
    // production fail-closed — the caller runtime was never proven at
    // startup, so even development/test must not survive.
    for (const callerRuntime of ["development", "test", " DEVELOPMENT "]) {
      const fallback = applyRealmEnvOverlay(
        { KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: callerRuntime },
        undefined,
      );
      expect(fallback[REALM_ENV_KEY]).toBe("read_only");
      // F-5: missing plan pins production (never leaves unset).
      expect(fallback[RUNTIME_ENV_KEY]).toBe("production");
      // The missing-plan pin needs the explicit opt-in downstream; by
      // default a direct caller falls through to provision-derived `on`.
      expect(resolveRealmMode(fallback, active).mode).toBe("on");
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
    // Caller read_only ahead of a missing plan also pins production.
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_REALM: "read_only", KANBANOS_RUNTIME_ENV: "development" },
        undefined,
      )[RUNTIME_ENV_KEY],
    ).toBe("production");
  });

  it("F-4: applyRealmEnvOverlay strips realm-disable keys case-insensitively on every plan path and dedups bulk tokens preserving separators", () => {
    const unsetPlan = resolveRealmEnvOverlay({});
    const disableEnv = {
      KANBANOS_DISABLE_REALM: "1",
      kanbanos_disable_realm: "1",
      KANBANOS_CONNECTOR_REALM_DISABLED: "1",
      Kanbanos_Connector_Realm_Disabled: "1",
      // `realm` tokens (any case) dropped; `SWARM` deduped case-insensitively
      // against the first `swarm` spelling.
      KANBANOS_DISABLE_CONNECTORS: "Realm,swarm,SWARM realm ultrathink",
      UNRELATED: "kept",
    };
    for (const plan of [unsetPlan, undefined] as const) {
      const merged = applyRealmEnvOverlay({ ...disableEnv }, plan);
      for (const key of Object.keys(merged)) {
        expect(key.toLowerCase()).not.toBe("kanbanos_disable_realm");
        expect(key.toLowerCase()).not.toBe("kanbanos_connector_realm_disabled");
      }
      expect(merged[REALM_DISABLE_CONNECTORS_ENV_KEY]).toBe("swarm,SWARM ultrathink");
      expect(merged.UNRELATED).toBe("kept");
    }
    // Untouched input: the overlay sanitises a copy, callers audit the raw env.
    expect(disableEnv.KANBANOS_DISABLE_REALM).toBe("1");
    // Separator preservation: the kept tokens retain their original separator.
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "realm swarm  ultrathink" }, unsetPlan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("swarm  ultrathink");
    // Case-variant bulk key is canonicalised; a realm-only list stays present, empty.
    const variantBulk = applyRealmEnvOverlay(
      { kanbanos_disable_connectors: "REALM realm" },
      unsetPlan,
    );
    expect("kanbanos_disable_connectors" in variantBulk).toBe(false);
    expect(REALM_DISABLE_CONNECTORS_ENV_KEY in variantBulk).toBe(false);
    // Overlapping tokens across case-variant bulk keys are preserved
    // verbatim (canonical first, deterministic order regardless of
    // insertion order): a variant `SWARM` after canonical `swarm` is a
    // toggle the parent applied and must not drop in the child.
    const crossKey = applyRealmEnvOverlay(
      { kanbanos_disable_connectors: "SWARM,core", KANBANOS_DISABLE_CONNECTORS: "swarm" },
      unsetPlan,
    );
    expect(crossKey[REALM_DISABLE_CONNECTORS_ENV_KEY]).toBe("swarm,SWARM,core");
    // F-5 round-4: `swarm;realm` is kept verbatim as the single token the
    // parent recorded; the cross-key join uses "," and never reuses `;`.
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_DISABLE_CONNECTORS: "swarm;realm", kanbanos_disable_connectors: "core" },
        unsetPlan,
      )[REALM_DISABLE_CONNECTORS_ENV_KEY],
    ).toBe("swarm;realm,core");
    // F-4: strip-before-lowercase (collector order) — U+0130 lowercases to
    // `i` + combining dot, so lower-casing first would keep these tokens.
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "İrealm,swarm" }, unsetPlan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("swarm");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "realmİ,core" }, unsetPlan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("core");
    // The caller read_only-narrowing path strips too.
    const narrowed = applyRealmEnvOverlay(
      {
        KANBANOS_REALM: "read_only",
        kanbanos_disable_realm: "1",
        KANBANOS_DISABLE_CONNECTORS: "realm,core",
      },
      unsetPlan,
      { hasStartupRealmPlugin: false },
    );
    expect(narrowed[REALM_ENV_KEY]).toBe("read_only");
    expect("kanbanos_disable_realm" in narrowed).toBe(false);
    expect(narrowed[REALM_DISABLE_CONNECTORS_ENV_KEY]).toBe("core");
  });

  it("F-4: present-but-undefined canonical bulk key does not delete the kept case-variant token", () => {
    const unsetPlan = resolveRealmEnvOverlay({});
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_DISABLE_CONNECTORS: undefined, kanbanos_disable_connectors: "swarm" },
        unsetPlan,
      )[REALM_DISABLE_CONNECTORS_ENV_KEY],
    ).toBe("swarm");
    expect(
      applyRealmEnvOverlay(
        { kanbanos_disable_connectors: "swarm", KANBANOS_DISABLE_CONNECTORS: undefined },
        unsetPlan,
      )[REALM_DISABLE_CONNECTORS_ENV_KEY],
    ).toBe("swarm");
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
      recordRealmDisableAttempts(
        twoAttempts,
        {
          record: (source) => sinkRecorded.push(source),
        },
        {
          onRecorded: () => {
            throw new Error("callback failed");
          },
        },
      ),
    ).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
    expect(sinkRecorded).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
  });

  it("F-11: punctuation-carrying bulk tokens that could normalise to realm are dropped fail-closed", () => {
    const plan = resolveRealmEnvOverlay({});
    for (const bulk of [
      '"realm",swarm',
      "'realm' swarm",
      "realm;,swarm",
      "(realm),swarm",
      "realm_,swarm",
    ]) {
      const merged = applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: bulk }, plan);
      expect((merged[REALM_DISABLE_CONNECTORS_ENV_KEY] ?? "").toLowerCase()).not.toContain("realm");
    }
    // F-5 round-4: a bulk token containing `;` is judged whole; non-Realm
    // tokens are preserved verbatim as the single token recorded parent-side.
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "realm;other,swarm" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("realm;other,swarm");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "swarm;realm" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("swarm;realm");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "swarm;realm;core" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("swarm;realm;core");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: '"realm",core' }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("core");
    // Tokens merely containing `realm` do not normalise to the realm id
    // downstream and must not be silently lost; tokens whose
    // alphanumeric-only normalisation is `realm` drop fail-closed.
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "realm2,myrealmtool,swarm" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("realm2,myrealmtool,swarm");
    // F-5: alphanumeric-only normalisations are NOT realm downstream
    // (`collectConnectorDisableAttempts` edge-strips only), so the
    // stripper keeps them rather than losing a non-Realm token unaudited.
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "re-alm,swarm" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("re-alm,swarm");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: 'r"ealm,swarm' }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe('r"ealm,swarm');
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: '"re"alm,swarm' }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe('"re"alm,swarm');
    // F-3 (verbatim): kept tokens preserve punctuation/duplicates exactly;
    // only Realm-like tokens drop, and a realm-only list deletes the key.
    // F-5 round-4: tokens containing `;` are preserved verbatim whole;
    // only a whole Realm-like token (`realm;`) drops.
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "(swarm);(realm),core" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("(swarm);(realm),core");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "swarm;realm,core" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("swarm;realm,core");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "(swarm);(realm)" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("(swarm);(realm)");
    expect(
      REALM_DISABLE_CONNECTORS_ENV_KEY in
        applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "realm;" }, plan),
    ).toBe(false);
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: ";swarm;" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe(";swarm;");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "swarm;" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("swarm;");
    for (const bulk of ["_realm_,swarm", "-realm-,swarm", ":realm:,swarm"]) {
      expect(
        applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: bulk }, plan)[
          REALM_DISABLE_CONNECTORS_ENV_KEY
        ],
      ).toBe("swarm");
    }
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "_swarm_,core" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("_swarm_,core");
    // F-6: honoured-off + caller read_only keeps `off` only when a startup
    // plugin exists; without one the narrowing stands (per-session plugin).
    const devOffPlan2 = resolveRealmEnvOverlay({
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
    });
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, devOffPlan2, {
        hasStartupRealmPlugin: true,
      })[REALM_ENV_KEY],
    ).toBe("off");
    expect(
      applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, devOffPlan2, {
        hasStartupRealmPlugin: false,
      })[REALM_ENV_KEY],
    ).toBe("read_only");
    // F-4: omitted options let the caller read_only narrowing win over
    // the routed honoured-off value (only explicit true suppresses it).
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, devOffPlan2)[REALM_ENV_KEY]).toBe(
      "read_only",
    );
  });

  it("uppercase bulk tokens are preserved (not stripped to empty/truncated) while uppercase REALM still drops", () => {
    const plan = resolveRealmEnvOverlay({});
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "SWARM,ULTRATHINK,myTOOL" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("SWARM,ULTRATHINK,myTOOL");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "REALM,SWARM" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("SWARM");
    expect(
      applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: "_SWARM_,swarm" }, plan)[
        REALM_DISABLE_CONNECTORS_ENV_KEY
      ],
    ).toBe("_SWARM_,swarm");
  });

  it("F-4: applyRealmEnvOverlay deletes prototype-mutator env keys fail-closed", () => {
    const plan = resolveRealmEnvOverlay({});
    const hostile = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","__defineGetter__":"z","__defineSetter__":"z","__Proto__":{"polluted":true},"Constructor":"x","PROTOTYPE":"y","__DefineGetter__":"z","KEEP":"1"}',
    );
    const merged = applyRealmEnvOverlay(hostile, plan);
    for (const key of [
      "__proto__",
      "__defineGetter__",
      "__defineSetter__",
      "__Proto__",
      "__DefineGetter__",
    ]) {
      // hasOwn 而非 in：__proto__ 经原型链恒为 true，须断言自有 hostile 键已被剥离。
      expect(Object.hasOwn(merged, key)).toBe(false);
    }
    // F-5: constructor/prototype (any case) are stripped fail-closed too.
    for (const key of ["constructor", "prototype", "Constructor", "PROTOTYPE"]) {
      expect(Object.hasOwn(merged, key)).toBe(false);
    }
    expect(merged.KEEP).toBe("1");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
  });

  it("F-4/F-8/F-9: every Realm attempt records (no source dedup) + case-insensitive id in recordRealmDisableAttempts; resolveRealmMode reads case variants", () => {
    const recorded: string[] = [];
    expect(
      recordRealmDisableAttempts(
        [
          { id: "REALM", source: "flag:--disable-connector" },
          { id: "Realm", source: "flag:--disable-connector" },
          { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
          { id: "realm", source: "env:kanbanos_disable_realm", auditOnly: true },
        ],
        { record: (source) => recorded.push(source) },
      ),
    ).toEqual([
      "flag:--disable-connector",
      "flag:--disable-connector",
      "env:KANBANOS_DISABLE_REALM",
      // F-4: audit-only (case-variant key) attempts audit too; auditOnly
      // bars toggle application only, never recording.
      "env:kanbanos_disable_realm",
    ]);
    expect(recorded).toEqual([
      "flag:--disable-connector",
      "flag:--disable-connector",
      "env:KANBANOS_DISABLE_REALM",
      "env:kanbanos_disable_realm",
    ]);
    // F-5: variant-only off honours in development.
    expect(
      resolveRealmMode({ kanbanos_realm: "off", kanbanos_runtime_env: "development" }, failed).mode,
    ).toBe("off");
    expect(
      resolveRealmMode({ kanbanos_realm: "read_only" }, active, { honourExplicitReadOnly: true })
        .mode,
    ).toBe("read_only");
    // F-5/F-6: canonical-on + variant-off uses the shared safest claim
    // (off) and fails closed to read_only, matching the overlay.
    expect(
      resolveRealmMode(
        { KANBANOS_REALM: "on", kanbanos_realm: "off", KANBANOS_RUNTIME_ENV: "development" },
        active,
      ).mode,
    ).toBe("read_only");
    // Safest-mode claim is read_only; by default it falls through to
    // provision-derived `on`, and only the explicit opt-in honours it.
    expect(
      resolveRealmMode({ KANBANOS_REALM: "on", kanbanos_realm: "read_only" }, active).mode,
    ).toBe("on");
    // F-6: with the shared claim, variant read_only honours over
    // canonical on under the explicit opt-in (matching the overlay).
    expect(
      resolveRealmMode({ KANBANOS_REALM: "on", kanbanos_realm: "read_only" }, active, {
        honourExplicitReadOnly: true,
      }).mode,
    ).toBe("read_only");
    expect(resolveRealmMode({ kanbanos_realm: "bogus" }, active).notes.join(" ")).toMatch(
      /KANBANOS_REALM=bogus ignored/,
    );
  });

  it("F-6: an unknown non-empty runtime variant fails closed to production and blocks dev-only off", () => {
    const env = {
      KANBANOS_REALM: "off",
      KANBANOS_RUNTIME_ENV: "development",
      kanbanos_runtime_env: "staging",
    };
    expect(resolveRealmMode(env, active).mode).toBe("on");
    expect(resolveRealmMode(env, active).offHonoured).toBe(false);
    expect(resolveRealmEnvOverlay(env).offHonoured).toBe(false);
    expect(resolveRealmEnvOverlay(env).runtimeEnv).toBe("production");
    // Empty/undefined variants remain ignored.
    expect(resolveRealmMode({ ...env, kanbanos_runtime_env: "" }, failed).mode).toBe("off");
    expect(resolveRealmMode({ ...env, kanbanos_runtime_env: undefined }, failed).mode).toBe("off");
  });

  it("F-7: an undefined-only bulk key is deleted to unset, uniformly with realm-only/punctuation-only lists", () => {
    const plan = resolveRealmEnvOverlay({});
    const variant = applyRealmEnvOverlay({ kanbanos_disable_connectors: undefined }, plan);
    expect(REALM_DISABLE_CONNECTORS_ENV_KEY in variant).toBe(false);
    expect("kanbanos_disable_connectors" in variant).toBe(false);
    const canonical = applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: undefined }, plan);
    expect(REALM_DISABLE_CONNECTORS_ENV_KEY in canonical).toBe(false);
    for (const bulk of ["", "  ", "realm", "_REALM_", ",,", " , , ", ", realm,,"]) {
      expect(
        REALM_DISABLE_CONNECTORS_ENV_KEY in
          applyRealmEnvOverlay({ KANBANOS_DISABLE_CONNECTORS: bulk }, plan),
      ).toBe(false);
    }
    // F-4: separator-only keys (canonical or variant) are deleted per-key,
    // never resurrected as present-but-empty, and do not drop a kept sibling.
    expect(
      REALM_DISABLE_CONNECTORS_ENV_KEY in
        applyRealmEnvOverlay({ kanbanos_disable_connectors: ",," }, plan),
    ).toBe(false);
    expect(
      applyRealmEnvOverlay(
        { KANBANOS_DISABLE_CONNECTORS: ",,", kanbanos_disable_connectors: "swarm" },
        plan,
      )[REALM_DISABLE_CONNECTORS_ENV_KEY],
    ).toBe("swarm");
    // Realm-only with an undefined sibling: same deleted outcome.
    expect(
      REALM_DISABLE_CONNECTORS_ENV_KEY in
        applyRealmEnvOverlay(
          { KANBANOS_DISABLE_CONNECTORS: "realm", kanbanos_disable_connectors: undefined },
          plan,
        ),
    ).toBe(false);
    // A defined sibling still canonicalises and drops the undefined variant.
    const mixed = applyRealmEnvOverlay(
      { KANBANOS_DISABLE_CONNECTORS: "swarm", kanbanos_disable_connectors: undefined },
      plan,
    );
    expect(mixed[REALM_DISABLE_CONNECTORS_ENV_KEY]).toBe("swarm");
    expect("kanbanos_disable_connectors" in mixed).toBe(false);
  });

  it("refuses to build Realm ports for an off session", () => {
    expect(() => assertRealmPortsAllowed("off")).toThrow(RealmRefusal);
    expect(() => assertRealmPortsAllowed("on")).not.toThrow();
    expect(() => assertRealmPortsAllowed("read_only")).not.toThrow();
  });
});
