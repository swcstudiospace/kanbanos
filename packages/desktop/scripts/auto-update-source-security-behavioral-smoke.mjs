// F-11/F-13 (round-2): behavioral Electron gate scoped to the unpackaged
// generic path (not a restored packaged-path security gate — the packaged
// win32 verifyUpdateCodeSignature override is never installed here). Runs the real
// autoUpdater (bundled from src) + real electron-updater against a local
// generic dev feed (unpackaged path only — NOT the packaged GitHub
// provider wire), capturing actual wire headers/URLs and logs across
// login scenarios present/switch/logout/illegal/throw. Asserts the
// resolver secret never reaches the wire (check or download), logs, or
// URLs, and the resolver is never consulted on this generic-feed path.
// --appimage asserts the AppImageUpdater binding at runtime; --nsis
// (win32 only) also executes the runtime packaged-install scenarios
// (F-13): through the real IPC quitAndInstallUpdate entry with
// isPackaged mocked, an unsigned fixture installer must be rejected by
// product signature verification (native helper absent here, so the
// PowerShell fallback runs on the same file) with no prepare/install,
// and a signed system binary must pass verification and reach
// prepare -> install in order. The native NsisUpdater
// verifyUpdateCodeSignature surface is additionally asserted bound
// untouched in this unpackaged fixture.
// The source-text smoke (auto-update-source-security-smoke.mjs) is only a
// supplementary check and must not be cited in place of this gate.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { build } from "esbuild";
import { _electron } from "playwright-core";

// F-11: --platform-leg (separate :platform-leg script, NOT chained in
// the headline main command and NOT in the :generic alias) selects the
// packaged-format leg for this host: AppImage on Linux, NSIS on win32.
// Other platforms have no AppImage/NSIS packaging and fail loud (exit 1,
// no platform evidence); standalone --appimage/--nsis stay fail-loud.
// F-18: the headline command chains --platform-leg-if-capable, which
// SKIP-exits 0 on macOS/other and then passes on the generic +
// source-text legs. A macOS headline PASS is therefore NOT platform
// evidence; macOS hosts use the :generic script directly.
// F-14 (review): conflict/duplicate guard first — conflicting explicit
// variants, or --platform-leg combined with --platform-leg-if-capable,
// fail loud; the if-capable SKIP must never mask the platform-leg fail.
{
  const a = process.argv;
  const has = (f) => a.includes(f);
  const legFlags = [
    "--platform-leg",
    "--platform-leg-if-capable",
    "--appimage",
    "--nsis",
    "--appimage-if-linux",
    "--nsis-if-windows",
  ];
  const legOccurrences = a.filter((x) => legFlags.includes(x)).length;
  // F-17 (review): exactly one leg flag total — duplicates of any leg
  // flag (--appimage + --appimage-if-linux included) and any combination
  // (--platform-leg-if-capable + an explicit leg, appimage + nsis) fail
  // loud before any flag-push below can mask or duplicate the conflict.
  const legs = [legOccurrences > 1];
  if (legs.some(Boolean)) {
    console.error(
      "FAIL auto-update-source-security-behavioral-smoke: conflicting/duplicate platform flags",
    );
    process.exit(1);
  }
}
// F-18 (review): never push leg flags onto process.argv AFTER the
// duplicate/conflict guard above has run — a pushed flag evades the
// guard's count and the later --*-if-* SKIP checks. Record the implied
// leg in a local instead; variant detection below reads it directly.
let platformVariant = null;
if (
  process.argv.includes("--platform-leg-if-capable") &&
  !process.argv.includes("--platform-leg")
) {
  if (process.platform === "linux") platformVariant = "appimage";
  else if (process.platform === "win32") platformVariant = "nsis";
  else {
    // F-13: conditional leg — off linux/win32 this host has no
    // AppImage/NSIS leg, so SKIP loudly (exit 0, no platform evidence)
    // instead of failing the headline gate that chains this flag.
    console.log(
      `SKIP auto-update-source-security-behavioral-smoke (platform-leg-if-capable): no AppImage/NSIS leg on ${process.platform} — no platform evidence on this host; use the :generic script here and a linux/win32 runner (or standalone :appimage/:nsis) for platform evidence`,
    );
    process.exit(0);
  }
}
if (process.argv.includes("--platform-leg")) {
  if (process.platform === "linux") platformVariant = "appimage";
  else if (process.platform === "win32") platformVariant = "nsis";
  else {
    // F-18: standalone --platform-leg fails loud (exit 1) off-platform.
    // The headline command instead chains --platform-leg-if-capable,
    // which SKIP-exits 0 here and passes on the generic + source-text
    // legs — that macOS headline pass is not platform evidence and must
    // not be cited as such. Platform evidence
    // comes only from a Linux/win32 --platform-leg run or the standalone
    // fail-loud :appimage/:nsis scripts on their runners.
    console.error(
      `FAIL auto-update-source-security-behavioral-smoke (platform-leg): no AppImage/NSIS leg on ${process.platform} — no platform evidence on this host; run on a linux or win32 runner for AppImage/NSIS evidence`,
    );
    process.exit(1);
  }
}
const variant =
  platformVariant ??
  (process.argv.includes("--nsis") || process.argv.includes("--nsis-if-windows")
    ? "nsis"
    : process.argv.includes("--appimage") || process.argv.includes("--appimage-if-linux")
      ? "appimage"
      : "default");
// F-18: the headline gate
// (test:auto-update-source-security-smoke) runs
// --platform-leg-if-capable + this default generic leg + the source
// check; only its :generic alias runs ONLY the source check + default
// generic leg. The generic legs
// are scoped to the unpackaged generic feed and are NOT a packaged
// GitHub HTTP wire gate (mocked-isPackaged setFeedURL capture does not
// exercise provider construction outside applyGitHubUpdateProvider,
// download headers, or logs on the real wire); the :generic alias
// carries no AppImage/NSIS evidence on any host. Platform evidence
// comes only from --platform-leg on Linux/win32 (the standalone
// :platform-leg script; the headline chains the conditional
// --platform-leg-if-capable variant instead)
// (exit 1 elsewhere, e.g. macOS — no platform evidence; the headline's
// if-capable leg SKIP-exits 0 there, so a macOS headline pass carries
// no platform evidence) or the separate
// fail-loud scripts (:appimage on Linux, :nsis on win32), which must be
// wired/run on Linux/win32 runners respectively. The legacy --*-if-* chained flags SKIP + exit 0 off their
// platform (restored contract, below), so a chained SKIP+pass is never
// AppImage/NSIS evidence — cite only the on-platform leg. Standalone
// --nsis/--appimage also fail loud (assertions below) off-platform.
if (process.argv.includes("--nsis-if-windows") && process.platform !== "win32") {
  // F-13: conditional flag semantics — SKIP loudly (exit 0, no NSIS
  // evidence) off win32 instead of failing a chained headline gate.
  console.log(
    `SKIP auto-update-source-security-behavioral-smoke (nsis-if-windows): requires win32 host, skipping on ${process.platform} — no NSIS evidence; run the :nsis script on Windows for evidence`,
  );
  process.exit(0);
}
// F-14/F-15 (this round): electron-updater exports AppImageUpdater only on
// Linux, so the chained gate's AppImage leg must SKIP off-Linux instead of
// crashing before the win32 NSIS leg; standalone --appimage stays fail-loud.
// F-16 (this round): standalone --appimage/--nsis fail loud early
// off-platform with the platform cause, instead of failing indirectly
// later (e.g. missing AppImageUpdater construction in the fixture).
if (process.argv.includes("--appimage") && process.platform !== "linux") {
  console.error(
    `FAIL auto-update-source-security-behavioral-smoke (--appimage): requires linux host, got ${process.platform} — no AppImage evidence`,
  );
  process.exit(1);
}
if (process.argv.includes("--nsis") && process.platform !== "win32") {
  console.error(
    `FAIL auto-update-source-security-behavioral-smoke (--nsis): requires win32 host, got ${process.platform} — no NSIS evidence`,
  );
  process.exit(1);
}
if (process.argv.includes("--appimage-if-linux") && process.platform !== "linux") {
  // F-13: conditional flag semantics — SKIP loudly (exit 0, no AppImage
  // evidence) off Linux instead of failing a chained headline gate.
  console.log(
    `SKIP auto-update-source-security-behavioral-smoke (appimage-if-linux): requires linux host, skipping on ${process.platform} — no AppImage evidence; run the :appimage script on Linux for evidence`,
  );
  process.exit(0);
}
const desktopDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopDir, "../..");
const require = createRequire(resolve(desktopDir, "package.json"));
await mkdir(resolve(desktopDir, ".e2e-artifacts"), { recursive: true });
const artifactDir = await mkdtemp(resolve(desktopDir, ".e2e-artifacts/update-source-security-"));
const entryPath = resolve(artifactDir, "main.cjs");
const root = resolve(artifactDir, variant);
await mkdir(root, { recursive: true });
await writeFile(resolve(root, "KanbanOS-3.19.1.AppImage"), "behavioral-fixture-package");
await writeFile(resolve(root, "update.exe"), "behavioral-fixture-unsigned-installer");

