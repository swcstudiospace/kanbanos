// The phase8 scenarios test resolves @kanbanos/bootstrap/* to src via vitest
// aliases, which cannot catch a broken/missing dist build for the new subpath
// exports. This test loads the files the package.json exports map declares
// (entry.import targets, resolved from the map itself — never hardcoded dist
// paths) so exports-map divergence from the intended entries fails here, and
// actually imports and calls the runtime values so a syntactically present
// but unloadable export cannot pass, and exercises the credential/tool
// validation matrix (endpoint/token/no-store-on-failure, toolkit toggle)
// against the built dist code consumers resolve — src-only coverage in
// phase8-scenarios.test.ts cannot catch a divergent dist build. A missing
// or partial dist fails the assertions below in any run that reaches them;
// local runs may opt out explicitly via KANBANOS_SKIP_BOOTSTRAP_DIST_CHECK=1
// (the exports-shape test always runs). Note: the cua-placeholder project
// is not part of the CI test job (ci.yml test runs architecture+engineering
// projects), so this guards local/aggregate runs rather than PR CI.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const bootstrapRoot = resolve(
  import.meta.dirname,
  "../../../apps/kanbanos-cli/packages/bootstrap",
);

const EXPECTED_EXPORTS = {
  "./muse-bridge-port": {
    types: "./dist/muse-bridge-port.d.ts",
    import: "./dist/muse-bridge-port.js",
  },
  "./kanbanos-protocol/toolkit": {
    types: "./dist/kanbanos-protocol/toolkit.d.ts",
    import: "./dist/kanbanos-protocol/toolkit.js",
  },
  "./kanbanos-protocol/server-types": {
    types: "./dist/kanbanos-protocol/server-types.d.ts",
    import: "./dist/kanbanos-protocol/server-types.js",
  },
} as const;

const NEW_SUBPATHS = Object.keys(EXPECTED_EXPORTS) as Array<keyof typeof EXPECTED_EXPORTS>;

const pkg = JSON.parse(readFileSync(resolve(bootstrapRoot, "package.json"), "utf8")) as {
  exports: Record<string, Record<string, string>>;
};

const distCheckOptOut =
  process.env.KANBANOS_SKIP_BOOTSTRAP_DIST_CHECK === "1" ||
  process.env.KANBANOS_SKIP_BOOTSTRAP_DIST_CHECK === "true";
const isCI = Boolean(process.env.CI) && process.env.CI !== "false";
// F-16: a missing/partial dist must fail loudly everywhere (the per-target
// existsSync assertions below are the point of this test), never silently
// skip — locally it previously passed green on an unloadable dist. The
// only skip is the explicit local opt-out, and it never applies in CI.
const skipDistTest = distCheckOptOut && !isCI;

const importTargetFile = (subpath: keyof typeof EXPECTED_EXPORTS): string => {
  const target = pkg.exports[subpath]?.import;
  expect(typeof target, `${subpath} import target`).toBe("string");
  return resolve(bootstrapRoot, target as string);
};

