#!/usr/bin/env node
/**
 * Deliberate connector upgrade: fetches origin/main of each (or the named) connector submodule, moves the
 * gitlink to that commit and rewrites the pin in connectors/connectors.lock.json. It never edits
 * submodule contents and never commits; review the diff and open a PR.
 *   node scripts/bump-connectors.mjs [id ...]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const lockPath = join(root, "connectors/connectors.lock.json");
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const wanted = new Set(process.argv.slice(2));
for (const id of wanted) {
  if (!lock.connectors.some((c) => c.id === id)) {
    console.error(`unknown connector id: ${id}`);
    process.exit(2);
  }
}

// Phase 1 (read-only): resolve every target before touching anything, so a failure cannot leave a
// half-applied bump.
const plan = [];
for (const connector of lock.connectors) {
  if (wanted.size > 0 && !wanted.has(connector.id)) continue;
  const dir = join(root, connector.submodulePath);
  run(root, "submodule", "update", "--init", "--recursive", "--", connector.submodulePath);
  run(dir, "fetch", "--quiet", "origin", "main");
  const target = run(dir, "rev-parse", "origin/main");
  if (target === connector.pinnedSha) {
    console.log(`${connector.id}: already at ${target.slice(0, 12)}`);
    continue;
  }
  const count = run(dir, "rev-list", "--count", `${connector.pinnedSha}..${target}`);
  plan.push({ connector, dir, target, count });
}

// Phase 2: apply gitlinks; if any step fails, roll every applied connector back to its previous pin so
// the index never disagrees with connectors.lock.json. The lock is written once, last, and only on change.
const applied = [];
try {
  for (const entry of plan) {
    applied.push(entry); // before the work, so a partial step (checkout done, add failed) is also rolled back
    run(entry.dir, "checkout", "--quiet", entry.target);
    run(root, "add", "--", entry.connector.submodulePath);
  }
} catch (error) {
  for (const entry of applied.reverse()) {
    run(entry.dir, "checkout", "--quiet", entry.connector.pinnedSha);
    run(root, "add", "--", entry.connector.submodulePath);
  }
  console.error(
    `bump failed, rolled back ${applied.length} connector(s): ${error instanceof Error ? error.message : error}`,
  );
  process.exit(1);
}
for (const { connector, target, count } of plan) {
  console.log(
    `${connector.id}: ${connector.pinnedSha.slice(0, 12)} -> ${target.slice(0, 12)} (${count} commits)`,
  );
  connector.pinnedSha = target;
}
if (plan.length > 0) writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
console.log(
  plan.length === 0
    ? "no connector changed"
    : `${plan.length} connector(s) bumped; run node scripts/check-connectors-lock.mjs and the connector tests, then open a PR`,
);
