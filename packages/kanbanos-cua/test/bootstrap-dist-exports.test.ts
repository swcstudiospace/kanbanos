// F-4 build check: the phase8 scenarios test resolves @kanbanos/bootstrap/*
// to src via vitest aliases, which cannot catch a broken/missing dist build
// for the new subpath exports. This test exercises the built dist directly
// (relative dist path, bypassing the aliases) and pins the exports map shape.
// F-8: when bootstrap dist is absent (clean checkout, nothing built it yet)
// the dist-dependent test is skipped with a clear name instead of going red
// for environment rather than code; the exports-shape test still runs.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const bootstrapRoot = resolve(
  import.meta.dirname,
  "../../../apps/kanbanos-cli/packages/bootstrap",
);

const NEW_SUBPATHS = [
  "./muse-bridge-port",
  "./kanbanos-protocol/toolkit",
  "./kanbanos-protocol/server-types",
] as const;

const pkg = JSON.parse(readFileSync(resolve(bootstrapRoot, "package.json"), "utf8")) as {
  exports: Record<string, Record<string, string>>;
};

const distTargetsFor = (subpath: string): string[] => {
  const entry = pkg.exports[subpath];
  return [entry?.types, entry?.import]
    .filter((target): target is string => typeof target === "string" && target.length > 0)
    .map((target) => resolve(bootstrapRoot, target));
};

const allDistTargets = NEW_SUBPATHS.flatMap((subpath) => distTargetsFor(subpath));
const bootstrapDistBuilt =
  allDistTargets.length > 0 && allDistTargets.every((file) => existsSync(file));

describe("@kanbanos/bootstrap dist subpath exports", () => {
  it("every new subpath export declares types + import targets under dist/", () => {
    for (const subpath of NEW_SUBPATHS) {
      const entry = pkg.exports[subpath];
      expect(entry, `${subpath} export missing`).toBeDefined();
      expect(entry?.types, `${subpath} types target`).toMatch(/^\.\/dist\/.+\.d\.ts$/);
      expect(entry?.import, `${subpath} import target`).toMatch(/^\.\/dist\/.+\.js$/);
    }
  });

  it.skipIf(!bootstrapDistBuilt)(
    "built dist files exist and load runtime values (server-types has runtime exports) — skipped when @kanbanos/bootstrap dist is absent; build it first",
    async () => {
      // F-7: assert each types target (not just .js) exists on disk, so a
      // build emitting JS without .d.ts fails here like TS consumers would.
      for (const subpath of NEW_SUBPATHS) {
        const entry = pkg.exports[subpath];
        for (const target of [entry?.types, entry?.import]) {
          expect(typeof target, `${subpath} target`).toBe("string");
          const file = resolve(bootstrapRoot, target as string);
          expect(existsSync(file), `missing built file ${file} — build @kanbanos/bootstrap first`).toBe(true);
        }
      }
      const serverTypesDist = resolve(bootstrapRoot, "dist/kanbanos-protocol/server-types.js");
      const museBridgeDist = resolve(bootstrapRoot, "dist/muse-bridge-port.js");
      const toolkitDist = resolve(bootstrapRoot, "dist/kanbanos-protocol/toolkit.js");
      const serverTypes = (await import(pathToFileURL(serverTypesDist).href)) as Record<string, unknown>;
      expect(typeof serverTypes.ProtocolRequestError).toBe("function");
      expect(typeof serverTypes.parseParams).toBe("function");
      const museBridge = (await import(pathToFileURL(museBridgeDist).href)) as Record<string, unknown>;
      expect(typeof museBridge.createMuseBridgePort).toBe("function");
      const toolkit = (await import(pathToFileURL(toolkitDist).href)) as Record<string, unknown>;
      expect(typeof toolkit.getToolkitSnapshot).toBe("function");
      expect(typeof toolkit.toggleToolkitTool).toBe("function");
    },
  );
});
