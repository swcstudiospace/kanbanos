import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

// F-8: controllable fake Realm plugin so the real entrypoint wiring below
// can fail recording mid-loop and abort deterministically from `close()`.
const realmPluginMock = vi.hoisted(() => ({
  recorded: [] as string[],
  calls: 0,
  closes: 0,
  controller: null as AbortController | null,
}));

vi.mock("@kanbanos/realm-client/plugin", () => ({
  createRealmPlugin: () => ({
    recordDisableAttempt: (source: string) => {
      realmPluginMock.calls++;
      // F-8: fail by source, not call count/order, so extra record/replay
      // calls in the entrypoint cannot shift the throw to another attempt.
      if (source === "env:KANBANOS_DISABLE_REALM") throw new Error("record failed for KANBANOS_DISABLE_REALM");
      realmPluginMock.recorded.push(source);
    },
    close: async () => {
      realmPluginMock.closes++;
      realmPluginMock.controller?.abort();
    },
  }),
}));

import {
  ULTRATHINK_HOST_ENV_KEY,
  ULTRATHINK_HOST_ID,
  collectConnectorDisableAttempts,
  resolveUltrathinkHostEnv,
} from "../src/connectors-boot/index.js";
import {
  assertClearedRealmDisposalSettled,
  bindPerSessionRealmPluginToAppClose,
  buildPerSessionRealmEnv,
  collectMergedPerSessionDisableAttempts,
  disposePerSessionRealmPlugin,
  needsPerSessionRealmPlugin,
  narrowSessionEnvToRealmEnv,
  resolvePerSessionRealmPluginMode,
  recordProtocolRealmDisableAttempts,
  recordProtocolRealmDisableAttemptsOnFailure,
  runKanbanOSProtocolAgent,
  CLEAR_PER_SESSION_REALM_PLUGIN,
  withPerSessionRealmPlugin,
} from "../src/kanbanos-protocol-entrypoint.js";
import { applyRealmEnvOverlay, resolveRealmEnvOverlay } from "@kanbanos/realm-client";

