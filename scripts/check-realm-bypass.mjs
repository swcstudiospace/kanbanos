#!/usr/bin/env node
/**
 * Realm bypass guard (spec: specs/realm/realm-isolation.md, seam S5): fails when a NEW
 * direct process-spawn or tool-layer filesystem site appears in the kanbanos-cli
 * tool/runtime code outside the reviewed allowlist, because in Realm mode every such
 * site is an un-isolated execution path.
 *
 * Scanned classes:
 *   spawn   — imports/requires/dynamic imports of child_process, worker_threads or node-pty
 *             in the src trees of the CLI packages that can spawn for the model or its
 *             configuration (core, adapters, bootstrap, workflow runtimes, node-repl-host,
 *             android/ios/CUA plugin packages). Every import form counts: `from`,
 *             `require()`, dynamic `import()` and side-effect `import "..."`.
 *   tool-fs — imports of node:fs in apps/kanbanos-cli/packages/core/src/tool (tool layer
 *             only; adapters/bootstrap fs use is infrastructure, governed by port substitution).
 *
 * Files scanned: tracked AND untracked (not git-ignored) files under the roots, in
 * every JS/TS source extension (.ts/.tsx/.js/.jsx/.mjs/.cjs) — a brand-new file is
 * exactly the case this guard exists for, so it must not wait for `git add`.
 * Specifiers are matched in full: subpath forms (`node:child_process/promises`,
 * `fs/promises`), the bare `fs` specifier and backtick dynamic imports all count.
 *
 * Allowlist: .kanbanos/realm-bypass-allowlist.json, per-file entries with a reason and
 * an owner. A stale entry (a listed path that no longer matches) fails the run, so the
 * list can only shrink as sites are re-homed into the Realm.
 *   node scripts/check-realm-bypass.mjs [--list]   (--list prints every allowed hit)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PACKAGES = "apps/kanbanos-cli/packages";
const SPAWN_ROOTS = [
  `${CLI_PACKAGES}/core/src`,
  `${CLI_PACKAGES}/adapters/src`,
  `${CLI_PACKAGES}/bootstrap/src`,
  `${CLI_PACKAGES}/dynamic-workflow/src`,
  `${CLI_PACKAGES}/dynamic-workflow-runtime/src`,
  `${CLI_PACKAGES}/node-repl-host/src`,
  `${CLI_PACKAGES}/android-emulator-plugin/src`,
  `${CLI_PACKAGES}/ios-simulator-plugin/src`,
  `${CLI_PACKAGES}/kanbanos-cua-plugin/src`,
];
const FS_ROOTS = [`${CLI_PACKAGES}/core/src/tool`];
const SPAWN_PATTERN =
  /(?:from\s+|require\s*\(|import\s*\(|import\s+)\s*["'`](?:node:)?(?:child_process|worker_threads|node-pty)(?:\/[^"'`]*)?["'`]/;
const FS_PATTERN =
  /(?:from\s+|require\s*\(|import\s*\(|import\s+)\s*["'`](?:node:)?fs(?:\/[^"'`]*)?["'`]/;
const SELF = new Set(["scripts/check-realm-bypass.mjs", ".kanbanos/realm-bypass-allowlist.json"]);

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "buffer", maxBuffer: 1 << 28 });
}

const allowlistPath = join(root, ".kanbanos/realm-bypass-allowlist.json");
const allowlist = existsSync(allowlistPath)
  ? JSON.parse(readFileSync(allowlistPath, "utf8"))
  : { entries: [] };
const entries = allowlist.entries.map((entry) => {
  if (
    !entry.id ||
    !entry.class ||
    !entry.reason ||
    !entry.owner ||
    !Array.isArray(entry.paths) ||
    entry.paths.length === 0
  ) {
    throw new Error(
      `allowlist entry missing id/class/reason/owner/paths: ${JSON.stringify(entry)}`,
    );
  }
  if (entry.class !== "spawn" && entry.class !== "tool-fs") {
    throw new Error(`allowlist entry ${entry.id}: unknown class ${entry.class}`);
  }
  return { ...entry, usedPaths: new Set() };
});

function entryFor(cls, path) {
  return entries.find((e) => e.class === cls && e.paths.includes(path));
}

const files = [
  ...new Set([
    ...git("ls-files", "-z").toString("utf8").split("\0").filter(Boolean),
    ...git("ls-files", "-z", "--others", "--exclude-standard")
      .toString("utf8")
      .split("\0")
      .filter(Boolean),
  ]),
];
const violations = [];
const listing = [];
for (const path of files) {
  if (SELF.has(path)) continue;
  if (!/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(path)) continue;
  const classes = [];
  if (SPAWN_ROOTS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
    classes.push(["spawn", SPAWN_PATTERN]);
  if (FS_ROOTS.some((prefix) => path.startsWith(`${prefix}/`)))
    classes.push(["tool-fs", FS_PATTERN]);
  if (classes.length === 0) continue;
  let text;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch {
    continue;
  }
  for (const [cls, pattern] of classes) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!pattern.test(lines[i])) continue;
      const entry = entryFor(cls, path);
      if (entry) {
        entry.usedPaths.add(path);
        listing.push(`${path}:${i + 1} [${cls}] ${entry.id}`);
      } else {
        violations.push(
          `${path}:${i + 1}: new ${cls} site outside the Realm bypass allowlist — re-home it into the Realm or record an owner-reviewed exception in .kanbanos/realm-bypass-allowlist.json`,
        );
      }
    }
  }
}
const stale = [];
for (const entry of entries) {
  for (const path of entry.paths) {
    if (!entry.usedPaths.has(path))
      stale.push(`stale allowlist entry (matches nothing): ${entry.id} -> ${path}`);
  }
}
if (process.argv.includes("--list")) console.log(listing.join("\n"));
const problems = [...violations, ...stale];
if (problems.length) {
  console.error(
    `check-realm-bypass: ${problems.length} problem(s)\n${problems.slice(0, 200).join("\n")}`,
  );
  process.exit(1);
}
console.log(
  `check-realm-bypass: ok (${entries.length} allowlist entries, ${listing.length} allowed hits)`,
);
