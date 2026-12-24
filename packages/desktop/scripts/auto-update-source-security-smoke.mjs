// Packaged-path source-text gate (supplementary to the behavioral gate):
// asserts the packaged GitHub provider construction in autoUpdater.ts cannot
// receive credentials or a caller-supplied feed, that packaged startup
// config ignores argv/env/deep-link feed overrides, and that the win32 NSIS
// install gate verifies the installer before install. The behavioral smoke
// does not exercise this packaged construction, so these assertions must run
// in the headline/:generic commands.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(
  resolve(import.meta.dirname, "../src/main/autoUpdater.ts"),
  "utf8",
);
const bodyOf = (name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`${name} body not terminated`);
};

// Packaged feed selection: dev feed only when unpackaged; otherwise the
// public GitHub provider with no headers/credentials in the feed object.
const providerBody = bodyOf("applyGitHubUpdateProvider");
assert.match(providerBody, /app\.isPackaged \? undefined : options\.updateFeedSource\?\.url\.trim\(\)/);
assert.match(providerBody, /provider: "github",\s*owner: "swcstudiospace",\s*repo: "kanbanos"/);
assert.doesNotMatch(providerBody, /resolveKanbanOSJwtToken|requestHeaders|Authorization|Bearer/);
assert.doesNotMatch(source.match(/applyGitHubUpdateProvider\(options\);\n/)?.[0] ?? "", /resolveKanbanOSJwtToken/);

// Packaged startup config ignores argv switch, env and post-"--" deep-link
// values before any of them are read.
const startupBody = bodyOf("resolveUpdateFeedSourceFromStartupConfig");
const packagedIdx = startupBody.indexOf("if (app.isPackaged) return undefined;");
assert.notEqual(packagedIdx, -1, "packaged startup config must early-return");
assert.ok(packagedIdx < startupBody.indexOf("readSwitchValue(argv"), "packaged guard must precede argv read");
assert.ok(packagedIdx < startupBody.indexOf("UPDATE_FEED_URL_ENV"), "packaged guard must precede env read");
const switchBody = bodyOf("readSwitchValue");
assert.match(switchBody, /if \(arg === "--"\) break;/, '"--" deep-link delimiter must stop switch parsing');

// No resolver call point exists outside the (unused on the GitHub path)
// options declaration: the credential resolver is never invoked.
const resolverCalls = [...source.matchAll(/resolveKanbanOSJwtToken\?\.\(|resolveKanbanOSJwtToken\(/g)];
assert.equal(resolverCalls.length, 0, "resolveKanbanOSJwtToken must never be called");

// NSIS gate: packaged win32 install verifies the actual installer file and
// blocks install on failure before prepare/install; the download-phase
// electron-updater callback is a no-op only because this gate replaced it.
assert.match(source, /process\.platform === "win32" && app\.isPackaged[\s\S]*?verifyWindowsUpdateInstaller\(installerPath\)/);
assert.match(source, /autoUpdater\.verifyUpdateCodeSignature = async \(\) => null;/);
const installBody = bodyOf("quitAndInstallUpdate");
const verifyIdx = installBody.indexOf("await verifyWindowsUpdateInstaller(installerPath)");
assert.notEqual(verifyIdx, -1);
assert.ok(verifyIdx < installBody.indexOf("onBeforeQuitAndInstall"), "verification must precede install preparation");
assert.match(installBody.slice(verifyIdx), /reportInstallVerificationFailure\(failure \?\? "unavailable", rejectUnavailable\);\s*return;/);
const verifyBody = bodyOf("verifyWindowsUpdateInstaller");
assert.match(verifyBody, /result\?\.result === "valid"\) return checkedSigner\(result\.subject\);/);
assert.match(verifyBody, /INVALID_POWERSHELL_SIGNATURE_STATUSES\.has\(status\) \? "invalid" : "unavailable"/);

console.log("PASS auto-update-source-security-smoke (packaged-path source assertions)");