describe("@kanbanos/bootstrap dist subpath exports", () => {
  it("every new subpath export declares exactly the intended types + import targets", () => {
    for (const subpath of NEW_SUBPATHS) {
      expect(pkg.exports[subpath], `${subpath} export missing`).toEqual(EXPECTED_EXPORTS[subpath]);
    }
  });

  it.skipIf(skipDistTest)(
    "built dist files declared by the exports map exist and load callable runtime values — build @kanbanos/bootstrap first; KANBANOS_SKIP_BOOTSTRAP_DIST_CHECK=1 opts out",
    async () => {
      for (const subpath of NEW_SUBPATHS) {
        const entry = pkg.exports[subpath];
        for (const target of [entry?.types, entry?.import]) {
          expect(typeof target, `${subpath} target`).toBe("string");
          const file = resolve(bootstrapRoot, target as string);
          expect(existsSync(file), `missing built file ${file} — build @kanbanos/bootstrap first`).toBe(true);
        }
      }
      const serverTypes = (await import(pathToFileURL(importTargetFile("./kanbanos-protocol/server-types")).href)) as {
        ProtocolRequestError: new (code: number, message: string) => Error & { code: number };
        parseParams: (schema: { parse: (value: unknown) => unknown }, params: unknown) => unknown;
      };
      const protocolError = new serverTypes.ProtocolRequestError(-32602, "invalid");
      expect(protocolError).toBeInstanceOf(Error);
      expect(protocolError.code).toBe(-32602);
      expect(serverTypes.parseParams({ parse: (value) => value }, { ok: true })).toEqual({ ok: true });
      expect(() =>
        serverTypes.parseParams(
          {
            parse: () => {
              throw new Error("bad params");
            },
          },
          {},
        ),
      ).toThrow(expect.objectContaining({ code: -32602 }));

      // Dist muse-bridge-port validation (the code exports-map consumers
      // run): trim + Bearer on success/persist-on-200 only, and every
      // rejection path stores nothing and (pre-request cases) sends nothing.
      const museBridge = (await import(pathToFileURL(importTargetFile("./muse-bridge-port")).href)) as {
        createMuseBridgePort: (options: unknown) => {
          status: () => Promise<unknown>;
          connect: (params: { token: string; endpoint: string }) => Promise<{ ok: boolean; reason?: string }>;
        };
        MUSE_BRIDGE_ENDPOINT_KEY: string;
        MUSE_BRIDGE_TOKEN_KEY: string;
        MUSE_BRIDGE_VERIFIED_AT_KEY: string;
      };
      type DistFetch = (url: string, init?: RequestInit) => Promise<Response>;
      const makeDistPort = (fetchFn: DistFetch) => {
        const entries: Record<string, string | null> = {};
        const port = museBridge.createMuseBridgePort({
          store: {
            loadMany: async (keys: readonly string[]) =>
              Object.fromEntries(keys.map((key) => [key, entries[key] ?? null])),
            updateMany: async (next: Record<string, string | null>) => {
              Object.assign(entries, next);
            },
          },
          fetchFn,
          now: () => Date.parse("2026-12-22T00:00:00.000Z"),
        });
        return { entries, port };
      };
      await expect(makeDistPort(async () => new Response(null, { status: 200 })).port.status()).resolves.toEqual({
        connected: false,
      });
      const seen: Array<{ url: string; authorization?: string }> = [];
      const okPort = makeDistPort(async (url, init) => {
        seen.push({ url, authorization: new Headers(init?.headers).get("authorization") ?? undefined });
        return new Response(null, { status: 200 });
      });
      const okToken = "dist-bridge-token-for-test";
      const okResult = await okPort.port.connect({
        token: `  ${okToken}  `,
        endpoint: "  https://local.example.test/bridge  ",
      });
      expect(okResult.ok).toBe(true);
      expect(seen).toEqual([{ url: "https://local.example.test/bridge", authorization: `Bearer ${okToken}` }]);
      expect(okPort.entries[museBridge.MUSE_BRIDGE_ENDPOINT_KEY]).toBe("https://local.example.test/bridge");
      expect(okPort.entries[museBridge.MUSE_BRIDGE_TOKEN_KEY]).toBe(okToken);
      expect(okPort.entries[museBridge.MUSE_BRIDGE_VERIFIED_AT_KEY]).toBe("2026-12-22T00:00:00.000Z");
      expect(JSON.stringify(okResult)).not.toContain(okToken);
      await expect(okPort.port.status()).resolves.toMatchObject({
        connected: true,
        endpoint: "https://local.example.test/bridge",
      });
      // F-35: 单个尾随点是同一回环主机，localhost./127.0.0.1. 明文 http 应被接受。
      for (const loopbackEndpoint of ["http://localhost./bridge", "http://127.0.0.1./bridge"]) {
        const loopbackPort = makeDistPort(async () => new Response(null, { status: 200 }));
        await expect(loopbackPort.port.connect({ token: "tok", endpoint: loopbackEndpoint })).resolves.toMatchObject({
          ok: true,
        });
      }
      const endpoint = "https://local.example.test/bridge";
      const failureCases: Array<{
        name: string;
        params: { token: string; endpoint: string };
        respond: DistFetch;
        reason: string;
        fetches: number;
      }> = [
        {
          name: "userinfo endpoint",
          params: { token: "tok", endpoint: "https://user:pass@local.example.test/bridge" },
          respond: async () => new Response(null, { status: 200 }),
          reason: "invalid_endpoint",
          fetches: 0,
        },
        {
          name: "non-http(s) endpoint",
          params: { token: "tok", endpoint: "ftp://local.example.test/bridge" },
          respond: async () => new Response(null, { status: 200 }),
          reason: "invalid_endpoint",
          fetches: 0,
        },
        {
          name: "plaintext http to non-loopback endpoint",
          params: { token: "tok", endpoint: "http://local.example.test/bridge" },
          respond: async () => new Response(null, { status: 200 }),
          reason: "invalid_endpoint",
          fetches: 0,
        },
        {
          name: "plaintext ws to non-loopback endpoint",
          params: { token: "tok", endpoint: "ws://local.example.test/bridge" },
          respond: async () => new Response(null, { status: 200 }),
          reason: "invalid_endpoint",
          fetches: 0,
        },
        {
          name: "plaintext http to 127.-prefixed remote hostname",
          params: { token: "tok", endpoint: "http://127.evil.com/bridge" },
          respond: async () => new Response(null, { status: 200 }),
          reason: "invalid_endpoint",
          fetches: 0,
        },
        {
          name: "plaintext ws to 127.-prefixed remote hostname",
          params: { token: "tok", endpoint: "ws://127.evil.com/bridge" },
          respond: async () => new Response(null, { status: 200 }),
          reason: "invalid_endpoint",
          fetches: 0,
        },
        {
          name: "empty token",
          params: { token: "   ", endpoint },
          respond: async () => new Response(null, { status: 200 }),
          reason: "token_rejected",
          fetches: 0,
        },
        {
          name: "401",
          params: { token: "tok", endpoint },
          respond: async () => new Response(null, { status: 401 }),
          reason: "token_rejected",
          fetches: 1,
        },
        {
          name: "500",
          params: { token: "tok", endpoint },
          respond: async () => new Response(null, { status: 500 }),
          reason: "unexpected_response",
          fetches: 1,
        },
        {
          name: "network failure",
          params: { token: "tok", endpoint },
          respond: async () => {
            throw new Error("network down");
          },
          reason: "unreachable",
          fetches: 1,
        },
      ];
      for (const failure of failureCases) {
        let fetchCalls = 0;
        const { entries, port } = makeDistPort(async (url, init) => {
          fetchCalls += 1;
          return failure.respond(url, init);
        });
        await expect(port.connect(failure.params)).resolves.toMatchObject({ ok: false, reason: failure.reason });
        expect(fetchCalls, failure.name).toBe(failure.fetches);
        expect(entries, failure.name).toEqual({});
      }

      // Dist toolkit validation: no-port applies nothing, invalid tool is
      // rejected, and a real toggle on the dist code disables/enables.
      const toolkit = (await import(pathToFileURL(importTargetFile("./kanbanos-protocol/toolkit")).href)) as {
        getToolkitSnapshot: (
          context: unknown,
          params: unknown,
        ) => Promise<{ generatedAt: string; tools: Record<string, { status: unknown }> }>;
        toggleToolkitTool: (
          context: unknown,
          params: unknown,
        ) => Promise<{ applied: boolean; entry: { status: unknown } }>;
      };
      const snapshot = await toolkit.getToolkitSnapshot({}, {});
      expect(typeof snapshot.generatedAt).toBe("string");
      const toggled = await toolkit.toggleToolkitTool({}, { tool: "core", enabled: true, source: "test" });
      expect(toggled.applied).toBe(false);
      await expect(toolkit.toggleToolkitTool({}, { tool: "nope", enabled: true, source: "test" })).rejects.toThrow();
      const toolIds = ["core", "swarm", "substrate", "ultrathink", "realm"] as const;
      const checkedAt = "2026-12-22T00:00:00.000Z";
      const enabledTools = new Map<string, boolean>(toolIds.map((id) => [id, true]));
      const toggleSources = new Map<string, string>();
      const distSnapshot = () =>
        Object.fromEntries(
          toolIds.map((id) => [
            id,
            {
              manifest: {
                id,
                displayName: id,
                submodulePath: `connectors/${id}`,
                url: "",
                pinnedSha: "",
                license: "",
                runtimes: [],
                runtimeMinimums: {},
                builtin: true,
                removable: false,
                defaultEnabled: true,
                userToggleable: true,
                checkoutMarker: "",
                requiredPaths: [],
                codeCommands: [],
                commandDirs: [],
              },
              status: enabledTools.get(id)
                ? { state: "ready", reasons: [], checkedAt }
                : { state: "disabled", code: "disabled", reasons: [], checkedAt, toggleSource: toggleSources.get(id) },
              surface: { slashCommands: [] },
            },
          ]),
        );
      const distContext = {
        toolkit: {
          snapshot: async () => distSnapshot(),
          toggle: async (id: string, next: boolean, source: string) => {
            enabledTools.set(id, next);
            if (next) toggleSources.delete(id);
            else toggleSources.set(id, source);
            return distSnapshot();
          },
        },
      };
      const off = await toolkit.toggleToolkitTool(distContext, { tool: "swarm", enabled: false, source: "dist-test" });
      expect(off).toMatchObject({ applied: true, entry: { status: { state: "disabled", source: "dist-test" } } });
      const afterOff = await toolkit.getToolkitSnapshot(distContext, {});
      expect(afterOff.tools.swarm?.status).toEqual({ state: "disabled", source: "dist-test" });
      const on = await toolkit.toggleToolkitTool(distContext, { tool: "swarm", enabled: true, source: "dist-test" });
      expect(on).toMatchObject({ applied: true, entry: { status: { state: "ready" } } });
    },
  );
});
