// Runtime Electron fixture for packaged update-source trust (F-5/F-6, F-1/F-2/F-3 round-2).
// Bundles the real autoUpdater.ts and drives it in a packaged Electron process.
// LIMITATION (F-3 round-3): electron-updater and the native helper are FAKED
// at their boundaries, and the real PowerShell Authenticode reader runs
// against a fake execFile process boundary (its script construction, the
// same-file argument, and output parsing are exercised; no real PowerShell
// or signature is involved) — this makes no real HTTP request and verifies
// no real signature, so it cannot detect a JWT leaking via real provider
// request construction (F-9: fake headers are empty unless production sets
// requestHeaders). It is a MANUAL-ONLY regression aid (`manual:` script, not
// on the test surface, no workflow wires it), must not be cited as real-wire
// evidence, and does not replace the real HTTP fixture (rollback smoke now
// asserts wire headers) / signed-package acceptance.
// The fake records every check/download request (feed + requestHeaders + call
// args) and scenario-controlled outcomes flow through the real branching.
// --appimage selects the fake AppImageUpdater (asserted by class); --nsis
// selects NsisUpdater under a win32 platform define. Expected owner/repo are
// derived host-side from electron-builder.config.js publish config.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { once } from "node:events";
import { build } from "esbuild";
import { _electron } from "playwright-core";

const mode = process.argv.includes("--nsis") ? "nsis" : process.argv.includes("--appimage") ? "appimage" : "default";
const desktopDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopDir, "../..");
const require = createRequire(resolve(desktopDir, "package.json"));
await mkdir(resolve(desktopDir, ".e2e-artifacts"), { recursive: true });
const artifactDir = await mkdtemp(resolve(desktopDir, ".e2e-artifacts/update-source-security-"));

