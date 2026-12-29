import { describe, expect, it } from "vitest";

import { normalizeCommandName, parseFrontmatter } from "../src/adapter.js";
import { adapterFor, fakeDeps, SHA } from "./helpers.js";

const ctx = { repoRoot: "/repo", signal: new AbortController().signal };
const marker = "/repo/connectors/core/marker.txt";

describe("connector adapter probe", () => {
  it("is unavailable with a remediation when the submodule is not checked out", async () => {
    const status = await adapterFor("core", fakeDeps({ files: new Map() })).probe(ctx);
    expect(status.state).toBe("unavailable");
    expect(status.reasons[0]).toContain("not checked out");
    expect(status.remediation).toContain("git submodule update --init --recursive");
  });

  it("is unavailable when a nested submodule is not initialised, even though the marker exists", async () => {
    const deps = fakeDeps({ files: new Map([[marker, ""]]) }, { "git rev-parse": { code: 0, stdout: SHA }, "node --version": { code: 0, stdout: "v24.1.0" } });
    const status = await adapterFor("core", deps, { requiredPaths: ["gsd-core/commands/gsd/add-tests.md"] }).probe(ctx);
    expect(status.state).toBe("unavailable");
    expect(status.reasons[0]).toContain("gsd-core/commands/gsd/add-tests.md");
  });

  it("reports version_mismatch when the checkout differs from the pin", async () => {
    const deps = fakeDeps(
      { files: new Map([[marker, ""], ["/repo/connectors/core/.git", ""]]) },
      { "git rev-parse": { code: 0, stdout: `${"c".repeat(40)}\n` } },
    );
    const status = await adapterFor("core", deps).probe(ctx);
    expect(status.state).toBe("version_mismatch");
    expect(status.reasons[0]).toContain("pins");
  });

  it("judges a bundled copy by its receipt, never by an enclosing repository's HEAD", async () => {
    const probe = async (sha: string) => {
      const files = new Map([
        [marker, ""],
        ["/repo/connectors/connectors.bundle.json", JSON.stringify({ connectors: { core: { sha } } })],
      ]);
      const deps = fakeDeps(
        { files },
        { "git rev-parse": { code: 0, stdout: `${"c".repeat(40)}\n` }, "node --version": { code: 0, stdout: "v24.1.0" } },
      );
      return adapterFor("core", deps).probe(ctx);
    };
    expect((await probe(SHA)).state).toBe("ready");
    const stale = await probe("b".repeat(40));
    expect(stale).toMatchObject({ state: "version_mismatch", remediation: "Reinstall KanbanOS." });
  });

  it("is ready when the pin matches and every runtime is present", async () => {
    const deps = fakeDeps(
      { files: new Map([[marker, ""]]) },
      { "git rev-parse": { code: 0, stdout: SHA }, "node --version": { code: 0, stdout: "v24.1.0" } },
    );
    const status = await adapterFor("core", deps).probe(ctx);
    expect(status).toMatchObject({ state: "ready", reasons: [] });
  });

  it("is degraded when only some runtimes are missing and unavailable when all are", async () => {
    const files = new Map([[marker, ""]]);
    const some = fakeDeps({ files }, { "git rev-parse": { code: 0, stdout: SHA }, "node --version": { code: 0, stdout: "v24.1.0" } });
    expect((await adapterFor("core", some, { runtimes: ["node", "bun"] }).probe(ctx)).state).toBe("degraded");
    const none = fakeDeps({ files }, { "git rev-parse": { code: 0, stdout: SHA } });
    const status = await adapterFor("core", none, { runtimes: ["node", "bun"] }).probe(ctx);
    expect(status.state).toBe("unavailable");
    expect(status.reasons).toHaveLength(2);
  });

  it("applies the connector's own runtime minimum", async () => {
    const deps = fakeDeps(
      { files: new Map([[marker, ""]]) },
      { "git rev-parse": { code: 0, stdout: SHA }, "node --version": { code: 0, stdout: "v22.13.0" } },
    );
    const strict = await adapterFor("core", deps, { runtimeMinimums: { node: "24.0" } }).probe(ctx);
    expect(strict.state).toBe("unavailable");
    expect(strict.reasons[0]).toContain("24.0.0 or newer is required");
  });

  it("does not fail when git is unavailable (packaged build without .git)", async () => {
    const deps = fakeDeps({ files: new Map([[marker, ""]]) }, { "node --version": { code: 0, stdout: "v24.1.0" } });
    expect((await adapterFor("core", deps).probe(ctx)).state).toBe("ready");
  });
});

describe("connector adapter surface", () => {
  it("discovers markdown commands, normalizes gsd:name and merges code-registered commands", async () => {
    const files = new Map([
      ["/repo/connectors/core/cmds/add-tests.md", "---\nname: gsd:add-tests\ndescription: Generate tests\n---\nbody"],
      ["/repo/connectors/core/cmds/gsd-poteto.md", '---\nname: gsd-poteto\ndescription: "Run phases"\n---\n'],
      ["/repo/connectors/core/cmds/notes.txt", "ignored"],
      ["/repo/connectors/core/cmds/plain.md", "no frontmatter"],
    ]);
    const adapter = adapterFor("core", fakeDeps({ files }), {
      commandDirs: ["cmds"],
      codeCommands: [{ name: "/swarm", source: "x.ts" }],
    });
    const { slashCommands } = await adapter.surface(ctx);
    expect(slashCommands.map((c) => c.name)).toEqual(["gsd-add-tests", "gsd-poteto", "plain", "swarm"]);
    expect(slashCommands.find((c) => c.name === "gsd-poteto")?.description).toBe("Run phases");
  });

  it("an unreadable command file is skipped, not fatal", async () => {
    const deps = fakeDeps({ files: new Map([["/repo/connectors/core/cmds/a.md", "---\nname: a\n---"]]) });
    const broken = { ...deps, readText: async () => { throw new Error("EACCES"); } };
    const { slashCommands } = await adapterFor("core", broken, { commandDirs: ["cmds"] }).surface(ctx);
    expect(slashCommands).toEqual([]);
  });
});

describe("frontmatter helpers", () => {
  it("parses only the leading block and truncates long descriptions", () => {
    expect(parseFrontmatter("name: x")).toEqual({});
    expect(parseFrontmatter(`---\ndescription: ${"d".repeat(300)}\n---\nname: late`).description).toHaveLength(200);
  });

  it("normalizes slashes and colons", () => {
    expect(normalizeCommandName("/gsd:plan-phase")).toBe("gsd-plan-phase");
  });
});
