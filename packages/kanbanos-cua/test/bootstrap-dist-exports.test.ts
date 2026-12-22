// F-4 build check: the phase8 scenarios test resolves @kanbanos/bootstrap/*
// to src via vitest aliases, which cannot catch a broken/missing dist build
// for the new subpath exports. This test exercises the built dist directly
// (relative dist path, bypassing the aliases) and pins the exports map shape,
// so a missing/broken bootstrap build fails here instead of passing silently.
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

describe("@kanbanos/bootstrap dist subpath exports", () => {
  it("every new subpath export declares types + import targets under dist/", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(bootstrapRoot, "package.json"), "utf8"),
    ) as { exports: Record<string, Record<string, string>> };
    for (const subpath of NEW_SUBPATHS) {
      const entry = pkg.exports[subpath];
      expect(entry, `${subpath} export missing`).toBeDefined();
      expect(entry?.types, `${subpath} types target`).toMatch(/^\.\/dist\/.+\.d\.ts$/);
      expect(entry?.import, `${subpath} import target`).toMatch(/^\.\/dist\/.+\.js$/);
    }
  });

  it("built dist files exist and load runtime values (server-types has runtime exports)", async () => {
    const serverTypesDist = resolve(bootstrapRoot, "dist/kanbanos-protocol/server-types.js");
    const museBridgeDist = resolve(bootstrapRoot, "dist/muse-bridge-port.js");
    const toolkitDist = resolve(bootstrapRoot, "dist/kanbanos-protocol/toolkit.js");
    for (const file of [serverTypesDist, museBridgeDist, toolkitDist]) {
      expect(existsSync(file), `missing built file ${file} — build @kanbanos/bootstrap first`).toBe(true);
    }
    const serverTypes = (await import(pathToFileURL(serverTypesDist).href)) as Record<string, unknown>;
    expect(typeof serverTypes.ProtocolRequestError).toBe("function");
    expect(typeof serverTypes.parseParams).toBe("function");
    const museBridge = (await import(pathToFileURL(museBridgeDist).href)) as Record<string, unknown>;
    expect(typeof museBridge.createMuseBridgePort).toBe("function");
    const toolkit = (await import(pathToFileURL(toolkitDist).href)) as Record<string, unknown>;
    expect(typeof toolkit.getToolkitSnapshot).toBe("function");
    expect(typeof toolkit.toggleToolkitTool).toBe("function");
  });
});
