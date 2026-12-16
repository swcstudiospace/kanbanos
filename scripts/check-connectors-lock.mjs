#!/usr/bin/env node
/**
 * Verifies connectors/connectors.lock.json against the repository: every connector must be a git
 * submodule (gitlink) at the pinned SHA with the locked URL in .gitmodules. Fails on any drift so a
 * submodule can only move through a deliberate bump (scripts/bump-connectors.mjs).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

const lock = JSON.parse(readFileSync(join(root, "connectors/connectors.lock.json"), "utf8"));
const problems = [];
for (const connector of lock.connectors) {
  const staged = git("ls-files", "-s", "--", connector.submodulePath).trim();
  const match = /^160000 ([0-9a-f]{40}) 0\t/.exec(staged);
  if (match === null) {
    problems.push(`${connector.id}: ${connector.submodulePath} is not a submodule gitlink`);
    continue;
  }
  if (match[1] !== connector.pinnedSha) {
    problems.push(
      `${connector.id}: gitlink ${match[1].slice(0, 12)} != lock ${connector.pinnedSha.slice(0, 12)}`,
    );
  }
  let url = "";
  try {
    url = git(
      "config",
      "--file",
      ".gitmodules",
      "--get",
      `submodule.${connector.submodulePath}.url`,
    ).trim();
  } catch {
    problems.push(`${connector.id}: no .gitmodules entry for ${connector.submodulePath}`);
    continue;
  }
  if (url !== connector.url)
    problems.push(`${connector.id}: .gitmodules url ${url} != lock ${connector.url}`);
}
const submodulePaths = git(
  "config",
  "--file",
  ".gitmodules",
  "--get-regexp",
  "^submodule\\..*\\.path$",
)
  .split("\n")
  .filter(Boolean)
  .map((line) => line.split(" ")[1])
  .filter((path) => path.startsWith("connectors/"));
for (const path of submodulePaths) {
  if (!lock.connectors.some((c) => c.submodulePath === path))
    problems.push(`${path}: submodule not listed in the lock file`);
}
if (problems.length > 0) {
  console.error(`check-connectors-lock: ${problems.length} problem(s)\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`check-connectors-lock: ok (${lock.connectors.length} connectors pinned)`);