// F-3: derive expected GitHub owner/repo from the product packaging config,
// never hardcode them in the fixture.
const builderConfig = await readFile(resolve(desktopDir, "electron-builder.config.js"), "utf8");
const publishMatch = /publish:\s*\{[^}]*provider:\s*"github"[^}]*owner:\s*"([^"]+)"[^}]*repo:\s*"([^"]+)"/s.exec(builderConfig);
assert.ok(publishMatch, "electron-builder publish github owner/repo not found");
const expectedOwner = publishMatch[1];
const expectedRepo = publishMatch[2];

const SECRETS = {
  present: "tok-secret-alpha",
  switch: "tok-secret-beta",
  illegal: "tok-secret-bad",
  throw: "tok-secret-throw",
};

// F-10: parameterize by buildFor(m) argument, never outer argv.
const fixtureContents = (m) => `
import assert from "node:assert/strict";
import { app, ipcMain } from "electron";
import { PlatformChannels } from "@kanbanos/shared";
import pkg from "electron-updater";
import { initAutoUpdater, resolveUpdateFeedSourceFromStartupConfig } from "./src/main/autoUpdater.ts";
const fake = globalThis.__smokeUpdater;
const handlers = new Map();
const origHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (ch, h) => { handlers.set(ch, h); return origHandle(ch, h); };
const setPackaged = (v) => Object.defineProperty(app, "isPackaged", { value: v, configurable: true });
const waitFor = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < (ms || 3000)) { if (fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return fn(); };
const headerLeaks = (reqs) => reqs.flatMap((r) => Object.entries(r.headers || {})).filter(([k, v]) => k.toLowerCase() === "authorization" || /Bearer/i.test(String(v)));
(async () => {
  await app.whenReady();
  const evil = "https://evil.example/manifest";
  const expected = { provider: "github", owner: process.env.KANBANOS_SMOKE_EXPECTED_OWNER, repo: process.env.KANBANOS_SMOKE_EXPECTED_REPO };
  const tokenKind = process.env.KANBANOS_SMOKE_TOKEN_SCENARIO || "logout";
  const secret = { present: "tok-secret-alpha", switch: "tok-secret-beta", illegal: "tok-secret-bad", throw: "tok-secret-throw" }[tokenKind] || "";
  let tokenCalls = 0;
  // F-5 (round-4): the credential kind is mutable within this one process so
  // the present -> switch -> logout -> illegal -> throw(via per-phase secret
  // below) -> present-recovery sequence runs in-process, not as separate
  // launches; per-phase assertions below pin tokenCalls and header leaks.
  let credKind = tokenKind;
  const resolveKanbanOSJwtToken = async () => {
    tokenCalls += 1;
    const s = { present: "tok-secret-alpha", switch: "tok-secret-beta", illegal: "tok-secret-bad", throw: "tok-secret-throw" }[credKind] || "";
    if (credKind === "throw") throw new Error("credential read failed " + s);
    if (credKind === "illegal") return "  tok-secret-bad\\u00e9n\\nBearer x  ";
    if (credKind === "present") return "  tok-secret-alpha  ";
    if (credKind === "switch") return "tok-secret-beta";
    return null;
  };
  // Packaged feed overrides: argv/env/direct/deep-link style inputs ignored.
  setPackaged(true);
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--kanbanos-update-feed-url", evil], env: { KANBANOS_UPDATE_FEED_URL: evil } }), undefined, "packaged argv/env ignored");
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--", "--kanbanos-update-feed-url", evil], env: {} }), undefined, "packaged after -- ignored");
  // F-10 (round-2): restored packaged backend-override / deep-link and
  // environment deep-link cases — none may select a feed while packaged.
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "kanbanos://open?updateFeed=" + evil], env: {} }), undefined, "packaged deep-link ignored");
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app"], env: { KANBANOS_UPDATE_FEED_URL: evil } }), undefined, "packaged env-only override ignored");
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--kanbanos-update-feed-url=" + evil], env: { KANBANOS_UPDATE_FEED_URL: evil } }), undefined, "packaged backend-override argv+env ignored");
  setPackaged(false);
  assert.deepEqual(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--kanbanos-update-feed-url", evil], env: {} }), { url: evil }, "dev argv control");
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--", "--kanbanos-update-feed-url", evil], env: {} }), undefined, "dev after -- ignored");
  setPackaged(true);
  // F-3: updater class selection per mode.
  if (${JSON.stringify(m)} === "appimage") { assert.ok(fake instanceof pkg.AppImageUpdater, "appimage mode must select AppImageUpdater"); assert.equal(fake.kind, "appimage"); }
  if (${JSON.stringify(m)} === "nsis") { assert.ok(fake instanceof pkg.NsisUpdater, "nsis mode must select NsisUpdater"); assert.equal(fake.kind, "nsis"); }
  if (${JSON.stringify(m)} === "default") { assert.ok(fake instanceof pkg.NsisUpdater, "default mode must select NsisUpdater singleton"); assert.equal(fake.kind, "nsis"); }
  const order = [];
  const settingService = { get: async () => ({}), update: async () => {} };
  await initAutoUpdater({
    settingService,
    updateFeedSource: { url: evil },
    resolveEndpointOrigin: () => evil,
    deviceMid: "00000000-0000-4000-8000-000000000000",
    resolveKanbanOSJwtToken,
    onBeforeQuitAndInstall: async () => { order.push("prepare"); globalThis.__smokeEvents.push("prepare"); },
  });
  const feeds = globalThis.__smokeFeeds;
  assert.ok(feeds.length >= 1, "feed applied");
  for (const f of feeds) assert.deepEqual({ provider: f.provider, owner: f.owner, repo: f.repo }, expected, "every packaged feed is the configured GitHub feed");
  assert.equal(JSON.stringify(feeds).includes("evil.example"), false, "evil feed never applied");
  assert.equal(fake.autoDownload, false, "autoDownload false");
  assert.equal(fake.autoInstallOnAppQuit, false, "autoInstallOnAppQuit false");
  // Startup check is a real production-triggered request at the updater boundary.
  assert.ok(await waitFor(() => globalThis.__smokeRequests.some((r) => r.type === "check")), "startup check request recorded");
  // Drive a production download request (unauthenticated like the check).
  fake.emit("update-available", { version: "99.0.0" });
  // F-12: invoke the handler exactly once outside the poll; wait only for recording.
  const downloadHandler = handlers.get(PlatformChannels.DownloadUpdate);
  assert.ok(downloadHandler, "download IPC handler registered");
  await downloadHandler({});
  assert.ok(await waitFor(() => globalThis.__smokeRequests.some((r) => r.type === "download")), "download request recorded");
  await new Promise((r) => setTimeout(r, 100));
  const requests = globalThis.__smokeRequests;
  assert.deepEqual(headerLeaks(requests), [], "no Authorization/Bearer header on check or download requests");
  // F-10 (round-2): the feed actually used for every recorded request must
  // be the GitHub feed — a backend-origin override honoured only inside
  // request construction (invisible in `feeds`) still fails here.
  for (const r of requests) assert.deepEqual({ provider: r.feed?.provider, owner: r.feed?.owner, repo: r.feed?.repo }, expected, "request constructed against GitHub feed, never backend-origin override");
  assert.deepEqual(fake.requestHeaders ?? {}, {}, "no requestHeaders set on updater");
  assert.equal(JSON.stringify(requests).includes("evil.example"), false, "evil origin never requested");
  if (secret) {
    assert.equal(JSON.stringify({ feeds, requests }).includes(secret), false, "credential never reaches feed/request");
    assert.equal(globalThis.__smokeLogs.join("\\n").includes(secret), false, "credential-read failure/value never logged");
  }
  // F-5 (round-4): within-process credential sequence. Each phase issues a
  // fresh check request at the updater boundary and asserts: no
  // Authorization/Bearer in that phase's request slice or in the headers
  // computeRequestHeaders() would send, the phase credential appears nowhere
  // in the slice, and tokenCalls is unchanged — the public-GitHub path must
  // never resolve the credential at all.
  // F-11 (round-3): narrowed claim — because the GitHub path never calls the
  // resolver, the throw/illegal phases below never drive it through the code
  // path under test and prove nothing about throw handling there. The direct
  // control calls below only prove the stub genuinely throws / returns an
  // illegal value when invoked; GitHub-path throw/illegal handling is NOT
  // claimed. Control invocations are subtracted from tokenCalls.
  // F-12 (round-3): pin tokenCalls after the initial real-wire phases too,
  // so a resolver call during startup check/download cannot hide behind
  // later phases (host re-asserts tokenCallsAfterInitial === 0).
  assert.equal(tokenCalls, 0, "credential resolver never called during initial startup check/download");
  const tokenCallsAfterInitial = tokenCalls;
  credKind = "throw";
  let controlThrew = false;
  try { await resolveKanbanOSJwtToken(); } catch { controlThrew = true; }
  assert.ok(controlThrew, "control: resolver stub genuinely throws in throw kind");
  credKind = "illegal";
  const controlIllegal = await resolveKanbanOSJwtToken();
  assert.ok(!/^[ -~]*$/.test(String(controlIllegal)), "control: resolver stub genuinely returns non-ASCII illegal value");
  tokenCalls -= 2;
  const controlResults = { threw: controlThrew, illegal: true };
  const tokenPhases = [];
  const phaseSecret = { present: "tok-secret-alpha", switch: "tok-secret-beta", illegal: "tok-secret-bad", throw: "tok-secret-throw", logout: null };
  for (const phaseKind of ["present", "switch", "logout", "illegal", "throw", "present"]) {
    credKind = phaseKind;
    const beforeCalls = tokenCalls;
    const beforeReqs = globalThis.__smokeRequests.length;
    await fake.checkForUpdates();
    const slice = globalThis.__smokeRequests.slice(beforeReqs);
    assert.ok(slice.length >= 1, "phase check request recorded: " + phaseKind);
    assert.deepEqual(headerLeaks(slice), [], "no Authorization/Bearer in phase " + phaseKind);
    if (typeof fake.computeRequestHeaders === "function") {
      assert.deepEqual(headerLeaks([{ headers: fake.computeRequestHeaders() }]), [], "computeRequestHeaders clean in phase " + phaseKind);
    }
    const phSecret = phaseSecret[phaseKind];
    if (phSecret) assert.equal(JSON.stringify(slice).includes(phSecret), false, "phase credential absent: " + phaseKind);
    assert.equal(tokenCalls, beforeCalls, "GitHub path never resolves credential (phase " + phaseKind + ")");
    tokenPhases.push(phaseKind);
  }
  const sigAttempts = [];
  if (${JSON.stringify(m === "nsis")}) {
    fake.emit("update-downloaded", { version: "99.0.0", path: fake.installerPath });
    const install = handlers.get(PlatformChannels.QuitAndInstallUpdate);
    assert.ok(install, "install IPC registered");
    const attempt = async () => {
      const before = { events: globalThis.__smokeEvents.length, ps: globalThis.__smokePsAttempts.length, native: globalThis.__smokeNativeAttempts.length };
      let ok = true; let err = null;
      try { await install({}); } catch (e) { ok = false; err = String(e && e.message || e); }
      const rec = { ok, err, before, events: globalThis.__smokeEvents.slice(before.events), ps: globalThis.__smokePsAttempts.length - before.ps, native: globalThis.__smokeNativeAttempts.length - before.native };
      sigAttempts.push(rec);
      return rec;
    };
    const noInstall = (rec) => { assert.equal(rec.events.includes("quitAndInstall"), false, "no quitAndInstall on failed verification"); assert.equal(rec.events.includes("prepare"), false, "no prepare on failed verification"); };
    const scenario = process.env.KANBANOS_SMOKE_SIG_SCENARIO || "recover";
    if (scenario === "recover") {
      globalThis.__smokeNativeMode = "enoent"; globalThis.__smokePsMode = "throw";
      noInstall(await attempt());
      globalThis.__smokeNativeMode = "revoked"; globalThis.__smokePsMode = "valid";
      const good = await attempt();
      assert.equal(good.ok, true, "retry after recovery installs: " + good.err);
      assert.ok(good.events.indexOf("native") < good.events.indexOf("ps"), "native attempted before PowerShell fallback");
      assert.ok(good.events.indexOf("ps") < good.events.indexOf("prepare"), "PowerShell verify precedes prepare");
      assert.ok(good.events.indexOf("prepare") < good.events.indexOf("quitAndInstall"), "prepare precedes quitAndInstall");
    } else if (scenario === "invalid-native") {
      globalThis.__smokeNativeMode = "invalid"; globalThis.__smokePsMode = "valid";
      const rec = await attempt(); noInstall(rec);
      assert.equal(rec.ps, 0, "explicit native invalid must not fall back to PowerShell");
    } else if (scenario === "nonretryable") {
      globalThis.__smokeNativeMode = "unavailable-other"; globalThis.__smokePsMode = "valid";
      const rec = await attempt(); noInstall(rec);
      assert.equal(rec.ps, 0, "non-retryable native unavailable must not fall back");
    } else if (scenario === "invalid-ps") {
      globalThis.__smokeNativeMode = "enoent"; globalThis.__smokePsMode = "status3";
      noInstall(await attempt());
      globalThis.__smokePsMode = "valid";
      const again = await attempt(); noInstall(again);
      assert.equal(again.ps, 0, "invalid verdict is cached; retry does not re-verify or install");
      assert.equal(again.native, 0, "invalid verdict short-circuits before native helper");
    } else if (scenario === "ps-unavailable") {
      globalThis.__smokeNativeMode = "garbage"; globalThis.__smokePsMode = "status1";
      const first = await attempt(); noInstall(first);
      assert.ok(first.ps >= 1, "PowerShell attempted after unparseable native response");
      globalThis.__smokeNativeMode = "enoent"; globalThis.__smokePsMode = "valid-empty";
      noInstall(await attempt());
    } else { throw new Error("unknown sig scenario " + scenario); }
    // F-10: the real PowerShell reader must have been pointed at the same
    // installer file the native helper / NSIS would launch.
    for (const p of globalThis.__smokePsAttempts) assert.equal(p, fake.installerPath, "PowerShell reader verified the installer file");
  }
  console.log("SMOKE_RESULT=" + JSON.stringify({
    mode: ${JSON.stringify(m)}, feeds, requests, logs: globalThis.__smokeLogs, order,
    events: globalThis.__smokeEvents, sigAttempts, tokenCalls, tokenCallsAfterInitial, controlResults, tokenPhases,
    fakeKind: fake.kind, autoDownload: fake.autoDownload, autoInstallOnAppQuit: fake.autoInstallOnAppQuit,
  }));
  app.exit(0);
})().catch((e) => { console.error(e); app.exit(1); });
`;

function updaterPluginContents(m) {
  return [
    'import { EventEmitter } from "node:events";',
    "globalThis.__smokeFeeds = []; globalThis.__smokeRequests = []; globalThis.__smokeEvents = [];",
    "globalThis.__smokeLogs = []; globalThis.__smokeNativeAttempts = []; globalThis.__smokePsAttempts = [];",
    "export class CancellationToken { constructor() { this.cancelled = false; } cancel() { this.cancelled = true; } }",
    "class Base extends EventEmitter {",
    "  constructor(kind) { super(); this.kind = kind; this.channel = null; this.allowPrerelease = false; this.autoDownload = true; this.autoInstallOnAppQuit = true; this.requestHeaders = undefined; this.currentFeed = null; this.installerPath = kind === 'appimage' ? '/smoke/KanbanOS.AppImage' : 'C:\\\\smoke\\\\update.exe'; }",
    "  setFeedURL(f) { this.currentFeed = f; globalThis.__smokeFeeds.push(f); }",
    "  computeRequestHeaders() { return { ...(this.requestHeaders || {}) }; }",
    "  async checkForUpdates() { globalThis.__smokeRequests.push({ type: 'check', feed: this.currentFeed, headers: { ...(this.requestHeaders || {}) } }); return null; }",
    "  async downloadUpdate() { globalThis.__smokeRequests.push({ type: 'download', feed: this.currentFeed, headers: { ...(this.requestHeaders || {}) } }); }",
    "  quitAndInstall() { globalThis.__smokeEvents.push('quitAndInstall'); }",
    "}",
    "export class NsisUpdater extends Base { constructor() { super('nsis'); } }",
    "export class AppImageUpdater extends Base { constructor() { super('appimage'); } }",
    "export class MacUpdater extends Base { constructor() { super('mac'); } }",
    "export class DebUpdater extends Base { constructor() { super('deb'); } }",
    "export class RpmUpdater extends Base { constructor() { super('rpm'); } }",
    "globalThis.__smokeUpdater = new (" + (m === "appimage" ? "AppImageUpdater" : "NsisUpdater") + ")();",
    "export default { autoUpdater: globalThis.__smokeUpdater, NsisUpdater, AppImageUpdater, MacUpdater, DebUpdater, RpmUpdater, CancellationToken };",
  ].join("\n");
}

async function buildFor(m) {
  const entryPath = resolve(artifactDir, "main-" + m + ".cjs");
  await build({
    stdin: { resolveDir: desktopDir, sourcefile: "update-source-security-fixture.mjs", contents: fixtureContents(m) },
    outfile: entryPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    ...(m === "nsis" ? { define: { "process.platform": '"win32"' } } : m === "appimage" ? { define: { "process.platform": '"linux"' } } : {}),
    external: ["electron", "semver"],
    alias: { "@kanbanos/shared": resolve(repoRoot, "packages/shared/src/index.ts") },
    plugins: [
      {
        name: "fake-updater",
        setup(api) {
          // F-9: intercept for every importer, including this fixture's own
          // `pkg` import — otherwise the fixture resolves the real package
          // and `fake instanceof pkg.AppImageUpdater/NsisUpdater` can never
          // hold for the fake singleton production code also receives.
          api.onResolve({ filter: /^electron-updater$/ }, () => ({ path: "fake-updater", namespace: "smoke" }));
          api.onLoad({ filter: /.*/, namespace: "smoke" }, () => ({ contents: updaterPluginContents(m), resolveDir: desktopDir }));
        },
      },
      {
        name: "scenario-signature-boundaries",
        setup(api) {
          // F-10: fake only the execFile process boundary, for both the
          // native helper (autoUpdater.ts) and the real PowerShell reader
          // (powershell-command.mjs, via its default childProcess import).
          // The real reader's script construction, $-literal decoding, and
          // signature.json parsing therefore stay under test.
          api.onResolve({ filter: /^node:child_process$/ }, (a) => {
            const imp = a.importer.replaceAll("\\", "/");
            return imp.endsWith("/src/main/autoUpdater.ts") || imp.endsWith("/scripts/powershell-command.mjs") ? { path: "fake-cp", namespace: "smoke-cp" } : undefined;
          });
          api.onLoad({ filter: /.*/, namespace: "smoke-cp" }, () => ({
            contents: [
              "import { writeFileSync } from 'node:fs';",
              "function unquotePsLiteral(raw) { return String(raw).replace(/(['\\u2018\\u2019\\u201A\\u201B])\\1/g, '$1'); }",
              "function psLiteral(script, varName) { const m = new RegExp('\\\\$' + varName + \"='((?:[^'\\\\u2018\\\\u2019\\\\u201A\\\\u201B]|(['\\\\u2018\\\\u2019\\\\u201A\\\\u201B])\\\\2)*)';\").exec(script); return m ? unquotePsLiteral(m[1]) : null; }",
              "export function execFile(file, args, opts, cb) {",
              "  if (typeof opts === 'function') { cb = opts; opts = {}; }",
              "  const name = String(file);",
              "  const reply = (code, out, err) => cb(code, out || '', err || '');",
              "  if (name.endsWith('kanbanos-update-signature.exe')) {",
              "    globalThis.__smokeNativeAttempts.push(name); globalThis.__smokeEvents.push('native');",
              "    const m = globalThis.__smokeNativeMode;",
              "    if (m === 'valid') return reply(null, JSON.stringify({ result: 'valid', subject: 'CN=Smoke' }));",
              "    if (m === 'invalid') return reply(null, JSON.stringify({ result: 'invalid', code: 123 }));",
              "    if (m === 'revoked') return reply(null, JSON.stringify({ result: 'unavailable', code: 2148204813 }));",
              "    if (m === 'unavailable-other') return reply(null, JSON.stringify({ result: 'unavailable', code: 2148073483 }));",
              "    if (m === 'garbage') return reply(null, 'not-json');",
              "    const e = new Error('spawn ENOENT'); e.code = 'ENOENT'; return reply(e);",
              "  }",
              "  if (name === 'powershell.exe') {",
              "    const argv = Array.isArray(args) ? args : [];",
              "    const encIdx = argv.indexOf('-EncodedCommand');",
              "    const script = encIdx >= 0 && argv[encIdx + 1] ? Buffer.from(String(argv[encIdx + 1]), 'base64').toString('utf16le') : '';",
              "    const arg0 = psLiteral(script, 'kanbanosArg0');",
              "    const outPath = psLiteral(script, 'kanbanosSignatureOutput');",
              "    globalThis.__smokePsAttempts.push(arg0); globalThis.__smokeEvents.push('ps');",
              "    const m = globalThis.__smokePsMode;",
              "    if (m === 'throw') return reply(new Error('powershell unavailable'));",
              "    const payload = m === 'valid' ? { status: 0, subject: 'CN=Smoke' } : m === 'valid-empty' ? { status: 0, subject: '  ' } : m === 'status3' ? { status: 3, subject: 'CN=Smoke' } : m === 'status1' ? { status: 1, subject: 'CN=Smoke' } : null;",
              "    if (!payload) return reply(new Error('unknown ps scenario'));",
              "    if (!outPath) return reply(new Error('powershell signature output path missing'));",
              "    try { writeFileSync(outPath, '\\uFEFF' + JSON.stringify(payload), 'utf8'); } catch (e) { return reply(e); }",
              "    return reply(null, '', '');",
              "  }",
              "  const e = new Error('fake execFile: ' + name); e.code = 'ENOENT'; return reply(e);",
              "}",
              "export default { execFile };",
            ].join("\n"),
          }));
        },
      },
      {
        name: "recording-logger",
        setup(api) {
          api.onResolve({ filter: /^\.\/logger\.js$/ }, (a) => a.importer.endsWith("/autoUpdater.ts") ? { path: "logger", namespace: "smoke-log" } : undefined);
          api.onLoad({ filter: /.*/, namespace: "smoke-log" }, () => ({
            contents: [
              "globalThis.__smokeLogs = globalThis.__smokeLogs || [];",
              "const rec = (...a) => globalThis.__smokeLogs.push(a.map((x) => { try { return String(x && x.stack || x); } catch { return ''; } }).join(' '));",
              "export const logger = { info: rec, warn: rec, error: rec };",
            ].join("\n"),
          }));
        },
      },
    ],
  });
  return entryPath;
}

async function runOne(entryPath, extraEnv, label) {
  const env = { ...process.env, KANBANOS_SMOKE_EXPECTED_OWNER: expectedOwner, KANBANOS_SMOKE_EXPECTED_REPO: expectedRepo, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const electronApp = await _electron.launch({ executablePath: require("electron"), args: [entryPath], env });
  const child = electronApp.process();
  let output = "";
  child.stdout?.on("data", (c) => { output += c; });
  child.stderr?.on("data", (c) => { output += c; });
  let timer;
  try {
    const [code] = await Promise.race([
      once(child, "exit"),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label + " timed out")), 30_000); timer.unref?.(); }),
    ]);
    assert.equal(code, 0, label + "\n" + output);
    const line = output.split("\n").find((l) => l.startsWith("SMOKE_RESULT="));
    assert.ok(line, label + "\n" + output);
    const result = JSON.parse(line.slice("SMOKE_RESULT=".length));
    // Host-side re-assertion on every feed/request, not only feeds[0] (F-3).
    assert.ok(result.feeds.length >= 1, label + ": feeds recorded");
    for (const f of result.feeds) {
      assert.deepEqual({ provider: f.provider, owner: f.owner, repo: f.repo }, { provider: "github", owner: expectedOwner, repo: expectedRepo }, label + ": host feed check");
    }
    assert.ok(result.requests.some((r) => r.type === "check"), label + ": check request");
    assert.ok(result.requests.some((r) => r.type === "download"), label + ": download request");
    for (const r of result.requests) {
      for (const [k, v] of Object.entries(r.headers || {})) {
        assert.notEqual(k.toLowerCase(), "authorization", label + ": no Authorization header");
        assert.equal(/Bearer/i.test(String(v)), false, label + ": no Bearer value");
      }
      assert.equal(JSON.stringify(r).includes("evil.example"), false, label + ": evil origin never requested");
    }
    for (const [kind, secret] of Object.entries(SECRETS)) {
      if (extraEnv.KANBANOS_SMOKE_TOKEN_SCENARIO === kind) {
        assert.equal(JSON.stringify({ feeds: result.feeds, requests: result.requests, logs: result.logs }).includes(secret), false, label + ": secret absent everywhere");
      }
    }
    // F-5 (round-4): host-side assertion of the within-process sequence —
    // every phase ran in the fixture process and the credential resolver was
    // never called by the GitHub-provider path.
    assert.deepEqual(result.tokenPhases, ["present", "switch", "logout", "illegal", "throw", "present"], label + ": within-process token phases");
    assert.equal(result.tokenCalls, 0, label + ": token resolver never called");
    assert.equal(result.tokenCallsAfterInitial, 0, label + ": token resolver never called during initial phases");
    assert.deepEqual(result.controlResults, { threw: true, illegal: true }, label + ": resolver control genuinely threw/returned illegal");
    assert.equal(result.autoDownload, false, label + ": autoDownload false");
    assert.equal(result.autoInstallOnAppQuit, false, label + ": autoInstallOnAppQuit false");
    console.log("PASS auto-update-source-security", label);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    await writeFile(resolve(artifactDir, label.replaceAll(/[^a-z0-9-]/gi, "_") + ".log"), output);
    await electronApp.close().catch(() => {});
  }
}

