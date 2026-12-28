import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CONNECTOR_BUNDLE_FILES,
  stageConnectors,
  verifyStagedConnectors,
} from "../scripts/connectors-package-assets.mjs";

let root: string;
let repoRoot: string;
let resourcesDir: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function commit(directory: string, files: readonly string[]): Promise<string> {
  await mkdir(directory, { recursive: true });
  git(directory, "init", "-q");
  for (const file of files) await put(join(directory, file), `${file}\n`);
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "pin");
  return git(directory, "rev-parse", "HEAD");
}

/** 每个清单项造一个文件；core 的 gsd-core 与 plugins 按真实布局做成嵌套子模块。 */
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "kbn-connectors-"));
  repoRoot = join(root, "repo");
  resourcesDir = join(root, "resources");
  const connectors = [];
  for (const [id, include] of Object.entries(CONNECTOR_BUNDLE_FILES)) {
    const directory = join(repoRoot, "connectors", id);
    const files = (include as string[]).map((item) => (item.endsWith("/") ? `${item}a.md` : item));
    const nested = id === "core" ? ["gsd-core", "plugins"] : [];
    for (const name of nested) {
      await commit(
        join(directory, name),
        files.filter((file) => file.startsWith(`${name}/`)).map((f) => f.slice(name.length + 1)),
      );
    }
    const own = files.filter((file) => !nested.some((name) => file.startsWith(`${name}/`)));
    const extra = id === "ultrathink" ? ["src/a.test.ts", "src/fixtures/b.json", "docs/c.md"] : [];
    const pinnedSha = await commit(directory, [...own, ...extra]);
    connectors.push({
      id,
      submodulePath: `connectors/${id}`,
      pinnedSha,
      checkoutMarker: "LICENSE",
      requiredPaths: [],
      codeCommands: [],
      commandDirs: [],
    });
  }
  await put(join(repoRoot, "connectors/connectors.lock.json"), JSON.stringify({ connectors }));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const stage = () => stageConnectors({ repoRoot, outDir: join(resourcesDir, "connectors") });
const verify = () => verifyStagedConnectors({ repoRoot, resourcesDir });
const staged = (path: string) => join(resourcesDir, "connectors", path);

describe("connector packaging", () => {
  it("stages the pinned tree only, including nested submodules", async () => {
    await put(join(repoRoot, "connectors/realm/LICENSE"), "edited\n");
    await put(join(repoRoot, "connectors/realm/adapters/.env"), "SECRET=1\n");
    stage();
    expect(await readFile(staged("realm/LICENSE"), "utf8")).toBe("LICENSE\n");
    expect(existsSync(staged("realm/adapters/.env"))).toBe(false);
    expect(existsSync(staged("core/gsd-core/skills/a.md"))).toBe(true);
    for (const excluded of ["src/a.test.ts", "src/fixtures/b.json", "docs/c.md"]) {
      expect(existsSync(staged(`ultrathink/${excluded}`))).toBe(false);
    }
    expect(verify()).toEqual([]);
  });

  it("reports altered, added and missing packaged files", async () => {
    stage();
    await writeFile(staged("swarm/agents.json"), "tampered");
    await put(staged("realm/extra.txt"), "x");
    await rm(staged("substrate/LICENSE"));
    const problems = verify().join("\n");
    expect(problems).toContain("connectors/swarm:");
    expect(problems).toContain("connectors/realm:");
    expect(problems).toContain("connectors/substrate/LICENSE: missing");
  });

  it("fails on a submodule that is not checked out instead of reading the enclosing repository", async () => {
    git(repoRoot, "init", "-q");
    const dotGit = join(repoRoot, "connectors/substrate/.git");
    await rm(dotGit, { recursive: true, force: true });
    expect(stage).toThrow(/connectors\/substrate is not checked out/);
  });
});
