#!/usr/bin/env node
/**
 * Fetches the pinned oh-my-pi reference checkout used by
 * scripts/gen-provider-catalog.mjs into .reference/oh-my-pi.
 *
 * The catalog generator verifies the checkout's content digests against the
 * pins in that script, so this only needs to place the right bytes on disk:
 * clone the upstream repository and check out the pinned commit. An existing
 * checkout is left untouched (re-running is a no-op); delete .reference/oh-my-pi
 * to force a fresh fetch.
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "..");
const TARGET = resolve(repositoryRoot, ".reference/oh-my-pi");
const REPOSITORY = "https://github.com/can1357/oh-my-pi";
const COMMIT = "16d329db66903ffacaf09dbe5855d89d45025f6b";

const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

if (await exists(resolve(TARGET, "catalog/src/models.json"))) {
  process.stdout.write(`oh-my-pi reference checkout already present at ${TARGET}\n`);
  process.exit(0);
}

await run("git", ["clone", "--quiet", REPOSITORY, TARGET], { cwd: dirname(TARGET) }).catch(
  async () => {
    // A partial/interrupted clone may leave a directory behind; retry once cleanly is
    // left to the operator — surface the failure instead of deleting anything.
    throw new Error(`git clone of ${REPOSITORY} into ${TARGET} failed`);
  },
);
await run("git", ["-C", TARGET, "checkout", "--quiet", COMMIT]);
process.stdout.write(`oh-my-pi reference checkout ready at ${TARGET} (${COMMIT})\n`);
