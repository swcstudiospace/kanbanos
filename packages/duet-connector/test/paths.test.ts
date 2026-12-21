import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathRefusedError, isInside, resolveFileInRepo, resolveRepo } from "../src/paths.js";

let base: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "duet-paths-"));
  await mkdir(join(base, "allowed", "repo-a"), { recursive: true });
  await mkdir(join(base, "outside", "repo-b"), { recursive: true });
  await writeFile(join(base, "allowed", "file.txt"), "x");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("isInside", () => {
  it("accepts the root itself and its children", () => {
    expect(isInside("/srv/root", "/srv/root")).toBe(true);
    expect(isInside("/srv/root", "/srv/root/child")).toBe(true);
  });

  it("refuses siblings and names that only share a prefix", () => {
    expect(isInside("/srv/root", "/srv/root-other")).toBe(false);
    expect(isInside("/srv/root", "/srv/rootx/child")).toBe(false);
    expect(isInside("/srv/root", "/srv")).toBe(false);
  });

  it("refuses a name that starts with two dots", () => {
    expect(isInside("/srv/root", "/srv/root/..data")).toBe(true);
    expect(isInside("/srv/root", "/srv/root/../escape")).toBe(false);
  });
});

describe("resolveRepo", () => {
  it("returns the real path of a repository under a root", async () => {
    const resolved = await resolveRepo(join(base, "allowed", "repo-a"), [join(base, "allowed")]);
    expect(resolved).toMatch(/repo-a$/);
  });

  it("refuses a repository outside every root before any process starts", async () => {
    await expect(
      resolveRepo(join(base, "outside", "repo-b"), [join(base, "allowed")]),
    ).rejects.toThrow(PathRefusedError);
  });

  it("refuses a symlink that escapes the root", async () => {
    await symlink(join(base, "outside", "repo-b"), join(base, "allowed", "escape"));
    await expect(
      resolveRepo(join(base, "allowed", "escape"), [join(base, "allowed")]),
    ).rejects.toThrow(/outside every root/);
  });

  it("refuses a relative path, an empty value and a file", async () => {
    await expect(resolveRepo("relative", [base])).rejects.toThrow(/absolute/);
    await expect(resolveRepo("", [base])).rejects.toThrow(/non-empty/);
    await expect(resolveRepo(join(base, "allowed", "file.txt"), [base])).rejects.toThrow(
      /directory/,
    );
  });

  it("refuses when no roots are configured", async () => {
    await expect(resolveRepo(join(base, "allowed", "repo-a"), [])).rejects.toThrow(
      /DUET_REPO_ROOTS/,
    );
  });

  it("refuses a missing repository without echoing its path", async () => {
    const missing = join(base, "allowed", "missing");
    const error = await resolveRepo(missing, [join(base, "allowed")]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PathRefusedError);
    expect((error as Error).message).not.toContain(missing);
  });
});

describe("resolveFileInRepo", () => {
  it("returns the real path of a regular file inside the repository", async () => {
    const repo = join(base, "allowed", "repo-a");
    await writeFile(join(repo, "changed.txt"), "src/a.ts\n");
    const resolved = await resolveFileInRepo(join(repo, "changed.txt"), repo);
    expect(resolved).toBe(join(repo, "changed.txt"));
  });

  it("refuses a file outside the repository, even under the same root", async () => {
    const repo = join(base, "allowed", "repo-a");
    await expect(resolveFileInRepo(join(base, "allowed", "file.txt"), repo)).rejects.toThrow(
      /outside the repository/,
    );
  });

  it("refuses a symlink inside the repository that points outside it", async () => {
    const repo = join(base, "allowed", "repo-a");
    await symlink(join(base, "allowed", "file.txt"), join(repo, "link.txt"));
    await expect(resolveFileInRepo(join(repo, "link.txt"), repo)).rejects.toThrow(
      /outside the repository/,
    );
  });

  it("refuses a directory, a relative path, an empty value and a missing file", async () => {
    const repo = join(base, "allowed", "repo-a");
    await expect(resolveFileInRepo(repo, repo)).rejects.toThrow(/regular file/);
    await expect(resolveFileInRepo("changed.txt", repo)).rejects.toThrow(/absolute/);
    await expect(resolveFileInRepo("", repo)).rejects.toThrow(/non-empty/);
    await expect(resolveFileInRepo(join(repo, "nope.txt"), repo)).rejects.toThrow(/does not exist/);
  });
});
