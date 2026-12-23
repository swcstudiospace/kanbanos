// F-3 exports check for the src-pointing subpath exports (@kanbanos/shared
// ./providerLoginRules, @kanbanos/ui ./board/linearIssueMove): phase8
// resolves them through the vitest src aliases in vitest.config.ts, which
// mask a broken exports-map target. This test instead resolves each
// subpath the way a real consumer does — native Node package resolution
// (createRequire, unaffected by vite aliases) must land on the file the
// exports map in that package.json declares, that file must exist, and
// importing the resolved file (absolute file URL, bypassing the aliases)
// must yield a callable runtime export phase8 relies on: an export that is
// merely named in source text but unloadable at load time fails the import.
// @kanbanos/bootstrap dist
// subpaths are covered by bootstrap-dist-exports.test.ts (built dist/, not src/).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
        const resolved = realpathSync(nodeRequire.resolve(`${packageName}${subpath.slice(1)}`));
        expect(resolved).toBe(declared);
      });

      it(`imports and calls runtime export ${runtimeExport} from the resolved file`, async () => {
        const declared = resolve(packageRoot, exportsTarget(packageRoot, subpath));
        const resolved = nodeRequire.resolve(`${packageName}${subpath.slice(1)}`);
        const mod = (await import(pathToFileURL(resolved).href)) as Record<string, unknown>;
        const fn = mod[runtimeExport];
        expect(typeof fn, `${runtimeExport} from ${resolved}`).toBe("function");
        if (runtimeExport === "classifyProviderLoginRule") {
          expect((fn as (entry: unknown) => unknown)({ login: { kind: "none" } })).toEqual({
            flow: "keyless",
            hooks: [],
          });
        } else if (runtimeExport === "moveLinkedLinearIssues") {
          const move = fn as (params: unknown) => Promise<unknown>;
          await expect(
            move({ column: "unclassified", linkedIssues: [], getToken: async () => "token" }),
          ).resolves.toEqual({ status: "illegal", reason: "column-not-mappable" });
          // Resolved-file (non-alias) validation: a done-column move queries
          // then updates with the mapped stateId and the caller token only
          // in the Authorization header; an unavailable state never writes.
          const calls: Array<{ variables: Record<string, unknown>; authorization?: string }> = [];
          const states = [
            { id: "s-todo", name: "Todo" },
            { id: "s-done", name: "Done" },
          ];
          const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: Record<string, unknown> };
            const variables = body.variables ?? {};
            calls.push({ variables, authorization: new Headers(init?.headers).get("authorization") ?? undefined });
            if (typeof variables.stateId === "string") {
              return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({ data: { issue: { id: "issue-1", team: { states: { nodes: states } } } } }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }) as typeof fetch;
          const moved = await move({
            column: "done",
            linkedIssues: [{ source: "linear", id: "SPE-1", identifier: "SPE-1" }],
            getToken: async () => "lin_api_test_token",
            fetchImpl,
          });
          expect(moved).toEqual({ status: "moved" });
          expect(calls.map((c) => c.variables)).toEqual([{ id: "SPE-1" }, { id: "issue-1", stateId: "s-done" }]);
          expect(calls.every((c) => c.authorization === "lin_api_test_token")).toBe(true);
          expect(JSON.stringify(moved)).not.toContain("lin_api_test_token");
        }
        expect(realpathSync(resolved)).toBe(realpathSync(declared));
      });
    });
  }
});
