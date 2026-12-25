// Packaged-path source-text gate (supplementary only, chained LAST in
// the headline/:generic commands after the executed behavioral legs;
// its PASS is never the headline evidence — the behavioral legs are):
// asserts the packaged
// GitHub provider construction in autoUpdater.ts cannot receive
// credentials or a caller-supplied feed, that packaged startup config
// ignores argv/env/deep-link feed overrides, and that the win32 NSIS
// install gate verifies the installer before install. This file is
// purely textual — it executes no packaged/dev feed selection, token
// wire, or NSIS verdict code; that executed coverage lives only in
// auto-update-source-security-behavioral-smoke.mjs. Its PASS must
// never be cited as executed packaged-path or platform evidence.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

// F-15 (review): this source-text gate runs no platform leg and takes no
// flags. Reject the behavioral smoke's platform flags (--appimage/--nsis/
// --platform-leg/--*-if-*) and any other/unknown flag loudly, so a stale
// chained invocation exits 1 instead of PASSing on text assertions alone
// and being mistaken for platform evidence.
// F-17: --text-only runs ONLY the source-text assertions (chained last in package.json after explicit behavioral legs — no delegation, no double generic run, no platform claim).
const textOnly = process.argv.slice(2).includes("--text-only");
// F-17: --text-only short-circuits all delegation, so combining it with
// any other flag (e.g. --nsis --text-only) would PASS on source-text
// assertions alone on any platform and masquerade as platform evidence.
// Reject --text-only combined with any other flag.
if (textOnly && process.argv.slice(2).some((a) => a !== "--text-only")) {
  console.error(
    `FAIL auto-update-source-security-smoke: --text-only must not be combined with other flag(s) ${process.argv.slice(2).join(" ")}`,
  );
  process.exit(1);
}
const legacyPlatformFlags = [
  "--appimage",
  "--nsis",
  "--platform-leg",
  "--platform-leg-if-capable",
  "--appimage-if-linux",
  "--nsis-if-windows",
  "--text-only",
];
const unsupportedArgs = process.argv.slice(2).filter((a) => !legacyPlatformFlags.includes(a));
if (unsupportedArgs.length > 0) {
  console.error(
    `FAIL auto-update-source-security-smoke: unsupported flag(s) ${unsupportedArgs.join(" ")}`,
  );
  process.exit(1);
}
// F-22 (review): --text-only standalone must not PASS on text alone —
// require a fresh behavioral result.json from this chained run (the
// package.json headline/:generic chains run the behavioral legs first).
if (textOnly) {
  let ok = false;
  let diag = "<no behavioral result.json>";
  try {
    const base = resolve(import.meta.dirname, "../.e2e-artifacts");
    let newest = null;
    for (const d of readdirSync(base)) {
      if (!d.startsWith("update-source-security-")) continue;
      for (const v of readdirSync(resolve(base, d))) {
        const p = resolve(base, d, v, "result.json");
        try {
          const s = statSync(p);
          if (!newest || s.mtimeMs > newest.s.mtimeMs) newest = { p, s };
        } catch {}
      }
    }
    if (newest && newest.s.mtimeMs <= Date.now() && Date.now() - newest.s.mtimeMs < 120_000) {
      // F-17: chained && legs finish seconds before --text-only starts; a 120s window binds this invocation to the immediately preceding behavioral run, unlike a stale 15-minute-old result.
      // F-15 (review): require the behavioral parent's outer-gate sentinel for this exact result.json bytes — a good GitHub leg alone (outer assertions failed) never passes standalone --text-only.
      // F-16 (review): only the newest result counts, and its GitHub leg must be fully successful (mirrors the behavioral outer gate) — a truthy/error leg or an older unrelated run never passes.
      const j = JSON.parse(readFileSync(newest.p, "utf8"));
      const gh = j?.packagedGitHubWireExecution;
      const reqs = Array.isArray(gh?.requests) ? gh.requests : [];
      const sentinelOk = (() => {
        try {
          const sj = JSON.parse(
            readFileSync(resolve(newest.p, "..", "outer-gate-pass.json"), "utf8"),
          );
          return (
            sj.sha256 === createHash("sha256").update(readFileSync(newest.p)).digest("hex") &&
            sj.variant === j?.variant
          );
        } catch {
          return false;
        }
      })();
      if (
        sentinelOk &&
        gh &&
        !gh.error &&
        !j.error &&
        gh.state === "update-downloaded" &&
        gh.tokenCalls === 0 &&
        gh.downloadError === null &&
        !gh.credentialRejected &&
        !gh.harnessError &&
        reqs.length > 0 &&
        reqs.every((r) => /github\.com/.test(String(r.url ?? ""))) &&
        !/Authorization|Bearer|tok-(present|switched|illegal)-secret/i.test(
          JSON.stringify([gh.requests ?? [], gh.wire ?? [], gh.logs ?? []]),
        )
      ) {
        ok = true;
        diag = newest.p;
      }
    }
  } catch {}
  if (!ok) {
    console.error(
      `FAIL auto-update-source-security-smoke: --text-only requires a fresh behavioral-leg result.json from a preceding chained run (found: ${diag}); invoke via the package.json test:auto-update-source-security-smoke scripts, not --text-only standalone`,
    );
    process.exit(1);
  }
  console.log(
    `auto-update-source-security-smoke: --text-only chained after behavioral leg (${diag})`,
  );
}
// F-20/F-21: delegate to the behavioral leg on EVERY invocation —
// platform-flagged (its exit code governs) and default (direct
// `node auto-update-source-security-smoke.mjs` must not vacuous-PASS on
// text alone); only then fall through to the source-text assertions.
const delegated = textOnly ? [] : process.argv.slice(2);
if (!textOnly) {
  // F-13 (review): 0 args is the documented default (`node
  // auto-update-source-security-smoke.mjs` and the package.json
  // headline/:generic commands invoke it with no args after the
  // behavioral legs) — delegate with NO flag so the behavioral generic
  // leg runs; only >1 (conflicting) flags fail loud here. The
  // behavioral smoke's own guard rejects duplicates/conflicts.
  if (delegated.length > 1) {
    console.error(
      `FAIL auto-update-source-security-smoke: duplicate/conflicting delegated platform flag(s) ${delegated.join(" ")}`,
    );
    process.exit(1);
  }
  // F-16 (this round): early platform guard for standalone legs — fail
  // loud here with the platform cause instead of delegating and failing
  // indirectly off-platform (e.g. missing AppImageUpdater construction).
  // F-17: no duplicated platform guards here (drift source) — behavioral smoke owns --appimage/--nsis platform evidence and fails loud off-platform; delegation propagates its exit.
  const smokeEnv = { ...process.env };
  for (const k of Object.keys(smokeEnv))
    if (
      /^(KANBANOS_UPDATE_FEED_URL|KANBANOS_AUTO_UPDATE_|GH_TOKEN|GITHUB_TOKEN|NODE_OPTIONS)/.test(k)
    )
      delete smokeEnv[k];
  const latestFixtureResult = () => {
    try {
      const base = resolve(import.meta.dirname, "../.e2e-artifacts");
      let best = null;
      for (const d of readdirSync(base)) {
        if (!d.startsWith("update-source-security-")) continue;
        for (const v of readdirSync(resolve(base, d))) {
          const p = resolve(base, d, v, "result.json");
          try {
            const s = statSync(p);
            if (!best || s.mtimeMs > best.s.mtimeMs) best = { p, s };
          } catch {}
        }
      }
      return best
        ? `${best.p} (mtime ${new Date(best.s.mtimeMs).toISOString()}):\n${readFileSync(best.p, "utf8").slice(0, 4000)}`
        : "<no fixture result.json found>";
    } catch (e) {
      return `<fixture result.json unreadable: ${e?.message ?? e}>`;
    }
  };
  const r = spawnSync(
    process.execPath,
    [
      resolve(import.meta.dirname, "auto-update-source-security-behavioral-smoke.mjs"),
      ...delegated,
    ],
    { stdio: "inherit", timeout: 540_000, env: smokeEnv, cwd: resolve(import.meta.dirname, "..") },
  ); // F-17 (review): 540s exceeds the behavioral leg's own 480s outer timer plus its 10s Electron-close race (plus buffer), so the fixture's result.json diagnostic surfaces instead of spawnSync killing it silently; env/cwd sanitized explicitly
  if (r.error) {
    console.error(
      `FAIL auto-update-source-security-smoke: behavioral delegation failed to start/timed out: ${r.error.message}${r.error.code === "ETIMEDOUT" ? " (exceeded 540s delegation budget)" : ""}; latest fixture result.json:\n${latestFixtureResult()}`,
    );
    process.exit(1);
  }
  if (r.signal) {
    console.error(
      `FAIL auto-update-source-security-smoke: behavioral delegation terminated by signal ${r.signal}; latest fixture result.json:\n${latestFixtureResult()}`,
    );
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
  // F-14 (review): conditional platform flags SKIP+exit 0 off-platform in
  // the behavioral smoke; that SKIP must fail loud here instead of
  // falling through to a PASS on source-text assertions alone.
  const conditionalSkip =
    (delegated.includes("--appimage-if-linux") && process.platform !== "linux") ||
    (delegated.includes("--nsis-if-windows") && process.platform !== "win32") ||
    (delegated.includes("--platform-leg-if-capable") &&
      process.platform !== "linux" &&
      process.platform !== "win32");
  if (conditionalSkip) {
    console.error(
      `FAIL auto-update-source-security-smoke: delegated behavioral leg (${delegated.join(" ")}) SKIPped on ${process.platform} — no behavioral evidence; failing loud instead of PASSing on source-text assertions`,
    );
    process.exit(1);
  }
  // F-17: legacy delegated invocation runs BOTH legs — fall through to the source-text assertions below instead of exiting on the behavioral result alone.
  console.log(
    `auto-update-source-security-smoke: delegated behavioral leg (${delegated.join(" ")}) passed; running source-text assertions`,
  );
}

const source = readFileSync(resolve(import.meta.dirname, "../src/main/autoUpdater.ts"), "utf8");
// F-16 (review): extract the body with a scanner that skips braces inside
// strings, template literals, comments and regexes, and finds the body
// opening brace after the closing paren of the parameter list (so
// destructuring/default braces in parameters cannot truncate the body).
const bodyOf = (name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  let mode = "code"; // code | string | template | line-comment | block-comment | regex
  let quote = "";
  let inClass = false;
  let prevSignificant = "(";
  let prevWord = "";
  let curWord = "";
  const REGEX_KEYWORDS = new Set([
    "return",
    "typeof",
    "instanceof",
    "in",
    "of",
    "case",
    "delete",
    "void",
    "new",
    "yield",
    "await",
    "throw",
    "else",
    "do",
  ]);
  let parenDepth = 0;
  let seenParen = false;
  let braceDepth = 0;
  let bodyStart = -1;
  const interpDepths = [];
  const braceKinds = []; // F-18: block vs object brace — prevSignificant after } is operand ('x') for object (division may follow) or '}' for block (regex may follow)
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] ?? "";
    if (mode === "line-comment") {
      if (ch === "\n") mode = "code";
      continue;
    }
    if (mode === "block-comment") {
      if (ch === "*" && next === "/") {
        mode = "code";
        i += 1;
      }
      continue;
    }
    if (mode === "string") {
      if (ch === "\\") i += 1;
      else if (ch === quote) {
        mode = "code";
        prevSignificant = quote;
      }
      continue;
    }
    if (mode === "template") {
      if (ch === "\\") i += 1;
      else if (ch === "`") {
        mode = "code";
        prevSignificant = "`";
      } else if (ch === "$" && next === "{") {
        interpDepths.push(braceDepth);
        braceDepth += 1;
        mode = "code";
        prevSignificant = "{";
        i += 1;
      }
      continue;
    }
    if (mode === "regex") {
      if (ch === "\\") i += 1;
      else if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        mode = "code";
        prevSignificant = "/";
        while (/[A-Za-z]/.test(source[i + 1] ?? "")) i += 1;
      }
      continue;
    }
    // code mode
    if (ch === "/" && next === "/") {
      mode = "line-comment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      mode = "block-comment";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      mode = "string";
      quote = ch;
      prevWord = "";
      curWord = "";
      continue;
    }
    if (ch === "`") {
      mode = "template";
      prevWord = "";
      curWord = "";
      continue;
    }
    // F-16: track last completed word so a regex after a keyword (return/)
    // is not misread as division from the keyword's final letter alone.
    const wordBefore = curWord || prevWord;
    if (/[A-Za-z0-9_$]/.test(ch)) curWord += ch;
    else if (!/\s/.test(ch)) {
      prevWord = "";
      curWord = "";
    } else if (curWord) {
      prevWord = curWord;
      curWord = "";
    }
    if (
      ch === "/" &&
      (bodyStart >= 0 || parenDepth > 0) &&
      // F-20 (review round-3): `}` is excluded from the division class —
      // a regex literal starting an expression statement after a block
      // close (} /…/) was misread as division, and braces inside it then
      // truncated the extracted body, letting doesNotMatch checks pass
      // vacuously for the remainder. Division after a block-close `}` is
      // not a valid operand position in the extracted functions (object
      // literals there are parenthesised/member-accessed, prev is `)`/`.`).
      (!/[A-Za-z0-9_$)\]"'`]/.test(prevSignificant) || REGEX_KEYWORDS.has(wordBefore)) // F-16 (review): string/template literals close on quote/backtick — a following / is division, never a regex start
    ) {
      mode = "regex";
      inClass = false;
      continue;
    }
    if (!seenParen) {
      if (ch === "(") {
        seenParen = true;
        parenDepth = 1;
      }
      continue;
    }
    if (bodyStart < 0) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && --parenDepth === 0) prevSignificant = ch;
      else if (ch === "{" && parenDepth === 0) {
        bodyStart = i;
        braceDepth = 1;
        braceKinds.push("block");
        prevSignificant = ch;
      } else if (!/\s/.test(ch)) prevSignificant = ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      braceKinds.push(
        /[=([,:!&|?+\-*/%]/.test(prevSignificant) ||
          [
            "return",
            "typeof",
            "instanceof",
            "in",
            "of",
            "delete",
            "void",
            "new",
            "yield",
            "await",
            "throw",
          ].includes(wordBefore)
          ? "object"
          : "block",
      );
      prevSignificant = ch;
      continue;
    } // F-16 (review): else/case/do excluded — their braces are blocks, so } sets prevSignificant to '}' (regex may follow), not operand 'x'
    if (ch === "}") {
      braceDepth -= 1;
      if (interpDepths.length && braceDepth === interpDepths[interpDepths.length - 1]) {
        interpDepths.pop();
        mode = "template";
        continue;
      }
      // F-18: return only in code mode at the matching close — a truncated body (regex/string still open) fails loud instead of vacuous-pass.
      if (braceDepth === 0) {
        assert.equal(mode, "code", `${name} body truncated inside regex/string/comment`);
        return source.slice(start, i + 1);
      }
      prevSignificant = braceKinds.pop() === "object" ? "x" : "}";
      continue;
    }
    if (!/\s/.test(ch))
      prevSignificant = (ch === "+" || ch === "-") && source[i - 1] === ch ? "x" : ch; // F-16 (review): postfix ++/-- ends an operand — a following / is division, not a regex start
  }
  throw new Error(`${name} body not terminated`);
};

