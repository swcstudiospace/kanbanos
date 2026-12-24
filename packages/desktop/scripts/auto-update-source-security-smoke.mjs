// F-11/F-15/F-16 (this round): supplementary source-text invariants only.
// The behavioral gate is auto-update-source-security-behavioral-smoke.mjs
// (package script test:auto-update-source-security-smoke runs the
// source check + default generic leg + --platform-leg; its :generic
// alias runs ONLY source + default generic leg — scoped to the
// unpackaged generic feed, NOT a packaged GitHub HTTP wire gate, and
// the :generic alias carries no AppImage/NSIS evidence on any host
// (F-11/F-12). Platform
// evidence requires --platform-leg on Linux/win32 (exit 1 elsewhere,
// e.g. macOS — no platform evidence, headline fails there) or the separate fail-loud :appimage
// (Linux) / :nsis (win32) scripts run on their runners, incl. the
// behavioral fixture's mocked-isPackaged setFeedURL packaged-feed-
// selection execution; the legacy --*-if-* flags SKIP+exit 0 off-platform
// (restored contract), which is never platform-leg evidence.
// Real packaged GitHub HTTP wire coverage remains absent —
// see docs/desktop/auto-update-service-manifest.md);
// this file must not be cited in its place. F-13 (round-2):
// neither fixture proves the packaged win32 verifyUpdateCodeSignature
// override is installed/performs verification at install time in the
// packaged app — that remains packaged-Windows acceptance, so do not
// call either run a restored packaged-path security gate.
// Login-state scenarios (present/switch/logout/illegal/throw), download-
// carries-no-token, and log-leak have NO executable coverage here
// (NSIS verifier verdicts execute below on every platform — F-16;
// generic-feed wire coverage lives in the
// behavioral smoke's unpackaged generic path and in
// auto-update-rollback-pending-smoke.mjs; neither covers the packaged
// GitHub provider wire). Legacy --appimage/--nsis flags on this file
// FAIL LOUD (F-12) — this source-text smoke executes no platform leg and
// must never PASS as AppImage/NSIS evidence; use the behavioral
// :appimage/:nsis scripts. Assertions are
// code-shaped (assignments/instanceof/function body), never bare mentions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const desktopDir = resolve(import.meta.dirname, "..");
const src = readFileSync(resolve(desktopDir, "src/main/autoUpdater.ts"), "utf8");
// F-13 (review round-2): legacy --appimage-if-linux/--nsis-if-windows must
// delegate like --appimage/--nsis, never fall through to the default PASS.
const delegateFlag = process.argv.includes("--nsis")
  ? "--nsis"
  : process.argv.includes("--nsis-if-windows")
    ? "--nsis-if-windows"
    : process.argv.includes("--appimage")
      ? "--appimage"
      : process.argv.includes("--appimage-if-linux")
        ? "--appimage-if-linux"
        : null;
const variant = delegateFlag?.includes("nsis")
  ? "nsis"
  : delegateFlag?.includes("appimage")
    ? "appimage"
    : "default";
