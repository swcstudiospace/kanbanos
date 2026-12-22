import { describe, expect, it } from "vitest";

import {
  ULTRATHINK_HOST_ENV_KEY,
  ULTRATHINK_HOST_ID,
  resolveUltrathinkHostEnv,
} from "../src/connectors-boot/index.js";
import {
  recordProtocolRealmDisableAttempts,
  recordProtocolRealmDisableAttemptsOnFailure,
} from "../src/kanbanos-protocol-entrypoint.js";

describe("recordProtocolRealmDisableAttempts (entrypoint sink selection)", () => {
  const attempts = [
    { id: "other", source: "env:X" },
    { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
  ];

  it("records through the plugin seam when a Realm plugin is registered", () => {
    const pluginRecorded: string[] = [];
    const warned: string[] = [];
    const recorded = recordProtocolRealmDisableAttempts({
      attempts,
      realmPlugin: { recordDisableAttempt: (source) => pluginRecorded.push(source) },
      offHonoured: false,
      warn: (source) => warned.push(source),
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(pluginRecorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(warned).toEqual([]);
  });

  it("records through the warn audit log in a honoured-off session with no plugin", () => {
    const warned: [string, boolean][] = [];
    const recorded = recordProtocolRealmDisableAttempts({
      attempts,
      realmPlugin: undefined,
      offHonoured: true,
      warn: (source, offHonoured) => warned.push([source, offHonoured]),
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(warned).toEqual([["env:KANBANOS_DISABLE_REALM", true]]);
  });
});

describe("recordProtocolRealmDisableAttemptsOnFailure (F-3 catch path)", () => {
  const attempts = [
    { id: "other", source: "env:X" },
    { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
  ];

  it("records through the warn audit log when plugin creation failed before recording", () => {
    const warned: [string, boolean][] = [];
    const failures: unknown[] = [];
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => attempts,
      offHonoured: false,
      warn: (source, offHonoured) => warned.push([source, offHonoured]),
      onFailure: (error) => failures.push(error),
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(warned).toEqual([["env:KANBANOS_DISABLE_REALM", false]]);
    expect(failures).toEqual([]);
  });

  it("swallows and reports a collection/recording failure instead of escaping the catch block", () => {
    const failures: unknown[] = [];
    const boom = new Error("collect failed");
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => {
          throw boom;
        },
        offHonoured: true,
        warn: () => undefined,
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual([]);
    expect(failures).toEqual([boom]);
  });

  it("records remaining attempts through the plugin seam and skips already-recorded sources", () => {
    const pluginRecorded: string[] = [];
    const warned: string[] = [];
    const failures: unknown[] = [];
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => attempts,
      realmPlugin: { recordDisableAttempt: (source) => pluginRecorded.push(source) },
      alreadyRecorded: ["env:KANBANOS_DISABLE_REALM"],
      offHonoured: false,
      warn: (source) => warned.push(source),
      onFailure: (error) => failures.push(error),
    });
    expect(recorded).toEqual([]);
    expect(pluginRecorded).toEqual([]);
    expect(warned).toEqual([]);
    expect(failures).toEqual([]);
  });
});

describe("resolveUltrathinkHostEnv (F-3)", () => {
  it("always advertises kanbanos when enabled, overwriting any pre-seeded host", () => {
    expect(
      resolveUltrathinkHostEnv({ [ULTRATHINK_HOST_ENV_KEY]: "claude-code" }, true),
    ).toEqual({ [ULTRATHINK_HOST_ENV_KEY]: ULTRATHINK_HOST_ID });
    expect(resolveUltrathinkHostEnv({}, true)).toEqual({
      [ULTRATHINK_HOST_ENV_KEY]: ULTRATHINK_HOST_ID,
    });
  });

  it("strips any pre-seeded host when disabled by deleting the key from the returned env", () => {
    const input = { [ULTRATHINK_HOST_ENV_KEY]: "victim-host", OTHER: "kept" };
    const result = resolveUltrathinkHostEnv(input, false);
    expect(ULTRATHINK_HOST_ENV_KEY in result).toBe(false);
    expect(result.OTHER).toBe("kept");
    expect(input[ULTRATHINK_HOST_ENV_KEY]).toBe("victim-host");
  });

  it("removes case-variant host keys so they cannot resurrect on Windows", () => {
    const result = resolveUltrathinkHostEnv({ ultrathink_host: "victim-host", OTHER: "kept" }, false);
    expect("ultrathink_host" in result).toBe(false);
    expect(result.OTHER).toBe("kept");
  });
});