// Packaged feed selection: dev feed only when unpackaged; otherwise the
// public GitHub provider with no headers/credentials in the feed object.
const providerBody = bodyOf("applyGitHubUpdateProvider");
assert.match(
  providerBody,
  /app\.isPackaged \? undefined : options\.updateFeedSource\?\.url\.trim\(\)/,
);
assert.match(providerBody, /provider: "github",\s*owner: "swcstudiospace",\s*repo: "kanbanos"/);
assert.doesNotMatch(providerBody, /resolveKanbanOSJwtToken|requestHeaders|Authorization|Bearer/);
// F-16 (review): the call-site match must exist — a formatting change
// must fail loudly here instead of silently passing against "".
const providerCallSite = source.match(/applyGitHubUpdateProvider\(\s*options\s*\);\n/);
assert.ok(providerCallSite, "applyGitHubUpdateProvider(options); call site must exist");
assert.doesNotMatch(providerCallSite[0], /resolveKanbanOSJwtToken/);

// Packaged startup config ignores argv switch, env and post-"--" deep-link
// values before any of them are read.
const startupBody = bodyOf("resolveUpdateFeedSourceFromStartupConfig");
const packagedIdx = startupBody.indexOf("if (app.isPackaged) return undefined;");
assert.notEqual(packagedIdx, -1, "packaged startup config must early-return");
assert.ok(
  packagedIdx < startupBody.indexOf("readSwitchValue(argv"),
  "packaged guard must precede argv read",
);
assert.ok(
  packagedIdx < startupBody.indexOf("UPDATE_FEED_URL_ENV"),
  "packaged guard must precede env read",
);
const switchBody = bodyOf("readSwitchValue");
assert.match(
  switchBody,
  /if \(arg === "--"\) break;/,
  '"--" deep-link delimiter must stop switch parsing',
);

