// F-11: supplementary source-text invariants only. The behavioral gate is
// auto-update-source-security-behavioral-smoke.mjs (package script
// test:auto-update-source-security-smoke runs the default leg,
// --appimage, and --nsis-if-windows (F-16: chained so the named gate
// covers NSIS on win32; --nsis-if-windows SKIPs on non-win32 hosts
// with no NSIS evidence, and standalone --nsis is the separate :nsis
// script, win32 only);
// this file must not be cited in its place. F-13 (round-2):
// neither fixture proves the packaged win32 verifyUpdateCodeSignature
// override is installed/performs verification at install time in the
// packaged app — that remains packaged-Windows acceptance, so do not
// call either run a restored packaged-path security gate.
// Login-state scenarios (present/switch/logout/illegal/throw), download-
// carries-no-token, log-leak, and NSIS runtime signature verification have
// NO executable coverage here (generic-feed wire coverage lives in the
// behavioral smoke's unpackaged generic path and in
// auto-update-rollback-pending-smoke.mjs; neither covers the packaged
// GitHub provider wire). Legacy --appimage/--nsis flags
// assert only their own branch instead of re-running identical checks under
// a variant name; the package script runs this once. Assertions are
// code-shaped (assignments/instanceof/function body), never bare mentions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const desktopDir = resolve(import.meta.dirname, "..");
const src = readFileSync(resolve(desktopDir, "src/main/autoUpdater.ts"), "utf8");
const variant = process.argv.includes("--nsis")
  ? "nsis"
  : process.argv.includes("--appimage")
    ? "appimage"
    : "default";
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
const bodyOpen = src.indexOf("{", providerStart);
assert.ok(bodyOpen > providerStart, "applyGitHubUpdateProvider body must open");
// F-14: brace-match skipping strings/template literals (incl. ${} nesting),
// regex literals and comments, so '{'/'}' inside them cannot truncate/extend the body.
function findMatchingBrace(s, open) {
  let depth = 0;
  let lastSig = "";
  let lastWord = "";
  const regexAllowed = () =>
    lastSig === "" ||
    "(,=:[!&|?{;*%<>^~".includes(lastSig) ||
    [
      "return",
      "typeof",
      "case",
      "delete",
      "void",
      "in",
      "of",
      "instanceof",
      "new",
      "yield",
      "await",
    ].includes(lastWord);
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
          lastSig = "}";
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
    if (!/\s/.test(c)) {
      lastSig = c;
      lastWord = /[A-Za-z0-9_$]/.test(c) ? lastWord + c : "";
    }
  }
  return -1;
}
// F-22 self-check: division after `++`/`}` must not be consumed as a
// regex literal (which would swallow braces and hide later body content).
for (const synthetic of [
  "function f(){ let q = count++ / total; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let q = {k:1} / 2; return {}; }",
  // F-14: char immediately after a template interpolation's '}' must not
  // be swallowed, and nested braces inside ${...} must not truncate body.
  "function f(){ let q = `${a}` / 2; return { resolveKanbanOSJwtToken: 1 }; }",
  "function f(){ let s = `${ {k:1} }`; return { resolveKanbanOSJwtToken: 1 }; }",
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
if (variant === "appimage")
  assert.match(
    src,
    /autoUpdater instanceof AppImageUpdater/,
    "--appimage variant: AppImageUpdater selection",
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
if (variant === "nsis")
  assert.ok(nsisMatch, "--nsis variant: NsisUpdater signature-verification branch");
// F-13: this source-text PASS is not runtime NSIS evidence. The runtime
// scenarios (packaged signature checks + PowerShell fallback on the same
// file + verify -> prepare -> install ordering through
// quitAndInstallUpdate) live in the behavioral fixture's --nsis leg;
// assert they still exist there so deleting them cannot pass silently.
if (variant === "nsis") {
  const behavioralSrc = readFileSync(
    resolve(desktopDir, "scripts/auto-update-source-security-behavioral-smoke.mjs"),
    "utf8",
  );
  assert.match(
    behavioralSrc,
    /nsisRuntime/,
    "F-13: --nsis runtime scenarios must exist in auto-update-source-security-behavioral-smoke.mjs (this source PASS alone is not NSIS evidence)",
  );
}
// F-35: brace-bounded startup-config resolver — packaged must return before
// argv/env are read, the "--" break must live in readSwitchValue's own body,
// and the isPackaged ternary must feed the generic setFeedURL in providerBody.
function boundedBody(name) {
  const start = src.indexOf(name);
  assert.ok(start >= 0, `${name} must exist`);
  const openMatch = /\)(?:\s*:\s*[^{]*?)?\{/.exec(src.slice(start));
  assert.ok(openMatch, `${name} signature must be found`);
  const open = start + openMatch.index + openMatch[0].length - 1;
  const end = findMatchingBrace(src, open);
  assert.ok(end > open, `${name} body must be bounded`);
  return src.slice(start, end);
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
function stripComments(s) {
  let out = "";
  // F-12: track the previous significant token exactly like
  // findMatchingBrace so a '/' opening a regex literal is consumed as a
  // unit (quotes/comment openers inside it must not start a fake string
  // or comment and desync stripping), while division stays division.
  let lastSig = "";
  let lastWord = "";
  const regexAllowed = () =>
    lastSig === "" ||
    "(,=:[!&|?{;*%<>^~".includes(lastSig) ||
    [
      "return",
      "typeof",
      "case",
      "delete",
      "void",
      "in",
      "of",
      "instanceof",
      "new",
      "yield",
      "await",
    ].includes(lastWord);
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
          out += "  ";
          i += 2;
          continue;
        }
        if (s[i] === "$" && s[i + 1] === "{") {
          const end = findMatchingBrace(s, i + 1);
          out += s.slice(i, end);
          // F-15: step back so the loop lands past '}' without skipping
          // the following char (mirrors findMatchingBrace's -1 step-back).
          i = end > i ? end - 1 : i + 1;
          continue;
        }
        out += s[i] === "\n" ? "\n" : " ";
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
    if (!/\s/.test(c)) {
      lastSig = c;
      lastWord = /[A-Za-z0-9_$]/.test(c) ? lastWord + c : "";
    }
  }
  return out;
}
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
const strippedSrc = stripComments(src);
assert.equal(
  (strippedSrc.match(/resolveKanbanOSJwtToken/g) ?? []).length,
  1,
  "F-12: resolver identifier must appear only in its type declaration (no destructured/bracket/aliased access anywhere)",
);
assert.doesNotMatch(
  strippedSrc,
  /\[\s*["'`]resolveKanbanOSJwtToken["'`]\s*\]|["'`]Authorization["'`]|\.Authorization\b|\bAuthorization\s*(?::|=(?![=>])|[,}\])])|["'`]Bearer["'`]|\bBearer\s*:|requestHeaders\s*(?::|=(?![=>])|\()|\.setHeader\s*\(|\bheaders\s*\[|Author["'`]\s*\+|\+[^\n]{0,20}["'`]ization|["'`]Author["'`]\s*\+/i,
  'F-12/F-13: no bracket resolver access or Authorization/Bearer/requestHeaders header anywhere (incl. headers.set("Authorization",...), property assignment, and shorthand forms outside applyGitHubUpdateProvider)',
);
// F-13 (this round): split/computed spellings must not evade the checks
// above — quoted fragments of Authorization/resolver names (e.g.
// ["Author","ization"].join("")), concatenation, or bracket access whose
// key is built from fragments are rejected anywhere in the file. The
// behavioral smoke's executed packaged-feed capture is the backstop.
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
console.log(`PASS auto-update-source-security-smoke (${variant})`);