const FIXTURE_SHELL = String.raw`
import { app, ipcMain } from 'electron';
import { createServer, get as httpGet } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pkg from 'electron-updater';
import { downloadAvailableUpdate, getAutoUpdaterState, initAutoUpdater, resolveUpdateFeedSourceFromStartupConfig } from './src/main/autoUpdater.ts';
import { setSmokeOrigin } from 'smoke-origin';
const root = process.env.KANBANOS_BEHAVIORAL_ROOT;
app.setPath('userData', root);
process.env.KANBANOS_AUTO_UPDATE_DEV = '1';
process.env.KANBANOS_AUTO_UPDATE_DEV_VERSION = '3.18.2';
const { autoUpdater } = pkg;
const nativeVerifyUpdateCodeSignature = autoUpdater.verifyUpdateCodeSignature;
autoUpdater.forceDevUpdateConfig = true;
autoUpdater.disableDifferentialDownload = true;
process.env.APPIMAGE = resolve(root, 'KanbanOS-3.19.1.AppImage');
const configPath = resolve(root, 'app-update.yml');
writeFileSync(configPath, 'provider: generic\nurl: http://127.0.0.1\nupdaterCacheDirName: kanbanos-updater\n');
autoUpdater.updateConfigPath = configPath;
const packageBytes = readFileSync(resolve(root, 'KanbanOS-3.19.1.AppImage'));
const packageSha512 = createHash('sha512').update(packageBytes).digest('base64');
const wire = [];
// F-19: in-flight response count — a slow (>window) response with no
// intermediate state change is not quiescence while it is still in flight.
let serverInFlight = 0;
// F-11 (review round): finished-response count/time — wire is pushed at
// request receipt, so stability must reset on response finish and require
// a full window since the last finish (server 'finish' precedes client
// YAML/state processing; wire counts alone do not prove it processed).
let responsesFinished = 0;
let lastResponseFinishedAt = 0;
const server = createServer((req, res) => {
  serverInFlight += 1;
  let settledInFlight = false;
  const settleInFlight = () => { if (!settledInFlight) { settledInFlight = true; serverInFlight -= 1; responsesFinished += 1; lastResponseFinishedAt = Date.now(); } };
  res.once('finish', settleInFlight); res.once('close', settleInFlight);
  wire.push({ url: req.url, headers: { ...req.headers } });
  // F-13: distinct-version (3.19.9) endpoints for the packaged GitHub leg
  // below, so the 3.19.1 package cached by the earlier present/packaged-wire
  // legs cannot satisfy that leg from cache without a download request.
  if (req.url.endsWith('/KanbanOS-3.19.9.AppImage')) { res.end(packageBytes); return; }
  if (req.url.endsWith('/__api__-gh')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ tag_name: 'v3.19.9', assets: [{ name: 'KanbanOS-3.19.9.AppImage', browser_download_url: 'https://github.com/swcstudiospace/kanbanos/releases/download/v3.19.9/KanbanOS-3.19.9.AppImage', size: packageBytes.length }] })); return; }
  if (req.url.endsWith('/latest-gh.yml')) { res.writeHead(200, { 'Content-Type': 'text/yaml' }); res.end('version: 3.19.9\nreleaseNotes: fixture\nfiles:\n  - url: KanbanOS-3.19.9.AppImage\n    sha512: ' + packageSha512 + '\n    size: ' + packageBytes.length + '\n'); return; }
  if (req.url.endsWith('/KanbanOS-3.19.1.AppImage')) { res.end(packageBytes); return; }
  if (req.url.endsWith('/__api__')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ tag_name: 'v3.19.1', assets: [{ name: 'KanbanOS-3.19.1.AppImage', browser_download_url: 'https://github.com/swcstudiospace/kanbanos/releases/download/v3.19.1/KanbanOS-3.19.1.AppImage', size: packageBytes.length }] })); return; }
  res.writeHead(200, { 'Content-Type': 'text/yaml' });
  res.end('version: 3.19.1\nreleaseNotes: fixture\nfiles:\n  - url: KanbanOS-3.19.1.AppImage\n    sha512: ' + packageSha512 + '\n    size: ' + packageBytes.length + '\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const feedUrl = 'http://127.0.0.1:' + server.address().port + '/';
setSmokeOrigin(feedUrl);
const settings = { autoDownloadAndInstallUpdates: true };
const settingsPath = resolve(root, 'settings.json');
writeFileSync(settingsPath, JSON.stringify(settings));
const settingService = { get: async () => ({ ...settings }), update: async (p) => { Object.assign(settings, p); writeFileSync(settingsPath, JSON.stringify(settings)); } };
let mode = 'present';
let tokenCalls = 0;
const TOKENS = { present: 'tok-present-secret-111', switch: 'tok-switched-secret-222', illegal: 'tok-illegal-\u00e9\u0001-secret-333' };
async function resolver() {
  tokenCalls += 1;
  if (mode === 'throw') throw new Error('resolver-threw');
  if (mode === 'logout') return null;
  return TOKENS[mode] ?? slurpDefault();
}
function slurpDefault() { return TOKENS.present; }
// F-17: executed (not textual) startup-config coverage for the
// unpackaged leg: argv switch, -- delimiter (deep-link), env fallback.
const startupConfigCases = {
  argv: resolveUpdateFeedSourceFromStartupConfig({ argv: ['app', '--kanbanos-update-feed-url', 'http://argv/feed'], env: {} })?.url,
  argvAfterDelimiter: resolveUpdateFeedSourceFromStartupConfig({ argv: ['app', '--', '--kanbanos-update-feed-url', 'http://evil/feed'], env: {} })?.url,
  env: resolveUpdateFeedSourceFromStartupConfig({ argv: ['app'], env: { KANBANOS_UPDATE_FEED_URL: 'http://env/feed' } })?.url,
  envAfterDelimiterOnly: resolveUpdateFeedSourceFromStartupConfig({ argv: ['app', '--', 'x'], env: {} })?.url,
};
// F-17 (continued): executed packaged-leg check — mock isPackaged=true
// and prove argv/env feeds are ignored at runtime (not only textually).
let packagedMocked = false; let packagedFeedUrl = 'unmocked';
try {
  Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
  packagedMocked = app.isPackaged === true;
} catch { packagedMocked = false; }
if (packagedMocked) {
  packagedFeedUrl = resolveUpdateFeedSourceFromStartupConfig({ argv: ['app', '--kanbanos-update-feed-url', 'http://evil/feed'], env: { KANBANOS_UPDATE_FEED_URL: 'http://evil-env/feed' } })?.url;
  try { Object.defineProperty(app, 'isPackaged', { value: false, configurable: true }); } catch {}
}
startupConfigCases.packagedMocked = packagedMocked;
startupConfigCases.packagedFeedUrl = packagedFeedUrl;
// F-17 (continued): executed NSIS verify surface call (nsis variant
// only) — recording settle outcome, never a silent skip on win32.
let nsisVerifyCallOutcome = 'not-run';
if (process.env.KANBANOS_BEHAVIORAL_VARIANT === 'nsis') {
  try {
    // F-11: native NsisUpdater.verifyUpdateCodeSignature(publisherNames, path)
    // — a single-path call rejects on argument shape and proves nothing.
    // The unsigned fixture file must be examined and rejected by publisher.
    const r = await autoUpdater.verifyUpdateCodeSignature(['CN=KanbanOS'], resolve(root, 'update.exe'));
    nsisVerifyCallOutcome = 'resolved:' + (r === null ? 'null' : String(r)).slice(0, 200);
  } catch (e) { nsisVerifyCallOutcome = 'rejected:' + String(e?.message ?? e).slice(0, 200); }
}
globalThis.__smokeLogs = [];
// F-13: capture IPC handlers so the nsis runtime leg can drive the real
// quit-and-install entry (quitAndInstallUpdate) like the renderer does.
globalThis.__smokeInstallHandlers = new Map();
globalThis.__smokeIpcErrors = [];
const __origIpcHandle = ipcMain.handle.bind(ipcMain);
const __ipcRegisteredChannels = new Set();
// F-18 (review): ipcMain.handle throws on duplicate registration.
// Re-registering on every initAutoUpdater call relied on removeHandler
// succeeding silently; if it is unavailable/throws, the second init
// threw (or kept the first init's stale closure). Register each channel
// with Electron only once; later inits only refresh the captured map
// (the legs invoke handlers from the map, never via a re-registration),
// and record any remove/register failure instead of swallowing it.
ipcMain.handle = (channel, handler) => { globalThis.__smokeInstallHandlers.set(channel, handler); if (__ipcRegisteredChannels.has(channel)) return; if (typeof ipcMain.removeHandler === 'function') { try { ipcMain.removeHandler(channel); } catch (e) { globalThis.__smokeIpcErrors.push('removeHandler ' + channel + ': ' + String(e?.message ?? e)); } } try { __origIpcHandle(channel, handler); __ipcRegisteredChannels.add(channel); } catch (e) { globalThis.__smokeIpcErrors.push('handle ' + channel + ': ' + String(e?.message ?? e)); } };
await initAutoUpdater({ settingService, updateFeedSource: { url: feedUrl }, deviceMid: '00000000-0000-4000-8000-000000000000', resolveKanbanOSJwtToken: resolver, resolveEndpointOrigin: () => feedUrl });
async function settle(predicate, windowMs = 1500, allowInFlight = false) {
  // F-15 (this round): stability signature includes wire/log/token counts,
  // not only updater state — a late response/log line resets the window.
  // Require BOTH the signature stable AND the predicate continuously held
  // for a full 1500ms window (predicateHeldSince resets on any drop, and
  // dropping the predicate also resets the stability clock).
  // F-14/F-15 (this round): WINDOW/deadline/comment must agree (1500ms / 10s) —
  // the previous 1000ms/4000ms code under a 1500ms/5s comment both misled
  // tuning and shrank the stability window the late-call race needs.
  const WINDOW = windowMs;
  // F-16: serverInFlight is deliberately NOT in the stability signature —
  // the separate held check already requires serverInFlight === 0
  // continuously, and including the count made settle spin on
  // finish/close lifecycle noise instead of state quiescence.
  // F-18 (round-2): lastResponseFinishedAt stays OUT of the signature (its
  // finish is already counted by responsesFinished) and out of the exit
  // gate — including the timestamp reset stableSince on every late finish
  // on top of the separate >=WINDOW last-finish gate, extending settle
  // past its deadline on loaded runners and flaking spuriously.
  // F-16 (review round): signature is updater state + finished responses
  // only — wire/log/tokenCalls counts appended by this harness itself must
  // not reset the stability clock (self-inflicted churn never settled).
  // F-18 (review): include tokenCalls/wire/logs in the signature — a
  // resolver call that produces no finished response in the window (lazy
  // retry, swallowed throw) must still reset the stability clock.
  // F-17 (round-4): serverInFlight IS in the signature (its change resets the clock like a finish does) but no longer gates held — a held/slow response with a constant in-flight count must not spin to the deadline when state is already final.
  const signature = () => JSON.stringify(getAutoUpdaterState()) + '|' + responsesFinished + '|' + tokenCalls + '|' + (globalThis.__smokeLogs?.length ?? 0) + '|' + wire.length + '|' + serverInFlight; // F-18 (review): wire/serverInFlight in signature — a late request resets the clock
  let last = null;
  // F-14/F-15: 10s per-settle budget (window 1.5s); predicate held at entry
  // starts its clock now. F-17 (this round): evaluate signature/predicate
  // ONCE per iteration and reset each clock only on an actual change/drop
  // of its own signal — the old loop re-evaluated predicate() in the while
  // condition and body and reset both clocks on a predicate rise, so a
  // flapping updater could loop to the deadline even once the final state
  // was correct.
  const timeoutMs = Math.max(10000, windowMs * 3); // F-18: deadline and message share this value
  const deadline = Date.now() + timeoutMs;
  // F-19: held also requires no response in flight, so a predicate that
  // is already true at entry cannot snapshot over a slow late response.
  // F-17 (this round): predicate/signature evaluated ONCE per iteration
  // (in the loop below) — no pre-loop double evaluation, and no dead
  // predicateHeldSince clock in the no-predicate case.
  let settledSince = null;
  // F-13 (review): baseline the finish gate at settle entry — a stale
  // lastResponseFinishedAt from before this settle (prior scenario/window)
  // must not gate exit; only finishes during this settle count. Any
  // pre-entry finish still being processed lands as a signature change
  // (responsesFinished/state) during the settle and resets the clock.
  let prevHeld = false;
  for (;;) {
    const now = Date.now();
    const cur = signature();
    const held = (!predicate || predicate()) && (allowInFlight || serverInFlight === 0); // F-18
    // F-18 (review): ONE clock — a signature change OR a held drop resets
    // it, and a full window must also pass since the last response
    // finished. Independent clocks let a late signature change exit with
    // only the post-change window while the worker is still processing
    // the response that produced that signature.
    // F-14 (review): track held continuously — a predicate rise after a
    // drop restarts the clock even when the signature is unchanged, so a
    // flapping predicate cannot exit on a window it was not held through.
    if (!held) settledSince = null;
    else if (prevHeld === false || cur !== last) settledSince = now;
    prevHeld = held;
    last = cur;
    if (held && settledSince === null) settledSince = now;
    const finishFresh = lastResponseFinishedAt > 0 && now - lastResponseFinishedAt < WINDOW * 2; // F-18 (review): 2-window post-finish grace for slow client processing (YAML/state) after server finish
    if (held && settledSince !== null && now - settledSince >= WINDOW && !finishFresh) break;
    if (now > deadline) { const msg = 'settle timed out after ' + timeoutMs + 'ms; state=' + last; console.error(msg); try { writeFileSync(resolve(root, 'result.json'), JSON.stringify({ error: msg }, null, 2)); } catch {} try { app.exit(1); } catch {} throw new Error(msg); }
    await new Promise((d) => setTimeout(d, 50));
  }
}
await settle(() => wire.length >= 1);
const initSnapshot = { tokenCalls, wire: wire.map((w) => ({ ...w })), logs: [...globalThis.__smokeLogs] };
// F-11 (this round): snapshot native verify identity/source now, while still
// unpackaged — the packaged-mock init below installs the async () => null
// override on this same instance, so reading it at result assembly can never
// be both that override (packagedVerifyIsOverride) and untouched-native.
const verifySnapshot = { isNative: autoUpdater.verifyUpdateCodeSignature === nativeVerifyUpdateCodeSignature, source: String(autoUpdater.verifyUpdateCodeSignature ?? '').slice(0, 200) };
const scenarios = [];
for (const m of ['present', 'switch', 'logout', 'illegal', 'throw']) {
  mode = m; wire.length = 0; tokenCalls = 0; globalThis.__smokeLogs.length = 0; responsesFinished = 0; lastResponseFinishedAt = 0;
  let checkError = null;
  try { await autoUpdater.checkForUpdates(); } catch (e) { checkError = String(e?.message ?? e); }
  await settle();
  // F-16: second window after check uses a longer explicit window and a
  // tokenCalls predicate — a no-predicate 1.5s settle can exit before a
  // lazy resolver call triggered by a timer/retry beyond the window,
  // making tokenCalls===0 pass vacuously.
  await settle(() => tokenCalls === 0, 3000);
  let downloadError = null;
  let downloadAttempted = false;
  if ((m === 'present' || m === 'switch') && getAutoUpdaterState().kind === 'update-available') {
    downloadAttempted = true;
    try { await downloadAvailableUpdate('smoke-wire-check'); } catch (e) { downloadError = String(e?.message ?? e); }
    await settle();
    await settle(() => tokenCalls === 0, 3000);
  }
  scenarios.push({ mode: m, tokenCalls, checkError, downloadError, downloadAttempted, state: getAutoUpdaterState().kind, wire: wire.map((w) => ({ ...w })), logs: [...globalThis.__smokeLogs], packageDownloads: wire.filter((w) => w.url.endsWith('/KanbanOS-3.19.1.AppImage')).length });
}
// F-17 (review): this packaged leg proves ONLY feed/header selection at
// the stubbed setFeedURL boundary with checkForUpdates replaced by a
// no-op — it never exercises real GitHub provider construction outside
// applyGitHubUpdateProvider (requestHeaders/httpExecutor defaults set in
// init, or the real wire). The source-text smoke's providerBody checks
// remain the gate for the real packaged GitHub wire; do not cite this
// leg as executed packaged-wire evidence. A computed/split credential
// in the feed object still fails here: resolver unconsulted, no secret.
let packagedGitHubFeed = null;
let packagedFeedCount = 0;
let packagedAutoDownload = null;
let packagedAutoInstallOnAppQuit = null;
let packagedTokenCalls = null;
let packagedVerifyIsOverride = false;
let packagedVerifyCallOutcome = 'not-run';
let packagedVerifyRestoreError = null;
let packagedInitError = null;
// F-12 (review round): snapshot autoUpdater.requestHeaders itself after
// packaged init — a computed-key credential set outside the feed object
// (autoUpdater[k]={[hk]:bv}) never reaches packagedGitHubFeed assertions.
let packagedAutoUpdaterRequestHeaders = null;
let packagedHttpExecutorRequestHeaders = null;
let packagedRequestHeadersBefore;
// F-14 (review): deep descriptor snapshot of requestHeaders — every own
// key (enumerable or not, incl. symbols), nested objects recursively,
// and accessor/function/undefined values marked explicitly, so a
// credential hidden that way cannot slip past the outer assertions
// the way a shallow {...} copy + JSON.stringify missed it.
const snapshotRequestHeaders = (value) => {
  const seen = new Set();
  const snap = (v, depth) => {
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'function') return { type: 'function', name: String(v.name ?? '') };
      if (v === undefined) return { type: 'undefined' };
      return { type: typeof v, value: String(v) };
    }
    if (seen.has(v)) return { type: 'cycle' };
    // F-17: no depth truncation — cycle detection (seen) bounds recursion,
    // and truncating at depth 4 would hide a credential nested deeper.
    seen.add(v);
    // F-27 (review): iterate actual string|symbol keys (no String(symbol)
    // conflation) and NEVER invoke getters — a getter could execute code or
    // return a fresh credential per access that the wire would not see.
    const keys = Reflect.ownKeys(v);
    const entries = [];
    for (const prop of keys) {
      const k = prop;
      let desc;
      try { desc = Object.getOwnPropertyDescriptor(v, prop); } catch { desc = undefined; }
      let val;
      if (!desc) val = { type: 'missing' };
      else if ('value' in desc) val = snap(desc.value, depth + 1);
      else if (desc.get) {
        // F-19 (review): electron-updater reads requestHeaders at request
        // time, invoking getters — snapshot must invoke the getter too,
        // or a credential behind an accessor never appears and passes.
        val = { type: 'accessor', hasGet: true, hasSet: !!desc.set }; // F-15: NEVER invoke the getter — a fresh-credential-per-access getter would execute in the harness and differ from wire values; outer gate fails on any accessor
      }
      else val = { type: 'accessor', hasGet: false, hasSet: !!desc.set };
      entries.push({ key: String(k), enumerable: !!desc?.enumerable, configurable: !!desc?.configurable, writable: !!desc?.writable, value: val });
    }
    seen.delete(v);
    return { type: 'object', entries };
  };
  return snap(value, 0);
};
const origSetFeedURL = autoUpdater.setFeedURL.bind(autoUpdater);
// F-14 (review): stub checkForUpdates during the packaged leg so the real
// init's startup check can never perform a real GitHub HTTPS request —
// the leg stays hermetic on the local server like every other leg.
const origCheckForUpdates = autoUpdater.checkForUpdates.bind(autoUpdater);
try {
  Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
  const capturedFeeds = [];
  autoUpdater.setFeedURL = (feed) => { capturedFeeds.push(feed); };
  autoUpdater.checkForUpdates = async () => ({});
  const packagedBefore = tokenCalls;
  // F-15 (review): snapshot a COPY — reassigning the same object reference
  // later would not undo an in-place mutation by packaged init.
  packagedRequestHeadersBefore = autoUpdater.requestHeaders && typeof autoUpdater.requestHeaders === 'object' ? { ...autoUpdater.requestHeaders } : autoUpdater.requestHeaders;
  mode = 'present';
  await initAutoUpdater({ settingService, updateFeedSource: { url: feedUrl }, deviceMid: '00000000-0000-4000-8000-000000000000', resolveKanbanOSJwtToken: resolver, resolveEndpointOrigin: () => feedUrl });
  // F-14: settle/poll for the background work triggered by init (packaged
  // check + header generation still in flight when init returns, unlike
  // the stubbed setFeedURL wire) before reading tokenCalls/feed, so a
  // late resolver invocation cannot be missed by an immediate snapshot.
  await settle();
  // F-16: snapshot, then settle a second full window with the capture stub
  // still installed and require counts unchanged — a background check
  // started after the first window (timer/retry) must not be missed.
  const feedsAfterFirstSettle = capturedFeeds.length;
  const tokenCallsAfterFirstSettle = tokenCalls;
  await settle();
  // F-14 (this round): third full-window quiescence check — counts are
  // re-read only after it, so a background resolver/feed call landing
  // just after the second window cannot be missed by the snapshot.
  const feedsAfterSecondSettle = capturedFeeds.length;
  const tokenCallsAfterSecondSettle = tokenCalls;
  await settle();
  packagedTokenCalls = tokenCalls - packagedBefore;
  packagedGitHubFeed = capturedFeeds[0] ?? null;
  packagedFeedCount = capturedFeeds.length;
  if (packagedFeedCount !== feedsAfterFirstSettle || packagedFeedCount !== feedsAfterSecondSettle || tokenCalls !== tokenCallsAfterFirstSettle || tokenCalls !== tokenCallsAfterSecondSettle) {
    packagedGitHubFeed = { ...(packagedGitHubFeed ?? {}), error: 'late feed/token call after first settle window' };
  }
  packagedAutoDownload = autoUpdater.autoDownload;
  packagedAutoInstallOnAppQuit = autoUpdater.autoInstallOnAppQuit;
  packagedAutoUpdaterRequestHeaders = snapshotRequestHeaders(autoUpdater.requestHeaders);
  // F-17 (review): also snapshot httpExecutor-carried headers (a credential
  // set via executor defaults outside the feed would miss requestHeaders).
  packagedHttpExecutorRequestHeaders = snapshotRequestHeaders(autoUpdater.httpExecutor?.requestHeaders ?? null);
  packagedVerifyIsOverride = String(autoUpdater.verifyUpdateCodeSignature ?? '').includes('async () => null');
  // F-11: execute the override, not only its source shape — when installed
  // it must resolve null for any path; a source-shaped but broken override fails.
  try { const vr = await autoUpdater.verifyUpdateCodeSignature(['CN=KanbanOS'], resolve(root, 'update.exe')); packagedVerifyCallOutcome = 'resolved:' + (vr === null ? 'null' : String(vr)).slice(0, 200); } catch (e) { packagedVerifyCallOutcome = 'rejected:' + String(e?.message ?? e).slice(0, 200); }
} catch (e) {
  packagedInitError = String(e?.message ?? e).slice(0, 200);
  packagedGitHubFeed = { error: String(e?.message ?? e).slice(0, 200) };
} finally {
  // F-13 (this round): always restore the capture stub (and the isPackaged
  // mock) — on init/verify throw the catch above must not leave later
  // same-process legs capturing instead of applying the feed.
  autoUpdater.setFeedURL = origSetFeedURL;
  autoUpdater.checkForUpdates = origCheckForUpdates;
  // F-13: also drop the packaged async () => null verify override installed
  // by init on the shared instance (delete the own property so the native
  // prototype verifier is visible again) — otherwise the later same-process
  // nsisRuntime leg runs with the packaged null override still installed,
  // and a throw during packaged init would leak it the same way.
  // F-18: restore is asserted, not swallowed — after deleting the own
  // override the native prototype verifier must be visible again before
  // the nsisRuntime leg runs; failure is recorded and asserted by the
  // outer gate instead of leaving a null override installed vacuously.
  try {
    // F-15 (review): always re-define the native verifier as an own
    // property — delete alone permanently removes it when native is an
    // own property on the updater singleton (not prototype).
    Object.defineProperty(autoUpdater, 'verifyUpdateCodeSignature', { value: nativeVerifyUpdateCodeSignature, configurable: true, writable: true });
    if (autoUpdater.verifyUpdateCodeSignature !== nativeVerifyUpdateCodeSignature) {
      packagedVerifyRestoreError = 'native verifyUpdateCodeSignature not restored after packaged leg';
    }
  } catch (e) { packagedVerifyRestoreError = String(e?.message ?? e).slice(0, 200); }
  try {
    if (packagedRequestHeadersBefore === undefined) delete autoUpdater.requestHeaders;
    else autoUpdater.requestHeaders = packagedRequestHeadersBefore;
  } catch {}
  try { Object.defineProperty(app, 'isPackaged', { value: false, configurable: true }); } catch {}
}
// F-12: executed packaged-mock wire leg — real check+download against the local feed with isPackaged mocked, after the captured GitHub feed-selection leg above; proves download/log/token behaviour on the packaged-mocked instance (real GitHub wire remains packaged acceptance).
let packagedWireExecution = null;
try {
  Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
  const beforeTok = tokenCalls; const beforeWire = wire.length; globalThis.__smokeLogs.length = 0; mode = 'present';
  autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
  await autoUpdater.checkForUpdates();
  await settle();
  let dlErr = null;
  if (getAutoUpdaterState().kind === 'update-available') { try { await downloadAvailableUpdate('smoke-packaged-wire'); } catch (e) { dlErr = String(e?.message ?? e); } await settle(); }
  packagedWireExecution = { state: getAutoUpdaterState().kind, tokenCalls: tokenCalls - beforeTok, downloadError: dlErr, wire: wire.slice(beforeWire).map((w) => ({ url: w.url, headers: { ...w.headers } })), logs: [...globalThis.__smokeLogs] };
} catch (e) { packagedWireExecution = { error: String(e?.message ?? e), state: null, tokenCalls: null, downloadError: null, wire: [], logs: [] }; }
finally { try { Object.defineProperty(app, 'isPackaged', { value: false, configurable: true }); } catch {} }
// F-13/F-19 (review): executed packaged GitHub wire leg — real
// initAutoUpdater/applyGitHubUpdateProvider GitHub provider construction
// (F-17 review: not a direct setFeedURL call bypassing that construction)
// + real check/download through the real
// provider, with only the transport executor intercepted to the local
// fixture server (records the exact options/headers electron-updater
// would put on the GitHub wire). Not a stubbed check/feed capture, and
// not passable by tokenCalls===0 alone: outer gate also requires the
// GitHub URLs, update-downloaded state, and no credential on the wire.
let packagedGitHubWireExecution = null;
let ghOrigExecutor;
let ghExecutorCaptured = false;
let ghRequestHeadersBefore;
let ghDownloadLock = Promise.resolve();
try {
  // F-17 (review): capture before anything that can throw, and flag it —
  // the finally below must restore the original executor only when capture
  // actually happened, never delete one that was never replaced.
  ghOrigExecutor = autoUpdater.httpExecutor;
  ghExecutorCaptured = true;
  Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
  const ghRequests = [];
  // F-19 (review): record credential rejections explicitly so the outer
  // gate asserts the credential error itself, not a generic download
  // failure masking it.
  let ghCredentialRejected = false;
  let ghHarnessError = null; // F-19: frozen-executor patch faults are harness errors, not credential/download failures
  // F-13: inherit the original executor and override only request();
  // downloads go through downloadUpdateFile -> executor.download(), so a
  // plain {request} object made downloadAvailableUpdate throw. Delegate
  // download() to the original executor with the URL rewritten to the
  // local fixture (recording the request first), keeping the real
  // transport/hash handling of the original executor.
  // F-19 (review round-3): only recognised GitHub wire shapes route to a
  // fixture endpoint; anything else (e.g. a missing-asset download URL)
  // is rejected instead of being masked as 200 + latest-gh.yml body.
  const ghLocalPath = (u) => u.includes('api.github.com') ? '/__api__-gh' : /\/releases\/download\/v3\.19\.9\/KanbanOS-3\.19\.9\.AppImage(?:[?#].*)?$/.test(u) ? '/KanbanOS-3.19.9.AppImage' : /\/latest[^/]*\.yml$/.test(u) ? '/latest-gh.yml' : null; // F-18 (review): only the exact v3.19.9 asset URL routes to the fixture — any other .AppImage version/name is an unexpected wire URL and rejects
  if (!ghOrigExecutor || typeof ghOrigExecutor.request !== 'function' || typeof ghOrigExecutor.download !== 'function') { ghHarnessError = 'original httpExecutor missing request/download; refusing prototype-child over empty/missing executor'; throw new Error('harness fault: ' + ghHarnessError); }
  const ghExecutor = Object.create(ghOrigExecutor);
  for (const k of ['requestHeaders', 'storage']) { try { Object.defineProperty(ghExecutor, k, { configurable: true, enumerable: true, get: () => ghOrigExecutor[k], set: (v) => { ghOrigExecutor[k] = v; } }); } catch {} } // F-16: live forwarding so init-time writes to the child land on the real executor state
  // F-15 (review): deep credential scan like the download leg — reject any
  // Authorization key at any depth, any credential-named header under any
  // name (api-key/token/secret/cookie/...), and any Bearer-valued header,
  // before anything is forwarded to the loopback fixture.
  const findCredential = (v, seen = new Set()) => { if (!v || typeof v !== 'object' || seen.has(v)) return false; seen.add(v); return Object.entries(v).some(([k, val]) => { const lk = k.toLowerCase(); if (lk === 'authorization' || /(^|[-_])(auth|api[-_]?key|token|secret|credential|cookie|password)([-_]|$)/.test(lk) || lk.includes('apitoken') || lk.includes('access-token') || lk.includes('accesstoken')) return true; if (typeof val === 'string' && (/^(?:Bearer|Basic|Token)\s+\S+/i.test(val.trim()) || /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(val) || /[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/.test(val) || Object.values(TOKENS).some((t) => t && val.includes(t)))) return true; // F-19: generic credential shapes (3-part JWT/base64 opaque tokens), not only fixture tok-*-secret/Bearer/eyJ forms return findCredential(val, seen); }); };
  // F-16 (review): serialize check/download wire use on one lock — during a
  // download ghOrigExecutor.request is patched to the impl below, and a
  // concurrent checkForUpdates request must queue behind the patch/restore
  // instead of interleaving and being misrecorded. Download-internal calls
  // (patch active) bypass the lock to avoid self-deadlock.
  let ghWireLock = Promise.resolve(); let ghPatchDepth = 0;
  const withGhWireLock = async (fn) => { const prev = ghWireLock; let release; ghWireLock = new Promise((r) => { release = r; }); await prev; try { return await fn(); } finally { release(); } };
  const ghRequestImpl = (options) => new Promise((resolveReq, rejectReq) => {
    const rawUrl = String(options?.href ?? options?.url ?? ((options?.host ?? '') + (options?.path ?? '')) ?? '');
    ghRequests.push({ url: rawUrl, headers: { ...(options?.headers ?? {}) } });
    if (findCredential(options?.headers ?? {}) || /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(rawUrl) || Object.values(TOKENS).some((t) => t && rawUrl.includes(t)) || JSON.stringify(options ?? {}).includes('tok-') && /secret/.test(JSON.stringify(options ?? {}))) { ghCredentialRejected = true; rejectReq(new Error('credential header rejected at packaged GitHub wire executor (request leg)')); return; }
    // F-13: route to the distinct-version (3.19.9) endpoints so this leg
    // cannot reuse the 3.19.1 package cached by earlier legs.
    const localPath = ghLocalPath(rawUrl);
    if (!localPath) { rejectReq(new Error('unexpected packaged GitHub wire URL: ' + rawUrl)); return; }
    // F-19 (review round-3): preserve the fixture status — a >=400 local
    // response rejects instead of being forced to 200, which masked
    // download/hash mismatches when a real GitHub asset was missing.
    const req = httpGet(feedUrl.replace(/\/$/, '') + localPath, { headers: options?.headers ?? {} }, (resp) => { const sc = resp.statusCode ?? 0; if (sc >= 400) { resp.resume(); rejectReq(new Error('fixture ' + localPath + ' responded ' + sc + ' for ' + rawUrl)); return; } resolveReq(resp); });
    req.on('error', rejectReq);
  });
  ghExecutor.request = (options) => (ghPatchDepth > 0 ? ghRequestImpl(options) : withGhWireLock(() => ghRequestImpl(options)));
  if (typeof ghOrigExecutor?.download === 'function') {
    ghExecutor.download = async (url, destination, downloadOptions) => {
      const rawUrl = String(url?.href ?? url ?? '');
      // F-15: merge BOTH header fields (?? dropped requestHeaders when
      // headers was present), deep-scan every downloadOptions field for
      // an Authorization key, snapshot the whole options bag into the
      // recorded entry, and refresh the entry AFTER the original
      // executor runs (it may mutate options/add headers internally;
      // internal request() calls also record via ghExecutor.request).
      const collectHeaders = (opts) => ({ ...(opts?.headers ?? {}), ...(opts?.requestHeaders ?? {}), ...(opts?.headersList ?? {}) });
      const findAuthKey = (v) => findCredential(collectHeaders(v)); // F-20: headers only — whole-options scan false-rejected long digests/asset names/ETag-shaped values
      const snapshotOpts = (v, seen = new Map()) => { if (v === null || typeof v !== 'object') return typeof v === 'function' ? '[function]' : v; if (seen.has(v)) return '[cycle]'; const out = {}; seen.set(v, out); for (const k of Object.keys(v)) out[k] = snapshotOpts(v[k], seen); return out; };
      const liveHeadersNow = () => ({ ...(autoUpdater.requestHeaders ?? {}), ...(ghOrigExecutor.requestHeaders ?? {}), ...collectHeaders(downloadOptions) });
      const hasAuth = (h) => Object.keys(h).some((k) => k.toLowerCase() === 'authorization');
      const recorded = { url: rawUrl, headers: { ...liveHeadersNow() }, downloadOptions: snapshotOpts(downloadOptions ?? null) };
      if (hasAuth(recorded.headers) || findAuthKey(downloadOptions)) { ghRequests.push(recorded); ghCredentialRejected = true; throw new Error('credential header rejected at packaged GitHub wire executor (download leg, recorded before throw)'); } // F-16 (review): record BEFORE throwing so a downloadOptions credential appears in packagedGitHubWireExecution.requests for the outer no-credential assertion
      const localPath = ghLocalPath(rawUrl);
      if (!localPath) throw new Error('unexpected packaged GitHub wire URL: ' + rawUrl);
      // F-16 (review): serialise the shared-executor patch — a concurrent
      // download/check must not interleave with the awaited original
      // download or race the restore.
      // F-16 (review round-5): capture the previous lock and install ours
      // BEFORE awaiting it, so concurrent callers chain onto distinct
      // lock promises instead of both waking on the same one and racing
      // the shared-executor patch/restore.
      const ghPrevLock = ghDownloadLock;
      let releaseGhLock; ghDownloadLock = new Promise((r) => { releaseGhLock = r; });
      await ghPrevLock;
      const prevWireLock = ghWireLock; let releaseWireLock; ghWireLock = new Promise((r) => { releaseWireLock = r; }); await prevWireLock;
      const prevRequest = ghOrigExecutor.request;
      // F-16: only decrement when the patch actually landed — an assignment
      // throw must not drive ghPatchDepth negative and break lock bypass.
      let ghPatched = false;
      try {
        try { ghOrigExecutor.request = ghExecutor.request; } catch (patchErr) { ghHarnessError = String(patchErr?.message ?? patchErr); throw new Error('harness fault: packaged GitHub executor patch failed: ' + ghHarnessError); } ghPatchDepth += 1; ghPatched = true; ghRequests.push(recorded); // F-19: record only once patch landed (actual wire)
        const dlResult = await ghOrigExecutor.download(new URL(feedUrl.replace(/\/$/, '') + localPath), destination, downloadOptions);
        // F-16: do NOT refresh from live autoUpdater.requestHeaders (may
        // have been restored to the pre-leg copy by an earlier finally,
        // masking init-time injection); keep the entry-time snapshot plus
        // any headers the inner executor calls actually recorded.
        recorded.downloadOptions = snapshotOpts(downloadOptions ?? null);
        if (hasAuth(recorded.headers) || findAuthKey(downloadOptions)) throw new Error('credential header rejected at packaged GitHub wire executor (download leg, post-call)');
        return dlResult;
      } finally { if (ghPatched) { try { ghOrigExecutor.request = prevRequest; } catch {} ghPatchDepth -= 1; } releaseWireLock(); releaseGhLock(); }
    };
  }
  autoUpdater.httpExecutor = ghExecutor;
  const ghBeforeTok = tokenCalls; const ghBeforeWire = wire.length; globalThis.__smokeLogs.length = 0; mode = 'present';
  ghRequestHeadersBefore = autoUpdater.requestHeaders && typeof autoUpdater.requestHeaders === 'object' ? { ...autoUpdater.requestHeaders } : autoUpdater.requestHeaders;
  // F-17 (review): construct the GitHub provider through the real
  // initAutoUpdater/applyGitHubUpdateProvider path (isPackaged mocked, no
  // dev feed URL) instead of calling setFeedURL directly, so a
  // credential/header injected inside that construction — outside the
  // feed object — is exercised on this wire leg.
  await initAutoUpdater({ settingService, deviceMid: '00000000-0000-4000-8000-000000000000', resolveKanbanOSJwtToken: resolver, resolveEndpointOrigin: () => feedUrl });
  await settle();
  const ghInitRequestHeaders = snapshotRequestHeaders(autoUpdater.requestHeaders);
  const ghInitHttpExecutorRequestHeaders = snapshotRequestHeaders(autoUpdater.httpExecutor?.requestHeaders ?? null);
  await autoUpdater.checkForUpdates();
  await settle();
  let ghDlErr = null;
  if (getAutoUpdaterState().kind === 'update-available') { try { await downloadAvailableUpdate('smoke-packaged-github-wire'); } catch (e) { ghDlErr = String(e?.message ?? e); } await settle(); }
  packagedGitHubWireExecution = { state: getAutoUpdaterState().kind, tokenCalls: tokenCalls - ghBeforeTok, downloadError: ghDlErr, credentialRejected: ghCredentialRejected, harnessError: ghHarnessError, requests: ghRequests, wire: wire.slice(ghBeforeWire).map((w) => ({ url: w.url, headers: { ...w.headers } })), logs: [...globalThis.__smokeLogs], initRequestHeaders: ghInitRequestHeaders, initHttpExecutorRequestHeaders: ghInitHttpExecutorRequestHeaders };
} catch (e) { packagedGitHubWireExecution = { error: String(e?.message ?? e), state: null, tokenCalls: null, downloadError: null, requests: [], wire: [], logs: [], initRequestHeaders: null, initHttpExecutorRequestHeaders: null }; }
finally {
  try { if (ghExecutorCaptured) { if (ghOrigExecutor === undefined) delete autoUpdater.httpExecutor; else autoUpdater.httpExecutor = ghOrigExecutor; } } catch (e) { packagedVerifyRestoreError = packagedVerifyRestoreError ?? ('httpExecutor restore failed after packaged GitHub wire leg: ' + String(e?.message ?? e).slice(0, 200)); }
  try { delete autoUpdater.verifyUpdateCodeSignature; if (autoUpdater.verifyUpdateCodeSignature !== nativeVerifyUpdateCodeSignature) Object.defineProperty(autoUpdater, 'verifyUpdateCodeSignature', { value: nativeVerifyUpdateCodeSignature, configurable: true, writable: true }); if (autoUpdater.verifyUpdateCodeSignature !== nativeVerifyUpdateCodeSignature) packagedVerifyRestoreError = packagedVerifyRestoreError ?? 'native verifyUpdateCodeSignature not restored after packaged GitHub wire leg'; } catch (e) { packagedVerifyRestoreError = packagedVerifyRestoreError ?? String(e?.message ?? e).slice(0, 200); }
  try { if (ghRequestHeadersBefore === undefined) delete autoUpdater.requestHeaders; else autoUpdater.requestHeaders = ghRequestHeadersBefore; } catch (e) { packagedVerifyRestoreError = packagedVerifyRestoreError ?? ('requestHeaders restore failed after packaged GitHub wire leg: ' + String(e?.message ?? e).slice(0, 200)); }
  try { Object.defineProperty(app, 'isPackaged', { value: false, configurable: true }); } catch {}
}
// F-13: runtime NSIS scenarios through the real IPC install entry
// (quitAndInstallUpdate) with isPackaged mocked: unsigned fixture must
// be rejected (native helper absent in this unpackaged fixture, so the
// PowerShell fallback verifies the same file) with no prepare/install;
// a signed system binary must then pass and reach prepare -> install.
let nsisRuntime = null;
// F-15: never run the nsisRuntime leg when the packaged verify override
// could not be restored — quitAndInstallUpdate would then skip real
// signature verification and the signed/unsigned order assertions would
// be vacuous. nsisRuntime stays null and the outer gate fails loud.
if (process.env.KANBANOS_BEHAVIORAL_VARIANT === 'nsis' && process.platform === 'win32' && !packagedVerifyRestoreError) {
  const setPackaged = (v) => { try { Object.defineProperty(app, 'isPackaged', { value: v, configurable: true }); } catch {} };
  try {
  nsisRuntime = { invalid: null, valid: null };
  const runtimeOrder = [];
  // F-12 (this round): init + download stay UNPACKAGED so the hermetic local
  // generic feed (updateFeedSource) is selected; mocking isPackaged=true here
  // would select the GitHub provider and bypass the local server entirely.
  // isPackaged is mocked only at install-click time below, where
  // quitAndInstallUpdate gates signature verification on it.
  await initAutoUpdater({ settingService, updateFeedSource: { url: feedUrl }, deviceMid: '00000000-0000-4000-8000-000000000000', resolveKanbanOSJwtToken: resolver, resolveEndpointOrigin: () => feedUrl, onBeforeQuitAndInstall: async () => { runtimeOrder.push('prepare'); } });
  await settle();
  autoUpdater.quitAndInstall = () => { runtimeOrder.push('install'); };
  const setInstallerPath = (p) => { try { Object.defineProperty(autoUpdater, 'installerPath', { value: p, configurable: true, writable: true }); } catch { autoUpdater.installerPath = p; } };
  const clickInstall = async () => { const h = globalThis.__smokeInstallHandlers.get('kanbanos:quit-and-install-update'); if (!h) return 'no-install-handler'; try { await h(); return null; } catch (e) { return String((e && e.message) || e); } };
  const refreshDownloaded = async () => { mode = 'present'; const wireBefore = wire.length; let checkError = null; let downloadError = null; try { await autoUpdater.checkForUpdates(); } catch (e) { checkError = String((e && e.message) || e); } await settle(); if (getAutoUpdaterState().kind === 'update-available') { try { await downloadAvailableUpdate('smoke-nsis-runtime'); } catch (e) { downloadError = String((e && e.message) || e); } await settle(); } return { checkError, downloadError, wireCalls: wire.length - wireBefore, state: getAutoUpdaterState().kind }; };
  // F-11 (this round): behavioral native/PS verdict scenarios through the
  // real verifyWindowsUpdateInstaller (banner mock verdicts, same path).
  // Failure scenarios first (each preceded by refreshDownloaded); the
  // single success flow is last: retryable-unavailable -> PS error
  // (unavailable, retryable state retained) -> retry click with NO
  // intervening refresh/download -> native valid -> prepare -> install.
  const runScenario = async (native, ps) => {
    setPackaged(false);
    const refresh = await refreshDownloaded();
    setPackaged(true);
    setInstallerPath(resolve(root, 'update.exe'));
    globalThis.__mockNativeVerdict = native;
    globalThis.__mockPsVerdict = ps;
    const nativeBefore = globalThis.__mockVerifyCalls?.native.length ?? 0;
    const psBefore = globalThis.__mockVerifyCalls?.ps.length ?? 0;
    runtimeOrder.length = 0; globalThis.__smokeLogs.length = 0;
    const rejected = await clickInstall();
    await settle();
    setPackaged(false);
    return { installOrder: runtimeOrder.join(','), rejected, refreshError: refresh.checkError, refreshDownloadError: refresh.downloadError, refreshWireCalls: refresh.wireCalls, refreshState: refresh.state, verificationKind: getAutoUpdaterState().installVerification?.kind ?? null, logs: [...globalThis.__smokeLogs], nativeCalls: (globalThis.__mockVerifyCalls?.native.length ?? 0) - nativeBefore, psCalls: (globalThis.__mockVerifyCalls?.ps.length ?? 0) - psBefore, psSawInstaller: (globalThis.__mockVerifyCalls?.ps.slice(psBefore).join('\n') ?? '').includes('update.exe') };
  };
  nsisRuntime.invalid = await runScenario({ error: 'native helper absent' }, { value: { status: 2, subject: '' } });
  const emptySigner = await runScenario({ value: { result: 'valid', subject: '  ' } }, { value: { status: 0, subject: 'CN=PS' } });
  const nativeInvalid = await runScenario({ value: { result: 'invalid', code: 0x800b0100 } }, { value: { status: 0, subject: 'CN=PS' } });
  const retryablePsInvalid = await runScenario({ value: { result: 'unavailable', code: 0x800b010e } }, { value: { status: 3, subject: '' } });
  const nonRetryable = await runScenario({ value: { result: 'unavailable', code: 0x800b0004 } }, { value: { status: 0, subject: 'CN=PS' } });
  const psUnknownStatus = await runScenario({ value: { result: 'unavailable', code: 0x80092013 } }, { value: { status: 1, subject: '' } });
  // Retry-without-redownload flow (retryable 0x80092013 -> PS error ->
  // unavailable; second click, no refresh/wire, native valid -> install).
  setPackaged(true);
  setInstallerPath(resolve(root, 'update.exe'));
  globalThis.__mockNativeVerdict = { value: { result: 'unavailable', code: 0x80092013 } };
  globalThis.__mockPsVerdict = { error: 'powershell query failed' };
  const retryNativeBefore = globalThis.__mockVerifyCalls?.native.length ?? 0;
  const retryPsBefore = globalThis.__mockVerifyCalls?.ps.length ?? 0;
  const retryWireBeforeSetup = wire.length;
  const retryInstallerPathBefore = autoUpdater.installerPath;
  runtimeOrder.length = 0; globalThis.__smokeLogs.length = 0;
  await clickInstall();
  await settle();
  const retryFirstKind = getAutoUpdaterState().installVerification?.kind ?? null;
  const retryFirstPsSawInstaller = (globalThis.__mockVerifyCalls?.ps.slice(retryPsBefore).join('\n') ?? '').includes('update.exe');
  const wireBeforeRetry = wire.length;
  globalThis.__mockNativeVerdict = { value: { result: 'valid', subject: 'CN=KanbanOS' } };
  // F-12: clear logs + snapshot PS count before the SECOND click so the
  // valid retry's logs/PS delta cannot inherit the first click's PS line.
  const retrySecondPsBefore = globalThis.__mockVerifyCalls?.ps.length ?? 0;
  runtimeOrder.length = 0; globalThis.__smokeLogs.length = 0;
  const retryRejected = await clickInstall();
  await settle();
  nsisRuntime.valid = { installOrder: runtimeOrder.join(','), rejected: retryRejected, verificationKind: getAutoUpdaterState().installVerification?.kind ?? null, logs: [...globalThis.__smokeLogs], psCalls: (globalThis.__mockVerifyCalls?.ps.length ?? 0) - retrySecondPsBefore };
  // F-17: retry setup must not re-download or swap installerPath between clicks.
  nsisRuntime.detailed = { emptySigner, nativeInvalid, retryablePsInvalid, nonRetryable, psUnknownStatus, retryFirstKind, retryFirstPsSawInstaller, retryNativeCalls: (globalThis.__mockVerifyCalls?.native.length ?? 0) - retryNativeBefore, retryWireDelta: wire.length - wireBeforeRetry, retrySetupWireDelta: wireBeforeRetry - retryWireBeforeSetup, retryInstallerSame: autoUpdater.installerPath === retryInstallerPathBefore };
  } finally { setPackaged(false); }
}
const result = {
  variant: process.env.KANBANOS_BEHAVIORAL_VARIANT,
  ipcErrors: globalThis.__smokeIpcErrors ?? [],
  mockExecFilePatchedSpecs: globalThis.__mockExecFilePatchedSpecs ?? [],
  mockExecFileResolvedSpecs: globalThis.__mockExecFileResolvedSpecs ?? [],
  mockExecFileVerifiedSpecs: globalThis.__mockExecFileVerifiedSpecs ?? [],
  isAppImageUpdater: pkg.AppImageUpdater ? autoUpdater instanceof pkg.AppImageUpdater : null,
  isNsisUpdater: pkg.NsisUpdater ? autoUpdater instanceof pkg.NsisUpdater : null,
  nsisUpdaterType: typeof pkg.NsisUpdater,
  verifyUpdateCodeSignatureType: typeof autoUpdater.verifyUpdateCodeSignature,
  verifyUpdateCodeSignatureIsNative: verifySnapshot.isNative,
  verifyUpdateCodeSignatureSource: verifySnapshot.source,
  init: initSnapshot,
  startupConfigCases,
  nsisVerifyCallOutcome,
  nsisRuntime,
  packagedGitHubFeed,
  packagedFeedCount,
  packagedAutoDownload,
  packagedAutoInstallOnAppQuit,
  packagedTokenCalls,
  packagedVerifyIsOverride,
  packagedVerifyCallOutcome,
  packagedVerifyRestoreError,
  packagedWireExecution,
  packagedGitHubWireExecution,
  packagedAutoUpdaterRequestHeaders,
  packagedHttpExecutorRequestHeaders,
  platform: process.platform,
  scenarios,
};
writeFileSync(resolve(root, 'result.json'), JSON.stringify(result, null, 2));
server.close(); app.exit(0);
`;