// F-10 (round-2): build and run only the selected variant(s). A bare
// invocation runs every variant (default, appimage, nsis) so AppImage
// selection is actually exercised; --appimage/--nsis run exactly that class.
const variants = mode === "default" ? ["default", "appimage", "nsis"] : [mode];
const entries = {};
for (const m of variants) entries[m] = await buildFor(m);

for (const variant of variants) {
  if (variant === "nsis") {
    for (const scenario of ["recover", "invalid-native", "nonretryable", "invalid-ps", "ps-unavailable"]) {
      const r = await runOne(entries.nsis, { KANBANOS_SMOKE_TOKEN_SCENARIO: "present", KANBANOS_SMOKE_SIG_SCENARIO: scenario }, "nsis-" + scenario);
      assert.equal(r.fakeKind, "nsis", "nsis updater class");
      const ev = r.events;
      if (scenario === "recover") {
        assert.ok(ev.indexOf("ps") >= 0 && ev.indexOf("ps") < ev.indexOf("prepare") && ev.indexOf("prepare") < ev.indexOf("quitAndInstall"), "nsis host ordering verify<prepare<quit");
      } else {
        assert.equal(ev.includes("quitAndInstall"), false, "nsis " + scenario + ": never installs");
        assert.equal(ev.includes("prepare"), false, "nsis " + scenario + ": never prepares");
      }
    }
  } else {
    const expectedKind = variant === "appimage" ? "appimage" : "nsis";
    for (const kind of ["present", "switch", "logout", "illegal", "throw"]) {
      const r = await runOne(entries[variant], { KANBANOS_SMOKE_TOKEN_SCENARIO: kind }, variant + "-token-" + kind);
      assert.equal(r.fakeKind, expectedKind, variant + " updater class");
    }
  }
}
console.log(`PASS auto-update-source-security (${mode})`, artifactDir);
