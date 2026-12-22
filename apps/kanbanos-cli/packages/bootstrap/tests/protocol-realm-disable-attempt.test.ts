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

  it("strips any pre-seeded host when disabled, so spreading the overlay deletes the key", () => {
    const merged = {
      [ULTRATHINK_HOST_ENV_KEY]: "victim-host",
      ...resolveUltrathinkHostEnv({ [ULTRATHINK_HOST_ENV_KEY]: "victim-host" }, false),
    };
    expect(merged[ULTRATHINK_HOST_ENV_KEY]).toBeUndefined();
  });
});
