#!/usr/bin/env node
/**
 * Legacy-name guard: fails when pre-rebrand product names ("ZCode", "Autonogrammer", and spelling
 * variants) appear in tracked file paths or contents outside the reviewed allowlist.
 *
 * Allowlist: .kanbanos/legacy-allowlist.json, per-file + per-pattern entries. A stale entry (matches
 * nothing) fails the run, so the list can only shrink.
 *   node scripts/check-legacy-names.mjs [--list]   (--list prints every hit with its entry id)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const LEGACY =
  /zcode|ZCode|Zcode|ZCODE|autonogrammer|Autonogrammer|AUTONOGRAMMER|(?<![A-Za-z])[Zz][-_ ][Cc]ode(?![a-z])/;
const TOKEN =
  /[^\s'"`<>()[\]{},;|\\]*(?:zcode|ZCode|Zcode|ZCODE|autonogrammer|Autonogrammer|AUTONOGRAMMER|(?<![A-Za-z])[Zz][-_ ][Cc]ode(?![a-z]))[^\s'"`<>()[\]{},;|\\]*/g;
const SELF = new Set(["scripts/check-legacy-names.mjs", ".kanbanos/legacy-allowlist.json"]);
const SKIP_PREFIX = [".git/", ".planning/", "node_modules/"];

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "buffer", maxBuffer: 1 << 28 });
}

const allowlistPath = join(root, ".kanbanos/legacy-allowlist.json");
const allowlist = existsSync(allowlistPath)
  ? JSON.parse(readFileSync(allowlistPath, "utf8"))
  : { entries: [] };
const entries = allowlist.entries.map((entry) => {
  if (!entry.id || !entry.class || !entry.reason || !entry.paths || !entry.pattern) {
    throw new Error(
      `allowlist entry missing id/class/reason/paths/pattern: ${JSON.stringify(entry)}`,
    );
  }
  return { ...entry, re: new RegExp(entry.pattern, "i"), used: 0 };
});

function entryFor(path, token) {
  return entries.find(
    (e) =>
      e.paths.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p)) && e.re.test(token),
  );
}

const files = git("ls-files", "-z").toString("utf8").split("\0").filter(Boolean);
const violations = [];
const listing = [];
for (const path of files) {
  if (SELF.has(path) || SKIP_PREFIX.some((p) => path.startsWith(p))) continue;
  if (LEGACY.test(path)) {
    const e = entryFor(path, path);
    if (e) {
      e.used++;
      listing.push(`${path} [path] ${e.id}`);
    } else violations.push(`${path}: legacy name in file path`);
  }
  let text;
  try {
    text = readFileSync(join(root, path));
  } catch {
    continue;
  }
  if (text.includes(0)) continue; // binary
  const lines = text.toString("utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!LEGACY.test(lines[i])) continue;
    for (const token of lines[i].match(TOKEN) ?? [lines[i]]) {
      const e = entryFor(path, token);
      if (e) {
        e.used++;
        listing.push(`${path}:${i + 1} ${e.id}`);
      } else violations.push(`${path}:${i + 1}: ${token.slice(0, 120)}`);
    }
  }
}
const stale = entries
  .filter((e) => e.used === 0)
  .map((e) => `stale allowlist entry (matches nothing): ${e.id}`);
if (process.argv.includes("--list")) console.log(listing.join("\n"));
const problems = [...violations, ...stale];
if (problems.length) {
  console.error(
    `check-legacy-names: ${problems.length} problem(s)\n${(process.argv.includes("--all") ? problems : problems.slice(0, 200)).join("\n")}`,
  );
  process.exit(1);
}
console.log(
  `check-legacy-names: ok (${files.length} files, ${entries.length} allowlist entries, ${listing.length} allowed hits)`,
);