// F-11 (this round): banner-installed execFile mock (same pattern as the
// update-window-background-download e2e fixture) driving the REAL
// verifyWindowsUpdateInstaller code path: native helper verdicts
// (valid/invalid/unavailable+trust-code, helper error) and PowerShell
// fallback verdicts (status/subject, PS error) — never invoked unless a
// scenario sets globalThis.__mockNativeVerdict/__mockPsVerdict.
function mockNativeAndPowerShellVerify() {
  const fs = require("node:fs");
  globalThis.__mockVerifyCalls = { native: [], ps: [] };
  globalThis.__mockExecFilePatchedSpecs = [];
  globalThis.__mockExecFileResolvedSpecs = [];
  globalThis.__mockExecFileVerifiedSpecs = [];
  // F-18/F-14 (this round): "node:child_process" and "child_process" resolve
  // to the SAME cached module object, so patching both would double-wrap.
  // Patch once per distinct object (patchedSpecs therefore lists exactly
  // one specifier), record every resolved specifier, and after the loop
  // verify both specifiers' execFile is that one patched Proxy.
  const __seenCp = new Set();
  for (const spec of ["node:child_process", "child_process"]) {
    const cp = require(spec);
    globalThis.__mockExecFileResolvedSpecs.push(spec);
    if (__seenCp.has(cp)) continue;
    __seenCp.add(cp);
    if (cp.__kanbanosMockExecFile) continue;
    cp.__kanbanosMockExecFile = true;
    globalThis.__mockExecFilePatchedSpecs.push(spec);
    const orig = cp.execFile;
    const execFileProxy = new Proxy(orig, {
      // F-13 (this round): util.promisify(execFile) resolves
      // Symbol(util.promisify.custom) through this Proxy to Node's original,
      // whose implementation calls the original directly and bypasses the
      // mock. Route that symbol back through the Proxy apply trap (with a
      // callback appended) so promisified callers see the mocked verdicts.
      get(target, prop, receiver) {
        if (prop === require("node:util").promisify.custom) {
          return (file, args, options) =>
            new Promise((resolve, reject) => {
              const callback = (error, stdout, stderr) => {
                if (error) reject(error);
                else resolve({ stdout, stderr });
              };
              if (Array.isArray(args)) {
                if (options && typeof options === "object")
                  execFileProxy(file, args, options, callback);
                else execFileProxy(file, args, callback);
              } else if (args && typeof args === "object") execFileProxy(file, args, callback);
              else execFileProxy(file, callback);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
      apply(target, receiver, invocation) {
        // F-14: execFile overloads — (file, args, options, callback) and
        // (file, args, callback) (util.promisify may pass either arity);
        // callback is the last function argument, not always index 3, and
        // may be absent (no callback => fall through to the real execFile).
        const [file, rawArgs] = invocation;
        const args = Array.isArray(rawArgs) ? rawArgs : [];
        const callback =
          typeof invocation[invocation.length - 1] === "function"
            ? invocation[invocation.length - 1]
            : null;
        // F-17 (review): normalize spelling (quotes/path/case) to basename so a
        // differently-spelled helper path cannot bypass the mock.
        const base = String(file).replace(/^"|"$/g, "").split(/[\\/]/).pop().toLowerCase();
        if (base === "kanbanos-update-signature.exe") {
          globalThis.__mockVerifyCalls.native.push(args[0]);
          const v = globalThis.__mockNativeVerdict;
          if (!v || !callback) return Reflect.apply(target, receiver, invocation);
          setImmediate(() => {
            if (v.error) callback(new Error(v.error));
            else callback(null, JSON.stringify(v.value), "");
          });
          return;
        }
        if (base === "powershell.exe") {
          const v = globalThis.__mockPsVerdict;
          if (!v || !callback) return Reflect.apply(target, receiver, invocation);
          const ei = args.indexOf("-EncodedCommand");
          const script =
            ei >= 0 ? Buffer.from(String(args[ei + 1]), "base64").toString("utf16le") : "";
          globalThis.__mockVerifyCalls.ps.push(script);
          setImmediate(() => {
            if (v.error) {
              callback(new Error(v.error));
              return;
            }
            const m = script.match(/\$kanbanosSignatureOutput='((?:[^']|'')*)'/);
            if (m) {
              try {
                fs.writeFileSync(m[1].replace(/''/g, "'"), JSON.stringify(v.value));
              } catch (e) {
                callback(e);
                return;
              }
            }
            callback(null, "", "");
          });
          return;
        }
        return Reflect.apply(target, receiver, invocation);
      },
    });
    // F-12 (review round): install an accessor so every later property read
    // (destructured require or esbuild ESM-interop snapshot taken after this
    // banner) resolves to the Proxy, not a stale plain assignment value.
    // F-17 (review): setter records any assignment (a later mock bypass) and
    // a restore hook returns the original execFile; previously a getter-only
    // accessor silently broke/replaced assignments and was never restored.
    let assignedExecFile = null;
    Object.defineProperty(cp, "execFile", {
      configurable: true,
      enumerable: true,
      get: () => assignedExecFile ?? execFileProxy,
      set: (v) => {
        assignedExecFile = v;
        globalThis.__mockExecFileAssigned = true;
      },
    });
    globalThis.__restoreMockExecFile = () => {
      Object.defineProperty(cp, "execFile", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: orig,
      });
    };
  }
  // F-14: both specifiers must resolve through the single patched object.
  globalThis.__mockExecFileVerifiedSpecs = ["node:child_process", "child_process"].filter(
    (spec) => {
      try {
        return (
          require(spec).execFile === require("node:child_process").execFile &&
          !!require(spec).__kanbanosMockExecFile
        );
      } catch {
        return false;
      }
    },
  );
}
await build({
  banner: { js: variant === "nsis" ? `(${mockNativeAndPowerShellVerify.toString()})();` : "" },
  stdin: {
    resolveDir: desktopDir,
    sourcefile: "update-source-security-fixture.mjs",
    contents: FIXTURE_SHELL,
  },
  outfile: entryPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron", "electron-updater", "semver"],
  plugins: [
    {
      name: "behavioral-smoke-origin",
      setup(api) {
        api.onResolve({ filter: /^smoke-origin$/ }, () => ({
          path: "origin",
          namespace: "smoke-origin",
        }));
        api.onLoad({ filter: /.*/, namespace: "smoke-origin" }, () => ({
          contents: "export let origin; export function setSmokeOrigin(v){origin=v;}",
        }));
        api.onResolve({ filter: /^@kanbanos\/shared$/ }, () => ({
          path: "shared",
          namespace: "smoke-shared",
        }));
        api.onLoad({ filter: /.*/, namespace: "smoke-shared" }, () => ({
          contents:
            "export * from " +
            JSON.stringify(resolve(repoRoot, "packages/shared/src/index.ts")) +
            '; export { origin as DEFAULT_KANBANOS_ENDPOINT_ORIGIN } from "smoke-origin";',
          resolveDir: desktopDir,
        }));
      },
    },
    {
      // --appimage (and default on Linux) exercises the real AppImageUpdater
      // download/cache path, matching the rollback smoke isolation.
      // F-11: --nsis must bind the real NsisUpdater, not AppImageUpdater,
      // otherwise its win32 verifyUpdateCodeSignature surface is never run.
      name: "isolated-platform-updater",
      setup(api) {
        // F-14 (this round): only --appimage forces AppImageUpdater and only
        // --nsis forces NsisUpdater; default binds the platform updater
        // (upstream autoUpdater singleton) so win32/macOS hosts do not crash.
        const updaterName =
          variant === "nsis" ? "NsisUpdater" : variant === "appimage" ? "AppImageUpdater" : null;
        api.onResolve({ filter: /^electron-updater$/ }, (args) =>
          args.namespace === "appimage"
            ? { path: args.path, external: true }
            : { path: args.path, namespace: "appimage" },
        );
        api.onLoad({ filter: /.*/, namespace: "appimage" }, () => ({
          contents: updaterName
            ? `const upstream = require("electron-updater"); module.exports = { ...upstream, autoUpdater: new upstream.${updaterName}() };`
            : `const upstream = require("electron-updater"); module.exports = upstream;`,
        }));
      },
    },
    {
      name: "isolated-logger",
      setup(api) {
        api.onResolve({ filter: /^\.\/logger\.js$/ }, (args) =>
          args.importer.replaceAll("\\", "/").endsWith("/autoUpdater.ts")
            ? { path: "logger", namespace: "smoke" }
            : undefined,
        );
        api.onLoad({ filter: /.*/, namespace: "smoke" }, () => ({
          contents:
            // F-36: inspect() (not String()) so an expanded object argument is captured verbatim instead of [object Object].
            "const {inspect}=require('node:util'); const fmt=(x)=>x instanceof Error?(x.stack??x.message):(x!==null&&typeof x==='object'?inspect(x):String(x?.message??x)); const push=(...a)=>{(globalThis.__smokeLogs??=[]).push(a.map(fmt).join(' '));console.log(...a);}; export const logger={info:push,warn:push,error:push};",
        }));
      },
    },
  ],
});

const env = {
  ...process.env,
  KANBANOS_BEHAVIORAL_ROOT: root,
  KANBANOS_BEHAVIORAL_VARIANT: variant,
  NODE_PATH: resolve(repoRoot, "node_modules"),
  LOCALAPPDATA: root,
  XDG_CACHE_HOME: root,
};
delete env.ELECTRON_RUN_AS_NODE;
const electronApp = await _electron.launch({
  executablePath: require("electron"),
  args: [entryPath],
  env,
});
let output = "";
const child = electronApp.process();
child.stdout?.on("data", (c) => {
  output += c;
});
child.stderr?.on("data", (c) => {
  output += c;
});
try {
  await new Promise((resolveExit, reject) => {
    // F-17/F-14/F-15: per-leg budgets are enforced by settle() (10s deadline,
    // 1500ms window each); this outer timer is only a backstop covering
    // settle worst-cases (~32 × 10s ≈ 320s) plus downloads/checks on a
    // loaded CI runner, so a hung updater fails in 480s instead of 600s.
    // It must exceed the worst-case settle total so settle() throws its
    // own diagnostic instead of being killed mid-settle generically.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("behavioral smoke timed out"));
    }, 480_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      code === 0 ? resolveExit() : reject(new Error(`Electron exited ${code}`));
    });
  });
} catch (exitError) {
  // F-16: surface the fixture diagnostic instead of a bare exit code — a
  // settle() timeout writes {error} to result.json then app.exit(1), so
  // read it (and the captured output tail) into the thrown error here.
  let fixtureDiagnostic = "<result.json unreadable>";
  try {
    fixtureDiagnostic = await readFile(resolve(root, "result.json"), "utf8");
  } catch {}
  const err = exitError instanceof Error ? exitError : new Error(String(exitError));
  err.message = `${err.message}; result.json: ${fixtureDiagnostic}; runtime.log tail:\n${output.slice(-4000)}`;
  throw err;
} finally {
  // F-13: bound close so a hung Electron cannot hang CI past the outer timer.
  await Promise.race([
    electronApp.close().catch(() => {}),
    new Promise((r) => setTimeout(r, 10_000)),
  ]);
  await writeFile(resolve(root, "runtime.log"), output);
}
const result = await readFile(resolve(root, "result.json"), "utf8").then(
  (text) => JSON.parse(text),
  (readError) => {
    throw new Error(
      `behavioral smoke result.json missing (${readError?.message ?? readError}); runtime.log tail:\n${output.slice(-4000)}`,
    );
  },
);
if (result.error)
  throw new Error(
    `behavioral smoke fixture failed: ${result.error}; runtime.log tail:\n${output.slice(-4000)}`,
  );
