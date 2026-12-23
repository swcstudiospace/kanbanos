// Packaged update-source trust gate (replacement for the retired Bearer-era
// fixture): packaged builds must ignore argv/env/direct/deep-link feed
// overrides, send no login Authorization, keep autoDownload/autoInstallOnAppQuit
// false, and verify the cached NSIS installer before prepare/install.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const src = await readFile(new URL("../src/main/autoUpdater.ts", import.meta.url), "utf8");

// Packaged: startup-config overrides ignored; "--" ends switch parsing (deep links).
assert.match(src, /if \(app\.isPackaged\) return undefined;/);
assert.match(src, /if \(arg === "--"\) break;/);
// Packaged direct input also ignored: dev feed only when not packaged.
assert.match(src, /app\.isPackaged \? undefined : options\.updateFeedSource/);
assert.match(src, /provider: "github",\s*\n\s*owner: "swcstudiospace",\s*\n\s*repo: "kanbanos"/);
// No login credential reaches the updater: no Bearer/Authorization header wiring.
assert.doesNotMatch(src, /Authorization|Bearer|toBearerAuthorization/);
// Explicit-download state machine defaults.
assert.match(src, /autoUpdater\.autoDownload = false;/);
assert.match(src, /autoUpdater\.autoInstallOnAppQuit = false;/);
// NSIS signature gate: verify (native, then one PowerShell fallback inside
// verifyWindowsUpdateInstaller) strictly before quit preparation/install.
const verifyIdx = src.indexOf("await verifyWindowsUpdateInstaller(installerPath)");
const prepareIdx = src.indexOf("await onBeforeQuitAndInstall?.()");
assert.ok(verifyIdx > 0 && prepareIdx > verifyIdx, "signature verification must precede install preparation");
assert.match(src, /readWindowsAuthenticodeSignature\(installerPath\)/);
console.log("PASS auto-update-source-security");