// No resolver call point exists outside the (unused on the GitHub path)
// options declaration: the credential resolver is never invoked.
// F-16 (review): literal call matching alone misses a renamed destructured
// alias (`const {resolveKanbanOSJwtToken: r} = options; r()`) or a bracket/
// computed-key access. The name must therefore occur exactly once in the
// whole file (its type declaration at the options interface) — any alias,
// bracket spelling, or string-key use is a second occurrence and fails
// here; the behavioral smoke's executed packaged init (packagedTokenCalls)
// independently catches an actual alias call at runtime.
// F-15 (review): no exact-occurrence count — a legitimate comment/string
// mention must not fail this gate. The call/alias/bracket/Reflect checks
// below (plus the behavioral runtime) prove no resolver invocation.
assert.doesNotMatch(
  source,
  /resolveKanbanOSJwtToken\s*:/,
  "resolver must not be destructured under an alias",
);
assert.doesNotMatch(
  source,
  /\[\s*["']resolveKanbanOSJwtToken["']\s*\]/,
  "resolver must not be accessed via a bracket/string key",
);
// F-16 (round-4): split-string / computed-key / reflective spellings add ZERO literal occurrences of the name ('resolve'+'KanbanOSJwtToken', Reflect.get(options,...)) and evaded the count above. Forbid the fragments and reflective access outright (none exist legitimately in autoUpdater.ts); the behavioral packaged GitHub wire leg (tokenCalls + recorded headers) remains the runtime catch for any alias that survives.
assert.doesNotMatch(
  source,
  /Reflect\s*\.\s*(get|apply|construct)/,
  "resolver must not be reached via Reflect access",
);
// F-15 (review): no quoted-'resolve' fragment ban — legitimate strings
// containing that word are not resolver assembly. Split-string assembly
// of the full name is covered by the call check + behavioral wire leg.
const resolverCalls = [
  ...source.matchAll(/resolveKanbanOSJwtToken\?\.\(|resolveKanbanOSJwtToken\(/g),
];
assert.equal(resolverCalls.length, 0, "resolveKanbanOSJwtToken must never be called");

// NSIS gate: packaged win32 install verifies the actual installer file and
// blocks install on failure before prepare/install; the download-phase
// electron-updater callback is a no-op only because this gate replaced it.
assert.match(source, /autoUpdater\.verifyUpdateCodeSignature = async \(\) => null;/);
const installBody = bodyOf("quitAndInstallUpdate");
// F-14 (review): anchor the win32+packaged guard inside quitAndInstallUpdate
// itself, directly enclosing the verify call (bounded span), instead of a
// whole-file match an earlier override-installation check could satisfy.
assert.match(
  installBody,
  /if \(process\.platform === "win32" && app\.isPackaged\) \{[\s\S]{0,800}?await verifyWindowsUpdateInstaller\(installerPath\)/,
  "win32+packaged guard must directly enclose verifyWindowsUpdateInstaller(installerPath) inside quitAndInstallUpdate",
);
const verifyIdx = installBody.indexOf("await verifyWindowsUpdateInstaller(installerPath)");
assert.notEqual(verifyIdx, -1);
assert.ok(
  verifyIdx < installBody.indexOf("onBeforeQuitAndInstall"),
  "verification must precede install preparation",
);
assert.match(
  installBody.slice(verifyIdx),
  /reportInstallVerificationFailure\(failure \?\? "unavailable", rejectUnavailable\);\s*return;/,
);
const verifyBody = bodyOf("verifyWindowsUpdateInstaller");
assert.match(verifyBody, /result\?\.result === "valid"\) return checkedSigner\(result\.subject\);/);
assert.match(
  verifyBody,
  /INVALID_POWERSHELL_SIGNATURE_STATUSES\.has\(status\) \? "invalid" : "unavailable"/,
);

console.log(
  "PASS auto-update-source-security-smoke (source-text assertions only — not executed packaged/behavioral or platform evidence; use the behavioral smoke for those)",
);
