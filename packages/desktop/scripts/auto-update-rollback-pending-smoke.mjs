// 更新源回滚后 pending 包死循环的运行时夹具（ZCT-2124196508458708992）。
//
// 场景：客户端已下载完成 3.19.1 并持久化 pending；更新源随后回滚；用户重启后点「安装」。
// 修复前：restage 裸调 downloadUpdate，本进程未 check 过，必抛 "Please check update first"，
//         且 pending 永不清除，每次启动重复。
// 修复后：先向 manifest 确认。仍提供 3.19.1 则命中缓存直接安装；已回滚则撤掉提示并清除 pending。
//
// 隔离方式：esbuild 打包真实 autoUpdater.ts，
// 本机 HTTP 服务充当更新源，安装走 renderer 使用的同一 IPC 入口。
// 每个 scenario 分两个 Electron 进程：进程 A 真实下载落盘，进程 B 模拟重启后的用户操作。
// 不等于真实 AppImage 文件替换验收。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { build } from "esbuild";
import { _electron } from "playwright-core";

const desktopDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopDir, "../..");
const require = createRequire(resolve(desktopDir, "package.json"));
await mkdir(resolve(desktopDir, ".e2e-artifacts"), { recursive: true });
const artifactDir = await mkdtemp(resolve(desktopDir, ".e2e-artifacts/update-rollback-pending-"));
const entryPath = resolve(artifactDir, "main.cjs");

// 当前版本 3.18.2，pending 包 3.19.1。重启后更新源要么仍提供 3.19.1，要么已回滚到 3.18.2。
// clickTiming 是用户点「安装」的时机：settled = 启动检查收口之后（工单用户的时序）；
// startup = 启动检查还在途时就点（走「确认恢复出的 pending」分支）。
const scenarios = [
  {
    name: "still-offered",
    remoteVersion: "3.19.1",
    clickTiming: "settled",
    expectInstall: true,
    expectPending: "3.19.1",
  },
  {
    name: "still-offered-early-click",
    remoteVersion: "3.19.1",
    clickTiming: "startup",
    expectInstall: true,
    expectPending: "3.19.1",
  },
  {
    name: "rolled-back",
    remoteVersion: "3.18.2",
    clickTiming: "settled",
    expectInstall: false,
    expectPending: null,
  },
  {
    name: "rolled-back-early-click",
    remoteVersion: "3.18.2",
    clickTiming: "startup",
    expectInstall: false,
    expectPending: null,
  },
];

