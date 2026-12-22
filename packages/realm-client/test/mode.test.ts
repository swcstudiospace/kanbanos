import { describe, expect, it } from "vitest";

import { RealmRefusal } from "../src/errors.js";
import {
  REALM_ENV_KEY,
  REALM_OFF_BANNER,
  assertRealmPortsAllowed,
  normalizeRuntimeEnv,
  parseRealmModeEnv,
  realmModeEnvValue,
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

  it("honours an explicit read_only request in every runtime, even with an active Realm", () => {
    for (const runtime of ["production", "development", "test"]) {
      const resolution = resolveRealmMode(
        { KANBANOS_REALM: "read_only", KANBANOS_RUNTIME_ENV: runtime },
        active,
      );
      expect(resolution.mode).toBe("read_only");
      expect(resolution.offHonoured).toBe(false);
    }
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
    expect(resolveRealmEnvOverlay({ KANBANOS_REALM: "on" }).envOverlay[REALM_ENV_KEY]).toBe("on");
    expect(resolveRealmEnvOverlay({}).envOverlay[REALM_ENV_KEY]).toBeUndefined();
    expect(
      resolveRealmEnvOverlay({ KANBANOS_REALM: "bogus" }).envOverlay[REALM_ENV_KEY],
    ).toBeUndefined();
  });

  it("refuses to build Realm ports for an off session", () => {
    expect(() => assertRealmPortsAllowed("off")).toThrow(RealmRefusal);
    expect(() => assertRealmPortsAllowed("on")).not.toThrow();
    expect(() => assertRealmPortsAllowed("read_only")).not.toThrow();
  });
});
