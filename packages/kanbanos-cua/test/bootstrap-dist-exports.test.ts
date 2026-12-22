// The phase8 scenarios test resolves @kanbanos/bootstrap/* to src via vitest
// aliases, which cannot catch a broken/missing dist build for the new subpath
// exports. This test loads the files the package.json exports map declares
// (entry.import targets, resolved from the map itself — never hardcoded dist
// paths) so exports-map divergence from the intended entries fails here, and
// actually imports and calls the runtime values so a syntactically present
// but unloadable export cannot pass. A missing dist fails everywhere (the
// per-target assertions below always run) prompting a build of
// @kanbanos/bootstrap; KANBANOS_SKIP_BOOTSTRAP_DIST_CHECK=1 is the explicit
// opt-out. The exports-shape test always runs.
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
// Only the explicit opt-out skips: an absent or partial dist fails locally
// (prompting a build) instead of being silently skipped outside CI.
const skipDistTest = distCheckOptOut;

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

      const museBridge = (await import(pathToFileURL(importTargetFile("./muse-bridge-port")).href)) as {
        createMuseBridgePort: (options: unknown) => { status: () => Promise<unknown> };
      };
      const port = museBridge.createMuseBridgePort({
        store: {
          loadMany: async () => ({}),
          updateMany: async () => undefined,
        },
        fetchFn: async () => new Response(null, { status: 200 }),
      });
      await expect(port.status()).resolves.toEqual({ connected: false });

      const toolkit = (await import(pathToFileURL(importTargetFile("./kanbanos-protocol/toolkit")).href)) as {
        getToolkitSnapshot: (context: unknown, params: unknown) => Promise<{ generatedAt: string }>;
        toggleToolkitTool: (context: unknown, params: unknown) => Promise<{ applied: boolean }>;
      };
      const snapshot = await toolkit.getToolkitSnapshot({}, {});
      expect(typeof snapshot.generatedAt).toBe("string");
      const toggled = await toolkit.toggleToolkitTool({}, { tool: "core", enabled: true, source: "test" });
      expect(toggled.applied).toBe(false);
    },
  );
});