const FIXTURE_SHELL = `
import { app, ipcMain } from 'electron';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pkg from 'electron-updater';
import { getAutoUpdaterState, hydratePendingPostUpdateReleaseNotes, initAutoUpdater } from './src/main/autoUpdater.ts';
import { origin as DEFAULT_KANBANOS_ENDPOINT_ORIGIN, setSmokeOrigin } from 'smoke-origin';
const scenario = JSON.parse(process.env.KANBANOS_ROLLBACK_SCENARIO);
const phase = process.env.KANBANOS_ROLLBACK_PHASE;
const root = process.env.KANBANOS_ROLLBACK_ROOT;
app.setPath('userData', root);
process.env.KANBANOS_AUTO_UPDATE_DEV = '1';
process.env.KANBANOS_AUTO_UPDATE_DEV_VERSION = '3.18.2';
const { autoUpdater } = pkg;
autoUpdater.forceDevUpdateConfig = true;
// AppImageUpdater 下载时读取 APPIMAGE 作为差分下载的旧文件；夹具给占位路径。
process.env.APPIMAGE = resolve(root, 'KanbanOS-3.18.2.AppImage');
// 上游差分失败只在 linux 宿主回退全量下载，其他宿主直接对空临时文件 chmod。本夹具验证的是
// pending 状态机而非差分下载，关闭差分走全量，与真实 Linux 上的安装结果一致。
autoUpdater.disableDifferentialDownload = true;
// electron-updater 默认到 app 目录找 dev-app-update.yml；夹具自建配置，缓存目录名独立。
const configPath = resolve(root, 'app-update.yml');
writeFileSync(configPath, 'provider: generic\\nurl: http://127.0.0.1\\nupdaterCacheDirName: kanbanos-updater\\n');
autoUpdater.updateConfigPath = configPath;
const packageBytes = readFileSync(resolve(root, 'KanbanOS-3.19.1.AppImage'));
const packageSha512 = createHash('sha512').update(packageBytes).digest('base64');
const requests = [];
// F-9: real-wire headers from the real electron-updater HTTP requests.
const wireHeaders = [];
// early-click 场景：扣住启动检查的 manifest 响应，直到夹具点完「安装」才放行。
// 这样点击一定发生在检查在途期间，不靠延时赌时序。
let releaseManifest = () => {};
const manifestHeld = new Promise((done) => { releaseManifest = done; });
// F-19: in-flight response count (see behavioral smoke settle()).
let serverInFlight = 0;
// F-11 (review round): track finished responses — wire length is pushed at
// request receipt, so stability must also reset on response finish and
// require a full window since the last finish (client-side YAML/state
// processing after server 'finish' is not proven by wire counts alone).
let responsesFinished = 0;
let lastResponseFinishedAt = 0;
async function listen(version) {
  const server = createServer((req, res) => {
    serverInFlight += 1;
    let settledInFlight = false;
    const settleInFlight = () => { if (!settledInFlight) { settledInFlight = true; serverInFlight -= 1; responsesFinished += 1; lastResponseFinishedAt = Date.now(); } };
    res.once('finish', settleInFlight); res.once('close', settleInFlight);
    requests.push(req.url);
    // F-16: snapshot headers by value at capture time; Node may reuse/mutate req.headers.
    wireHeaders.push({ url: req.url, headers: { ...req.headers } });
    if (req.url.endsWith('/KanbanOS-3.19.1.AppImage')) {
      res.end(packageBytes);
      return;
    }
    const respond = () => {
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      // pending 版本说明以 releaseNotes 为载体；manifest 缺它时产品走清除分支，不会留下 pending。
      res.end('version: ' + version + '\\nreleaseNotes: fixture release notes\\nfiles:\\n  - url: KanbanOS-3.19.1.AppImage\\n    sha512: ' + packageSha512 + '\\n    size: ' + packageBytes.length + '\\n');
    };
    if (phase === 'B' && scenario.clickTiming === 'startup') void manifestHeld.then(respond);
    else respond();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: 'http://127.0.0.1:' + server.address().port + '/manifest' };
}
// 设置服务与产品一致是内存态加落盘；pending 版本说明通过它持久化并跨进程读回。
const settingsPath = resolve(root, 'settings.json');
const settings = phase === 'A' ? { autoDownloadAndInstallUpdates: true } : JSON.parse(readFileSync(settingsPath, 'utf8'));
const persist = () => writeFileSync(settingsPath, JSON.stringify(settings));
if (phase === 'A') persist();
const settingService = { get: async () => ({ ...settings }), update: async (patch) => { Object.assign(settings, patch); persist(); } };
const handlers = new Map();
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => { handlers.set(channel, handler); originalHandle(channel, handler); };
// 等状态连续 1500ms 不变，视为在途的检查/下载结果处理都已收口。
// 产品不暴露「检查收口」信号，这里用状态稳定代替固定延时点击。
async function settleStartupCheck(predicate, allowInFlight = false) {
  // F-17 (review): signature includes requests/wireHeaders/tokenCalls —
  // a late resolver call with no state change and no finished response
  // must reset the stability clock, otherwise the monotonic
  // () => requests.length >= 1 predicate (true forever after first
  // request) lets phase A snapshot tokenCalls vacuously after two
  // windows. lastResponseFinishedAt stays out (responsesFinished counts
  // its finishes); the finish-fresh gate requires a full window since it.
  const signature = () => JSON.stringify(getAutoUpdaterState()) + '|' + responsesFinished + '|' + serverInFlight + '|' + requests.length + '|' + wireHeaders.length + '|' + (globalThis.__smokeTokenCalls || 0);
  let last = null;
  const deadline = Date.now() + 15000;
  // F-17 (this round): evaluate signature/predicate ONCE per iteration and
  // reset each clock only on an actual change/drop of its own signal (see
  // behavioral smoke settle()) — repeated predicate() calls plus resetting
  // stableSince on a predicate rise looped flapping states to the deadline
  // even once the final state was correct.
  // F-17 (this round): predicate evaluated once per iteration below;
  // no pre-loop double evaluation and no dead no-predicate clock.
  let settledSince = null;
  // F-19 (review): no entry baseline — see finishFresh below; a finish
  // just before entry may still be processing client-side.
  let lastHeld = false;
  let prevHeld = false;
  let lastInFlight = 0;
  for (;;) {
    const now = Date.now();
    const current = signature();
    // F-14 (review): held must be continuous and (unless the early-click
    // scenario explicitly allows it) no response may be in flight — a
    // constant serverInFlight=1 signature must not pass as settled.
    const held = (!predicate || predicate()) && (allowInFlight || serverInFlight === 0);
    lastHeld = held; lastInFlight = serverInFlight;
    // F-14 (review): ONE clock — a signature change OR a held drop resets
    // it, and a full window must also pass since the last response
    // finished. A late response whose processing produced the current
    // signature therefore cannot exit mid-flight: counts in the signature
    // do not include response-processing state, the finish window does.
    if (!held) settledSince = null;
    else if (prevHeld === false || current !== last) settledSince = now;
    prevHeld = held;
    last = current;
    if (held && settledSince === null) settledSince = now;
    // F-19 (review): a finish just BEFORE settle entry can still be in
    // client processing (YAML/state publish after server 'finish') with
    // responsesFinished == entry, so the entry-baseline comparison must
    // not exempt it — ANY finish within the last window blocks exit,
    // stale pre-entry finishes older than the window do not.
    const finishFresh = lastResponseFinishedAt > 0 && now - lastResponseFinishedAt < 1500;
    if (held && settledSince !== null && now - settledSince >= 1500 && !finishFresh) break;
    if (now > deadline) throw new Error('updater state never settled; last=' + last + '; held=' + lastHeld + '; serverInFlight=' + lastInFlight + '; responsesFinished=' + responsesFinished + '; requests=' + requests.length + '; settledSince=' + settledSince);
    await new Promise((done) => setTimeout(done, 50));
  }
}
async function waitForState(predicate) {
  const deadline = Date.now() + 15000;
  while (!predicate(getAutoUpdaterState())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for updater state; last=' + JSON.stringify(getAutoUpdaterState()));
    await new Promise((done) => setTimeout(done, 25));
  }
}
// 安装被接管后产品会调用 app.exit(0) 让进程真正退出，这是正确行为，夹具不拦。
// 接管点（dev 安装路径的 app.relaunch）负责在退出前把结果落盘，记录顺序作为证据。
let persistResult = () => {};
function installStubs() {
  autoUpdater.quitAndInstall = () => installOrder.push('install');
  app.relaunch = () => { installOrder.push('relaunch'); persistResult(); };
}
const installOrder = [];
let installRejected = false;
let installAdmitted = false;
// 走 renderer 使用的同一 IPC 入口；返回它是否 resolve。被 reject 时记录文案作为证据。
async function clickInstall() {
  const install = handlers.get('kanbanos:quit-and-install-update');
  try { await install(); } catch (error) { installRejected = String(error?.message ?? error); }
}
(async () => {
  await app.whenReady();
  // F-15 (review): per-process counter starts at 0 for this phase — phase
  // A calls can never be attributed to phase B (separate processes).
  globalThis.__smokeTokenCalls = 0; globalThis.__smokeTokenPatchError = null;
  const feed = phase === 'A' ? await listen('3.19.1') : await listen(scenario.remoteVersion);
  setSmokeOrigin(feed.url);
  await initAutoUpdater({
    settingService,
    onBeforeQuitAndInstall: async () => { installOrder.push('prepare'); },
    updateFeedSource: { url: feed.url },
    deviceMid: '00000000-0000-4000-8000-000000000000',
    // F-12: this fixture configures a generic local feed (updateFeedSource
    // below), so its wire assertions cover only the generic-feed path. They
    // cannot detect GitHub-provider-specific header injection for the
    // packaged feed and must not be cited as its real-wire gate; a configured
    // resolver returning a secret must simply never reach this generic wire.
    resolveKanbanOSJwtToken: async () => { globalThis.__smokeTokenCalls = (globalThis.__smokeTokenCalls || 0) + 1; // F-17 (review): after admission result-B.json is already written — patch its tokenCalls synchronously on any late call so B.tokenCalls===0 cannot pass vacuously for a resolver call between admission and exit.
      // F-15 (review): audit every call to a phase-owned file (never
      // throw-swallowed); after admission also patch result-B.json and
      // record any patch error for the outer gate instead of {}.
      try { writeFileSync(resolve(root, 'token-calls-' + phase + '.txt'), String(globalThis.__smokeTokenCalls)); } catch (e) { globalThis.__smokeTokenPatchError = String(e?.message ?? e); try { writeFileSync(resolve(root, 'token-patch-error-' + phase + '.txt'), globalThis.__smokeTokenPatchError); } catch {} }
      if (globalThis.__smokeAdmitted) { try { const p = resolve(root, 'result-B.json'); const cur = JSON.parse(readFileSync(p, 'utf8')); cur.tokenCalls = globalThis.__smokeTokenCalls; cur.tokenPatchError = globalThis.__smokeTokenPatchError ?? null; writeFileSync(p, JSON.stringify(cur, null, 2)); } catch (e) { globalThis.__smokeTokenPatchError = String(e?.message ?? e); try { writeFileSync(resolve(root, 'token-patch-error-' + phase + '.txt'), globalThis.__smokeTokenPatchError); } catch {} } } return 'tok-secret-wire-rollback'; },
    resolveEndpointOrigin: () => feed.url,
  });
  let result = {};
  if (phase === 'A') {
    // 真实下载：让 electron-updater 自己写缓存目录与 update-info.json，不手写其内部格式。
    // 产品在下载 Promise 收口后才发布 ready（以下载成功为唯一发布点），所以等状态而不是等事件。
    await waitForState((state) => state.kind === 'update-downloaded');
    // ready 状态先同步发布，pending 版本说明随后异步落盘；等它写完再让进程退出。
    await waitForState(() => settings.pendingPostUpdateReleaseNotes?.version === '3.19.1');
    // F-19 (round-2): settle a full window before snapshotting tokenCalls —
    // a lazy resolver call landing after the pending-notes wait (but before
    // exit) must be counted, not missed by the phase-A snapshot.
    await settleStartupCheck(() => requests.length >= 1);
    // F-19 (review): second full window before snapshotting tokenCalls, so a
    // lazy resolver call landing just after the first window is not missed.
    // F-21 (review): predicate is tokenCalls-aware (not monotonic requests>=1) — a resolver call in this window makes the predicate false and fails loud instead of snapshotting vacuously.
    await settleStartupCheck(() => (globalThis.__smokeTokenCalls || 0) === 0);
    installStubs();
    result = { phaseA: getAutoUpdaterState().kind, pendingPersisted: settings.pendingPostUpdateReleaseNotes?.version ?? null, tokenCalls: globalThis.__smokeTokenCalls || 0 };
  } else {
    // 模拟重启：上一进程已退出，本进程启动时先 hydrate，再初始化更新器。
    await hydratePendingPostUpdateReleaseNotes(settingService);
    const hydrated = getAutoUpdaterState();
    // 安装一旦被接管，进程随即退出；接管点必须已经拿得到结果快照，所以先装备再点击。
    const snapshot = (after, afterVersion) => ({
      hydrated: hydrated.kind,
      hydratedVersion: hydrated.version ?? null,
      beforeInstall: beforeInstall?.kind ?? null,
      installRejected,
      installOrder: installOrder.join(','),
      afterInstall: after,
      afterInstallVersion: afterVersion ?? null,
      pendingPersisted: settings.pendingPostUpdateReleaseNotes?.version ?? null,
      requests,
      wireHeaders,
      tokenCalls: globalThis.__smokeTokenCalls || 0,
      tokenPatchError: globalThis.__smokeTokenPatchError ?? null,
      packageDownloads: requests.filter((url) => url.endsWith('/KanbanOS-3.19.1.AppImage')).length,
    });
    persistResult = () => {
      installAdmitted = true;
      globalThis.__smokeAdmitted = true;
      const admitted = snapshot('installing', getAutoUpdaterState().version);
      admitted.tokenCalls = globalThis.__smokeTokenCalls || 0;
      writeFileSync(resolve(root, 'result-B.json'), JSON.stringify(admitted, null, 2));
    };
    installStubs();
    let beforeInstall;
    if (scenario.clickTiming === 'startup') {
      // 启动检查还在途（manifest 响应被服务端扣住）时用户就点「安装」。
      // 此时状态还是恢复出的伪 ready，点击走「确认恢复出的 pending」分支，而不是其后的普通安装分支。
      await waitForState(() => requests.some((url) => url.includes('/manifest')));
      // F-17 (round-4): settle while the manifest is still held (constant in-flight signature) — proves the click-during-check race instead of deadlocking on serverInFlight>0.
      await settleStartupCheck(() => requests.some((url) => url.includes('/manifest')), true);
      beforeInstall = getAutoUpdaterState();
      await clickInstall();
      // 点击已发生在检查在途期间；放行被扣住的 manifest，让在途检查的裁决落地。
      releaseManifest();
    } else {
      // 用户在启动检查收口之后才点「安装」：伪 ready 要么已被启动检查换成真实 ready
      // （远端仍提供），要么已被撤掉（远端已回滚）。
      await settleStartupCheck(() => requests.length >= 1);
      beforeInstall = getAutoUpdaterState();
      await clickInstall();
    }
    if (installAdmitted) return;
    // 未被接管：等在途检查/下载收口后读终态。
    await settleStartupCheck(() => requests.length >= 1);
    const after = getAutoUpdaterState();
    result = snapshot(after.kind, after.version);
  }
  result.requests = requests;
  result.wireHeaders = wireHeaders;
  // F-13: restore tokenCalls after the snapshot reassignment (snapshot
  // predates the counter), read fresh so a resolver call on this path is
  // recorded rather than dropped and coerced to 0 by the assertion.
  result.tokenCalls = globalThis.__smokeTokenCalls || 0;
  result.tokenPatchError = globalThis.__smokeTokenPatchError ?? null;
  result.packageDownloads = requests.filter((url) => url.endsWith('/KanbanOS-3.19.1.AppImage')).length;
  await writeFileSync(resolve(root, 'result-' + phase + '.json'), JSON.stringify(result, null, 2));
  console.log('UPDATE_ROLLBACK_RESULT=' + JSON.stringify(result));
  feed.server.close(); app.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
`;

