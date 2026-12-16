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

// Phase 1: initialise checkouts (restoring the current pin) and fetch. No pin, index entry or lock text
// changes here, so a failure in this phase leaves nothing to roll back.
const plan = [];
for (const connector of lock.connectors) {
  if (wanted.size > 0 && !wanted.has(connector.id)) continue;
  const dir = join(root, connector.submodulePath);
  run(root, "submodule", "update", "--init", "--recursive", "--", connector.submodulePath);
  // FETCH_HEAD, not origin/main: a fetch of a named branch does not reliably update the tracking ref
  // (shallow or single-branch clones), and a stale ref would silently bump to an old commit.
  run(dir, "fetch", "--quiet", "origin", "main");
  const target = run(dir, "rev-parse", "FETCH_HEAD");
  if (target === connector.pinnedSha) {
    console.log(`${connector.id}: already at ${target.slice(0, 12)}`);
    continue;
  }
  const count = run(dir, "rev-list", "--count", `${connector.pinnedSha}..${target}`);
  plan.push({ connector, dir, target, count });
}

// Phase 2: apply gitlinks and write the lock. Any failure (including a failed lock write) rolls every
// applied connector back to its previous pin and restores the lock text, so the index and
// connectors.lock.json never disagree. Rollback is best-effort per connector and reports what it could not undo.
const originalLockText = readFileSync(lockPath, "utf8");
const applied = [];
try {
  for (const entry of plan) {
    applied.push(entry); // before the work, so a partial step (checkout done, add failed) is also rolled back
    run(entry.dir, "checkout", "--quiet", entry.target);
    // Nested submodules (Core: gsd-core, plugins) must follow the new pin or local probes diverge from CI.
    run(entry.dir, "submodule", "update", "--init", "--recursive");
    run(root, "add", "--", entry.connector.submodulePath);
  }
  const next = structuredClone(lock);
  for (const { connector, target } of plan)
    next.connectors.find((c) => c.id === connector.id).pinnedSha = target;
  writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
} catch (error) {
  const failures = [];
  for (const entry of [...applied].reverse()) {
    try {
      run(entry.dir, "checkout", "--quiet", entry.connector.pinnedSha);
      run(entry.dir, "submodule", "update", "--init", "--recursive");
      run(root, "add", "--", entry.connector.submodulePath);
    } catch (rollbackError) {
      failures.push(
        `${entry.connector.id}: ${rollbackError instanceof Error ? rollbackError.message : rollbackError}`,
      );
    }
  }
  try {
    writeFileSync(lockPath, originalLockText);
  } catch (restoreError) {
    failures.push(`lock: ${restoreError instanceof Error ? restoreError.message : restoreError}`);
  }
  console.error(`bump failed: ${error instanceof Error ? error.message : error}`);
  console.error(
    failures.length === 0
      ? `rolled back ${applied.length} connector(s) and restored the lock`
      : `ROLLBACK INCOMPLETE, fix by hand (git submodule update; git checkout connectors/connectors.lock.json):\n${failures.join("\n")}`,
  );
  process.exit(1);
}
for (const { connector, target, count } of plan) {
  console.log(
    `${connector.id}: ${connector.pinnedSha.slice(0, 12)} -> ${target.slice(0, 12)} (${count} commits)`,
  );
}
console.log(
  plan.length === 0
    ? "no connector changed"
    : `${plan.length} connector(s) bumped; run node scripts/check-connectors-lock.mjs and the connector tests, then open a PR`,
);
