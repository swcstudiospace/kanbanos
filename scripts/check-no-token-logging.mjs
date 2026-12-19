#!/usr/bin/env node
/**
 * Credential-handling modules must never log or interpolate secrets (specs/provider-onboarding.md:
 * credentials never appear in results, events, logs or error text). This gate scans the source of those
 * modules and fails when it finds
 *   1. a console.* or logger-style call (`logger.`, `log.`, `.debug/.info/.warn/.error(`), or
 *   2. a template literal / string concatenation that interpolates a secret-named identifier.
 * `Secret` values redact themselves; code must hand them around, never print them.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Directories (repo-relative) whose sources handle credentials. New provider login hooks belong here. */
export const CREDENTIAL_MODULE_DIRS = ["packages/auth/src"];

const SECRET_NAME =
  "(?:access_?token|refresh_?token|id_?token|api_?key|apikey|secret|password|bearer|client_?secret)";
const LOG_CALL =
  /\b(?:console\.(?:log|debug|info|warn|error|trace)|(?:logger|log)\.(?:debug|info|warn|error|trace|log))\s*\(/;
const INTERPOLATED_SECRET = new RegExp("\\$\\{[^}]*\\b" + SECRET_NAME + "\\b[^}]*\\}", "i");

export function scanSource(text) {
  const findings = [];
  text.split("\n").forEach((line, index) => {
    const code = line.replace(/\/\/.*$/, "");
    if (LOG_CALL.test(code))
      findings.push({ line: index + 1, reason: "logging call in a credential module" });
    if (INTERPOLATED_SECRET.test(code))
      findings.push({ line: index + 1, reason: "secret-named value interpolated into a string" });
  });
  return findings;
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== "node_modules") yield* walk(path);
    } else if (/\.(?:ts|tsx|mjs|js)$/.test(entry) && !/\.test\./.test(entry)) {
      yield path;
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = [];
  for (const dir of CREDENTIAL_MODULE_DIRS) {
    for (const file of walk(join(root, dir))) {
      for (const finding of scanSource(readFileSync(file, "utf8"))) {
        problems.push(`${relative(root, file)}:${finding.line}: ${finding.reason}`);
      }
    }
  }
  if (problems.length > 0) {
    console.error(`check-no-token-logging: ${problems.length} finding(s)\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log("check-no-token-logging: ok");
}