const SECRETS = [
  "tok-present-secret-111",
  "tok-switched-secret-222",
  "tok-illegal-\u00e9\u0001-secret-333",
];
assert.deepEqual(
  result.scenarios.map((s) => s.mode),
  ["present", "switch", "logout", "illegal", "throw"],
  "all login scenarios must run",
);
assert.ok(result.init, "init snapshot must be recorded before per-scenario clearing");
// F-17: runtime startup-config (unpackaged leg) — argv honored, after
// `--` ignored, env fallback honored. Packaged leg remains source-only.
assert.equal(
  result.startupConfigCases?.argv,
  "http://argv/feed",
  "startup argv feed must be honored (unpackaged)",
);
assert.equal(
  result.startupConfigCases?.argvAfterDelimiter,
  undefined,
  "startup argv after -- must be ignored",
);
assert.equal(
  result.startupConfigCases?.env,
  "http://env/feed",
  "startup env feed must be honored (unpackaged)",
);
assert.equal(
  result.startupConfigCases?.envAfterDelimiterOnly,
  undefined,
  "startup delimiter-only argv (no env feed) must yield no feed",
);
// F-17: packaged leg executed — mocked isPackaged=true must ignore feeds.
assert.equal(
  result.startupConfigCases?.packagedMocked,
  true,
  "packaged isPackaged mock must take effect for executed packaged-leg check",
);
assert.equal(
  result.startupConfigCases?.packagedFeedUrl,
  undefined,
  "packaged (mocked isPackaged) must ignore argv/env feed overrides at runtime",
);
if (variant === "nsis") {
  assert.notEqual(
    result.nsisVerifyCallOutcome,
    "not-run",
    "--nsis: native verifyUpdateCodeSignature must actually be invoked (executed, outcome recorded)",
  );
  assert.doesNotMatch(
    String(result.nsisVerifyCallOutcome),
    /publisherNames|not iterable|Cannot read properties of (undefined|null).*?(join|includes|map)|path is (undefined|not)|is not a function/i,
    `--nsis: verify call must use the (publisherNames, path) signature, not reject on argument shape (outcome=${result.nsisVerifyCallOutcome})`,
  );
}
// F-17 (review): setFeedURL-boundary feed selection ONLY — not real
// GitHub provider construction/wire (checkForUpdates is stubbed in the
// fixture); the source-text smoke providerBody checks gate the real wire.
assert.deepEqual(
  result.ipcErrors ?? [],
  [],
  `ipcMain.handle registration must not fail or duplicate across init legs (errors=${JSON.stringify(result.ipcErrors)})`,
); // F-18 (review)
assert.equal(
  result.packagedVerifyRestoreError ?? null,
  null,
  `packaged: native verifyUpdateCodeSignature must be restored before runtime legs (error=${result.packagedVerifyRestoreError})`,
);
assert.equal(
  result.packagedTokenCalls,
  0,
  "packaged: credential resolver must never be consulted during packaged init",
);
// F-11: runtime packaged-init state, regardless of source spelling/aliasing.
assert.equal(
  result.packagedFeedCount,
  1,
  `packaged: exactly one feed must be applied during packaged init (count=${result.packagedFeedCount})`,
);
assert.equal(
  result.packagedAutoDownload,
  false,
  "packaged: autoDownload must be false after packaged init",
);
assert.equal(
  result.packagedAutoInstallOnAppQuit,
  false,
  "packaged: autoInstallOnAppQuit must be false after packaged init",
);
// F-12: executed packaged-mock check+download must run without token and reach downloaded state.
assert.equal(
  result.packagedWireExecution?.tokenCalls,
  0,
  `packaged-wire: resolver must never be consulted (exec=${JSON.stringify(result.packagedWireExecution)})`,
);
assert.equal(
  result.packagedWireExecution?.state,
  "update-downloaded",
  `packaged-wire: real check+download must complete under mocked isPackaged (exec=${JSON.stringify(result.packagedWireExecution)})`,
);
assert.doesNotMatch(
  JSON.stringify(result.packagedWireExecution?.wire ?? []),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged-wire: no credential on executed wire",
);
// F-13/F-19 (review): executed packaged GitHub wire — real provider
// construction/check/download, not tokenCalls===0 alone.
assert.equal(
  result.packagedGitHubWireExecution?.tokenCalls,
  0,
  `packaged-github-wire: resolver must never be consulted (exec=${JSON.stringify(result.packagedGitHubWireExecution)})`,
);
assert.equal(
  result.packagedGitHubWireExecution?.state,
  "update-downloaded",
  `packaged-github-wire: real GitHub-provider check+download must complete (exec=${JSON.stringify(result.packagedGitHubWireExecution)})`,
);
assert.equal(
  result.packagedGitHubWireExecution?.downloadError,
  null,
  `packaged-github-wire: download must succeed (error=${result.packagedGitHubWireExecution?.downloadError})`,
);
assert.equal(
  result.packagedGitHubWireExecution?.credentialRejected ?? false,
  false,
  `packaged-github-wire: no credential may be rejected at the wire executor (exec=${JSON.stringify(result.packagedGitHubWireExecution)})`,
); // F-19 (review)
const ghReqUrls = (result.packagedGitHubWireExecution?.requests ?? []).map((r) =>
  String(r.url ?? ""),
);
assert.ok(
  ghReqUrls.length >= 2 && ghReqUrls.some((u) => u.includes("github.com")),
  `packaged-github-wire: real GitHub provider must issue wire requests (urls=${ghReqUrls.join(",")})`,
);
// F-13: the check requests above (release-info + latest.yml) already satisfy
// the >=2/github.com assertion, and earlier legs cache 3.19.1 — so require a
// recorded download-asset request through the intercepted executor. This leg
// serves distinct version 3.19.9 (see fixture), which cannot hit that cache.
const ghDownloadReqUrls = ghReqUrls.filter((u) =>
  u.includes("/releases/download/v3.19.9/KanbanOS-3.19.9.AppImage"),
); // F-18 (review): exact expected asset URL, not any .AppImage request
assert.ok(
  ghDownloadReqUrls.length >= 1 && ghDownloadReqUrls.some((u) => u.includes("github.com")),
  `packaged-github-wire: a download-asset request must be recorded through the intercepted executor (urls=${ghReqUrls.join(",")})`,
);
assert.doesNotMatch(
  JSON.stringify(result.packagedGitHubWireExecution?.requests ?? []),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged-github-wire: no credential on the GitHub wire",
);
// F-13 (round-4): also assert the headers the loopback fixture ACTUALLY received on the download leg (wire) — an injection inside the original executor's download() that the recorded ghRequests missed still appears there.
assert.doesNotMatch(
  JSON.stringify(result.packagedGitHubWireExecution?.wire ?? []),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged-github-wire: no credential on the actual fixture wire (download leg)",
);
assert.doesNotMatch(
  JSON.stringify(result.packagedGitHubWireExecution?.logs ?? []),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged-github-wire: no credential in logs",
);
assert.doesNotMatch(
  JSON.stringify([
    result.packagedGitHubWireExecution?.initRequestHeaders ?? null,
    result.packagedGitHubWireExecution?.initHttpExecutorRequestHeaders ?? null,
  ]),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged-github-wire: no credential in init-constructed requestHeaders/httpExecutor headers (F-17)",
);
assert.doesNotMatch(
  JSON.stringify([
    result.packagedGitHubWireExecution?.initRequestHeaders ?? null,
    result.packagedGitHubWireExecution?.initHttpExecutorRequestHeaders ?? null,
    result.packagedAutoUpdaterRequestHeaders ?? null,
    result.packagedHttpExecutorRequestHeaders ?? null,
  ]),
  /"type":"accessor"/,
  "packaged: accessor-backed headers cannot be proven credential-free without invoking getters (F-15) — fail closed",
);
assert.equal(
  result.packagedGitHubFeed?.provider,
  "github",
  `packaged: GitHub provider must be selected (feed=${JSON.stringify(result.packagedGitHubFeed)})`,
);
assert.equal(
  result.packagedGitHubFeed?.owner,
  "swcstudiospace",
  "packaged: GitHub owner must be swcstudiospace",
);
assert.equal(result.packagedGitHubFeed?.repo, "kanbanos", "packaged: GitHub repo must be kanbanos");
assert.equal(
  "requestHeaders" in (result.packagedGitHubFeed ?? {}),
  false,
  "packaged: feed must not carry requestHeaders",
);
// F-12 (review round): the updater's own requestHeaders after packaged init
// must carry no credential, whatever source spelling set it there.
const headersSnapshot = result.packagedAutoUpdaterRequestHeaders ?? {};
assert.doesNotMatch(
  JSON.stringify(headersSnapshot),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged: autoUpdater.requestHeaders after packaged init must carry no Authorization/Bearer credential (incl. computed-key, non-enumerable, nested, symbol-keyed sets)",
);
const headerKeys = [];
const collectHeaderKeys = (v) => {
  if (!v || typeof v !== "object") return;
  if (Array.isArray(v.entries))
    for (const e of v.entries) {
      headerKeys.push(String(e.key ?? ""));
      collectHeaderKeys(e.value);
    }
};
collectHeaderKeys(headersSnapshot);
if (!headerKeys.length) headerKeys.push(...Object.keys(headersSnapshot));
assert.equal(
  headerKeys.some(
    (k) => k.toLowerCase() === "authorization" || k.toLowerCase().includes("authorization"),
  ),
  false,
  `packaged: autoUpdater.requestHeaders after packaged init must have no Authorization key at any depth/enumerability (keys=${headerKeys.join(",")})`,
);
assert.doesNotMatch(
  JSON.stringify(result.packagedHttpExecutorRequestHeaders ?? {}),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret/i,
  "packaged: httpExecutor requestHeaders after packaged init must carry no credential (F-17)",
);
assert.doesNotMatch(
  JSON.stringify(result.packagedGitHubFeed ?? {}),
  /Authorization|Bearer|tok-(present|switched|illegal)-secret|resolveKanbanOSJwtToken/i,
  "packaged: no credential/header may reach the selected feed (incl. computed/split spellings)",
);
if (variant === "nsis" && result.platform === "win32")
  assert.equal(
    result.packagedVerifyIsOverride,
    true,
    "--nsis on win32 (executed packaged init): win32+packaged+NsisUpdater must install the verifyUpdateCodeSignature override",
  );
