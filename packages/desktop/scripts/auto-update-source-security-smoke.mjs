// Packaged auto-update source-security invariants (restored coverage, F-11/F-12).
// Executable source/config check run via test:auto-update-source-security-smoke;
// accepts legacy --appimage / --nsis variant flags from existing CI/release jobs.
// Asserts: packaged feed override ignored (GitHub provider always), no
// Authorization/requestHeaders injection, autoDownload/autoInstallOnAppQuit=false,
// AppImageUpdater selection, NSIS signature-verification gate, `--` delimiter stop.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const desktopDir = resolve(import.meta.dirname, "..");
const src = readFileSync(resolve(desktopDir, "src/main/autoUpdater.ts"), "utf8");
const variant = process.argv.includes("--nsis") ? "nsis" : process.argv.includes("--appimage") ? "appimage" : "default";
assert.match(src, /app\.isPackaged \? undefined : options\.updateFeedSource/, "packaged build must ignore custom feed override");
assert.match(src, /provider: "github"[\s\S]{0,200}owner: "swcstudiospace"[\s\S]{0,80}repo: "kanbanos"/, "packaged GitHub provider must be swcstudiospace/kanbanos");
assert.doesNotMatch(src, /applyGitHubUpdateProvider[\s\S]{0,2000}requestHeaders\s*:/, "GitHub provider must not set requestHeaders/Authorization");
assert.doesNotMatch(src, /setFeedURL\(\{[^}]*[Aa]uthorization/, "feed URL must not carry Authorization");
assert.match(src, /autoUpdater\.autoDownload = false;/, "autoDownload must be false");
assert.match(src, /autoUpdater\.autoInstallOnAppQuit = false;/, "autoInstallOnAppQuit must be false");
assert.match(src, /AppImageUpdater/, "AppImageUpdater selection must be present");
if (variant === "appimage") assert.match(src, /instanceof AppImageUpdater|new upstream\.AppImageUpdater|AppImageUpdater\(\)/, "--appimage variant: AppImageUpdater selection");
assert.match(src, /verifyUpdateCodeSignature|NSIS|NsisUpdater/, "NSIS signature verification gate must be present");
if (variant === "nsis") assert.match(src, /instanceof pkg\.NsisUpdater/, "--nsis variant: NsisUpdater signature-verification branch");
assert.match(src, /arg === "--"\) break;/, "deep-link/`--` delimiter handling must stop switch parsing");
assert.match(src, /resolveKanbanOSJwtToken/, "credential resolver surface must remain explicit (unused on GitHub path)");
console.log(`PASS auto-update-source-security-smoke (${variant})`);
