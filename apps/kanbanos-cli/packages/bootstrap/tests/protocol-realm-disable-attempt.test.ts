import { describe, expect, it } from "vitest";

import {
  ULTRATHINK_HOST_ENV_KEY,
  ULTRATHINK_HOST_ID,
  resolveUltrathinkHostEnv,
} from "../src/connectors-boot/index.js";
import {
  bindPerSessionRealmPluginToAppClose,
  buildPerSessionRealmEnv,
  disposePerSessionRealmPlugin,
  needsPerSessionRealmPlugin,
  narrowSessionEnvToRealmEnv,
  recordProtocolRealmDisableAttempts,
  recordProtocolRealmDisableAttemptsOnFailure,
  withPerSessionRealmPlugin,
} from "../src/kanbanos-protocol-entrypoint.js";
import { resolveRealmEnvOverlay } from "@kanbanos/realm-client";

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

  it("swallows a throwing onFailure instead of escaping the catch block", () => {
    const throwingWarn = () => {
      throw new Error("logger failed");
    };
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => {
          throw new Error("collect failed");
        },
        offHonoured: false,
        warn: throwingWarn,
        onFailure: throwingWarn,
      }),
    ).toEqual([]);
    // Mid-loop sink throw: partial progress is returned even when onFailure throws.
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => [
          { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
          { id: "realm", source: "flag:--disable-connector" },
        ],
        offHonoured: false,
        warn: (source) => {
          if (source === "flag:--disable-connector") throw new Error("sink failed");
        },
        onFailure: throwingWarn,
      }),
    ).toEqual(["env:KANBANOS_DISABLE_REALM"]);
  });

  it("records remaining attempts through the warn sink and skips already-recorded sources", () => {
    const warned: string[] = [];
    const failures: unknown[] = [];
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => attempts,
      alreadyRecorded: ["env:KANBANOS_DISABLE_REALM"],
      offHonoured: false,
      warn: (source) => warned.push(source),
      onFailure: (error) => failures.push(error),
    });
    expect(recorded).toEqual([]);
    expect(warned).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("F-7: duplicate Realm attempts sharing one source are not re-recorded after that source already landed", () => {
    const duplicates = [
      { id: "realm", source: "flag:--disable-connector" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const warned: string[] = [];
    const failures: unknown[] = [];
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => duplicates,
        alreadyRecorded: ["flag:--disable-connector"],
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual([]);
    expect(warned).toEqual([]);
    expect(failures).toEqual([]);
    // With nothing recorded yet, the duplicated source is recorded once.
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => duplicates,
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual(["flag:--disable-connector"]);
    expect(warned).toEqual(["flag:--disable-connector"]);
    expect(failures).toEqual([]);
  });

  it("F-4: a non-Realm attempt sharing a source does not consume an already-recorded Realm attempt", () => {
    const shared = [
      { id: "other", source: "flag:--disable-connector" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const warned: string[] = [];
    const failures: unknown[] = [];
    // The Realm attempt already landed before the throw; the earlier
    // non-Realm attempt with the same source must not splice that entry
    // and leave the Realm attempt to be recorded again.
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => shared,
        alreadyRecorded: ["flag:--disable-connector"],
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual([]);
    expect(warned).toEqual([]);
    expect(failures).toEqual([]);
    // With nothing recorded yet, the shared-source Realm attempt is still
    // recorded exactly once (the non-Realm attempt is filtered downstream).
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => shared,
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual(["flag:--disable-connector"]);
    expect(warned).toEqual(["flag:--disable-connector"]);
    expect(failures).toEqual([]);
  });

  it("F-4: partial progress plumbed via onRecorded survives a mid-loop sink throw, so the catch-path retry does not duplicate earlier attempts", () => {
    const twoRealmAttempts = [
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const sinkRecorded: string[] = [];
    let failSecondOnce = true;
    const flakyPlugin = {
      recordDisableAttempt: (source: string) => {
        if (source === "flag:--disable-connector" && failSecondOnce) {
          failSecondOnce = false;
          throw new Error("sink failed mid-loop");
        }
        sinkRecorded.push(source);
      },
    };
    // Mirror the real entrypoint call site: collect partials via onRecorded
    // into the same array the catch block later passes as alreadyRecorded.
    const recordedRealmDisableAttempts: string[] = [];
    let retryRecorded: string[] = [];
    const failures: unknown[] = [];
    try {
      recordProtocolRealmDisableAttempts({
        attempts: twoRealmAttempts,
        realmPlugin: flakyPlugin,
        offHonoured: false,
        warn: () => undefined,
        onRecorded: (source) => recordedRealmDisableAttempts.push(source),
      });
    } catch {
      // Production clears the plugin here (its seam just threw), so the
      // retry lands through the warn sink, not the plugin seam.
      retryRecorded = recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => twoRealmAttempts,
        alreadyRecorded: recordedRealmDisableAttempts,
        offHonoured: false,
        warn: (source) => sinkRecorded.push(source),
        onFailure: (error) => failures.push(error),
      });
    }
    expect(recordedRealmDisableAttempts).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(retryRecorded).toEqual(["flag:--disable-connector"]);
    expect(sinkRecorded).toEqual([
      "env:KANBANOS_DISABLE_REALM",
      "flag:--disable-connector",
    ]);
    expect(failures).toEqual([]);
  });

  it("F-3: a throwing caller onRecorded neither loses the sink-recorded source nor drops remaining attempts", () => {
    const twoRealmAttempts = [
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const sinkRecorded: string[] = [];
    const failures: unknown[] = [];
    const boom = new Error("callback failed");
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => twoRealmAttempts,
      offHonoured: false,
      warn: (source) => sinkRecorded.push(source),
      onFailure: (error) => failures.push(error),
      onRecorded: (source) => {
        if (source === "env:KANBANOS_DISABLE_REALM") throw boom;
      },
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
    expect(sinkRecorded).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
    expect(failures).toEqual([boom]);
  });

  it("F-3: partial progress after a throwing onRecorded contains only sink-recorded sources when the sink then throws", () => {
    const twoRealmAttempts = [
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const sinkRecorded: string[] = [];
    const failures: unknown[] = [];
    const callbackBoom = new Error("callback failed");
    const sinkBoom = new Error("sink failed mid-loop");
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => twoRealmAttempts,
      offHonoured: false,
      warn: (source) => {
        if (source === "flag:--disable-connector") throw sinkBoom;
        sinkRecorded.push(source);
      },
      onFailure: (error) => failures.push(error),
      onRecorded: (source) => {
        if (source === "env:KANBANOS_DISABLE_REALM") throw callbackBoom;
      },
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(sinkRecorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    // F-4: the deferred callback error is reported (first) even when the
    // sink then throws; neither failure is lost.
    expect(failures).toEqual([callbackBoom, sinkBoom]);
  });

  it("F-4: OnFailure returns the partial sources recorded before its own sink throws", () => {
    const twoRealmAttempts = [
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const sinkRecorded: string[] = [];
    const failures: unknown[] = [];
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => twoRealmAttempts,
      offHonoured: false,
      warn: (source) => {
        if (source === "flag:--disable-connector") throw new Error("sink failed mid-loop");
        sinkRecorded.push(source);
      },
      onFailure: (error) => failures.push(error),
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(sinkRecorded).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(failures).toHaveLength(1);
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

describe("needsPerSessionRealmPlugin (F-4)", () => {
  it("is true only for a read_only-narrowed session in a honoured-off startup with no startup plugin", () => {
    const narrowed = { KANBANOS_REALM: "read_only" };
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: narrowed, offHonoured: true, hasStartupRealmPlugin: false }),
    ).toBe(true);
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: { kanbanos_realm: " READ_ONLY " }, offHonoured: true, hasStartupRealmPlugin: false }),
    ).toBe(true);
    // Startup plugin already registered.
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: narrowed, offHonoured: true, hasStartupRealmPlugin: true }),
    ).toBe(false);
    // F-3/F-5: no startup plugin behind a read_only/on/unset claim on the
    // routing- or plugin-creation-failure paths still needs a plugin.
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: narrowed, offHonoured: false, hasStartupRealmPlugin: false }),
    ).toBe(true);
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: { KANBANOS_REALM: "on" }, offHonoured: false, hasStartupRealmPlugin: false }),
    ).toBe(true);
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: {}, offHonoured: false, hasStartupRealmPlugin: false }),
    ).toBe(true);
    expect(
      needsPerSessionRealmPlugin({ sessionEnv: {}, offHonoured: true, hasStartupRealmPlugin: false }),
    ).toBe(false);
    expect(
      needsPerSessionRealmPlugin({
        sessionEnv: { KANBANOS_REALM: "off" },
        offHonoured: true,
        hasStartupRealmPlugin: false,
      }),
    ).toBe(false);
  });
});