describe("collectConnectorDisableAttempts (F-8 case variants)", () => {
  it("F-8: collector returns verbatim bulk/flag ids (toggle semantics unchanged); audit normalisation is downstream", () => {
    expect(
      collectConnectorDisableAttempts({
        env: { KANBANOS_DISABLE_CONNECTORS: 'REALM, "Realm", SWARM' },
        argv: ["--disable-connector=REALM"],
      }).map((attempt) => attempt.id),
    ).toEqual(["REALM", '"Realm"', "SWARM", "REALM"]);
  });

  it("F-3: `_`/`-`-edge bulk tokens judge as their stripped id, matching the realm-client stripper", () => {
    const ids = (bulk: string) =>
      collectConnectorDisableAttempts({ env: { KANBANOS_DISABLE_CONNECTORS: bulk } }).map((a) => a.id);
    expect(ids("_realm_")).toEqual(["_realm_"]);
    expect(ids("-realm-")).toEqual(["-realm-"]);
    expect(ids("realm_")).toEqual(["realm_"]);
    expect(ids("_swarm_")).toEqual(["_swarm_"]);
    // F-4/F-5: `;` is not a separator (collector splits only on `[,\s]+`),
    // so `(swarm);(realm)` is one verbatim token, matching the whole-`;`
    // tokens asserted in the realm-client mode tests.
    expect(ids("(swarm);(realm)")).toEqual(["(swarm);(realm)"]);
    // F-5: internal-punctuation tokens judge identically in collector and
    // stripper (edge-strip only) — `re-alm` is not the realm id either side.
    expect(ids("re-alm")).toEqual(["re-alm"]);
  });

  it("F-3: stripped bulk env re-parses downstream to parent attempts minus realm (verbatim tokens)", () => {
    const ids = (env: Record<string, string>) =>
      collectConnectorDisableAttempts({ env }).map((a) => a.id);
    for (const bulk of [
      "Realm,swarm,SWARM realm ultrathink",
      "_swarm_,core",
      "re-alm,swarm",
      "realm",
    ]) {
      const parent = ids({ KANBANOS_DISABLE_CONNECTORS: bulk }).filter(
        (id) => id.replace(/^[^a-z0-9]+/i, "").replace(/[^a-z0-9]+$/i, "").toLowerCase() !== "realm",
      );
      const stripped = resolveUltrathinkHostEnv({ KANBANOS_DISABLE_CONNECTORS: bulk }, false);
      expect(ids(stripped as Record<string, string>)).toEqual(parent);
    }
    // `;` is not a separator: `swarm;realm` / `(swarm);(realm)` are single
    // non-Realm tokens preserved verbatim (only whole realm tokens drop).
    expect(
      resolveUltrathinkHostEnv({ KANBANOS_DISABLE_CONNECTORS: "(swarm);(realm),core" }, false)
        .KANBANOS_DISABLE_CONNECTORS,
    ).toBe("(swarm);(realm),core");
    expect(
      resolveUltrathinkHostEnv({ KANBANOS_DISABLE_CONNECTORS: "swarm;realm,core" }, false)
        .KANBANOS_DISABLE_CONNECTORS,
    ).toBe("swarm;realm,core");
    expect(
      "KANBANOS_DISABLE_CONNECTORS" in
        resolveUltrathinkHostEnv({ KANBANOS_DISABLE_CONNECTORS: "realm" }, false),
    ).toBe(false);
  });

  it("uppercase bulk/flag tokens are not stripped to empty or truncated, and punctuation flag ids judge as realm", () => {
    const bulkIds = (bulk: string) =>
      collectConnectorDisableAttempts({ env: { KANBANOS_DISABLE_CONNECTORS: bulk } }).map((a) => a.id);
    expect(bulkIds("REALM,SWARM,ULTRATHINK,myTOOL")).toEqual(["REALM", "SWARM", "ULTRATHINK", "myTOOL"]);
    const flagIds = (argv: string[]) => collectConnectorDisableAttempts({ argv }).map((a) => a.id);
    expect(flagIds(["--disable-connector=_realm_"])).toEqual(["_realm_"]);
    expect(flagIds(['--disable-connector="realm"'])).toEqual(['"realm"']);
    expect(flagIds(["--disable-connector=(realm)"])).toEqual(["(realm)"]);
    expect(flagIds(["--disable-connector", "_REALM_"])).toEqual(["_REALM_"]);
    expect(flagIds(["--disable-connector=SWARM"])).toEqual(["SWARM"]);
    // F-5: space form is verbatim (no trim, empty pushed, as pre-PR); only
    // the `=` form trims.
    expect(flagIds(["--disable-connector", " realm "])).toEqual([" realm "]);
    expect(flagIds(["--disable-connector", "realm "])).toEqual(["realm "]);
    expect(flagIds(["--disable-connector", ""])).toEqual([""]);
    expect(flagIds(["--disable-connector= realm "])).toEqual(["realm"]);
  });

  it("F-8: per-connector env attempts carry the canonical lower-case realm id", () => {
    for (const env of [{ KANBANOS_DISABLE_REALM: "1" }, { KANBANOS_CONNECTOR_REALM_DISABLED: "true" }]) {
      expect(collectConnectorDisableAttempts({ env }).filter((a) => a.id === "realm")).toHaveLength(1);
    }
  });

  it("round-1 F-3: case-variant bulk and per-connector env keys audit as realm", () => {
    expect(
      collectConnectorDisableAttempts({ env: { kanbanos_disable_connectors: "realm" } }).filter(
        (a) => a.id === "realm",
      ),
    ).toHaveLength(1);
    expect(
      collectConnectorDisableAttempts({
        env: { Kanbanos_Disable_Connectors: "swarm", kanbanos_disable_connectors: "REALM" },
      }).map((a) => a.id),
    ).toEqual(["swarm", "REALM"]);
    // F-8: case-variant spellings of one logical env var dedupe by
    // canonical lower-cased name + id (first spelling wins).
    // F-9: variant spelling kept as audit-only, not dropped from audit.
    expect(
      collectConnectorDisableAttempts({
        env: { KANBANOS_DISABLE_CONNECTORS: "realm", Kanbanos_Disable_Connectors: "realm" },
      }).filter((a) => a.id === "realm"),
    ).toEqual([
      { id: "realm", source: "env:KANBANOS_DISABLE_CONNECTORS" },
      { id: "realm", source: "env:Kanbanos_Disable_Connectors", auditOnly: true },
    ]);
    expect(
      collectConnectorDisableAttempts({
        env: { KANBANOS_DISABLE_REALM: "1", kanbanos_disable_realm: "1" },
      }).filter((a) => a.id === "realm"),
    ).toHaveLength(2);
    // Stripper preserves a variant-only `SWARM` after canonical `swarm`.
    expect(
      resolveUltrathinkHostEnv(
        { KANBANOS_DISABLE_CONNECTORS: "swarm", Kanbanos_Disable_Connectors: "SWARM" },
        false,
      ).KANBANOS_DISABLE_CONNECTORS,
    ).toBe("swarm,SWARM");
    expect(
      collectConnectorDisableAttempts({ env: { kanbanos_disable_realm: "1" } }).filter(
        (a) => a.id === "realm",
      ),
    ).toHaveLength(1);
    // F-4: case-variant attempts audit but are audit-only (no toggle widening).
    expect(
      collectConnectorDisableAttempts({ env: { kanbanos_disable_connectors: "realm" } }),
    ).toEqual([{ id: "realm", source: "env:kanbanos_disable_connectors", auditOnly: true }]);
    expect(
      collectConnectorDisableAttempts({ env: { kanbanos_disable_realm: "1" } }),
    ).toEqual([{ id: "realm", source: "env:kanbanos_disable_realm", auditOnly: true }]);
    expect(
      collectConnectorDisableAttempts({ env: { KANBANOS_DISABLE_REALM: "1" } }),
    ).toEqual([{ id: "realm", source: "env:KANBANOS_DISABLE_REALM" }]);
  });

  it("F-8: configDisabled ids are trim-only verbatim (audit normalisation downstream)", () => {
    const attempts = collectConnectorDisableAttempts({
      configDisabled: [
        { id: "_REALM_", source: "config:a" },
        { id: " Realm ", source: "config:b" },
        { id: "_SWARM_", source: "config:c" },
        { id: "___", source: "config:d" },
      ],
    });
    expect(attempts).toEqual([
      { id: "_REALM_", source: "config:a" },
      { id: " Realm ", source: "config:b" },
      { id: "_SWARM_", source: "config:c" },
      { id: "___", source: "config:d" },
    ]);
  });

  it("F-6: configDisabled forwarding preserves auditOnly (no toggle widening)", () => {
    expect(
      collectConnectorDisableAttempts({
        configDisabled: [
          { id: "realm", source: "env:kanbanos_disable_realm", auditOnly: true },
          { id: "swarm", source: "config:swarm" },
        ],
      }),
    ).toEqual([
      { id: "realm", source: "env:kanbanos_disable_realm", auditOnly: true },
      { id: "swarm", source: "config:swarm" },
    ]);
  });
});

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

  it("F-4: audit-only (case-variant key) Realm attempts record via both the plugin seam and the warn sink", () => {
    const variantOnly = [
      { id: "realm", source: "env:kanbanos_disable_realm", auditOnly: true },
      { id: "realm", source: "env:kanbanos_disable_connectors", auditOnly: true },
    ];
    const pluginRecorded: string[] = [];
    expect(
      recordProtocolRealmDisableAttempts({
        attempts: variantOnly,
        realmPlugin: { recordDisableAttempt: (source) => pluginRecorded.push(source) },
        offHonoured: false,
        warn: () => {
          throw new Error("warn must not be used when a plugin exists");
        },
      }),
    ).toEqual(["env:kanbanos_disable_realm", "env:kanbanos_disable_connectors"]);
    expect(pluginRecorded).toEqual(["env:kanbanos_disable_realm", "env:kanbanos_disable_connectors"]);

    const warned: string[] = [];
    expect(
      recordProtocolRealmDisableAttempts({
        attempts: variantOnly,
        realmPlugin: undefined,
        offHonoured: false,
        warn: (source) => warned.push(source),
      }),
    ).toEqual(["env:kanbanos_disable_realm", "env:kanbanos_disable_connectors"]);
    expect(warned).toEqual(["env:kanbanos_disable_realm", "env:kanbanos_disable_connectors"]);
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

  it("F-4: audit-only (case-variant key) Realm attempts record through the warn sink on the failure path", () => {
    const warned: string[] = [];
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => [
          { id: "realm", source: "env:kanbanos_disable_realm", auditOnly: true },
          { id: "realm", source: "env:kanbanos_disable_connectors", auditOnly: true },
        ],
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: () => undefined,
      }),
    ).toEqual(["env:kanbanos_disable_realm", "env:kanbanos_disable_connectors"]);
    expect(warned).toEqual(["env:kanbanos_disable_realm", "env:kanbanos_disable_connectors"]);
  });

  it("round-1 F-4: undefined attempts (collector threw) fall back to collectAttempts", () => {
    const warned: string[] = [];
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        attempts: undefined,
        collectAttempts: () => attempts,
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: () => undefined,
      }),
    ).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    expect(warned).toEqual(["env:KANBANOS_DISABLE_REALM"]);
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

  it("F-9: every distinct onRecorded callback error is reported, not just the first", () => {
    const failures: unknown[] = [];
    const first = new Error("callback 1 failed");
    const second = new Error("callback 2 failed");
    const errors = [first, second];
    let call = 0;
    const recorded = recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => [
        { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
        { id: "realm", source: "flag:--disable-connector" },
      ],
      offHonoured: false,
      warn: () => undefined,
      onFailure: (error) => failures.push(error),
      onRecorded: () => {
        throw errors[call++];
      },
    });
    expect(recorded).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
    expect(failures).toEqual([first, second]);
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

  it("F-7: duplicate Realm attempts sharing one source each record; alreadyRecorded consumes count-wise", () => {
    const duplicates = [
      { id: "realm", source: "flag:--disable-connector" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const warned: string[] = [];
    const failures: unknown[] = [];
    // One of the two already landed: exactly the remaining one records.
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => duplicates,
        alreadyRecorded: ["flag:--disable-connector"],
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual(["flag:--disable-connector"]);
    expect(warned).toEqual(["flag:--disable-connector"]);
    expect(failures).toEqual([]);
    // Both already landed: neither re-records.
    warned.length = 0;
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => duplicates,
        alreadyRecorded: ["flag:--disable-connector", "flag:--disable-connector"],
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual([]);
    expect(warned).toEqual([]);
    // With nothing recorded yet, both attempts are recorded.
    expect(
      recordProtocolRealmDisableAttemptsOnFailure({
        collectAttempts: () => duplicates,
        offHonoured: false,
        warn: (source) => warned.push(source),
        onFailure: (error) => failures.push(error),
      }),
    ).toEqual(["flag:--disable-connector", "flag:--disable-connector"]);
    expect(warned).toEqual(["flag:--disable-connector", "flag:--disable-connector"]);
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

  it("F-8/F-3: runKanbanOSProtocolAgent catch wiring closes the cleared plugin and retries only unrecorded attempts through the warn sink", async () => {
    realmPluginMock.recorded.length = 0;
    realmPluginMock.calls = 0;
    realmPluginMock.closes = 0;
    const controller = new AbortController();
    realmPluginMock.controller = controller;
    const readLogs = async (dir: string): Promise<string> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return "";
      }
      let out = "";
      for (const entry of entries) {
        const path = join(dir, entry.name);
        out += entry.isDirectory()
          ? await readLogs(path)
          : await readFile(path, "utf8").catch(() => "");
      }
      return out;
    };
    const root = await mkdtemp(join(tmpdir(), "kanbanos-realm-wiring-"));
    try {
      const input = new PassThrough();
      input.end();
      // The fake plugin throws on its second record; its close() (F-3,
      // from the real catch block) aborts startup before provider boot.
      await expect(
        runKanbanOSProtocolAgent({
          cwd: root,
          env: {
            KANBANOS_CONNECTOR_REALM_DISABLED: "1",
            KANBANOS_CONNECTORS_ROOT: join(root, "no-connectors"),
            KANBANOS_DISABLE_REALM: "1",
            KANBANOS_LOG_DIR: join(root, "log"),
            KANBANOS_SESSION_DB_PATH: join(root, "session.sqlite"),
            KANBANOS_STORAGE_DIR: root,
          },
          input,
          lifecycle: { requestShutdown: () => undefined, signal: controller.signal },
          output: new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
        } as never),
      ).rejects.toThrow();
      expect(realmPluginMock.recorded).toEqual(["env:KANBANOS_CONNECTOR_REALM_DISABLED"]);
      // Two plugin-seam calls: the first source landed in-memory, the
      // second (KANBANOS_DISABLE_REALM) threw by exact source string.
      expect(realmPluginMock.calls).toBe(2);
      expect(realmPluginMock.closes).toBe(1);
      // Distinguish channels in the file log: plugin-seam records are
      // in-memory only (the mock), while the catch-path retry writes
      // warn-sink lines with event
      // `kanbanos_protocol.realm_env.disable_attempt`. Parse those
      // lines and assert their sources exactly — a bare substring
      // `not.toContain` could pass vacuously if the first attempt
      // never reached the file log at all.
      const warnSinkSources = (text: string): string[] =>
        text
          .split("\n")
          .flatMap((line) => {
            try {
              // 日志适配器把自定义字段归到 context 下。
              const parsed = JSON.parse(line) as {
                event?: unknown;
                context?: { source?: unknown };
              };
              const source = parsed.context?.source;
              return parsed.event === "kanbanos_protocol.realm_env.disable_attempt" &&
                typeof source === "string"
                ? [source]
                : [];
            } catch {
              return [];
            }
          });
      let logText = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        logText = await readLogs(join(root, "log"));
        if (warnSinkSources(logText).includes("env:KANBANOS_DISABLE_REALM")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // Exactly one warn-sink record, for the throwing source only:
      // the already-landed plugin-seam source was skipped by the retry
      // (and the plugin-seam record itself never writes this event).
      expect(warnSinkSources(logText)).toEqual(["env:KANBANOS_DISABLE_REALM"]);
    } finally {
      realmPluginMock.controller = null;
      await rm(root, { force: true, recursive: true });
    }
  });

  it("F-5 integration: runKanbanOSProtocolAgent failure path + startup finally sweep share one cleared-plugin close", async () => {
    realmPluginMock.recorded.length = 0;
    realmPluginMock.calls = 1; // first record increments to 2 and throws in the mock
    realmPluginMock.closes = 0;
    const controller = new AbortController();
    realmPluginMock.controller = controller;
    const root = await mkdtemp(join(tmpdir(), "kanbanos-realm-lifecycle-"));
    try {
      const input = new PassThrough();
      input.end();
      await expect(
        runKanbanOSProtocolAgent({
          cwd: root,
          env: {
            KANBANOS_CONNECTORS_ROOT: join(root, "no-connectors"),
            KANBANOS_DISABLE_REALM: "1",
            KANBANOS_LOG_DIR: join(root, "log"),
            KANBANOS_SESSION_DB_PATH: join(root, "session.sqlite"),
            KANBANOS_STORAGE_DIR: root,
          },
          input,
          lifecycle: { requestShutdown: () => undefined, signal: controller.signal },
          output: new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
        } as never),
      ).rejects.toThrow();
      // Cleared-plugin bounded disposal (catch) and the startup finally
      // sweep (3-round registry sweep) must share the single pending
      // close via the WeakMap/WeakSet state machine: exactly one close,
      // no double-close, and the throwing source never landed on the plugin.
      expect(realmPluginMock.closes).toBe(1);
      expect(realmPluginMock.recorded).toEqual([]);
    } finally {
      realmPluginMock.controller = null;
      await rm(root, { force: true, recursive: true });
    }
  });

  it("F-11/F-6: timeout-then-reject does not double-close concurrently but allows a retry after settlement; missing close fails closed (stays registered); descriptor preserved", async () => {
    let rejectGate!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, reject) => { rejectGate = reject; });
    let closes = 0;
    const plugin = { close: async () => { closes++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    expect(await disposePerSessionRealmPlugin(plugins, plugin, undefined, { closeTimeoutMs: 20 })).toBe(false);
    rejectGate(new Error("close rejected after timeout"));
    for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 5));
    // The settled (rejected) close cleared its pending/attempted marks, so a
    // later dispose retries close() instead of leaking the plugin forever.
    // The gate is already rejected, so the retry fails fast and closes==2.
    expect(await disposePerSessionRealmPlugin(plugins, plugin)).toBe(false);
    expect(closes).toBe(2);
    expect(plugins).toEqual([plugin]);
    const noClose = {} as never;
    const reg2: { close(): Promise<void> }[] = [noClose];
    const noCloseErrors: unknown[] = [];
    expect(
      await disposePerSessionRealmPlugin(reg2, noClose, (error) => noCloseErrors.push(error)),
    ).toBe(false);
    expect(noCloseErrors).toHaveLength(1);
    expect(reg2).toEqual([noClose]);
    let closes2 = 0;
    const plugin2 = { close: async () => { closes2++; } };
    const plugins2: { close(): Promise<void> }[] = [plugin2];
    const app: { close?: () => Promise<void> } = {};
    Object.defineProperty(app, "close", { value: async () => undefined, writable: false, configurable: true, enumerable: false });
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins2, plugin: plugin2 });
    expect(Object.getOwnPropertyDescriptor(app, "close")?.enumerable).toBe(false);
    await app.close?.();
    expect(closes2).toBe(1);
  });

  it("F-6: inherited getter-only close installs a replaceable own property (enumerable preserved, locking not copied)", async () => {
    let originalCalls = 0;
    const proto: object = {};
    Object.defineProperty(proto, "close", {
      get: () => async () => {
        originalCalls++;
      },
      configurable: false,
      enumerable: false,
    });
    const app = Object.create(proto) as { close?: () => Promise<void> };
    let pluginCloses = 0;
    const plugin = { close: async () => { pluginCloses++; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    const own = Object.getOwnPropertyDescriptor(app, "close");
    expect(own?.writable).toBe(true);
    expect(own?.configurable).toBe(true);
    expect(own?.enumerable).toBe(false);
    await app.close?.();
    expect(originalCalls).toBe(1);
    expect(pluginCloses).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("F-7: timeout-then-successful close reports no failure to the owner", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const plugin = { close: async () => { await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const errors: unknown[] = [];
    expect(
      await disposePerSessionRealmPlugin(plugins, plugin, (e) => errors.push(e), {
        closeTimeoutMs: 20,
      }),
    ).toBe(false);
    release();
    for (let i = 0; i < 50 && plugins.length > 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(plugins).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("round-2 F-7/F-6: inherited app close re-resolved at close time honours a prototype replacement", async () => {
    let originalCalls = 0;
    let replacementCalls = 0;
    const proto: { close?: () => Promise<void> } = {
      close: async () => {
        originalCalls++;
      },
    };
    const app = Object.create(proto) as { close?: () => Promise<void> };
    let pluginCloses = 0;
    const plugin = {
      close: async () => {
        pluginCloses++;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    proto.close = async () => {
      replacementCalls++;
    };
    await app.close?.();
    expect(originalCalls).toBe(0);
    expect(replacementCalls).toBe(1);
    expect(pluginCloses).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("round-2 F-6: a concurrent bounded dispose sharing a gated close reports its own timeout", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closes = 0;
    const plugin = {
      close: async () => {
        closes++;
        await gate;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const ownerErrors: unknown[] = [];
    const sharedErrors: unknown[] = [];
    const owner = disposePerSessionRealmPlugin(plugins, plugin, (e) => ownerErrors.push(e));
    const sharedResult = await disposePerSessionRealmPlugin(
      plugins,
      plugin,
      (e) => sharedErrors.push(e),
      { closeTimeoutMs: 20 },
    );
    expect(sharedResult).toBe(false);
    expect(sharedErrors.length).toBeGreaterThanOrEqual(1);
    expect(closes).toBe(1);
    release();
    expect(await owner).toBe(true);
    expect(plugins).toEqual([]);
    expect(ownerErrors).toEqual([]);
  });

  it("round-3 F-4: concurrent close shares the in-flight close; retry after failure re-runs original but closes plugin once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = {
      close: async () => {
        appCloses++;
        await gate;
      },
    };
    let pluginCloses = 0;
    const plugin = {
      close: async () => {
        pluginCloses++;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    const first = app.close!();
    const second = app.close!();
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    expect(appCloses).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(pluginCloses).toBe(1);
    expect(plugins).toEqual([]);
    let attempts = 0;
    const app2: { close?: () => Promise<void> } = {
      close: async () => {
        attempts++;
        if (attempts === 1) throw new Error("close failed");
      },
    };
    let plugin2Closes = 0;
    const plugin2 = {
      close: async () => {
        plugin2Closes++;
      },
    };
    const plugins2: { close(): Promise<void> }[] = [plugin2];
    bindPerSessionRealmPluginToAppClose({ app: app2, sessionRealmPlugins: plugins2, plugin: plugin2 });
    await expect(app2.close!()).rejects.toThrow("close failed");
    expect(plugin2Closes).toBe(1);
    await app2.close!();
    expect(attempts).toBe(2);
    expect(plugin2Closes).toBe(1);
  });

  it("round-9 F-5: background pending success after failed original close still retries originalClose", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = {
      close: async () => {
        appCloses++;
        if (appCloses === 1) throw new Error("original close failed");
      },
    };
    let pluginCloses = 0;
    const plugin = {
      close: async () => {
        pluginCloses++;
        await gate;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({
      app,
      sessionRealmPlugins: plugins,
      plugin,
      closeTimeoutMs: 200,
    });
    await expect(app.close!()).rejects.toThrow("original close failed");
    expect(appCloses).toBe(1);
    expect(pluginCloses).toBe(1);
    // Pending close now succeeds in the background (schedulePendingPluginDisposal).
    release();
    for (let i = 0; i < 50 && plugins.length > 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(plugins).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    // F-5: originalClosed is still false, so the retry must re-run it.
    await app.close!();
    expect(appCloses).toBe(2);
    expect(pluginCloses).toBe(1);
  });

  it("F-4: retry close during pending disposal re-enters full close and re-runs a failed originalClose", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = {
      close: async () => {
        appCloses++;
        if (appCloses === 1) throw new Error("original close failed");
      },
    };
    let pluginCloses = 0;
    const plugin = { close: async () => { pluginCloses++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({
      app,
      sessionRealmPlugins: plugins,
      plugin,
      closeTimeoutMs: 200,
    });
    await expect(app.close!()).rejects.toThrow("original close failed");
    expect(appCloses).toBe(1);
    // Retry while the scheduled background disposal is still pending:
    // it must await it and re-enter, re-running originalClose (not resolve
    // on the pending disposal alone).
    const retry = app.close!();
    setTimeout(release, 10);
    await retry;
    expect(appCloses).toBe(2);
    expect(pluginCloses).toBe(1);
  });

  it("F-5: resolvePerSessionRealmPluginMode awaits ready before reading mode", async () => {
    let mode: string | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const plugin = {
      mode: (): string | undefined => mode,
      ready: gate.then(() => { mode = "on"; }),
    };
    const pending = resolvePerSessionRealmPluginMode(plugin);
    release();
    await expect(pending).resolves.toBe("on");
    // An already-defined mode returns without awaiting a never-settling ready.
    await expect(
      resolvePerSessionRealmPluginMode({
        mode: () => "read_only",
        ready: new Promise<void>(() => undefined),
      }),
    ).resolves.toBe("read_only");
    // F-6: a throwing mode() fails closed to undefined (caller narrows to read_only).
    await expect(
      resolvePerSessionRealmPluginMode({
        mode: () => {
          throw new Error("foreign plugin boom");
        },
        ready: Promise.resolve(),
      }),
    ).resolves.toBeUndefined();
    // F-6: throwing mode/ready getters fail closed instead of escaping.
    await expect(
      resolvePerSessionRealmPluginMode(
        Object.defineProperty({}, "mode", {
          get(): never {
            throw new Error("mode getter boom");
          },
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolvePerSessionRealmPluginMode(
        Object.defineProperty({ mode: () => undefined }, "ready", {
          get(): never {
            throw new Error("ready getter boom");
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("boundClose bounds a never-settling plugin close instead of hanging app.close", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closes = 0;
    const plugin = {
      close: async () => {
        closes++;
        await gate;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const app: { close?: () => Promise<void> } = { close: async () => undefined };
    bindPerSessionRealmPluginToAppClose({
      app,
      sessionRealmPlugins: plugins,
      plugin,
      closeTimeoutMs: 20,
    });
    await app.close?.();
    expect(closes).toBe(1);
    expect(plugins).toEqual([plugin]);
    release();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(plugins).toEqual([]);
  });

  it("F-5/F-6: pending waiter does not terminally block later removal; timed-out bound close completes without re-close", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let closes = 0;
    const plugin = { close: async () => { closes++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    let spliceFails = true;
    const realSplice = plugins.splice.bind(plugins);
    // 不可枚举：toEqual 会比较数组的自有可枚举属性。
    Object.defineProperty(plugins, "splice", {
      value: ((index: number, count: number) => {
        if (spliceFails) throw new Error("transient registry failure");
        return realSplice(index, count);
      }) as typeof plugins.splice,
    });
    const errors: unknown[] = [];
    expect(await disposePerSessionRealmPlugin(plugins, plugin, (e) => errors.push(e), { closeTimeoutMs: 20 })).toBe(false);
    const waiter = disposePerSessionRealmPlugin(plugins, plugin, (e) => errors.push(e));
    release();
    expect(await waiter).toBe(false);
    expect(closes).toBe(1);
    expect(plugins).toEqual([plugin]);
    spliceFails = false;
    expect(await disposePerSessionRealmPlugin(plugins, plugin)).toBe(true);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
    let release2!: () => void;
    const gate2 = new Promise<void>((resolve) => { release2 = resolve; });
    let closes2 = 0;
    const plugin2 = { close: async () => { closes2++; await gate2; } };
    const plugins2: { close(): Promise<void> }[] = [plugin2];
    const app: { close?: () => Promise<void> } = { close: async () => undefined };
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins2, plugin: plugin2, closeTimeoutMs: 20 });
    await app.close?.();
    expect(plugins2).toEqual([plugin2]);
    release2();
    for (let i = 0; i < 50 && plugins2.length > 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(plugins2).toEqual([]);
    await app.close?.();
    expect(closes2).toBe(1);
  });

  it("round-3 F-5/F-6: dispose does not re-close a removed plugin, and closes even when registry mutation throws", async () => {
    let closes = 0;
    const plugin = {
      close: async () => {
        closes++;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    await disposePerSessionRealmPlugin(plugins, plugin);
    await disposePerSessionRealmPlugin(plugins, plugin);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
    const frozenPlugin = { close: async () => { closes++; } };
    const frozen = Object.freeze([frozenPlugin]);
    const errors: unknown[] = [];
    // F-3: a frozen registry cannot be spliced, so disposal must NOT
    // report success (WeakSet must not mask the leak); a retry re-attempts
    // removal without re-closing.
    await expect(
      disposePerSessionRealmPlugin(frozen, frozenPlugin, (error) => errors.push(error)),
    ).resolves.toBe(false);
    expect(closes).toBe(2);
    expect(errors).toHaveLength(1);
    await expect(
      disposePerSessionRealmPlugin(frozen, frozenPlugin, (error) => errors.push(error)),
    ).resolves.toBe(false);
    expect(closes).toBe(2);
  });

  it("round-5 F-8/F-4: a failed plugin close stays registered and is retried on a later app.close/sweep", async () => {
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = { close: async () => { appCloses++; } };
    let pluginCloses = 0;
    const plugin = {
      close: async () => {
        pluginCloses++;
        if (pluginCloses === 1) throw new Error("transient plugin close failure");
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    await app.close?.();
    expect(appCloses).toBe(1);
    expect(pluginCloses).toBe(1);
    // F-4: the failed close keeps the plugin registered (attempt cleared)
    // so a later app.close()/startup sweep retries instead of leaking it.
    expect(plugins).toEqual([plugin]);
    await app.close?.();
    expect(appCloses).toBe(1);
    expect(pluginCloses).toBe(2);
    expect(plugins).toEqual([]);
    await app.close?.();
    expect(pluginCloses).toBe(2);
  });

  it("round-6 F-4/F-5: pending-close retry is timeout-bounded, and a close completing after timeout removes itself from the registry", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let closes = 0;
    const plugin = { close: async () => { closes++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    expect(await disposePerSessionRealmPlugin(plugins, plugin, undefined, { closeTimeoutMs: 20 })).toBe(false);
    expect(plugins).toEqual([plugin]);
    // Pending retry must also be bounded, not hang on the gated close.
    expect(await disposePerSessionRealmPlugin(plugins, plugin, undefined, { closeTimeoutMs: 20 })).toBe(false);
    expect(closes).toBe(1);
    release();
    // F-5: settlement removes the plugin without another dispose call.
    for (let i = 0; i < 50 && plugins.length > 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(plugins).toEqual([]);
    expect(await disposePerSessionRealmPlugin(plugins, plugin)).toBe(true);
    expect(closes).toBe(1);
  });

  it("round-8 F-5: a concurrent unbounded dispose sharing a timed-out owner's attempt awaits the pending close", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let closes = 0;
    const plugin = { close: async () => { closes++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const first = disposePerSessionRealmPlugin(plugins, plugin, undefined, { closeTimeoutMs: 20 });
    const second = disposePerSessionRealmPlugin(plugins, plugin);
    expect(await first).toBe(false);
    expect(closes).toBe(1);
    expect(plugins).toEqual([plugin]);
    release();
    expect(await second).toBe(true);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("F-4: sync-throwing/non-promise close settles via deferred settlement; re-entrant dispose shares it", async () => {
    let closes = 0;
    let reentrant: Promise<boolean> | undefined;
    const plugins: { close(): Promise<void> }[] = [];
    const plugin = {
      close: (() => {
        closes++;
        reentrant = disposePerSessionRealmPlugin(plugins, plugin);
        if (closes === 1) throw new Error("sync close failed");
        return undefined;
      }) as unknown as () => Promise<void>,
    };
    plugins.push(plugin);
    const errors: unknown[] = [];
    expect(await disposePerSessionRealmPlugin(plugins, plugin, (error) => errors.push(error))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(plugins).toEqual([plugin]);
    expect(await reentrant).toBe(false);
    // Retry: non-promise return is success; re-entrant call shares attempt.
    expect(await disposePerSessionRealmPlugin(plugins, plugin)).toBe(true);
    expect(await reentrant).toBe(true);
    expect(closes).toBe(2);
    expect(plugins).toEqual([]);
  });

  it("F-5: a bounded caller sharing an unbounded owner's close times out at its own bound", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let closes = 0;
    const plugin = { close: async () => { closes++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const first = disposePerSessionRealmPlugin(plugins, plugin);
    const second = disposePerSessionRealmPlugin(plugins, plugin, undefined, { closeTimeoutMs: 20 });
    expect(await second).toBe(false);
    expect(closes).toBe(1);
    expect(plugins).toEqual([plugin]);
    release();
    expect(await first).toBe(true);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("round-4 F-4: bind tolerates a non-writable close (configurable installs fallback, non-configurable does not throw)", async () => {
    let closes = 0;
    const plugin = { close: async () => { closes++; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = {};
    Object.defineProperty(app, "close", {
      value: async () => { appCloses++; },
      writable: false,
      configurable: true,
    });
    expect(() =>
      bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin }),
    ).not.toThrow();
    // F-6: the defineProperty fallback preserves the original writable:false.
    expect(Object.getOwnPropertyDescriptor(app, "close")?.writable).toBe(false);
    await app.close?.();
    expect(appCloses).toBe(1);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
    const locked: { close?: () => Promise<void> } = {};
    Object.defineProperty(locked, "close", {
      value: async () => { appCloses++; },
      writable: false,
      configurable: false,
    });
    expect(() =>
      bindPerSessionRealmPluginToAppClose({ app: locked, sessionRealmPlugins: plugins, plugin }),
    ).not.toThrow();
  });

  it("round-4 F-5: concurrent dispose shares the in-flight close instead of returning early", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let closes = 0;
    const plugin = { close: async () => { closes++; await gate; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const first = disposePerSessionRealmPlugin(plugins, plugin);
    const second = disposePerSessionRealmPlugin(plugins, plugin);
    let secondSettled = false;
    void second.then(() => { secondSettled = true; });
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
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

  it("round-7 F-4: per-session plugin throw retries throwing+remaining attempts via warn sink, skipping landed sources", () => {
    const attempts = [
      { id: "realm", source: "env:KANBANOS_CONNECTOR_REALM_DISABLED" },
      { id: "realm", source: "env:KANBANOS_DISABLE_REALM" },
      { id: "realm", source: "flag:--disable-connector" },
    ];
    const recordedPerSession: string[] = [];
    const warned: string[] = [];
    const failures: unknown[] = [];
    let calls = 0;
    expect(() =>
      recordProtocolRealmDisableAttempts({
        attempts,
        realmPlugin: {
          recordDisableAttempt: (source) => {
            calls++;
            if (calls === 2) throw new Error("mid-loop plugin failure");
            recordedPerSession.push(source);
          },
        },
        offHonoured: false,
        warn: (source) => warned.push(source),
        onRecorded: (source) => recordedPerSession.push(source),
      }),
    ).toThrow("mid-loop plugin failure");
    recordProtocolRealmDisableAttemptsOnFailure({
      collectAttempts: () => attempts,
      alreadyRecorded: recordedPerSession,
      offHonoured: false,
      warn: (source) => warned.push(source),
      onFailure: (error) => failures.push(error),
    });
    expect(warned).toEqual(["env:KANBANOS_DISABLE_REALM", "flag:--disable-connector"]);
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

  it("F-6: unknown canonical runtime values are deleted, recognised honoured ones kept", () => {
    expect(
      "KANBANOS_RUNTIME_ENV" in resolveUltrathinkHostEnv({ KANBANOS_RUNTIME_ENV: "staging" }, false),
    ).toBe(false);
    expect(
      resolveUltrathinkHostEnv({ KANBANOS_RUNTIME_ENV: "production" }, false)
        .KANBANOS_RUNTIME_ENV,
    ).toBe("production");
    expect(
      resolveUltrathinkHostEnv({ KANBANOS_RUNTIME_ENV: "development" }, false)
        .KANBANOS_RUNTIME_ENV,
    ).toBe("development");
    const mixed = resolveUltrathinkHostEnv(
      { KANBANOS_RUNTIME_ENV: "development", kanbanos_runtime_env: "production" },
      false,
    );
    expect("KANBANOS_RUNTIME_ENV" in mixed).toBe(false);
  });

  it("F-7 round-3: raw off+development is never legitimised; only read_only pins survive", () => {
    const raw = resolveUltrathinkHostEnv({ KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "development" }, false);
    expect("KANBANOS_REALM" in raw).toBe(false);
    expect(
      resolveUltrathinkHostEnv({ KANBANOS_REALM: "read_only", KANBANOS_RUNTIME_ENV: "production" }, false)
        .KANBANOS_REALM,
    ).toBe("read_only");
    // F-4: a routed `on` is deleted too (only read_only pins survive);
    // `off` above remains dropped.
    expect("KANBANOS_REALM" in resolveUltrathinkHostEnv({ KANBANOS_REALM: "on" }, false)).toBe(false);
  });

  it("removes case-variant host keys so they cannot resurrect on Windows", () => {
    const result = resolveUltrathinkHostEnv({ ultrathink_host: "victim-host", OTHER: "kept" }, false);
    expect("ultrathink_host" in result).toBe(false);
    expect(result.OTHER).toBe("kept");
  });

  it("F-4: strips realm-disable keys case-insensitively and dedups bulk tokens preserving separators (shared realm-client helper)", () => {
    for (const enabled of [true, false]) {
      const input = {
        KANBANOS_DISABLE_REALM: "1",
        kanbanos_disable_realm: "1",
        KANBANOS_CONNECTOR_REALM_DISABLED: "1",
        Kanbanos_Connector_Realm_Disabled: "1",
        // `realm` tokens (any case) dropped; `SWARM` deduped case-insensitively
        // against the first `swarm` spelling.
        KANBANOS_DISABLE_CONNECTORS: "Realm,swarm,SWARM realm ultrathink",
        OTHER: "kept",
      };
      const result = resolveUltrathinkHostEnv(input, enabled);
      for (const key of Object.keys(result)) {
        expect(key.toLowerCase()).not.toBe("kanbanos_disable_realm");
        expect(key.toLowerCase()).not.toBe("kanbanos_connector_realm_disabled");
      }
      expect(result.KANBANOS_DISABLE_CONNECTORS).toBe("swarm,SWARM ultrathink");
      expect(result.OTHER).toBe("kept");
      if (enabled) expect(result[ULTRATHINK_HOST_ENV_KEY]).toBe(ULTRATHINK_HOST_ID);
      else expect(ULTRATHINK_HOST_ENV_KEY in result).toBe(false);
      // Untouched input: the helper sanitises a copy.
      expect(input.KANBANOS_DISABLE_REALM).toBe("1");
    }
    // Separator preservation: kept tokens retain their original separator.
    expect(
      resolveUltrathinkHostEnv({ KANBANOS_DISABLE_CONNECTORS: "realm swarm  ultrathink" }, false)
        .KANBANOS_DISABLE_CONNECTORS,
    ).toBe("swarm  ultrathink");
    // Case-variant bulk key is canonicalised; a realm-only list stays present, empty.
    const variantBulk = resolveUltrathinkHostEnv(
      { kanbanos_disable_connectors: "REALM realm" },
      false,
    );
    expect("kanbanos_disable_connectors" in variantBulk).toBe(false);
    expect("KANBANOS_DISABLE_CONNECTORS" in variantBulk).toBe(false);

    // F-4: prototype-mutator keys are deleted fail-closed, never passed through.
    const hostile = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","__defineGetter__":"z","OTHER":"kept"}',
    );
    const sanitised = resolveUltrathinkHostEnv(hostile, false);
    // F-4: constructor/prototype are stripped too (shared
    // `stripPrototypeMutatorEnvKeys` contract); hasOwn, not property access,
    // since a deleted `constructor` falls through to Object.prototype.
    for (const key of ["__proto__", "__defineGetter__"]) {
      expect(Object.hasOwn(sanitised, key)).toBe(false);
    }
    expect(sanitised.Constructor).toBeUndefined();
    expect(Object.hasOwn(sanitised, "constructor")).toBe(false);
    expect(Object.hasOwn(sanitised, "prototype")).toBe(false);
    expect(sanitised.OTHER).toBe("kept");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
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
      // F-7 round-2: unset behind a non-honoured-off, plugin-less startup
      // (plugin-creation failure behind a kept unset plan) provisions, so
      // buildPerSessionRealmEnv pins it read_only with a backing plugin
      // instead of leaving a dangling provision-derived claim.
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
    // F-9/F-4: safest-mode precedence shared with perSessionRealmClaim —
    // off+on claims off, but the overlay maps that mix to read_only
    // under every non-honoured-off plan, so behind a non-honoured-off
    // startup it still needs a plugin; only a honoured-off startup
    // (overlay keeps it off) needs none. read_only+off claims read_only.
    expect(
      needsPerSessionRealmPlugin({
        sessionEnv: { KANBANOS_REALM: "on", kanbanos_realm: "off" },
        offHonoured: false,
        hasStartupRealmPlugin: false,
      }),
    ).toBe(true);
    expect(
      needsPerSessionRealmPlugin({
        sessionEnv: { KANBANOS_REALM: "on", kanbanos_realm: "off" },
        offHonoured: true,
        hasStartupRealmPlugin: false,
      }),
    ).toBe(false);
    expect(
      needsPerSessionRealmPlugin({
        sessionEnv: { KANBANOS_REALM: "off" },
        offHonoured: false,
        hasStartupRealmPlugin: false,
      }),
    ).toBe(true);
    expect(
      needsPerSessionRealmPlugin({
        sessionEnv: { KANBANOS_REALM: "read_only", kanbanos_realm: "off" },
        offHonoured: false,
        hasStartupRealmPlugin: false,
      }),
    ).toBe(true);
  });
});

describe("honoured-off entrypoint wiring (F-3/F-4)", () => {
  it("caller read_only survives the entrypoint overlay call, so needs/build provision a per-session plugin", () => {
    const plan = resolveRealmEnvOverlay({ KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "development" });
    expect(plan.offHonoured).toBe(true);
    // Entrypoint composition: no startup plugin exists in a honoured-off
    // startup, so hasStartupRealmPlugin is false at the overlay call.
    const sessionEnv = applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, plan, { hasStartupRealmPlugin: false });
    expect(sessionEnv.KANBANOS_REALM).toBe("read_only");
    expect(needsPerSessionRealmPlugin({ sessionEnv, offHonoured: plan.offHonoured, hasStartupRealmPlugin: false })).toBe(true);
    expect(buildPerSessionRealmEnv({ sessionEnv, plan }).KANBANOS_REALM).toBe("read_only");
    // Guard contrast: with a startup plugin the overlay would keep off.
    expect(applyRealmEnvOverlay({ KANBANOS_REALM: "read_only" }, plan, { hasStartupRealmPlugin: true }).KANBANOS_REALM).toBe("off");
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
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "on" }, plan: onPlan }).KANBANOS_REALM).toBe("on");
    // F-5: routed-on survives ultrathink via preUltrathinkEnv (it deletes `on`).
    const appEnvOn = applyRealmEnvOverlay({ KANBANOS_REALM: "on" }, onPlan, { hasStartupRealmPlugin: false });
    const sessionEnvOn = resolveUltrathinkHostEnv(appEnvOn, false);
    expect(sessionEnvOn.KANBANOS_REALM).toBeUndefined();
    expect(buildPerSessionRealmEnv({ sessionEnv: sessionEnvOn, plan: onPlan, preUltrathinkEnv: appEnvOn }).KANBANOS_REALM).toBe("on");
    expect(buildPerSessionRealmEnv({ sessionEnv: sessionEnvOn, plan: undefined, preUltrathinkEnv: appEnvOn }).KANBANOS_REALM).toBe("read_only");
    const unsetPlan = resolveRealmEnvOverlay({});
    const unsetEnv = buildPerSessionRealmEnv({ sessionEnv: {}, plan: unsetPlan });
    // F-4: unset on the failure path pins fail-closed read_only so plugin
    // env and session env agree explicitly.
    expect(unsetEnv.KANBANOS_REALM).toBe("read_only");
    expect(narrowSessionEnvToRealmEnv({}, unsetEnv).KANBANOS_REALM).toBe("read_only");
    const devOffPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "off", KANBANOS_RUNTIME_ENV: "development" });
    // F-5: a caller read_only claim survives a honoured-off plan.
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "read_only" }, plan: devOffPlan }).KANBANOS_REALM).toBe("read_only");
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "on" }, plan: undefined }).KANBANOS_REALM).toBe("read_only");
    // F-6 round: narrow keeps an unset plugin env unset (provision-derived).
    expect(narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "on" }, {}).KANBANOS_REALM).toBeUndefined();
    expect(narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "read_only" }, { KANBANOS_REALM: "on" }).KANBANOS_REALM).toBe("on");
    // F-5: the plugin's actual resolved mode() wins over the env claim —
    // a provision downgrade on->read_only is written, and a not-yet-probed
    // mode fails closed instead of forwarding claimed `on`.
    expect(
      narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "on" }, { KANBANOS_REALM: "on" }, { resolvedMode: "read_only" }).KANBANOS_REALM,
    ).toBe("read_only");
    expect(
      narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "on" }, { KANBANOS_REALM: "on" }, { resolvedMode: undefined }).KANBANOS_REALM,
    ).toBe("read_only");
    expect(
      narrowSessionEnvToRealmEnv({ KANBANOS_REALM: "read_only" }, { KANBANOS_REALM: "read_only" }, { resolvedMode: "on" }).KANBANOS_REALM,
    ).toBe("on");
  });

  it("F-11: off+on cross-variant through needs->build->overlay never widens to on", () => {
    const onPlan = resolveRealmEnvOverlay({ KANBANOS_REALM: "on" });
    const mixed = { KANBANOS_REALM: "on", kanbanos_realm: "off" };
    // F-4: off+on claims off, but build/overlay maps it to read_only on
    // the routed-on plan, so needs must agree and provision a plugin.
    expect(needsPerSessionRealmPlugin({ sessionEnv: mixed, offHonoured: false, hasStartupRealmPlugin: false })).toBe(true);
    expect(buildPerSessionRealmEnv({ sessionEnv: mixed, plan: onPlan }).KANBANOS_REALM).toBe("read_only");
    const narrowed = { KANBANOS_REALM: "read_only", kanbanos_realm: "off" };
    expect(needsPerSessionRealmPlugin({ sessionEnv: narrowed, offHonoured: false, hasStartupRealmPlugin: false })).toBe(true);
    expect(buildPerSessionRealmEnv({ sessionEnv: narrowed, plan: onPlan }).KANBANOS_REALM).toBe("read_only");
    expect(buildPerSessionRealmEnv({ sessionEnv: { KANBANOS_REALM: "on" }, plan: onPlan }).KANBANOS_REALM).toBe("on");
  });

  it("F-5: re-entrant app.close during installation (setter invoking boundClose) does not hit the originalDescriptor TDZ and closes cleanly once", async () => {
    let closes = 0;
    const plugin = { close: async () => { closes++; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    let appCloses = 0;
    let stored: () => Promise<void> = async () => { appCloses++; };
    const app: { close?: () => Promise<void> } = {};
    Object.defineProperty(app, "close", {
      configurable: true,
      enumerable: true,
      get: () => stored,
      set: (v: () => Promise<void>) => { stored = v; void v(); },
    });
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    await app.close?.();
    expect(appCloses).toBe(1);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("F-9 round-3: prototype close getter is invoked only at bind time, never re-invoked on close", async () => {
    let getterCalls = 0;
    let appCloses = 0;
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "close", {
      configurable: true,
      enumerable: true,
      get: () => {
        getterCalls++;
        return async () => { appCloses++; };
      },
    });
    const app = Object.create(proto) as { close?: () => Promise<void> };
    const plugin = { close: async () => undefined };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    expect(getterCalls).toBe(1);
    await app.close?.();
    expect(getterCalls).toBe(1);
    expect(appCloses).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("F-4: own close accessor getter is invoked only at bind time, never re-invoked by the install check or on close", async () => {
    let getterCalls = 0;
    let appCloses = 0;
    const app: { close?: () => Promise<void> } = {};
    Object.defineProperty(app, "close", {
      configurable: true,
      enumerable: true,
      get: () => {
        getterCalls++;
        return async () => { appCloses++; };
      },
      // Discards boundClose: assignment alone must not count as installed.
      set: () => undefined,
    });
    const plugin = { close: async () => undefined };
    const plugins: { close(): Promise<void> }[] = [plugin];
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    expect(getterCalls).toBe(1);
    await app.close?.();
    expect(getterCalls).toBe(1);
    expect(appCloses).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("F-7: synchronous re-entrant app.close() from inside the original close shares the in-flight close and runs it once", async () => {
    let appCloses = 0;
    let pluginCloses = 0;
    let reentered = false;
    const plugin = {
      close: async () => {
        pluginCloses++;
      },
    };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const app: { close?: () => Promise<void> } = {};
    app.close = async () => {
      appCloses++;
      if (!reentered) {
        reentered = true;
        // Synchronous re-entry (not awaited: awaiting would await itself).
        void app.close?.();
      }
    };
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    await app.close?.();
    expect(appCloses).toBe(1);
    expect(pluginCloses).toBe(1);
    expect(plugins).toEqual([]);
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

  it("F-8 round-2: frozen app.close beforeExit fallback is removed once the plugin is disposed, with no re-close", async () => {
    let closes = 0;
    const plugin = { close: async () => { closes++; } };
    const plugins: { close(): Promise<void> }[] = [plugin];
    const app: { close?: () => Promise<void> } = {};
    Object.defineProperty(app, "close", {
      value: async () => undefined,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    const beforeCount = process.listenerCount("beforeExit");
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    expect(process.listenerCount("beforeExit")).toBe(beforeCount + 1);
    // Repeated failed bindings for the same plugin do not accumulate.
    bindPerSessionRealmPluginToAppClose({ app, sessionRealmPlugins: plugins, plugin });
    expect(process.listenerCount("beforeExit")).toBe(beforeCount + 1);
    expect(await disposePerSessionRealmPlugin(plugins, plugin)).toBe(true);
    expect(process.listenerCount("beforeExit")).toBe(beforeCount);
    expect(closes).toBe(1);
    expect(plugins).toEqual([]);
  });

  it("F-3: cleared-disposal guard throws when re-dispose still reports incomplete, and passes when it completes", async () => {
    await expect(
      assertClearedRealmDisposalSettled({ clearedDisposal: Promise.resolve(false), redispose: async () => false }),
    ).rejects.toThrow(/did not complete/);
    await expect(
      assertClearedRealmDisposalSettled({ clearedDisposal: Promise.resolve(false), redispose: async () => true }),
    ).resolves.toBeUndefined();
  });

  it("F-5: merged per-session collection audits telemetry-provided disable keys", () => {
    const fromTelemetry = collectMergedPerSessionDisableAttempts(
      { KANBANOS_DISABLE_REALM: "1", KANBANOS_DISABLE_CONNECTORS: "realm,swarm" },
      {},
    );
    expect(fromTelemetry.filter((a) => a.id === "realm")).toHaveLength(2);
    const fromApp = collectMergedPerSessionDisableAttempts({}, { kanbanos_disable_realm: "1" });
    expect(fromApp.filter((a) => a.id === "realm")).toHaveLength(1);
  });

  it("F-5: withPerSessionRealmPlugin never mutates the caller's options, so a reused object gains no stale plugin", () => {
    const plugin = { recordDisableAttempt: () => undefined } as never;
    const reused: { sessionId?: string; realmPlugin?: unknown } = {};
    const first = withPerSessionRealmPlugin(reused, plugin);
    expect(first.realmPlugin).toBe(plugin);
    expect("realmPlugin" in reused).toBe(false);
    const second = withPerSessionRealmPlugin(reused, undefined);
    expect("realmPlugin" in second).toBe(false);
    // F-5: passing `undefined` PRESERVES the existing plugin (pre-existing
    // spread-through contract — 'no per-session plugin to layer on'); only
    // CLEAR_PER_SESSION_REALM_PLUGIN deletes it.
    const preserved = withPerSessionRealmPlugin(first, undefined);
    expect(preserved.realmPlugin).toBe(plugin);
    const cleared = withPerSessionRealmPlugin(first, CLEAR_PER_SESSION_REALM_PLUGIN);
    expect("realmPlugin" in cleared).toBe(false);
    expect(first.realmPlugin).toBe(plugin);
    const hostPlugin = { recordDisableAttempt: () => undefined } as never;
    const hostOptions: { realmPlugin?: unknown } = { realmPlugin: hostPlugin };
    expect(withPerSessionRealmPlugin(hostOptions, undefined).realmPlugin).toBe(hostPlugin);
    expect(withPerSessionRealmPlugin(hostOptions, hostPlugin).realmPlugin).toBe(hostPlugin);
    expect(withPerSessionRealmPlugin(hostOptions, plugin).realmPlugin).toBe(plugin);
    expect(hostOptions.realmPlugin).toBe(hostPlugin);
  });
});
