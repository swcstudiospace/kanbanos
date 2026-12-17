import { describe, expect, it } from "vitest";

import { RealmRefusal } from "../src/errors.js";
import {
  REALM_OFF_BANNER,
  assertRealmPortsAllowed,
  normalizeRuntimeEnv,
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

  it("refuses to build Realm ports for an off session", () => {
    expect(() => assertRealmPortsAllowed("off")).toThrow(RealmRefusal);
    expect(() => assertRealmPortsAllowed("on")).not.toThrow();
    expect(() => assertRealmPortsAllowed("read_only")).not.toThrow();
  });
});