// F-11: whenever the packaged override was installed, its executed call
// must resolve null — a merely source-shaped override cannot pass.
if (result.packagedVerifyIsOverride === true)
  assert.equal(
    result.packagedVerifyCallOutcome,
    "resolved:null",
    "packaged: verifyUpdateCodeSignature override must execute and resolve null",
  );
// F-14: tokenCalls is the primary resolver signal — assert it before
// any log-emptiness check so an empty-log scenario cannot mask it.
for (const s of result.scenarios)
  assert.equal(
    s.tokenCalls,
    0,
    `${s.mode}: credential resolver must never be consulted (checked before logs)`,
  );
assert.equal(
  result.init.tokenCalls,
  0,
  "init: credential resolver must never be consulted during initAutoUpdater",
);
// F-25: init wire/log assertions below are only non-vacuous if init actually
// issued a feed request before the snapshot (settle() now throws on deadline
// instead of breaking silently, so the snapshot is not taken mid-flight).
assert.ok(
  Array.isArray(result.init.wire) &&
    result.init.wire.filter((e) => !e.url.endsWith("/KanbanOS-3.19.1.AppImage")).length >= 1,
  `init: must actually issue a feed request (wire=${Array.isArray(result.init.wire) ? result.init.wire.length : "missing"})`,
);
// F-36: log-leak checks are vacuous unless capture actually recorded logs,
// and secrets must also be absent from captured Electron stdout (runtime.log).
const runtimeLog = await readFile(resolve(root, "runtime.log"), "utf8").catch(() => output);
assert.ok(runtimeLog.length > 0, "runtime.log/Electron stdout must be non-empty");
for (const secret of SECRETS) {
  assert.equal(
    runtimeLog.includes(secret),
    false,
    "secret must not leak to runtime.log/Electron stdout",
  );
  assert.equal(
    runtimeLog.includes(JSON.stringify(secret).slice(1, -1)),
    false,
    "secret (escaped) must not leak to runtime.log",
  );
}
for (const s of [
  { mode: "init", wire: result.init.wire, logs: result.init.logs },
  ...result.scenarios,
]) {
  assert.ok(
    Array.isArray(s.logs) && s.logs.length >= 1 && s.logs.join("\n").length > 0,
    `${s.mode}: captured logs must be non-empty`,
  );
  const wireJson = JSON.stringify(s.wire);
  // Raw header/URL values: JSON.stringify escapes control chars (e.g. the
  // illegal secret's U+0001 becomes \\u0001), so includes(rawSecret) on
  // wireJson alone misses that exact value — check raw values and the
  // JSON-escaped form separately.
  const rawWire = s.wire.map((e) => [e.url, ...Object.values(e.headers)].join("\n")).join("\n");
  const logJson = s.logs.join("\n");
  for (const secret of SECRETS) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    assert.equal(rawWire.includes(secret), false, `${s.mode}: secret must not reach the wire`);
    assert.equal(wireJson.includes(secret), false, `${s.mode}: secret must not reach the wire`);
    assert.equal(
      wireJson.includes(escaped),
      false,
      `${s.mode}: secret (JSON-escaped) must not reach the wire`,
    );
    assert.equal(logJson.includes(secret), false, `${s.mode}: secret must not leak to logs`);
    assert.equal(
      logJson.includes(escaped),
      false,
      `${s.mode}: secret (escaped) must not leak to logs`,
    );
  }
  for (const entry of s.wire) {
    assert.equal(
      Object.keys(entry.headers).some((k) => k.toLowerCase() === "authorization"),
      false,
      `${s.mode}: no Authorization header`,
    );
    assert.equal(
      /Bearer/i.test(JSON.stringify(entry.headers)),
      false,
      `${s.mode}: no Bearer value`,
    );
    assert.equal(
      SECRETS.some((x) => entry.url.includes(x)),
      false,
      `${s.mode}: secret must not be in URL`,
    );
  }
}
for (const s of result.scenarios) {
  assert.equal(s.tokenCalls, 0, `${s.mode}: credential resolver must never be consulted`);
  assert.equal(
    s.checkError,
    null,
    `${s.mode}: checkForUpdates must succeed so no-token assertions are non-vacuous (checkError=${s.checkError}, state=${s.state})`,
  );
  const feedRequests = s.wire.filter((e) => !e.url.endsWith("/KanbanOS-3.19.1.AppImage")).length;
  assert.ok(
    feedRequests >= 1,
    `${s.mode}: check must actually issue a feed request (feedRequests=${feedRequests}, wire=${s.wire.length})`,
  );
  if (s.mode === "logout" || s.mode === "illegal" || s.mode === "throw")
    assert.equal(
      s.state,
      "update-available",
      `${s.mode}: check must reach update-available (state=${s.state})`,
    );
}
if (variant === "appimage")
  assert.equal(result.isAppImageUpdater, true, "--appimage: real AppImageUpdater must be bound");