// F-12 (review): --appimage/--nsis on THIS source-text file must fail loud,
// never PASS: it executes no platform leg (only instanceof/source text), so
// a legacy direct caller would get a misleading platform PASS on any host.
// Use the behavioral fixture via the :appimage/:nsis package scripts.
if (variant !== "default") {
  // F-14 (review): compatibility shim for legacy direct callers
  // (`node scripts/auto-update-source-security-smoke.mjs --appimage/--nsis`,
  // the form the old package script chained): delegate to the behavioral
  // fixture's fail-loud platform leg and propagate its exit code, instead
  // of exiting non-zero with no platform evidence (or PASSing as evidence).
  // F-13: pass the original if-* flag through so its SKIP+exit-0
  // off-platform contract is preserved, never a default PASS.
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    [resolve(desktopDir, "scripts/auto-update-source-security-behavioral-smoke.mjs"), delegateFlag],
    { stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
}
assert.match(
  src,
  /app\.isPackaged\s*\?\s*undefined\s*:\s*options\.updateFeedSource/,
  "packaged build must ignore custom feed override",
);
assert.match(src, /autoUpdater\.autoDownload = false;/, "autoDownload must be false");
assert.match(
  src,
  /autoUpdater\.autoInstallOnAppQuit = false;/,
  "autoInstallOnAppQuit must be false",
);
assert.match(
  src,
  /arg === "--"\) break;/,
  "deep-link/`--` delimiter handling must stop switch parsing",
);
// GitHub/generic provider body: no credential surface at all. Extracting the
// function body (not whole-file mention checks) is what makes a resolver call
// or Authorization header added on this path fail the smoke.
const providerStart = src.indexOf("function applyGitHubUpdateProvider");
assert.ok(providerStart >= 0, "applyGitHubUpdateProvider must exist");
// F-18: bound the body by brace-matching from the function's opening brace,
// not by the next named function — an intervening function or a rename of
// the following function must not shrink/exclude this body's checks.
const bodyOpen = findFunctionBodyOpen(src, providerStart);
assert.ok(bodyOpen > providerStart, "applyGitHubUpdateProvider body must open");
// F-14: brace-match skipping strings/template literals (incl. ${} nesting),
// regex literals and comments, so '{'/'}' inside them cannot truncate/extend the body.
function findMatchingBrace(s, open) {
  let depth = 0;
  let lastSig = "";
  let prevSig = "";
  let wordPrecededByDot = false;
  let lastWord = "";
  // F-13 (review round): whitespace terminates a word without merging it
  // into the next (x in /}/ must not yield lastWord "xin"); completedWord
  // preserves the finished keyword for regexAllowed at the next token.
  let completedWord = "";
  let wordDone = false;
  const regexAllowed = () => {
    // F-17: ')' ']' '}' '++' '--' end a value (division follows, not regex);
    // otherwise operators/keywords (not member-accessed) allow a regex.
    if (lastSig === ")" || lastSig === "]" || lastSig === "}") return false;
    if ((lastSig === "+" || lastSig === "-") && prevSig === lastSig) return false;
    if (lastSig === "" || "(,=:[!&|?{;*%<>^~+-".includes(lastSig)) return true;
    return /[A-Za-z0-9_$]/.test(lastSig) && !wordPrecededByDot && ["return","typeof","case","delete","void","in","of","instanceof","new","yield","await"].includes(wordDone ? completedWord : lastWord);
  };
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1] ?? "";
    if (c === "/" && n === "/") {
      const e = s.indexOf("\n", i);
      i = e < 0 ? s.length : e;
      continue;
    }
    if (c === "/" && n === "*") {
      const e = s.indexOf("*/", i + 2);
      i = e < 0 ? s.length : e + 1;
      continue;
    }
    if (c === "'" || c === '"') {
      i++;
      while (i < s.length && s[i] !== c && s[i] !== "\n") {
        if (s[i] === "\\") i++;
        i++;
      }
      lastSig = c;
      lastWord = "";
      continue;
    }
    if (c === "`") {
      i++;
      while (i < s.length) {
        if (s[i] === "\\") {
          i += 2;
          continue;
        }
        if (s[i] === "`") break;
        if (s[i] === "$" && s[i + 1] === "{") {
          // F-14 (round-2): recursive call returns AFTER the matching '}',
          // and the for-loop i++ would then skip the FOLLOWING char (e.g.
          // '/' of a division/regex right after the interpolation),
          // desyncing lastSig/lastWord and regexAllowed(). Step back one
          // so i++ lands exactly past '}'. Record '}' as lastSig so a '/'
          // after the interpolation is division, not a regex start.
          i = findMatchingBrace(s, i + 1) - 1;
          // F-19 (this round): the interpolation's '}' is NOT an outer
          // value-end — we are still inside a template literal, so record
          // the template sig ('`'), never '}'. A '/' after the closing
          // backtick is then classified by the token before the template
          // (e.g. `(` in `.replace(/x/, '')` allows a regex), not
          // desynced by the interpolation brace.
          lastSig = "`";
          lastWord = "";
          continue;
        }
        i++;
      }
      lastSig = "`";
      lastWord = "";
      continue;
    }
    if (c === "/" && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < s.length) {
        if (s[i] === "\\") {
          i += 2;
          continue;
        }
        if (s[i] === "[") inClass = true;
        else if (s[i] === "]") inClass = false;
        else if (s[i] === "/" && !inClass) break;
        else if (s[i] === "\n") break;
        i++;
      }
      while (i < s.length && /[a-z]/i.test(s[i])) i++;
      i--;
      lastSig = "/";
      lastWord = "";
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    if (/\s/.test(c)) {
      if (lastWord) completedWord = lastWord;
      wordDone = true;
    } else {
      if (/[A-Za-z0-9_$]/.test(c) && (lastWord === "" || wordDone)) wordPrecededByDot = lastSig === ".";
      prevSig = lastSig;
      lastSig = c;
      if (/[A-Za-z0-9_$]/.test(c)) { lastWord = (wordDone ? "" : lastWord) + c; wordDone = false; }
      else { lastWord = ""; wordDone = false; completedWord = ""; }
    }
  }
  return -1;
}
// F-11 (this round): locate a function body's opening brace by matching
// the parameter-list parens first (nested parens / default values and
// object-literal parameter annotations included), then — if a return-type
// annotation follows — consuming that type (object-literal types are
// balanced groups, not the body) until a '{' at type depth 0 that follows
// a completed type primary. The old /\)(?::[^{]*)?\{/ regex stopped at the
// first '{' inside a return annotation and bounded the wrong slice.
function skipWsComments(s, i) {
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === "/" && s[i + 1] === "/") { const e = s.indexOf("\n", i); i = e < 0 ? s.length : e; continue; }
    if (s[i] === "/" && s[i + 1] === "*") { const e = s.indexOf("*/", i + 2); i = e < 0 ? s.length : e + 2; continue; }
    return i;
  }
}
function skipQuoted(s, i) {
  const q = s[i];
  if (q === "`") {
    i++;
    while (i < s.length && s[i] !== q) {
      if (s[i] === "\\") { i += 2; continue; }
      if (s[i] === "$" && s[i + 1] === "{") { const e = findMatchingBrace(s, i + 1); i = e > 0 ? e : s.length; continue; }
      i++;
    }
    return Math.min(i + 1, s.length);
  }
  i++;
  while (i < s.length && s[i] !== q && s[i] !== "\n") { if (s[i] === "\\") i++; i++; }
  return Math.min(i + 1, s.length);
}
function findMatchingParen(s, open) {
  let depth = 0, lastSig = "", prevSig = "", wordPrecededByDot = false, lastWord = "";
  let completedWord = "", wordDone = false; // F-13: whitespace ends a word without merging (see findMatchingBrace)
  const regexAllowed = () => {
    // F-17: same value-end/keyword classification as findMatchingBrace.
    if (lastSig === ")" || lastSig === "]" || lastSig === "}") return false;
    if ((lastSig === "+" || lastSig === "-") && prevSig === lastSig) return false;
    if (lastSig === "" || "(,=:[!&|?{;*%<>^~+-".includes(lastSig)) return true;
    return /[A-Za-z0-9_$]/.test(lastSig) && !wordPrecededByDot && ["return","typeof","case","delete","void","in","of","instanceof","new","yield","await"].includes(wordDone ? completedWord : lastWord);
  };
  for (let i = open; i < s.length; i++) {
    const c = s[i], n = s[i + 1] ?? "";
    if (c === "/" && (n === "/" || n === "*")) { i = skipWsComments(s, i) - 1; continue; }
    if (c === "'" || c === '"' || c === "`") { i = skipQuoted(s, i) - 1; lastSig = c; lastWord = ""; continue; }
    if (c === "/" && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < s.length) {
        if (s[i] === "\\") { i += 2; continue; }
        if (s[i] === "[") inClass = true; else if (s[i] === "]") inClass = false;
        else if (s[i] === "/" && !inClass) break; else if (s[i] === "\n") break;
        i++;
      }
      while (i < s.length && /[a-z]/i.test(s[i])) i++;
      i--; lastSig = "/"; lastWord = ""; continue;
    }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return i + 1; }
    if (/\s/.test(c)) { if (lastWord) completedWord = lastWord; wordDone = true; }
    else { if (/[A-Za-z0-9_$]/.test(c) && (lastWord === "" || wordDone)) wordPrecededByDot = lastSig === "."; prevSig = lastSig; lastSig = c; if (/[A-Za-z0-9_$]/.test(c)) { lastWord = (wordDone ? "" : lastWord) + c; wordDone = false; } else { lastWord = ""; wordDone = false; completedWord = ""; } }
  }
  return -1;
}
function findFunctionBodyOpen(s, start) {
  let openParen = -1;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "/" && (s[i + 1] === "/" || s[i + 1] === "*")) { i = skipWsComments(s, i) - 1; continue; }
    if (s[i] === "'" || s[i] === '"' || s[i] === "`") { i = skipQuoted(s, i) - 1; continue; }
    if (s[i] === "(") { openParen = i; break; }
    if (s[i] === "{" || s[i] === ";") break;
  }
  if (openParen < 0) return -1;
  const close = findMatchingParen(s, openParen);
  if (close < 0) return -1;
  let i = skipWsComments(s, close);
  if (s[i] === ";") return -1;
  if (s[i] !== ":") {
    for (; i < s.length; i++) {
      if (s[i] === "/" && (s[i + 1] === "/" || s[i + 1] === "*")) { i = skipWsComments(s, i) - 1; continue; }
      if (s[i] === "'" || s[i] === '"' || s[i] === "`") { i = skipQuoted(s, i) - 1; continue; }
      if (s[i] === "{") return i;
    }
    return -1;
  }
  i++;
  let prev = ":", angle = 0, paren = 0, bracket = 0;
  const expectingType = () => [":", "|", "&", "(", "<", ",", "?", "="].includes(prev);
  while (i < s.length) {
    i = skipWsComments(s, i);
    const c = s[i];
    if (c === undefined) return -1;
    if (c === "'" || c === '"' || c === "`") { i = skipQuoted(s, i); prev = '"'; continue; }
    if (c === "{" && angle === 0 && paren === 0 && bracket === 0) {
      if (expectingType()) { const e = findMatchingBrace(s, i); if (e < 0) return -1; i = e; prev = "}"; continue; }
      return i;
    }
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    else if (c === "<" && prev !== "=") angle++;
    else if (c === ">" && prev === "=") { prev = "="; i++; continue; } // '=>' of a function type: still expecting a type
    else if (c === ">" && angle > 0) angle--;
    if (c === ";" && angle === 0 && paren === 0 && bracket === 0) return -1;
    prev = c;
    i++;
  }
  return -1;
}
// F-22 self-check: division after `++`/`}` must not be consumed as a
// regex literal (which would swallow braces and hide later body content).
for (const synthetic of [
  "function f(){ let q = count++ / total; return { resolveKanbanOSJwtToken: 1 }; }",
  // F-13: member-access keywords (x.in / x.return) are not bare keywords,
  // so a following slash is division, not a regex literal start.
  "function f(){ let q = x.in / total; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let q = x.return / total; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let q = {k:1} / 2; return {}; }",
  // F-14: char immediately after a template interpolation's '}' must not
  // be swallowed, and nested braces inside ${...} must not truncate body.
  "function f(){ let q = `${a}` / 2; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let s = `${ {k:1} }`; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let r = /}/; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let q = `${a}` / 2; let r = /[/]/; return { resolveKanbanOSJwtToken: 1 }; }",
  // F-19 (this round): regex argument after a template literal, and a
  // regex statement after a template expression, must not desync.
  "function f(){ let s = `${a}`.replace(/}/g, ''); return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let s = `${a}`; /}/.test(s); return { resolveKanbanOSJwtToken: 1 }; }",
  // F-13 (review round): whitespace must end a keyword without merging it
  // into the preceding operand (x in /}/ used to yield lastWord "xin",
  // misclassifying the regex as division and ending the body at its '}').
  "function f(){ let q = x in /}/; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let q = x instanceof /}/; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ if (x) return /}/.test(y); return { resolveKanbanOSJwtToken: 1 }; }",
]) {
  const synEnd = findMatchingBrace(synthetic, synthetic.indexOf("{"));
  assert.equal(
    synEnd,
    synthetic.length,
    "findMatchingBrace must not treat division after ++/} as regex start",
  );
}
let providerEnd = findMatchingBrace(src, bodyOpen);
assert.ok(providerEnd > bodyOpen, "applyGitHubUpdateProvider body must be bounded");
const providerBody = src.slice(providerStart, providerEnd);
// F-18: GitHub owner/repo asserted inside the brace-bounded body (no fixed
// 200-char window that formatting/renames can silently escape).
assert.match(
  providerBody,
  /provider\s*:\s*"github"/,
  "packaged GitHub provider must be applied in provider body",
);
assert.match(
  providerBody,
  /owner\s*:\s*"swcstudiospace"/,
  "packaged GitHub provider owner must be swcstudiospace",
);
assert.match(
  providerBody,
  /repo\s*:\s*"kanbanos"/,
  "packaged GitHub provider repo must be kanbanos",
);
assert.doesNotMatch(
  providerBody,
  /requestHeaders\s*:/,
  "GitHub/generic provider must not set requestHeaders",
);
assert.doesNotMatch(
  providerBody,
  /Authorization|Bearer/,
  "provider must not reference Authorization/Bearer",
);
assert.doesNotMatch(
  providerBody,
  /resolveKanbanOSJwtToken/,
  "credential resolver must not be referenced on the GitHub/generic path",
);
// The resolver type field stays declared (explicit unused surface) but must
// have no invocation anywhere: any call site would put a token on the wire path.
assert.match(
  src,
  /resolveKanbanOSJwtToken\?:/,
  "resolver option surface must stay explicitly declared",
);
assert.doesNotMatch(src, /resolveKanbanOSJwtToken\s*\(/, "resolver must never be invoked");
assert.doesNotMatch(src, /\.resolveKanbanOSJwtToken\b/, "resolver must never be read off options");
// AppImage selection: the actual instanceof branch over the pkg binding, not a mention.
assert.match(
  src,
  /const AppImageUpdater = pkg\.AppImageUpdater;/,
  "AppImageUpdater must bind from pkg",
);
assert.match(
  src,
  /autoUpdater instanceof AppImageUpdater/,
  "AppImageUpdater selection must guard on the updater instance",
);
assert.doesNotMatch(
  src,
  /setFeedURL\(\{[^}]*[Aa]uthorization/,
  "feed URL must not carry Authorization",
);
// NSIS gate: the win32+packaged instanceof branch and its verifyUpdateCodeSignature
// assignment in the same block, ordered before the GitHub provider is applied.
// (F-12: pkg is the real electron-updater binding in autoUpdater.ts —
// `import pkg from "electron-updater"` — not a fixture-local name.)
const nsisMatch =
  /process\.platform === "win32" && app\.isPackaged && autoUpdater instanceof pkg\.NsisUpdater\) \{[\s\S]{0,300}?autoUpdater\.verifyUpdateCodeSignature = async \(\) => null;/.exec(
    src,
  );
assert.ok(
  nsisMatch,
  "NSIS signature-verification branch must gate verifyUpdateCodeSignature on win32+packaged+NsisUpdater",
);
const verifyIndex = src.indexOf(
  "autoUpdater.verifyUpdateCodeSignature = async () => null;",
  nsisMatch.index,
);
const applyIndex = src.indexOf("applyGitHubUpdateProvider(options);", verifyIndex);
assert.ok(
  applyIndex > verifyIndex,
  "NSIS verify gate must be installed before the GitHub provider is applied",
);
// F-13: this source-text PASS is not runtime NSIS evidence. The runtime
// scenarios (packaged signature checks + PowerShell fallback on the same
// file + verify -> prepare -> install ordering through
// quitAndInstallUpdate) live in the behavioral fixture's --nsis leg;
// assert they still exist there so deleting them cannot pass silently.
// F-15 (review round): the executed scenarios live in the behavioral
// smoke, wired via package.json (:appimage/:nsis/:platform-leg and the
// headline chain) — assert both variants' executed legs still exist
// there so this text-only PASS can never be cited in their place.
// Unconditional (F-13): --appimage/--nsis fail loud above, so a
// variant-gated check here would be unreachable dead code.
const behavioralSrc = readFileSync(
  resolve(desktopDir, "scripts/auto-update-source-security-behavioral-smoke.mjs"),
  "utf8",
);
assert.match(
  behavioralSrc,
  /nsisRuntime/,
  "F-13: --nsis runtime scenarios must exist in auto-update-source-security-behavioral-smoke.mjs (this source PASS alone is not NSIS evidence)",
);
assert.match(
  behavioralSrc,
  /isAppImageUpdater/,
  "F-15: --appimage executed AppImageUpdater binding check must exist in auto-update-source-security-behavioral-smoke.mjs (this source PASS alone is not AppImage evidence)",
);
// F-35: brace-bounded startup-config resolver — packaged must return before
// argv/env are read, the "--" break must live in readSwitchValue's own body,
// and the isPackaged ternary must feed the generic setFeedURL in providerBody.
function boundedBody(name, source = src) {
  const start = source.indexOf(name);
  assert.ok(start >= 0, `${name} must exist`);
  const open = findFunctionBodyOpen(source, start);
  assert.ok(open > start, `${name} signature must be found`);
  const end = findMatchingBrace(source, open);
  assert.ok(end > open, `${name} body must be bounded`);
  return source.slice(start, end);
}
// F-11 self-check: nested-paren defaults, regex defaults, and
// object-literal parameter/return annotations must bound the real body.
for (const synthetic of [
  "function f(a = g(1, { x: 2 }), b: { y: string } = /)/): { ok: true } | null { return null; }",
  "function f(): Promise<{ ok: true }> { return null; }",
  "function f(a: string): void { return; }",
]) {
  assert.equal(boundedBody("function f", synthetic), synthetic, "boundedBody must bound the real body, not a type-annotation brace");
}
const resolverBody = boundedBody("function resolveUpdateFeedSourceFromStartupConfig");
assert.ok(
  resolverBody.indexOf("if (app.isPackaged) return undefined;") >= 0 &&
    resolverBody.indexOf("if (app.isPackaged) return undefined;") <
      resolverBody.indexOf("readSwitchValue(argv"),
  "F-35: packaged resolver must bail before argv/env handling",
);
assert.match(
  resolverBody,
  /env\[UPDATE_FEED_URL_ENV\]\?\.trim\(\)/,
  "F-35: unpackaged env fallback must feed the result",
);
assert.match(
  boundedBody("function readSwitchValue"),
  /if \(arg === "--"\) break;/,
  "F-35: -- delimiter break must be in readSwitchValue body",
);
assert.match(
  providerBody,
  /const devFeedUrl = app\.isPackaged \? undefined : options\.updateFeedSource\?\.url\.trim\(\);[\s\S]*?if \(devFeedUrl\) \{[\s\S]*?autoUpdater\.setFeedURL\(\{\s*provider: "generic"/,
  "F-35: isPackaged ternary must gate the generic setFeedURL branch",
);
// F-34: brace-bounded install-time verification (not only the override line):
// native valid/invalid, retryable-unavailable-only PowerShell fallback on the
// same path, empty-signer invalid, and verify -> prepare -> install ordering.
// F-14 (this round): checks run on comment-stripped bodies and require the
// executable control-flow shapes (if/return/ternary), not includes() over
// raw text — needle strings left in comments or dead code no longer pass.
function stripComments(s, preserveTemplateRaw = false) {
  let out = "";
  // F-12: track the previous significant token exactly like
  // findMatchingBrace so a '/' opening a regex literal is consumed as a
  // unit (quotes/comment openers inside it must not start a fake string
  // or comment and desync stripping), while division stays division.
  let lastSig = "";
  let prevSig = "";
  let wordPrecededByDot = false;
  let lastWord = "";
  let completedWord = "", wordDone = false; // F-13: whitespace ends a word without merging (see findMatchingBrace)
  const regexAllowed = () => {
    // F-17: same value-end/keyword classification as findMatchingBrace —
    // division after ) ] } ++ --; no keyword allowance after dot access.
    if (lastSig === ")" || lastSig === "]" || lastSig === "}") return false;
    if ((lastSig === "+" || lastSig === "-") && prevSig === lastSig) return false;
    if (lastSig === "" || "(,=:[!&|?{;*%<>^~+-".includes(lastSig)) return true;
    return /[A-Za-z0-9_$]/.test(lastSig) && !wordPrecededByDot && ["return","typeof","case","delete","void","in","of","instanceof","new","yield","await"].includes(wordDone ? completedWord : lastWord);
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1] ?? "";
    if (c === "/" && n === "/") {
      const e = s.indexOf("\n", i);
      i = e < 0 ? s.length : e - 1;
      out += " ";
      continue;
    }
    if (c === "/" && n === "*") {
      const e = s.indexOf("*/", i + 2);
      i = e < 0 ? s.length : e + 1;
      out += " ";
      continue;
    }
    if (c === "`") {
      // F-15 (round-2): blank raw template text (keep newlines) but retain
      // ${...} expressions verbatim, so '=' / letter text in literal
      // template contents cannot trip whole-file checks while a real
      // reference inside an interpolation still can.
      out += c;
      i++;
      while (i < s.length && s[i] !== c) {
        if (s[i] === "\\") {
          out += preserveTemplateRaw ? s.slice(i, i + 2) : "  ";
          i += 2;
          continue;
        }
        if (s[i] === "$" && s[i + 1] === "{") {
          const end = findMatchingBrace(s, i + 1);
          // F-18: recursively strip nested template raw text inside the interpolation so inner literal text cannot feed credential regexes inconsistently.
          out += preserveTemplateRaw ? s.slice(i, end) : stripComments(s.slice(i, end));
          // end is already past the matching '}' (findMatchingBrace
          // returns its index + 1) and the slice includes it, so resume
          // at end — stepping back to end - 1 would re-emit s[end - 1].
          i = end > i ? end : i + 1;
          continue;
        }
        out += preserveTemplateRaw ? s[i] : s[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < s.length) out += s[i];
      lastSig = c;
      lastWord = "";
      continue;
    }
    if (c === "'" || c === '"') {
      out += c;
      i++;
      while (i < s.length && s[i] !== c) {
        if (s[i] === "\\") out += s[i++];
        if (i < s.length) out += s[i++];
      }
      if (i < s.length) out += s[i];
      lastSig = c;
      lastWord = "";
      continue;
    }
    if (c === "/" && n !== "/" && n !== "*" && regexAllowed()) {
      out += c;
      i++;
      let inClass = false;
      while (i < s.length) {
        const rc = s[i];
        if (rc === "\\") {
          out += rc;
          if (i + 1 < s.length) out += s[i + 1];
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) break;
        else if (rc === "\n") break;
        out += rc;
        i++;
      }
      if (s[i] === "/") {
        out += s[i];
        i++;
        while (i < s.length && /[a-z]/i.test(s[i])) out += s[i++];
      }
      i--;
      lastSig = "/";
      lastWord = "";
      continue;
    }
    out += c;
    if (/\s/.test(c)) {
      if (lastWord) completedWord = lastWord;
      wordDone = true;
    } else {
      if (/[A-Za-z0-9_$]/.test(c) && (lastWord === "" || wordDone)) wordPrecededByDot = lastSig === ".";
      prevSig = lastSig;
      lastSig = c;
      if (/[A-Za-z0-9_$]/.test(c)) { lastWord = (wordDone ? "" : lastWord) + c; wordDone = false; }
      else { lastWord = ""; wordDone = false; completedWord = ""; }
    }
  }
  return out;
}
// F-11 (review): the interpolation slice already includes its closing
// '}', so stripped output must not contain a duplicated '}'.
assert.equal(stripComments("`a${x}b`", true), "`a${x}b`");
assert.equal(stripComments("`a${x}b`"), "` ${x} `");
const verifyBody = stripComments(boundedBody("async function verifyWindowsUpdateInstaller"));
assert.match(
  verifyBody,
  /if\s*\(\s*result\?\.\.result === "valid"\) return checkedSigner\(result\.subject\);/,
  "F-34/F-14: native valid must return checkedSigner(subject)",
);
assert.match(
  verifyBody,
  /if\s*\(\s*result\?\.\.result === "invalid"\) \{[^}]*return "invalid";/,
  "F-34/F-14: native invalid must return invalid",
);
assert.match(
  verifyBody,
  /if\s*\(\s*result\?\.\.result === "unavailable"[^)]*\) \{[\s\S]*?if\s*\(\s*!RETRYABLE_NATIVE_TRUST_CODES\.has\(result\.code\)\) return "unavailable";/,
  "F-34/F-14: only retryable unavailable may fall through to PowerShell",
);
assert.match(
  verifyBody,
  /await readWindowsAuthenticodeSignature\(installerPath\)/,
  "F-34/F-14: PowerShell fallback must verify the same installerPath",
);
assert.match(
  verifyBody,
  /INVALID_POWERSHELL_SIGNATURE_STATUSES\.has\(status\) \? "invalid" : "unavailable"/,
  "F-34/F-14: PowerShell status mapping must be executable, not a mention",
);
assert.ok(
  verifyBody.indexOf("RETRYABLE_NATIVE_TRUST_CODES.has(result.code)") <
    verifyBody.indexOf("trying Windows PowerShell signature verification once"),
  "F-34: PowerShell fallback only after native retryable-unavailable",
);
assert.match(
  stripComments(boundedBody("function checkedSigner")),
  /subject\.trim\(\) \? null : "invalid"/,
  "F-34: empty signer must be invalid",
);
// F-16: executable NSIS verdict scenarios on every platform — the headline
// gate runs this smoke unconditionally, so execute the extracted verifier
// (+ checkedSigner + trust sets) with mocked execFile/PS here instead of
// relying only on the win32 behavioral leg a mapping regression can miss
// on Linux/macOS.
{
  const retryableSetText = src.match(/const RETRYABLE_NATIVE_TRUST_CODES = new Set\(\[[\s\S]*?\]\);/)?.[0];
  const invalidPsSetText = src.match(/const INVALID_POWERSHELL_SIGNATURE_STATUSES = new Set\(\[[\s\S]*?\]\);/)?.[0];
  assert.ok(retryableSetText && invalidPsSetText, "F-16: trust-code sets must exist for executable verdict scenarios");
  let mockNative = null;
  let mockPs = null;
  const psPaths = [];
  const execFileStub = (_file, _args, _opts, cb) => {
    if (mockNative?.error) cb(new Error(mockNative.error));
    else cb(null, JSON.stringify(mockNative?.value), "");
  };
  const psStub = async (p) => {
    psPaths.push(p);
    if (mockPs?.error) throw new Error(mockPs.error);
    return mockPs.value;
  };
  // F-16 fix: extracted bodies are TypeScript — translate signatures and
  // annotations (`subject: unknown`, `installerPath: string`,
  // `Promise<...>`, the `result: {...} | null` annotation) to JS first,
  // otherwise new Function throws SyntaxError before any scenario runs.
  const checkedJs = boundedBody("function checkedSigner").replace(
    /function checkedSigner\(subject: unknown\):[^{]*\{/,
    "function checkedSigner(subject) {",
  );
  const verifyJs = boundedBody("async function verifyWindowsUpdateInstaller")
    .replace(
      /async function verifyWindowsUpdateInstaller\([\s\S]*?\):[^{]*\{/,
      "async function verifyWindowsUpdateInstaller(installerPath) {",
    )
    .replace(/new Promise<string>/g, "new Promise")
    .replace(/const result: \{[\s\S]*?\} \| null/, "const result");
  assert.ok(
    checkedJs.startsWith("function checkedSigner(subject)") &&
      verifyJs.startsWith("async function verifyWindowsUpdateInstaller(installerPath)"),
    "F-16: extracted signatures must translate to JS (signature drift)",
  );
  assert.doesNotMatch(
    `${checkedJs}\n${verifyJs}`,
    /:\s*(?:string|unknown)\b|Promise<|\)\s*:\s*Promise/,
    "F-16: translated verifier must contain no TypeScript annotations",
  );
  // F-18: translation must actually have happened (not a silent no-op replace) and bind the expected names.
  assert.notEqual(checkedJs, boundedBody("function checkedSigner"), "F-18: checkedSigner translation must not no-op");
  assert.notEqual(verifyJs, boundedBody("async function verifyWindowsUpdateInstaller"), "F-18: verify translation must not no-op");
  assert.match(verifyJs, /const result\b(?!:)/, "F-18: result annotation must be translated and installerPath param bound");
  assert.match(verifyJs, /verifyWindowsUpdateInstaller\(installerPath\)|readWindowsAuthenticodeSignature\(installerPath\)/, "F-18: verifier must bind installerPath, not a renamed param");
  // oxlint-disable-next-line no-new-func -- executing the extracted product verifier in-process is the point of this smoke
  const makeVerify = new Function("execFile", "join", "logger", "readWindowsAuthenticodeSignature", `${retryableSetText}\n${invalidPsSetText}\n${checkedJs}\n${verifyJs}\nreturn verifyWindowsUpdateInstaller;`);
  const runVerify = makeVerify(execFileStub, () => "kanbanos-update-signature.exe", { warn() {}, info() {} }, psStub);
  const verdictScenarios = [
    ["native valid", { value: { result: "valid", subject: "CN=KanbanOS" } }, { value: { status: 0, subject: "CN=PS" } }, null, 0],
    ["native valid empty signer", { value: { result: "valid", subject: "  " } }, { value: { status: 0, subject: "CN=PS" } }, "invalid", 0],
    ["native invalid", { value: { result: "invalid", code: 0x800b0100 } }, { value: { status: 0, subject: "CN=PS" } }, "invalid", 0],
    ["retryable offline -> PS valid", { value: { result: "unavailable", code: 0x80092013 } }, { value: { status: 0, subject: "CN=PS" } }, null, 1],
    ["retryable revocation -> PS status 3", { value: { result: "unavailable", code: 0x800b010e } }, { value: { status: 3, subject: "" } }, "invalid", 1],
    ["retryable -> PS unknown status", { value: { result: "unavailable", code: 0x80092013 } }, { value: { status: 1, subject: "" } }, "unavailable", 1],
    ["retryable -> PS error", { value: { result: "unavailable", code: 0x80092013 } }, { error: "powershell query failed" }, "unavailable", 1],
    ["non-retryable unavailable", { value: { result: "unavailable", code: 0x800b0004 } }, { value: { status: 0, subject: "CN=PS" } }, "unavailable", 0],
    ["helper error -> PS status 2", { error: "native helper absent" }, { value: { status: 2, subject: "" } }, "invalid", 1],
  ];
  for (const [name, native, ps, expected, expectedPsCalls] of verdictScenarios) {
    mockNative = native;
    mockPs = ps;
    psPaths.length = 0;
    assert.equal(await runVerify("update.exe"), expected, `F-16: verdict scenario "${name}"`);
    assert.equal(psPaths.length, expectedPsCalls, `F-16: verdict scenario "${name}" PowerShell call count`);
    if (expectedPsCalls > 0) assert.ok(psPaths[0].includes("update.exe"), `F-16: verdict scenario "${name}" must verify the same installer path`);
  }
}
const installBody = stripComments(boundedBody("async function quitAndInstallUpdate"));
const vIdx = installBody.indexOf("await verifyWindowsUpdateInstaller(installerPath)");
const prepIdx = installBody.indexOf("await onBeforeQuitAndInstall?.()");
const installIdx = installBody.indexOf("autoUpdater.quitAndInstall(");
assert.ok(
  vIdx >= 0 && prepIdx > vIdx && installIdx > prepIdx,
  "F-34: ordering must be verify -> prepare (onBeforeQuitAndInstall) -> quitAndInstall",
);
assert.match(
  installBody,
  /if\s*\(failure[^)]*\) \{\s*reportInstallVerificationFailure\(failure \?\? "unavailable", rejectUnavailable\);\s*return;/,
  "F-34/F-14: verification failure must block install before prepare",
);
// F-12 (this round): whole-file aliasing checks on comment-stripped source —
// aliasing outside applyGitHubUpdateProvider (destructured, renamed, or
// bracket access) introduces a second resolveKanbanOSJwtToken identifier, an
// Authorization/Bearer/requestHeaders header shape anywhere, or a second
// verifyUpdateCodeSignature assignment, each of which must fail here even if
// the asserted snippets above are preserved verbatim. The install-time
// verification must also stay gated on win32+packaged inside
// quitAndInstallUpdate, not merely mentioned.
// F-12 (this round): whole-file evasion checks run on template-PRESERVED
// stripped source — blanking template raw text hid credential/header
// spellings placed there (or split across ${} interpolations). The
// behavioral fixture does not execute the packaged GitHub wire, so it is
// not a backstop for template-built headers on that path.
const strippedSrc = stripComments(src, true);
const templateJoinedSrc = (() => {
  // F-16 (this round): deleting ${...} bodies hid names built solely inside
  // interpolations (e.g. ${"resolveKanbanOSJwt" + "Token"}). Keep the raw-text
  // join (bodies deleted, catching raw-split spellings) AND append each
  // interpolation body with quote/plus/brace scaffolding stripped, so
  // fragment-built names become contiguous and countable/contradictable.
  let out = "", i = 0;
  const interpBodies = [];
  for (;;) {
    const t = strippedSrc.indexOf("${", i);
    if (t < 0) { out += strippedSrc.slice(i); break; }
    out += strippedSrc.slice(i, t);
    const e = findMatchingBrace(strippedSrc, t + 1);
    if (e > t + 2) interpBodies.push(strippedSrc.slice(t + 2, e - 1).replace(/["'`+${}\s]/g, ""));
    i = e > 0 ? e : strippedSrc.length;
  }
  return out + interpBodies.join("");
})();
assert.doesNotMatch(
  templateJoinedSrc,
  /\bAuthorization\b|\bBearer\b|\brequestHeaders\b/,
  "F-12: no Authorization/Bearer/requestHeaders in template raw text, incl. spellings split across ${} interpolations",
);
// F-20: a plain mention inside template raw text (e.g. a log string
// naming the resolver) is not executable access — count only
// comment-stripped code with template raw blanked, and separately
// reject executable shapes in the template-joined view.
assert.doesNotMatch(
  templateJoinedSrc,
  /resolveKanbanOSJwtToken\s*\(|\.resolveKanbanOSJwtToken\b|\[\s*["'`]resolveKanbanOSJwtToken["'`]\s*\]/,
  "F-20: no executable resolver access in template raw/interpolation-joined spellings",
);
assert.equal(
  (stripComments(src).match(/resolveKanbanOSJwtToken/g) ?? []).length,
  1,
  "F-20: resolver identifier must appear only in its type declaration in executable code (comments/template raw text excluded)",
);
assert.doesNotMatch(
  strippedSrc,
  /\[\s*["'`]resolveKanbanOSJwtToken["'`]\s*\]|["'`]Authorization["'`]|\.Authorization\b|\bAuthorization\s*(?::|=(?![=>])|[,}\])])|["'`]Bearer["'`]|\bBearer\s*:|requestHeaders\s*(?::|=(?![=>])|\()|\.setHeader\s*\(|\bheaders\s*\[|Author["'`]\s*\+|\+[^\n]{0,20}["'`]ization|["'`]Author["'`]\s*\+/i,
  'F-12/F-13: no bracket resolver access or Authorization/Bearer/requestHeaders header anywhere (incl. headers.set("Authorization",...), property assignment, and shorthand forms outside applyGitHubUpdateProvider)',
);
// F-13 (this round): split/computed spellings must not evade the checks
// above — quoted fragments of Authorization/resolver names (e.g.
// ["Author","ization"].join("")), concatenation, or bracket access whose
// key is built from fragments are rejected anywhere in the file, on
// template-preserved source (F-12). The behavioral smoke's executed
// packaged-feed capture is NOT a backstop for the packaged GitHub wire.
assert.doesNotMatch(
  strippedSrc,
  /["'`](?:Author|ization|Authori|zation|Bearer|resolveKanbanOS|KanbanOSJwt|JwtToken)["'`]/i,
  "F-13: no quoted credential-name fragments (split-string evasion)",
);
assert.doesNotMatch(
  strippedSrc,
  /\[[^\]\n]*(?:resolveKanbanOS|KanbanOSJwt|JwtToken|Author|ization)[^\]\n]*\]/i,
  "F-13: no bracket access with a resolver/Authorization key (incl. computed keys)",
);
assert.doesNotMatch(
  strippedSrc,
  /(?:Author|ization|resolveKanbanOS|KanbanOSJwt|JwtToken)["'`]\s*(?:\+|,|\))\s*(?:\.join\s*\(|\+)?|\.join\s*\([^)]*(?:Author|ization)/i,
  "F-13: no fragment concatenation/join building a credential name",
);
// F-20: computed/Reflect/destructuring evasions the regexes above miss.
assert.doesNotMatch(
  strippedSrc,
  /\bReflect\s*\.\s*get\s*\([^)]*(?:resolveKanbanOS|Authorization|options)/i,
  "F-20: no Reflect.get resolver/Authorization access",
);
// F-13 (this round): narrow destructuring guard — the name must be followed
// by `,`/`}`/`:`/`=` (shorthand, rename, or default), never by `?:` (the
// legitimate type/interface field declaration). The old /[^}]*name/ shape
// spanned preceding fields/newlines and conflated that declaration with an
// executable destructure.
const resolverDestructurePattern = /\{[^}]*\bresolveKanbanOSJwtToken\b\s*(?:[,}:]|=(?!=))/;
assert.doesNotMatch(
  strippedSrc,
  resolverDestructurePattern,
  "F-20/F-13: no destructuring of the credential resolver (incl. rename)",
);
for (const synthetic of [
  "interface Opts { other: string; resolveKanbanOSJwtToken?: Resolver; }",
  "type Opts = { resolveKanbanOSJwtToken?: Resolver };",
]) {
  assert.doesNotMatch(synthetic, resolverDestructurePattern, "F-13: type declaration must not match the destructuring guard");
}
for (const synthetic of [
  "const { resolveKanbanOSJwtToken } = options;",
  "const { resolveKanbanOSJwtToken: r } = options;",
  "function f({ resolveKanbanOSJwtToken: r }) {}",
]) {
  assert.match(synthetic, resolverDestructurePattern, "F-13: executable destructure (incl. rename) must match the guard");
}
assert.doesNotMatch(
  strippedSrc,
  /\[\s*["'`][^"'`]*["'`]\s*\+\s*["'`]/,
  "F-20: no computed bracket key built by string concatenation",
);
assert.equal(
  (strippedSrc.match(/verifyUpdateCodeSignature\s*=/g) ?? []).length,
  1,
  "F-12: exactly one verifyUpdateCodeSignature assignment (the NSIS gate) may exist",
);
assert.doesNotMatch(
  strippedSrc,
  /\[\s*["']verifyUpdateCodeSignature["']\s*\]\s*=/,
  "F-12: no bracket-form verifyUpdateCodeSignature assignment",
);
assert.match(
  installBody,
  /if\s*\(\s*process\.platform === "win32" && app\.isPackaged\) \{[\s\S]*?await verifyWindowsUpdateInstaller\(installerPath\)/,
  "F-12: install-time verification must stay gated on win32+packaged in quitAndInstallUpdate",
);
// F-11: whole-file evasion guards — a credential/header must not enter
// via an updater alias, bracket assignment, Object.assign, headers.set,
// a spread into a feed object, or a third setFeedURL site outside the
// provider function; autoDownload/autoInstall are assigned exactly once.
assert.equal(
  (strippedSrc.match(/setFeedURL\s*\(/g) ?? []).length,
  2,
  "F-11: exactly the generic + GitHub setFeedURL sites may exist",
);
assert.doesNotMatch(strippedSrc, /setFeedURL\(\{[^}]*\.\.\./, "F-11: no spread into a feed object");
assert.doesNotMatch(
  strippedSrc,
  /\b(?:const|let|var)\s+\w+\s*=\s*autoUpdater(?![\w$])(?!\s+as\b)|Object\.assign\s*\(\s*autoUpdater\b|\bheaders\s*\.\s*set\s*\(|autoUpdater\s*\[\s*["'`]/,
  "F-11: no updater alias/Object.assign/headers.set/bracket evasion anywhere",
);
assert.equal((strippedSrc.match(/\.autoDownload\s*=(?![=>])/g) ?? []).length, 1, "F-11: autoDownload assigned exactly once");
assert.equal((strippedSrc.match(/\.autoInstallOnAppQuit\s*=(?![=>])/g) ?? []).length, 1, "F-11: autoInstallOnAppQuit assigned exactly once");
// F-20: the assignments above must live in initAutoUpdater's brace-bounded
// executable body (not dead/unreachable code elsewhere in the file), in
// order before applyGitHubUpdateProvider(options) is applied there.
const initBody = stripComments(boundedBody("function initAutoUpdater"));
assert.match(initBody, /autoUpdater\.autoDownload = false;/, "F-20: autoDownload=false must be inside initAutoUpdater body");
assert.match(initBody, /autoUpdater\.autoInstallOnAppQuit = false;/, "F-20: autoInstallOnAppQuit=false must be inside initAutoUpdater body");
assert.ok(
  initBody.indexOf("autoUpdater.autoDownload = false;") < initBody.indexOf("applyGitHubUpdateProvider(options);"),
  "F-20: autoDownload=false must precede provider application inside initAutoUpdater",
);
// F-21: computed-code building of credential names evades fragment regexes
// (String.fromCharCode(...), atob, base64) — fail closed on those builders
// anywhere, plus two-step aliasing of the resolver off options.
// F-12 (review round): the former credential-context-line scoping was
// evadable — String.fromCharCode(...) on a line without any credential
// literal, stored in a variable and used later (autoUpdater[k]={[hk]:bv}),
// reached neither this check nor the literal-fragment patterns. No
// legitimate fromCharCode/atob/base64 builder exists in autoUpdater.ts,
// so ban the builders whole-file (fail closed), and likewise ban the
// computed-key shapes that consume a built name: computed assignment to
// autoUpdater and computed property keys in object literals anywhere.
// F-18 (review): scope the builder ban to the credential-surface bodies
// (provider + init) instead of the whole file — a legitimate base64 decode
// elsewhere (e.g. PowerShell signature fallback output) must not
// false-fail the gate.
assert.doesNotMatch(
  `${providerBody}\n${initBody}`,
  /fromCharCode|fromCodePoint|\batob\s*\(|Buffer\.from\s*\([^)]*["'`]base64["'`]/,
  "F-21/F-12/F-18: no char-code/atob/base64 decoding in the GitHub/init bodies",
);
// F-18 (review): ordering inside initAutoUpdater — the verify override
// must be installed before the provider (and thus its setFeedURL) is
// applied, and the provider body itself must not assign the override.
assert.doesNotMatch(providerBody, /verifyUpdateCodeSignature\s*=/, "F-18: provider body must not assign verifyUpdateCodeSignature");
assert.ok(
  initBody.indexOf("autoUpdater.verifyUpdateCodeSignature = async () => null;") >= 0 &&
    initBody.indexOf("autoUpdater.verifyUpdateCodeSignature = async () => null;") <
      initBody.indexOf("applyGitHubUpdateProvider(options);"),
  "F-18: verify override must precede provider application inside initAutoUpdater",
);
assert.doesNotMatch(
  strippedSrc,
  /\bautoUpdater\s*\[\s*\w+\s*\]\s*=(?!=)|[{,]\s*\[\s*\w+\s*\]\s*:/,
  "F-12: no computed-key assignment to autoUpdater or computed object-literal key (autoUpdater[k]= / {[k]:v}) anywhere in the file",
);
assert.doesNotMatch(
  strippedSrc,
  /\b\w+\s*=\s*(?:options|opts)\.resolveKanbanOSJwtToken\b/,
  "F-21: no two-step alias of the credential resolver off options",
);
assert.doesNotMatch(
  providerBody,
  /\b\w+\s*\[\s*\w+\s*\]\s*=(?!=)/,
  "F-21: no computed-key assignment (headers[k]=...) in the provider body",
);
// F-17 (review round): close the remaining whole-file evasions the
// fragment regexes missed — requestHeaders mutation/aliasing outside
// applyGitHubUpdateProvider (property, bracket, Object.assign, or a
// variable holding it), computed headers[k]=v anywhere (not only the
// provider body), short split fragments (Auth/oriz) built via
// array-join, and resolver reads through destructured aliases in any
// helper (the template-blinded count==1 check cannot see those).
assert.doesNotMatch(
  strippedSrc,
  /\.requestHeaders\b|["'`]requestHeaders["'`]\s*\]|\brequestHeaders\s*\[|Object\.assign\s*\([^)]*requestHeaders|\b\w+\s*=\s*\w+\.requestHeaders\b/i,
  "F-17: no requestHeaders mutation/alias/Object.assign anywhere outside the provider gate",
);
assert.doesNotMatch(
  strippedSrc,
  /\bheaders\s*\[\s*\w+\s*\]\s*=(?!=)/,
  "F-17: no computed headers[k]=v assignment anywhere in the file",
);
assert.doesNotMatch(
  strippedSrc,
  /\[[^\]\n]*(?:["'`]Auth["'`]|["'`]oriz["'`]|["'`]Author["'`])[^\]\n]*\]\s*\.\s*join\s*\(/i,
  "F-17: no array-join building an Authorization name from short fragments",
);
assert.doesNotMatch(
  strippedSrc,
  /\b(?:const|let|var)\s+\w+\s*=\s*\w+\s*\[\s*["'`][^"'`]*["'`]\s*\]\s*;[^}]*\b\w+\s*\(/,
  "F-17: no bracket-read alias invoked as a function anywhere",
);
// F-18 (review round): template-joined exact-count==1 false-positives on a
// resolver name used as string data inside an interpolation (log text);
// the executable-access shapes above are the real invariant here.
assert.equal(
  (templateJoinedSrc.match(/resolveKanbanOSJwtToken\s*\(|\.resolveKanbanOSJwtToken\b/g) ?? [])
    .length,
  0,
  "F-17/F-18: no executable resolver access in template-joined code (string-data mentions allowed)",
);
// F-18 (review): cross-module coverage — follow autoUpdater.ts's relative
// import graph and assert no imported module carries a credential/provider
// surface (requestHeaders/Authorization/Bearer/resolver invocation/
// setFeedURL), closing the textual-only gap for provider construction
// moved outside applyGitHubUpdateProvider or into a helper module. The
// behavioral smoke's executed packaged-feed capture remains the runtime
// backstop for the packaged path.
{
  const visited = new Set();
  const queue = [resolve(desktopDir, "src/main/autoUpdater.ts")];
  while (queue.length) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    let content;
    try { content = readFileSync(file, "utf8"); } catch { continue; }
    if (!file.endsWith("autoUpdater.ts")) {
      assert.doesNotMatch(
        stripComments(content, true),
        /requestHeaders|\bAuthorization\b|\bBearer\b|resolveKanbanOSJwtToken\s*\(|\.resolveKanbanOSJwtToken\b|setFeedURL\s*\(/,
        `F-18: imported module ${file} must carry no credential/provider surface`,
      );
    }
    for (const m of content.matchAll(/(?:from\s+|import\s*\(?\s*|require\s*\(\s*)["'](\.[^"']+)["']/g)) {
      const base = resolve(file, "..", m[1]);
      const candidates = ["", ".ts", ".mts", ".mjs", ".js", ".json"].flatMap((e) => [base + e, resolve(base, "index" + e)]);
      if (m[1].endsWith(".js")) candidates.push(base.slice(0, -3) + ".ts");
      for (const cand of candidates) {
        try { readFileSync(cand, "utf8"); queue.push(cand); break; } catch {}
      }
    }
  }
  assert.ok(visited.size >= 2, "F-18: autoUpdater import graph must be walked (found only itself)");
}
console.log(`PASS auto-update-source-security-smoke (${variant})`);
