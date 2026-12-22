// F-3 exports check for the src-pointing subpath exports (@kanbanos/shared
// ./providerLoginRules, @kanbanos/ui ./board/linearIssueMove): phase8
// resolves them through the vitest src aliases in vitest.config.ts, which
// mask a broken exports-map target. This test instead resolves each
// subpath the way a real consumer does — native Node package resolution
// (createRequire, unaffected by vite aliases) must land on the file the
// exports map in that package.json declares, and that file must exist and
// declare the runtime export phase8 relies on. @kanbanos/bootstrap dist
// subpaths are covered by bootstrap-dist-exports.test.ts (built dist/, not src/).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const nodeRequire = createRequire(import.meta.url);

interface PackageExportCase {
  readonly packageName: string;
  readonly packageRoot: string;
  readonly subpath: string;
  readonly runtimeExport: string;
}

const CASES: readonly PackageExportCase[] = [
  {
    packageName: "@kanbanos/shared",
    packageRoot: resolve(import.meta.dirname, "../../shared"),
    subpath: "./providerLoginRules",
    runtimeExport: "classifyProviderLoginRule",
  },
  {
    packageName: "@kanbanos/ui",
    packageRoot: resolve(import.meta.dirname, "../../ui"),
    subpath: "./board/linearIssueMove",
    runtimeExport: "moveLinkedLinearIssues",
  },
];

function exportsTarget(pkgRoot: string, subpath: string): string {
  const pkgPath = resolve(pkgRoot, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    exports?: Record<string, unknown>;
  };
  const entry = pkg.exports?.[subpath];
  if (typeof entry === "string") return entry;
  if (entry !== null && typeof entry === "object") {
    const record = entry as Record<string, unknown>;
    for (const key of ["import", "default", "types"]) {
      const value = record[key];
      if (typeof value === "string") return value;
    }
  }
  throw new Error(`${subpath} export missing or has no file target in ${pkgPath}`);
}

describe("src subpath exports resolve through package resolution (non-alias)", () => {
  for (const { packageName, packageRoot, subpath, runtimeExport } of CASES) {
    describe(`${packageName}${subpath.slice(1)}`, () => {
      it("exports-map target exists on disk", () => {
        const target = resolve(packageRoot, exportsTarget(packageRoot, subpath));
        expect(existsSync(target), `missing exports target ${target}`).toBe(true);
      });

      it("native Node resolution lands on the exports-map target (vitest aliases bypassed)", () => {
        const declared = realpathSync(resolve(packageRoot, exportsTarget(packageRoot, subpath)));
        const resolved = realpathSync(nodeRequire.resolve(`${packageName}${subpath}`));
        expect(resolved).toBe(declared);
      });

      it(`resolved file declares runtime export ${runtimeExport}`, () => {
        const target = resolve(packageRoot, exportsTarget(packageRoot, subpath));
        const source = readFileSync(target, "utf8");
        expect(source).toMatch(
          new RegExp(`export\\s+(async\\s+)?(function|const)\\s+${runtimeExport}\\b`),
        );
      });
    });
  }
});