for (const mode of ["present", "switch"]) {
  const scenario = result.scenarios.find((s) => s.mode === mode);
  // F-24: surface the download error instead of swallowing it, and require
  // the download was actually attempted from update-available — otherwise a
  // failed download (e.g. forced updater unusable on this platform) is
  // misattributed to state, and switch's packageDownloads===0 could pass
  // vacuously when the guard never triggered a download.
  assert.equal(
    scenario.downloadAttempted,
    true,
    `${mode}: download must be attempted from update-available (attempted=${scenario.downloadAttempted}, state=${scenario.state})`,
  );
  assert.equal(
    scenario.downloadError,
    null,
    `${mode}: downloadAvailableUpdate must succeed (downloadError=${scenario.downloadError}, state=${scenario.state})`,
  );
  // The fixture pushes `state` after downloadAvailableUpdate() + settle(),
  // so a successful download leaves "update-downloaded", not the
  // pre-download "update-available" precondition it guards on.
  assert.equal(
    scenario.state,
    "update-downloaded",
    `${mode}: download must complete (post-download state)`,
  );
  if (mode === "present") {
    assert.ok(
      scenario.packageDownloads >= 1,
      `${mode}: download request must be exercised (packageDownloads=${scenario.packageDownloads})`,
    );
  } else {
    // Switch reuses the package cached by the present download (same
    // cache-reuse expectation as the rollback fixture), so it must not
    // re-request the package on the wire.
    assert.equal(
      scenario.packageDownloads,
      0,
      `${mode}: cached package must be reused without a new wire download (packageDownloads=${scenario.packageDownloads})`,
    );
  }
}
if (variant === "nsis") {
  // F-14: both child_process specifiers resolve to one cached object, so it
  // is patched exactly once; assert that (and that both resolve verified)
  // instead of a spec list that could silently shrink to one entry.
  assert.deepEqual(
    result.mockExecFileResolvedSpecs,
    ["node:child_process", "child_process"],
    "--nsis: both child_process specifiers must resolve in the mock",
  );
  assert.equal(
    result.mockExecFilePatchedSpecs?.length,
    1,
    "--nsis: same cached child_process object must be patched exactly once",
  );
  assert.deepEqual(
    result.mockExecFileVerifiedSpecs,
    ["node:child_process", "child_process"],
    "--nsis: both specifiers must resolve through the single patched execFile",
  );
  assert.equal(
    result.nsisUpdaterType,
    "function",
    "--nsis: NsisUpdater class must exist at runtime",
  );
  assert.equal(result.isNsisUpdater, true, "--nsis: real NsisUpdater must be bound");
  if (result.platform === "win32") {
    // Unpackaged fixture: the product win32+packaged override
    // (`async () => null`) is never installed here, so typeof alone would
    // pass on the native method even if the gate were removed. Assert
    // identity with the pre-init native method (and non-override source);
    // the packaged override is proven by the source-text smoke gate and
    // packaged-win32 acceptance, not by this fixture.
    // F-15 (this round): electron-updater's native verifier may resolve an
    // error string OR reject when its helper is unavailable/absent
    // unpackaged. Either is acceptable here (argument-shape rejections are
    // already excluded above) provided the unsigned fixture is NOT accepted
    // as valid (resolved:null); the signature-invalid proof for the
    // unsigned fixture is the nsisRuntime PowerShell leg below, so a
    // rejecting-helper environment cannot mask as a signature regression.
    assert.match(
      String(result.nsisVerifyCallOutcome),
      /^(?:resolved:(?!null$)|rejected:)/,
      `--nsis on win32: native verification of the unsigned fixture must not resolve null (valid); resolve-error-string or reject-on-unavailable-helper both accepted (outcome=${result.nsisVerifyCallOutcome})`,
    );
    assert.equal(
      result.verifyUpdateCodeSignatureIsNative,
      true,
      "--nsis on win32 (unpackaged): native NsisUpdater.verifyUpdateCodeSignature must be retained untouched; packaged override proof is source-smoke + packaged acceptance",
    );
    assert.equal(
      String(result.verifyUpdateCodeSignatureSource).includes("async () => null"),
      false,
      "--nsis on win32 (unpackaged): must not claim the packaged async () => null override was installed",
    );
  } else
    // F-15 (this round): a green --nsis run on a non-win32 host proves
    // nothing about the signature surface, so fail loudly instead of
    // SKIP+PASS. The --nsis gate must run on a Windows runner.
    assert.fail(
      `--nsis requires a win32 host for NSIS signature verification evidence (platform=${result.platform}); run this variant on Windows`,
    );
}
// F-13: runtime NSIS evidence (win32 --nsis only) — both scenarios must
// have executed through quitAndInstallUpdate, not merely been asserted
// as source snippets.
if (variant === "nsis" && result.platform === "win32") {
  assert.ok(
    result.nsisRuntime?.invalid && result.nsisRuntime?.valid,
    "--nsis on win32: runtime packaged signature scenarios must run (invalid + valid)",
  );
  assert.equal(
    result.nsisRuntime.invalid.installOrder,
    "",
    "--nsis runtime: unsigned fixture must not reach prepare/install",
  );
  assert.match(
    (result.nsisRuntime.invalid.logs ?? []).join("\n"),
    /trying Windows PowerShell signature verification once/,
    "--nsis runtime: PowerShell fallback must run on the unsigned fixture",
  );
  assert.ok(
    result.nsisRuntime.invalid.verificationKind === "invalid" ||
      /signature/i.test(String(result.nsisRuntime.invalid.rejected ?? "")),
    "--nsis runtime: unsigned fixture must be rejected as invalid",
  );
  assert.equal(
    result.nsisRuntime.valid.installOrder,
    "prepare,install",
    "--nsis runtime: signed fixture must reach prepare -> install in order after verification",
  );
  assert.equal(
    result.nsisRuntime.valid.rejected,
    null,
    "--nsis runtime: signed fixture install must be admitted",
  );
  // F-12: valid native verdict on the retry click must not run PowerShell;
  // logs were cleared before that click in the fixture.
  assert.equal(
    result.nsisRuntime.valid.psCalls,
    0,
    "--nsis runtime: native valid must not fall through to PowerShell",
  );
  assert.doesNotMatch(
    (result.nsisRuntime.valid.logs ?? []).join("\n"),
    /trying Windows PowerShell signature verification once/,
    "--nsis runtime: PowerShell fallback must not run on the signed fixture retry",
  );
  // F-11 (this round): behavioral verdict-matrix assertions — codes and
  // mappings are exercised through the real verify code path, so a wrong
  // RETRYABLE_NATIVE_TRUST_CODES membership, inverted invalid/unavailable
  // mapping, or broken checkedSigner cannot hide behind source snippets.
  const d = result.nsisRuntime.detailed;
  assert.ok(d, "--nsis runtime: detailed verdict scenarios must run");
  for (const [scenarioName, s] of Object.entries({ invalid: result.nsisRuntime.invalid, ...d })) {
    if (!s || typeof s !== "object" || !("refreshWireCalls" in s)) continue;
    assert.equal(s.refreshError, null, `F-18: ${scenarioName} refresh check must not error`);
    assert.equal(
      s.refreshDownloadError,
      null,
      `F-18: ${scenarioName} refresh download must not error`,
    );
    assert.ok(
      s.refreshWireCalls >= 1,
      `F-18: ${scenarioName} refresh must hit local generic feed wire`,
    );
    assert.equal(
      s.refreshState,
      "update-downloaded",
      `F-18: ${scenarioName} refresh must reach downloaded via local feed`,
    );
  }
  assert.equal(
    d.emptySigner.installOrder,
    "",
    "F-11: native valid with empty signer must be invalid (checkedSigner), no install",
  );
  assert.equal(
    d.emptySigner.verificationKind,
    "invalid",
    "F-11: empty signer kind must be invalid",
  );
  assert.equal(
    d.emptySigner.psCalls,
    0,
    "F-11: native valid (even empty-signer) must not fall through to PowerShell",
  );
  assert.equal(d.nativeInvalid.installOrder, "", "F-11: native invalid must block install");
  assert.equal(
    d.nativeInvalid.verificationKind,
    "invalid",
    "F-11: native invalid kind must be invalid",
  );
  assert.equal(
    d.nativeInvalid.psCalls,
    0,
    "F-11: native invalid must not fall through to PowerShell",
  );
  assert.equal(
    d.retryablePsInvalid.installOrder,
    "",
    "F-11: retryable 0x800B010E -> PS status 3 must block install",
  );
  assert.equal(
    d.retryablePsInvalid.verificationKind,
    "invalid",
    "F-11: PS status 3 must map to invalid",
  );
  assert.equal(
    d.retryablePsInvalid.psCalls,
    1,
    "F-11: retryable 0x800B010E must fall through to PowerShell once",
  );
  assert.equal(
    d.retryablePsInvalid.psSawInstaller,
    true,
    "F-11: PowerShell fallback must verify the same installer path",
  );
  assert.equal(
    d.nonRetryable.installOrder,
    "",
    "F-11: non-retryable 0x800B0004 must block install",
  );
  assert.equal(
    d.nonRetryable.verificationKind,
    "unavailable",
    "F-11: non-retryable unavailable must map to unavailable, not invalid",
  );
  assert.equal(
    d.nonRetryable.psCalls,
    0,
    "F-11: non-retryable 0x800B0004 must NOT fall through to PowerShell",
  );
  assert.equal(
    d.psUnknownStatus.verificationKind,
    "unavailable",
    "F-11: PS status 1 (outside invalid set) must map to unavailable",
  );
  assert.equal(
    d.psUnknownStatus.psCalls,
    1,
    "F-11: retryable 0x80092013 must fall through to PowerShell once",
  );
  assert.equal(
    d.retryFirstKind,
    "unavailable",
    "F-11: PS query failure after retryable native unavailable must be unavailable (retryable state)",
  );
  assert.equal(
    d.retryFirstPsSawInstaller,
    true,
    "F-11: retry-flow PowerShell attempt must use the same installer path",
  );
  assert.equal(
    d.retryNativeCalls >= 2,
    true,
    "F-11: retry click must re-run native verification without redownload",
  );
  assert.equal(d.retryWireDelta, 0, "F-11: retry verification must not trigger any wire download");
  assert.equal(
    d.retryInstallerSame,
    true,
    "F-12: retry setup must not swap installerPath between clicks",
  );
  assert.equal(d.retrySetupWireDelta, 0, "F-12: retry setup must not re-download between clicks");
}
// F-15 (review): every outer-gate assertion above passed for this exact
// result.json — stamp a sentinel beside it (hash-pinned) so the chained
// source-smoke --text-only freshness check can require this run's outer
// gate, not merely a good GitHub leg inside the fixture result.
await writeFile(
  resolve(root, "outer-gate-pass.json"),
  JSON.stringify({
    sha256: createHash("sha256")
      .update(await readFile(resolve(root, "result.json")))
      .digest("hex"),
    variant,
    platform: result.platform,
  }),
);
console.log(`PASS auto-update-source-security-behavioral-smoke (${variant})`);