describe("per-session Realm plugin env/options binding (F-4/F-5)", () => {
  it("F-4: session env adopts the plugin env's effective read_only, whatever it claimed before", () => {
    for (const claimed of [{ KANBANOS_REALM: "on" }, {}, { kanbanos_realm: "on" }]) {
      const narrowed = narrowSessionEnvToRealmEnv(claimed, { KANBANOS_REALM: "read_only" });
      expect(narrowed.KANBANOS_REALM).toBe("read_only");
      expect("kanbanos_realm" in narrowed).toBe(false);
    }
  });

  it("round-2 F-4: buildPerSessionRealmEnv keeps claimed on/unset (routed plan), honoured-off read_only, and only a missing plan forces read_only", () => {
    const onPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "on" });
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "on" }, startupEnv: {}, plan: onPlan }).KANBANOS_REALM).toBe("on");
    const unsetPlan = resolveRealmEnvOverlay({});
    const unsetEnv = buildPerSessionRealmEnv({ sessionEnv: {}, startupEnv: {}, plan: unsetPlan });
    expect("KANBANOS_REALM" in unsetEnv).toBe(false);
    const devOffPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "development" });
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "read_only" }, startupEnv: {}, plan: devOffPlan }).KANBANOS_REALM).toBe("read_only");
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "on" }, startupEnv: {}, plan: undefined }).KANBANOS_REALM).toBe("read_only");
    // narrow mirrors an unset plugin env as unset, never relabelled read_only
    expect("KANBANOS_REALM" in narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "on" }, {})).toBe(false);
    expect(narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "read_only" }, { KANBANOS_REALM: "on" }).KANBANOS_REALM).toBe("on");
  });

  it("round-2 F-3: app close disposes its per-session plugin once and removes it; creation-failure disposal also removes it", async () => {
    let closes = 0;
    const plugin = { close: async () => { closes++; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = { close: async () => { appCloses++; } };
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    await app.close?.();
    await app.close?.();
    expect(appCloses).toBe(1);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
    const plugin2 = { close: async () => { closes++; } };
    const plugins2: { close(): Promise<void> }[] = [plugin2];
    await disposePerSessionRealmPlugin(plugins2, plugin2);
    expect(plugins2).toEqual([]);
    expect(closes).toBe(2);
  });

  it("F-5: withPerSessionRealmPlugin never mutates the caller's options, so a reused object gains no stale plugin", () => {
    const plugin = { recordDisableAttempt: () => undefined } as never;
    const reused: { sessionId?: string; realmPlugin?: unknown } = {};
    const first = withPerSessionRealmPlugin(reused, plugin);
    expect(first.realmPlugin).toBe(plugin);
    expect("realmPlugin" in reused).toBe(false);
    const second = withPerSessionRealmPlugin(reused, undefined);
    expect("realmPlugin" in second).toBe(false);
  });
});