await build({
  stdin: {
    resolveDir: desktopDir,
    sourcefile: "update-rollback-pending-fixture.mjs",
    contents: FIXTURE_SHELL,
  },
  outfile: entryPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron", "electron-updater", "semver"],
  plugins: [
    {
      name: "rollback-smoke-official-origin",
      setup(api) {
        api.onResolve({ filter: /^smoke-origin$/ }, () => ({
          path: "origin",
          namespace: "smoke-origin",
        }));
        api.onLoad({ filter: /.*/, namespace: "smoke-origin" }, () => ({
          contents: "export let origin; export function setSmokeOrigin(value) { origin = value; }",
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
      // 工单平台是 Linux AppImage；使用真实 AppImageUpdater 的下载与缓存命中路径。
      name: "isolated-platform-updater",
      setup(api) {
        api.onResolve({ filter: /^electron-updater$/ }, (args) =>
          args.namespace === "appimage"
            ? { path: args.path, external: true }
            : { path: args.path, namespace: "appimage" },
        );
        api.onLoad({ filter: /.*/, namespace: "appimage" }, () => ({
          contents:
            'const upstream = require("electron-updater"); module.exports = { ...upstream, autoUpdater: new upstream.AppImageUpdater() };',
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
            "export const logger = { info: console.log, warn: console.warn, error: console.error };",
        }));
      },
    },
  ],
});

for (const scenario of scenarios) {
  const root = resolve(artifactDir, scenario.name);
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "KanbanOS-3.19.1.AppImage"), "rollback-pending-fixture-package");
  const results = {};
  let output = "";
  try {
    for (const phase of ["A", "B"]) {
      output += await runPhase(phase, root, scenario);
      results[phase] = JSON.parse(await readFile(resolve(root, `result-${phase}.json`), "utf8"));
    }
    await writeFile(resolve(root, "runtime.log"), output);
    assert.equal(
      results.A.phaseA,
      "update-downloaded",
      `${scenario.name}: phase A must download 3.19.1`,
    );
    assert.equal(
      results.A.pendingPersisted,
      "3.19.1",
      `${scenario.name}: phase A must persist pending notes`,
    );
    const { A, B } = results;
    // F-12: real-wire assertions for the generic local feed only (this
    // fixture sets updateFeedSource {url: feed.url}); they prove nothing
    // about GitHub-provider-specific header injection on the packaged path.
    for (const phaseResult of [A, B]) {
      // F-26: wire assertions must be non-vacuous — require the captured
      // array and at least one entry with headers, instead of `?? []`
      // letting dropped capture/serialization pass silently (as tokenCalls
      // presence is enforced below).
      assert.ok(
        Array.isArray(phaseResult.wireHeaders) && phaseResult.wireHeaders.length >= 1,
        `${scenario.name}: wireHeaders must be present and non-empty (wireHeaders=${Array.isArray(phaseResult.wireHeaders) ? phaseResult.wireHeaders.length : "missing"})`,
      );
      for (const entry of phaseResult.wireHeaders) {
        assert.ok(
          entry &&
            typeof entry === "object" &&
            entry.headers &&
            typeof entry.headers === "object" &&
            Object.keys(entry.headers).length >= 1,
          `${scenario.name}: wireHeaders entry must carry headers (entry=${JSON.stringify(entry)})`,
        );
        for (const [k, v] of Object.entries(entry.headers)) {
          assert.notEqual(
            k.toLowerCase(),
            "authorization",
            `${scenario.name}: no Authorization header on the wire`,
          );
          assert.equal(
            /Bearer/i.test(String(v)),
            false,
            `${scenario.name}: no Bearer value on the wire`,
          );
        }
      }
      // F-12: generic-feed scope — with a credential resolver configured and
      // returning a secret, the secret must appear nowhere on this generic
      // wire and the resolver must never be consulted by this path.
      assert.equal(
        JSON.stringify(phaseResult.wireHeaders).includes("tok-secret-wire-rollback"),
        false,
        `${scenario.name}: configured credential never on the wire`,
      );
    }
    // F-13: presence asserted first, so a dropped field fails here instead
    // of being coerced to 0 and passing the never-called assertion vacuously.
    assert.equal(
      typeof B.tokenCalls,
      "number",
      `${scenario.name}: phase B result must carry tokenCalls`,
    );
    await stat(root); // F-27: cleaned-up root fails loud here instead of missing error/audit files reading as null/0 pass
    const readAuditErr = async (p) => {
      try {
        return await readFile(p, "utf8");
      } catch (e) {
        if (e?.code === "ENOENT") return null;
        throw e;
      }
    }; // F-27: only a genuine ENOENT (no error recorded) is null; other read failures fail loud
    const tokenPatchErrorFile = await readAuditErr(resolve(root, "token-patch-error-B.txt"));
    assert.equal(
      tokenPatchErrorFile,
      null,
      `${scenario.name}: tokenCalls audit patch must not fail (error=${tokenPatchErrorFile})`,
    );
    const tokenPatchErrorFileA = await readAuditErr(resolve(root, "token-patch-error-A.txt")); // F-19: phase A audit file is gated too, not only B
    assert.equal(
      tokenPatchErrorFileA,
      null,
      `${scenario.name}: phase A tokenCalls audit patch must not fail (error=${tokenPatchErrorFileA})`,
    );
    assert.equal(
      B.tokenPatchError ?? null,
      null,
      `${scenario.name}: tokenCalls audit patch must not fail (B.tokenPatchError=${B.tokenPatchError})`,
    );
    assert.equal(
      A.tokenPatchError ?? null,
      null,
      `${scenario.name}: tokenCalls audit patch must not fail (A.tokenPatchError=${A.tokenPatchError})`,
    );
    // F-20 (review): gate the token-calls-*.txt audit files too — a
    // resolver call landing after the final result-*.json write (lazy
    // timer between settle and app.exit) writes only the audit file
    // (and patches result-B only when admitted), so result JSON alone
    // can pass vacuously. The file is written on every call; absent
    // means zero calls this phase.
    for (const phaseName of ["A", "B"]) {
      const audit = await readAuditErr(resolve(root, `token-calls-${phaseName}.txt`)); // F-17 (review): only ENOENT reads as absent — EACCES/EISDIR fail loud via readAuditErr
      assert.ok(
        audit === null || audit.trim() === "0",
        `${scenario.name}: phase ${phaseName} token-calls audit must be absent/0 (audit=${audit})`,
      );
    }
    // F-26: admitted-path result-B.json patch can race app.exit — cross-check B.tokenCalls against the synchronously-written audit file; a lost patch (stale 0 vs audit>0) fails loud, never vacuous-pass.
    const auditB = await readAuditErr(resolve(root, "token-calls-B.txt"));
    assert.equal(
      B.tokenCalls,
      auditB === null ? 0 : Number(auditB.trim()),
      `${scenario.name}: phase B tokenCalls must match audit file (patch race)`,
    );
    const auditA = await readAuditErr(resolve(root, "token-calls-A.txt")); // F-21 (review): phase A result must also match its audit file — a late lazy call after the phase-A snapshot/window cannot pass vacuously
    assert.equal(
      A.tokenCalls,
      auditA === null ? 0 : Number(auditA.trim()),
      `${scenario.name}: phase A tokenCalls must match audit file (patch race)`,
    );
    assert.equal(
      B.tokenCalls,
      0,
      `${scenario.name}: credential resolver never called on the generic-feed real-wire path`,
    );
    assert.equal(
      typeof A.tokenCalls,
      "number",
      `${scenario.name}: phase A result must carry tokenCalls`,
    );
    assert.equal(
      A.tokenCalls,
      0,
      `${scenario.name}: credential resolver never called during generic-feed initial download phase A`,
    );
    assert.equal(B.packageDownloads, 0, `${scenario.name}: restart must reuse the cached package`);
    assert.equal(
      B.hydrated,
      "update-downloaded",
      `${scenario.name}: hydrate must restore ready from pending`,
    );
    assert.equal(
      B.hydratedVersion,
      "3.19.1",
      `${scenario.name}: restored ready must be the pending version`,
    );
    // 包只在阶段 A 下载一次；阶段 B（重启后）无论远端是否仍提供，都必须命中缓存。
    assert.equal(
      A.packageDownloads,
      1,
      `${scenario.name}: restarting with a downloaded package must never download it again`,
    );
    if (scenario.expectInstall) {
      // 远端仍提供该版本：重启后命中缓存，不重新下载，安装可以被接管。
      assert.equal(
        B.pendingPersisted,
        scenario.expectPending,
        `${scenario.name}: pending must survive until the install completes`,
      );
      if (scenario.clickTiming === "settled") {
        // 启动检查已把伪 ready 换成真实 ready，点安装直接接管。
        assert.equal(
          B.beforeInstall,
          "update-downloaded",
          `${scenario.name}: ready must survive the startup check`,
        );
        assert.equal(B.installRejected, false, `${scenario.name}: install must be admitted`);
        // 开发态产品的安装接管点是 app.relaunch（未打包应用没有真实安装器）。
        assert.equal(
          B.installOrder,
          "prepare,relaunch",
          `${scenario.name}: must install from the cached package`,
        );
      } else {
        // 检查在途时点安装：不跳过确认直接下载，而是明确 reject 让 renderer 恢复按钮；
        // 确认完成后状态是真实 ready，用户再点即装。修复前这里必抛 "Please check update first"。
        assert.equal(
          B.beforeInstall,
          "update-downloaded",
          `${scenario.name}: early click lands on the restored ready`,
        );
        assert.match(
          String(B.installRejected),
          /confirming pending update/,
          `${scenario.name}: early click must defer to the manifest check`,
        );
        assert.equal(
          B.installOrder,
          "",
          `${scenario.name}: early click must not install before the check settles`,
        );
        assert.equal(
          B.afterInstall,
          "update-downloaded",
          `${scenario.name}: check must rebuild a real ready from the cache`,
        );
      }
    } else {
      // 远端已回滚：启动检查撤掉待安装提示并清除 pending，已回滚的包不再安装。
      assert.equal(
        B.pendingPersisted,
        null,
        `${scenario.name}: rolled-back pending notes must be cleared`,
      );
      assert.equal(B.installOrder, "", `${scenario.name}: rolled-back pending must not install`);
      assert.equal(
        B.afterInstall,
        "idle",
        `${scenario.name}: rolled-back pending must leave the updater idle`,
      );
      // 安装入口必须明确 reject，不能返回成功 ACK 让 renderer 以为安装已接管。
      assert.notEqual(
        B.installRejected,
        false,
        `${scenario.name}: rolled-back install must reject`,
      );
      if (scenario.clickTiming === "settled") {
        assert.equal(
          B.beforeInstall,
          "idle",
          `${scenario.name}: startup check must withdraw the rolled-back ready prompt`,
        );
      }
    }
    console.log(`PASS ${scenario.name}`);
  } finally {
    await writeFile(resolve(root, "runtime.log"), output);
  }
}
console.log(`Evidence: ${artifactDir}`);

async function runPhase(phase, root, scenario) {
  const env = {
    ...process.env,
    KANBANOS_ROLLBACK_SCENARIO: JSON.stringify(scenario),
    KANBANOS_ROLLBACK_PHASE: phase,
    KANBANOS_ROLLBACK_ROOT: root,
    NODE_PATH: resolve(repoRoot, "node_modules"),
    // electron-updater 的缓存根目录取自系统目录，不随隔离的 userData 走。
    // 指到场景目录内：每次运行从空缓存开始，也不碰本机真实的更新缓存。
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
  child.stdout?.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr?.on("data", (chunk) => {
    output += chunk;
  });
  try {
    // app.exit 关闭调试连接；进程退出是这里的完成信号，不靠固定延时判断网络结果。
    if (child.exitCode === null) await onceExit(child);
  } finally {
    await electronApp.close().catch(() => {});
    // 进程异常退出时把输出留在场景目录，失败信息里带出路径，不必前台重跑才能看到原因。
    await writeFile(resolve(root, `runtime-${phase}.log`), output);
  }
  return output;
}

function onceExit(child) {
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Electron rollback scenario timed out"));
    }, 30_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveExit();
      else
        reject(
          new Error(`Electron exited ${code}; see runtime-<phase>.log in the scenario directory`),
        );
    });
  });
}
