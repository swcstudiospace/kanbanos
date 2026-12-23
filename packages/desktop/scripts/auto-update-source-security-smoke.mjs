// 更新源信任边界运行时夹具：esbuild 打包真实 autoUpdater.ts / desktopDeepLinkUrl.ts，
// 在真实 Electron 进程里执行 initAutoUpdater / resolveUpdateFeedSourceFromStartupConfig /
// quitAndInstallUpdate，本机 HTTP 服务充当 trusted/evil 更新源并记录每次请求的 Authorization。
// 默认变体用 electron-updater 平台原生单例 autoUpdater（宿主平台解析，如 macOS CI 的 MacUpdater）
// 跑全量场景；--appimage 变体只跑 dev-trusted-download + packaged-direct-backend 子集，
// 以强制构造的隔离 AppImageUpdater 实例验证构造器身份与同一信任边界（平台专属 bug 只在宿主平台覆盖，
// 默认变体的 MacUpdater 路径在非 macOS 宿主不被执行，此限制见 docs/desktop/dev-auto-update-test.md）：
//   dev-trusted-download / dev-token-error / dev-argv / dev-env / dev-delimiter
//                            开发态直传/argv/env 更新源真实下载、-- 后开关失效回退 env；
//                            Token/endpoint resolver 在直连路径上必须零调用（见外层断言），
//                            任何请求不得携带 Authorization（更不得是 Bearer 登录 Token）
//   packaged-direct-backend / packaged-argv / packaged-env / packaged-deep-link
//                            打包态直传/argv/env/深链 evil 源必须被忽略（官方 GitHub provider 生效；
//                            证据为 init 期间的 feed 应用记录/持久化 feed/日志三选一 + init 后真实
//                            checkForUpdates 对 evil 服务零请求，stub 期间的零请求只是附带证据）
// --nsis 变体用真实 NsisUpdater 执行 Windows 验签安装入口，仅选择性替身原生 helper 与
// PowerShell 查询边界（banner 非 helper 调用透传真实 child_process，合法 spawn/execFile 不误杀），
// 断言 verify→(仅可重试不可用才 powershell 同文件)→prepare→install 的执行顺序；
// PowerShell 替身落盘前必须断言其目标文件与下载的 installerPath 完全一致。
// 诚实边界：打包态用 Object.defineProperty(app,"isPackaged") 在隔离进程内切换、仅开发态设
// forceDevUpdateConfig 且打包态用 github 版 app-update.yml——这不是真实打包二进制/安装器验收，
// 按真实打包二进制/内嵌配置键入的回归不在本夹具覆盖内（需真实打包 E2E）；NSIS 变体仅允许在
// 真实 win32 宿主上运行（非 win32 直接退出 2）：bundle 时 define 的 process.platform='win32'
// 无法改变 electron-updater/Node 运行时读取的真实平台，banner 构造期先以 defineProperty 改写
// 运行时 platform 再构造 NsisUpdater 亦只是纵深防御，不得在 macOS 等宿主上假通过。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "esbuild";
import { _electron } from "playwright-core";

// F-35: 只识别唯一的已知变体旗标；任意位置的同名值/未知参数不得静默切变体。
const smokeArgs = process.argv.slice(2);
// 旧合并脚本名 test:auto-update-source-security-smoke 已在 package.json 恢复为兼容 shim
// （依次无条件调用 default/appimage/nsis 拆分名——非 win32 上 :nsis 退出 2 使整体大声失败，
// 不静默跳过 NSIS 覆盖）；--all-legacy 仍落入未知参数校验退出 2。
const knownVariantFlags = ["--nsis", "--appimage"];
if (smokeArgs.length > 1 || (smokeArgs.length === 1 && !knownVariantFlags.includes(smokeArgs[0]))) {
  console.error("auto-update-source-security-smoke: unknown or conflicting arguments: " + smokeArgs.join(" ") + " (expected no args, --nsis, or --appimage)");
  process.exit(2);
}
const variant = smokeArgs[0] === "--nsis" ? "nsis" : smokeArgs[0] === "--appimage" ? "appimage" : "default";
if (variant === "nsis" && process.platform !== "win32") {
  console.error("auto-update-source-security-smoke: --nsis requires a real win32 host (hostPlatform=" + process.platform + "); bundle-time process.platform define cannot make electron-updater runtime platform checks faithful on this host, refusing a false pass");
  process.exit(2);
}
const desktopDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopDir, "../..");
const require = createRequire(resolve(desktopDir, "package.json"));
await mkdir(resolve(desktopDir, ".e2e-artifacts"), { recursive: true, mode: 0o700 });
const artifactDir = await mkdtemp(resolve(desktopDir, ".e2e-artifacts/update-source-security-"));
await chmod(artifactDir, 0o700);
if (process.platform !== "win32" && ((await stat(artifactDir)).mode & 0o777) !== 0o700) throw new Error("smoke artifact dir mode is not 0700");
const entryPath = resolve(artifactDir, variant + "-main.cjs");
const SENSITIVE_TOKEN = "sensitive-fixture-token";
const SENSITIVE_ERROR = "sensitive-fixture-credential-error";

const FIXTURE_SHELL = `
import { app, ipcMain } from 'electron';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pkg from 'electron-updater';
import { PlatformChannels, DEFAULT_KANBANOS_ENDPOINT_ORIGIN } from '@kanbanos/shared';
import { setSmokeOrigin } from 'smoke-origin';
import { getAutoUpdaterState, initAutoUpdater, resolveUpdateFeedSourceFromStartupConfig } from './src/main/autoUpdater.ts';
import { extractDeepLinkUrlFromArgs } from './src/main/desktopDeepLinkUrl.ts';
const scenario = JSON.parse(process.env.KANBANOS_SOURCE_SMOKE_SCENARIO);
const root = process.env.KANBANOS_SOURCE_SMOKE_ROOT;
// 敏感夹具值不走环境变量（避免进程环境继承与产物留存暴露面）：外层以 0600 临时文件传入，
// 本进程读完立即 unlink；外层 finally 还会兜底删除并对落盘日志做脱敏替换。
let smokeToken = '';
let smokeError = '';
let rawSecretForScrub = '';
let scrubCacheKey = '';
let scrubEntries = [];
function scrubSmokeText(text) {
  let out = String(text);
  // F-43: 投递失败路径上 smokeToken/smokeError 尚未赋值，错误信息里可能只带 token/error 片段；
  // 此时从原始密钥 JSON 中仅提取 token/error 值（不对其全文做 O(n^2) 子串枚举）。
  // 片段只从这两个值派生（长度 >=8、去重、按长度降序），分隔符容忍正则按
  // 「distinct 值集合」预编译一次并缓存，避免每次 console/logger 调用重建。
  let tokenForScrub = smokeToken;
  let errorForScrub = smokeError;
  if ((!tokenForScrub || !errorForScrub) && rawSecretForScrub) {
    try {
      const parsed = JSON.parse(rawSecretForScrub);
      if (!tokenForScrub && typeof parsed.token === 'string') tokenForScrub = parsed.token;
      if (!errorForScrub && typeof parsed.error === 'string') errorForScrub = parsed.error;
    } catch {
      // 部分/损坏的原始文本仍可正则提取 token/error 值作脱敏种子（失败关闭不依赖完整 JSON）。
      const tokenMatch = rawSecretForScrub.match(/"token"\\s*:\\s*"([^"]*)"/);
      const errorMatch = rawSecretForScrub.match(/"error"\\s*:\\s*"([^"]*)"/);
      if (!tokenForScrub && tokenMatch) tokenForScrub = tokenMatch[1];
      if (!errorForScrub && errorMatch) errorForScrub = errorMatch[1];
    }
  }
  const cacheKey = [tokenForScrub, errorForScrub, rawSecretForScrub].join('\0');
  if (cacheKey !== scrubCacheKey) {
    scrubCacheKey = cacheKey;
    // F-33: mirror parent separatorRegexFor broad class exactly so '.'/'/' splits redact here pre-persist.
    const sepRegex = (value) => new RegExp(value.split('').map((ch) => ch.replace(/[.*+?^\${}()|[\\]\\\\]/g, (m) => '\\\\' + m)).join('[\\\\s|,;"\\'/._+:@#%()\\\\[\\\\]{}<>*?~`\\\\-]*'), 'g');
    const fragments = new Set();
    for (const value of [tokenForScrub, errorForScrub]) {
      if (!value) continue;
      // 全值枚举所有长度 >=8 的子串（不按值长设上限）：>64 字符的真实形状令牌截断/拆分泄漏同样须脱敏；
      // 枚举结果经 cacheKey 只构建一次，日志热路径不重算。
      fragments.add(value);
      // F-15: full value plus every window of length 8..16 — any >=8-char truncated/
      // separator-split leak contains a substring of one of those lengths, so it is
      // scrubbed here (before persist), not only found by the parent assertion.
      for (let len = 8; len <= 16; len++) for (let i = 0; i + len <= value.length; i++) fragments.add(value.slice(i, i + len));
    }
    const values = [...new Set([tokenForScrub, errorForScrub, rawSecretForScrub].filter(Boolean))];
    const literalVariants = new Set();
    for (const value of values) {
      for (const variant of [value, encodeURIComponent(value), encodeURI(value), JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'), Buffer.from(value).toString('hex'), Buffer.from(value).toString('hex').toUpperCase(), Buffer.from(value, 'utf16le').toString('base64'), Buffer.from(value, 'utf16le').toString('hex')]) if (variant) { literalVariants.add(variant); for (let len = 8; len <= 16; len++) for (let i = 0; i + len <= variant.length; i++) literalVariants.add(variant.slice(i, i + len)); }
    }
    for (const frag of fragments) literalVariants.add(frag);
    // F-15: separator-tolerant regexes cover not only full token/error values but also
    // every full encoding of them and every 8-char window of those encodings, so a
    // separator-split encoded fragment is redacted here (before persist), not merely
    // found afterwards by the parent's separator-stripped assertion. Compiled once per
    // distinct secret set (cacheKey above); rawSecretForScrub full text stays literal-only.
    const sepLiterals = new Set();
    for (const value of [tokenForScrub, errorForScrub].filter(Boolean)) {
      for (const enc of [value, encodeURIComponent(value), encodeURI(value), JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'), Buffer.from(value).toString('hex'), Buffer.from(value).toString('hex').toUpperCase(), Buffer.from(value, 'utf16le').toString('base64'), Buffer.from(value, 'utf16le').toString('hex')]) {
        if (!enc) continue;
        sepLiterals.add(enc);
        for (let len = 8; len <= 16; len++) for (let i = 0; i + len <= enc.length; i++) sepLiterals.add(enc.slice(i, i + len));
      }
    }
    for (const lit of sepLiterals) literalVariants.add(lit);
    scrubEntries = [...literalVariants].sort((a, b) => b.length - a.length).filter((lit) => lit.length >= 8 || sepLiterals.has(lit)).map((lit) => [lit, sepLiterals.has(lit) ? sepRegex(lit) : null]);
  }
  for (const [lit, litRegex] of scrubEntries) {
    out = out.split(lit).join('[redacted]');
    if (litRegex) out = out.replace(litRegex, '[redacted]');
  }
  return out;
}
// 密钥投递失败必须大声失败（退出 1、脱敏消息）：吞掉读取/解析错误会让 token 断言在空令牌上真空通过，
// 而未捕获的顶层 throw 会在 app.whenReady 前挂起至外层超时并绕过脱敏。
const secretFile = process.env.KANBANOS_SOURCE_SMOKE_SECRET_FILE;
delete process.env.KANBANOS_SOURCE_SMOKE_SECRET_FILE;
try {
  if (!secretFile) throw new Error('smoke secret file env missing');
  // F-22/F-50: unlink while the fd is still open on POSIX removes the name immediately.
  // On win32 this is NOT atomic: libuv may deny unlink-while-open, in which case the 0600
  // file persists until the post-close unlink or the parent finally/terminate rm; a SIGKILL
  // of both processes can leave it in the private artifactDir (parent fails closed if it remains).
  const secretFd = openSync(secretFile, 'r');
  let unlinkPending = false;
  try { unlinkSync(secretFile); } catch { unlinkPending = true; }
  let rawSecret;
  try { rawSecret = readFileSync(secretFd, 'utf8'); } finally { closeSync(secretFd); }
  rawSecretForScrub = rawSecret;
  if (unlinkPending) { try { unlinkSync(secretFile); } catch { throw new Error('smoke secret unlink failed'); } }
  const parsedSecret = JSON.parse(rawSecret);
  smokeToken = parsedSecret.token || '';
  smokeError = parsedSecret.error || '';
  if (!smokeToken || !smokeError) throw new Error('smoke secret file missing token/error');
} catch (error) {
  // F-7: 尚无任何密钥材料落入 rawSecretForScrub/smokeToken/smokeError 时，错误消息
  // 可能回显文件内容且无从脱敏——失败关闭地只发泛化消息，绝不输出原始 error.message。
  const hasScrubMaterial = Boolean(rawSecretForScrub || smokeToken || smokeError);
  console.error(hasScrubMaterial ? 'smoke secret delivery failed: ' + scrubSmokeText(error && error.message ? error.message : error) : 'smoke secret delivery failed');
  process.exit(1);
}
// 夹具内先脱敏再输出（隔离 logger 也走 console.log）：父进程事后脱敏无法回收已写入管道的子进程输出。
const smokeOrigLog = console.log;
const smokeOrigErr = console.error;
console.log = (...a) => smokeOrigLog(scrubSmokeText(a.map((x) => String(x)).join(' ')));
console.error = (...a) => smokeOrigErr(scrubSmokeText(a.map((x) => String(x)).join(' ')));
globalThis.__smokeScrub = scrubSmokeText;
const installerPath = resolve(root, 'KanbanOS-Setup.exe');
const logs = globalThis.__smokeLogs;
const order = globalThis.__smokeOrder;
app.setPath('userData', root);
if (scenario.packaged) Object.defineProperty(app, 'isPackaged', { value: true });
process.env.KANBANOS_AUTO_UPDATE_DEV = '1';
process.env.KANBANOS_AUTO_UPDATE_DEV_VERSION = '3.18.2';
const { autoUpdater } = pkg;
if (!autoUpdater) { console.error('smoke updater construction failed (see __smokeOrder)'); process.exit(1); }
autoUpdater.forceDevUpdateConfig = !scenario.packaged;
// APPIMAGE 只对 appimage 变体设置；其它变体读取该 env 会改变 updater 行为并泄漏给先启动的子进程。
if (process.env.KANBANOS_SOURCE_SMOKE_VARIANT === 'appimage') process.env.APPIMAGE = resolve(root, 'KanbanOS-3.18.2.AppImage');
autoUpdater.disableDifferentialDownload = true;
const configPath = resolve(root, 'app-update.yml');
writeFileSync(configPath, scenario.packaged ? 'provider: github\\nowner: swcstudiospace\\nrepo: kanbanos\\nupdaterCacheDirName: kanbanos-updater\\n' : 'provider: generic\\nurl: http://127.0.0.1\\nupdaterCacheDirName: kanbanos-updater\\n');
autoUpdater.updateConfigPath = configPath;
// 用 defineProperty 显式影子化（失败大声退出，不静默吞），并断言 getter 确返回夹具路径，
// 否则 quitAndInstall 验签的真实路径与期望顺序里的 installerPathFor(root) 会不一致。
try {
  Object.defineProperty(autoUpdater, 'downloadedUpdateHelper', { value: { file: installerPath, downloadedFileInfo: { isAdminRightsRequired: false } }, configurable: true, writable: true });
  Object.defineProperty(autoUpdater, 'installerPath', { value: installerPath, configurable: true, writable: true });
  if (autoUpdater.installerPath !== installerPath) throw new Error('installerPath stub did not take effect');
} catch { console.error('smoke installer stub failed'); process.exit(1); }
const packageBytes = Buffer.from('source-security-fixture-package');
const packageSha512 = createHash('sha512').update(packageBytes).digest('base64');
function makeServer(name, bucket) {
  const server = createServer((req, res) => {
    bucket.push({ server: name, url: req.url, authorization: req.headers.authorization ?? null });
    if (req.url === '/KanbanOS-3.19.1.AppImage') { res.end(packageBytes); return; }
    res.writeHead(200, { 'Content-Type': 'text/yaml' });
    res.end('version: 3.19.1\\nreleaseNotes: fixture release notes\\nfiles:\\n  - url: KanbanOS-3.19.1.AppImage\\n    sha512: ' + packageSha512 + '\\n    size: ' + packageBytes.length + '\\n');
  });
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => 'http://127.0.0.1:' + server.address().port + '/manifest');
}
const trustedRequests = [];
const evilRequests = [];
let checkStubCalls = 0;
let stubCheckForUpdates = null;
async function waitFor(predicate, what, timeoutMs) {
  const deadline = Date.now() + (timeoutMs ?? 20000);
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await new Promise((done) => setTimeout(done, 25));
  }
}
// F-15: 结果字段由夹具自身深层脱敏后再发出（scenario/startup/URL/feedCalls 等不只靠
// console.log 包装与父进程整行替换）；父进程对已解析结果只做泄漏断言、不再改写证据。
function scrubSmokeValue(v) {
  if (typeof v === 'string') return scrubSmokeText(v);
  if (v instanceof Error) return { name: scrubSmokeText(v.name || ''), message: scrubSmokeText(v.message || ''), stack: scrubSmokeText(v.stack || ''), cause: v.cause === undefined ? undefined : scrubSmokeValue(v.cause) };
  if (Array.isArray(v)) return v.map(scrubSmokeValue);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, scrubSmokeValue(val)]));
  if (typeof v === 'bigint' || typeof v === 'function' || typeof v === 'symbol') return scrubSmokeText(String(v));
  return v;
}
(async () => {
  await app.whenReady();
  const trustedUrl = await makeServer('trusted', trustedRequests);
  const evilUrl = await makeServer('evil', evilRequests);
  const trustedOrigin = new URL(trustedUrl).origin;
  setSmokeOrigin(trustedOrigin);
  const defaultOriginAtInit = DEFAULT_KANBANOS_ENDPOINT_ORIGIN;
  const argvEvil = '--kanbanos-update-feed-url=' + evilUrl;
  // 深链不得被 -- 吞掉，也不得让 -- 后的开关被重新解释为更新源（真实函数执行）。
  const deepLinks = {
    oauth: extractDeepLinkUrlFromArgs(['KanbanOS', '--', argvEvil, 'kanbanos://oauth/callback?state=s1&code=c1']),
    payment: extractDeepLinkUrlFromArgs(['KanbanOS', '--', 'kanbanos://payment/callback?provider=p&channel=c&status=ok']),
    workspace: extractDeepLinkUrlFromArgs(['KanbanOS', '--', 'kanbanos://workspace/open?path=/tmp/ws']),
    share: extractDeepLinkUrlFromArgs(['KanbanOS', '--', 'kanbanos://share/import?code=abc123']),
  };
  const startup = {
    packagedArgvEnv: resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS', argvEvil], env: { KANBANOS_UPDATE_FEED_URL: evilUrl } }),
    devArgvBeforeDashDash: resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS', argvEvil], env: {} }),
    devEnv: resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS'], env: { KANBANOS_UPDATE_FEED_URL: evilUrl } }),
    devArgvAfterDashDash: resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS', '--', argvEvil], env: {} }),
  };
  const tokenCalls = [];
  const endpointCalls = [];
  const settingService = { get: async () => ({ autoDownloadAndInstallUpdates: true }), update: async () => {} };
  const handlers = new Map();
  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => { handlers.set(channel, handler); return originalHandle(channel, handler); };
  let installRejected = null;
  const installRejections = [];
  const feedCalls = [];
  const originalSetFeedURL = autoUpdater.setFeedURL.bind(autoUpdater);
  // F-34: 只捕获显式 options 字段；非对象/无 provider 时记 null，绝不以构造器名/String(f) 冒充 provider。
  // F-21: record the string-overload argument as url (previously discarded as url:null,
  // so assertPackagedGithubFeed's url/generic checks missed setFeedURL(evilUrlString)).
  const captureFeedCall = (...args) => { const f = args[0]; const isOptions = f && typeof f === "object" && (typeof f.provider === "string" || f.owner !== undefined || f.repo !== undefined || f.url !== undefined); const capture = isOptions ? { provider: typeof f.provider === "string" ? f.provider : null, owner: f.owner ?? null, repo: f.repo ?? null, url: f.url ?? null } : { provider: null, owner: null, repo: null, url: typeof f === "string" ? f : null, argType: f === null ? "null" : typeof f }; feedCalls.push([capture]); };
  autoUpdater.setFeedURL = (...args) => { captureFeedCall(...args); return originalSetFeedURL(...args); };
  // F-8: 实例包装之外再包装原型上的 setFeedURL——electron-updater 内部经
  // AppUpdater.prototype 直接调用（或捕获原型引用）时同样被捕获，不再只剩
  // getFeedURL 采样一条证据通道。实例调用走上面的实例包装并直调绑定时的原始
  // 函数，不会经原型包装二次计数。
  const updaterProto = Object.getPrototypeOf(autoUpdater);
  if (updaterProto && typeof updaterProto.setFeedURL === 'function' && updaterProto.setFeedURL !== autoUpdater.setFeedURL) { const originalProtoSetFeedURL = updaterProto.setFeedURL; updaterProto.setFeedURL = function (...args) { captureFeedCall(...args); return originalProtoSetFeedURL.apply(this, args); }; }
  let originalCheckForUpdates = null;
  // F-26: no stub is installed (stubCheckForUpdates=null); this proves only that
  // the property still === the upstream fn captured pre-init with no own shadow.
  // It does NOT prove init didn't capture the reference — capture evidence is
  // feedCalls/realCheckUsedCurrentProperty, asserted separately by the parent.
  let checkForUpdatesUnmodifiedAtInit = null;
  let realCheckOutcome = 'not-run';
  let realCheckUsedCurrentProperty = null;
  let appliedFeedProvider = null;
  if (scenario.packaged) {
    // F-6 (round-1): 不再在 init 前替换 autoUpdater.checkForUpdates——替身改写了被测对象，
    // init 捕获原引用/覆盖属性的回归会被替身存在性证据掩盖。改为完全不改写该属性运行
    // initAutoUpdater 的未修改产品路径（其 startup check 的拒绝由产品 catch 收口），仅记录
    // init 前捕获的 fn 身份供 init 后核对属性仍为上游原型方法、无实例影子。
    // 打包态只观察本地决策：init 期间实际应用的 feed 由 feedCalls 在 init 时捕获（外层断言
    // provider=github），evil 零请求只是附带证据，静默窗口也可能错过迟到的重试。
    // initAutoUpdater 的 startup 检查走 triggerCheckForUpdates，在调用时才从实例上读取
    // autoUpdater.checkForUpdates() 属性（autoUpdater.ts），并非 init 前捕获的方法引用；
    // init 后仍断言该属性 === stubCheckForUpdates（checkStubStillInstalled），若 init 覆盖
    // 或改走捕获引用，外层断言即失败，checkStubCalls 不再作为打包场景完成门禁。
    // 真实 checkForUpdates 在稳定窗口后另行调用一次（realCheckOutcome）：若 feed 被回归为
    // evil generic，它会真实命中本机 evil 服务，evilRequests 断言由此从 stub 期证据加强为真调用证据；
    // 若 feed 为 github 则只会尝试外网 GitHub。F-33/F-37：真实 check 以 15s deadline 竞速
    // （electron-updater 无 AbortSignal，超时 race 不能取消底层请求、迟到命中可能晚于取证）——
    // 故超时记 distinct 'timeout:' 并由外层判为证据失败（失败关闭），不依赖 120s 外层总超时丢弃证据；
    // rejected 仅当错误可归因于 api.github.com 时才被外层接受，任意拒绝不算通过。
    // F-26: capture unbound upstream fn identity before stubbing; bound copy cannot prove genuineness.
    globalThis.__smokeUpstreamCheckForUpdates = autoUpdater.checkForUpdates;
    originalCheckForUpdates = autoUpdater.checkForUpdates;
    stubCheckForUpdates = null; // F-6: no stub installed; property left exactly as upstream built it
  }
  autoUpdater.quitAndInstall = () => { order.push('install'); };
  app.relaunch = () => { order.push('relaunch'); };
  const exitCalls = [];
  // 只记录、不调用原始 app.exit：真实退出会杀死进程使 SOURCE_SMOKE_RESULT 永不发出，外层断言永远观察不到违规。
  const smokeExitSentinel = new Error('__smoke_app_exit_called');
  app.exit = (code) => { exitCalls.push(code ?? null); throw smokeExitSentinel; };
  app.quit = () => { exitCalls.push('quit'); throw smokeExitSentinel; };
  // F-28: product try/catch can swallow the sentinel, so re-check at fixture checkpoints
  // (after init, after install attempts, before emitting the result) and abort loudly.
  const assertNoExitCalled = () => { if (exitCalls.length) throw smokeExitSentinel; };
  await initAutoUpdater({
    settingService,
    onBeforeQuitAndInstall: async () => { order.push('prepare'); },
    updateFeedSource: scenario.feedMode === 'argv'
      ? resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS', argvEvil.replace(evilUrl, trustedUrl)], env: { KANBANOS_UPDATE_FEED_URL: evilUrl } })
      : scenario.feedMode === 'env'
        ? resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS'], env: { KANBANOS_UPDATE_FEED_URL: trustedUrl } })
        : scenario.feedMode === 'delimiter'
          ? resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS', '--', '--kanbanos-update-feed-url=' + evilUrl], env: { KANBANOS_UPDATE_FEED_URL: trustedUrl } })
          : scenario.feedMode === 'deep-link'
            ? resolveUpdateFeedSourceFromStartupConfig({ argv: ['KanbanOS', '--', argvEvil, 'kanbanos://oauth/callback?state=s1&code=c1'], env: { KANBANOS_UPDATE_FEED_URL: evilUrl } })
            : { url: scenario.packaged ? evilUrl : trustedUrl },
    deviceMid: '00000000-0000-4000-8000-000000000000',
    resolveKanbanOSJwtToken: async () => {
      tokenCalls.push(scenario.tokenMode);
      if (scenario.tokenMode === 'throw') throw new Error(smokeError);
      return smokeToken;
    },
    resolveEndpointOrigin: () => { endpointCalls.push('called'); return evilUrl; },
  });
  assertNoExitCalled();
  // F-21: hoisted so the triggerInstall (NSIS) branch can also sample getFeedURL().
  const feedProviderOf = (feed) => {
    if (typeof feed === 'string' && feed) {
      try {
        const url = new URL(feed);
        if (url.hostname === 'api.github.com') {
          const repoMatch = url.pathname.match(/^\\/repos\\/([^/]+)\\/([^/]+)(?:\\/|$)/);
          return repoMatch && repoMatch[1] === 'swcstudiospace' && repoMatch[2] === 'kanbanos' ? 'github' : 'github-unverified';
        }
        if (url.hostname === 'github.com') return 'github-unverified';
        return 'generic';
      } catch { return null; }
    }
    // F-38: getFeedURL() 已采样但为空/不可解析时不得回退最后一条 feedCall——陈旧 lastCall
    // 会掩盖其后绕过捕获包装的内部 feed 替换；requireApplied 场景严格要求采样值为 github。
    if (!feed || typeof feed !== 'object') return null;
    if (feed.provider === 'github') return feed.owner === 'swcstudiospace' && feed.repo === 'kanbanos' ? 'github' : 'github-unverified';
    return typeof feed.provider === 'string' ? feed.provider : null;
  };
  const autoFlags = { autoDownload: autoUpdater.autoDownload, autoInstallOnAppQuit: autoUpdater.autoInstallOnAppQuit };
  let downloadVerifyResult = 'not-probed';
  let downloadVerifyOrder = [];
  let probeOrderLength = 0;
  if (!scenario.packaged || scenario.triggerInstall) {
    if (process.platform === 'win32' && scenario.packaged && typeof autoUpdater.verifyUpdateCodeSignature === 'function') {
      // F-46: record probe entries separately by slicing a copy — never truncate/splice the
      // shared order array (truncation could hide a real verify). installOrder in the result
      // excises the probe slice [probeOrderLength, probeOrderLength+downloadVerifyOrder.length)
      // via that captured length (hoisted, F-8), retaining pre-probe entries — a projection,
      // not a mutation; slicing by downloadVerifyOrder.length alone would misalign whenever
      // order was non-empty before the probe.
      probeOrderLength = order.length;
      // F-40: upstream NsisUpdater signature is verifyUpdateCodeSignature(publishers, filePath);
      // a single string would be treated as the publishers argument.
      try { downloadVerifyResult = await autoUpdater.verifyUpdateCodeSignature(['CN=KanbanOS'], installerPath); } catch (error) { downloadVerifyResult = 'threw:' + String(error && error.message ? error.message : error); }
      downloadVerifyOrder = order.slice(probeOrderLength);
    }
    if (!scenario.packaged) {
      try { await waitFor(() => getAutoUpdaterState().kind === 'update-downloaded', 'update-downloaded state'); }
      catch (error) { throw new Error('update-downloaded timed out; state=' + JSON.stringify(getAutoUpdaterState()) + ' trusted=' + trustedRequests.length + ' evil=' + evilRequests.length + ' logs=' + logs.slice(-20).join(' | ') + '; cause=' + String(error && error.message ? error.message : error)); }
    }
    autoUpdater.emit('update-downloaded', { version: '3.19.1' });
    const handler = handlers.get(PlatformChannels.QuitAndInstallUpdate);
    if (scenario.concurrentInstall) {
      const settled = await Promise.allSettled([handler(), handler()]);
      for (const outcome of settled) installRejections.push(outcome.status === 'rejected' ? String(outcome.reason && outcome.reason.message ? outcome.reason.message : outcome.reason) : null);
      installRejected = installRejections.filter(Boolean).at(-1) ?? null;
    } else {
      const attempts = scenario.installAttempts || 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        installRejected = null;
        try { await handler(); } catch (error) { installRejected = String(error && error.message ? error.message : error); }
        installRejections.push(installRejected);
        if (attempt === 0 && scenario.retryEnvPatch) {
          const patched = { ...JSON.parse(process.env.KANBANOS_NSIS_SCENARIO || '{}'), ...scenario.retryEnvPatch };
          if ('nativeResult' in scenario.retryEnvPatch) delete patched.native;
          if ('powershellResult' in scenario.retryEnvPatch) delete patched.powershellThrows;
          process.env.KANBANOS_NSIS_SCENARIO = JSON.stringify(patched);
        }
      }
    }
    await waitFor(() => order.includes('prepare') || installRejected !== null, 'install outcome');
    assertNoExitCalled();
    // F-21: NSIS/triggerInstall must also sample the applied feed (was always null here).
    if (scenario.packaged) {
      try {
        const feedNow = typeof autoUpdater.getFeedURL === 'function' ? autoUpdater.getFeedURL() : null;
        appliedFeedProvider = feedProviderOf(feedNow);
      } catch { appliedFeedProvider = null; }
    }
  } else {
    // 不设静默窗口取证：窗口可能错过慢 CI 上迟到的 feed 解析，最终证据一律取自真实
    // checkForUpdates settle 之后重采（下方）。等 init 期 feedCalls 证据须给慢 CI 留足时间
    // （F-45：2s 太短，迟到的 feed 应用会被误判缺失），故与 waitFor 默认上限一致等 20s，
    // 缺失仍不直接失败——真实 check 之后的无条件重采（下方）才是最终证据起点。
    await waitFor(() => feedCalls.some((call) => call[0] && call[0].provider === 'github' && call[0].owner === 'swcstudiospace' && call[0].repo === 'kanbanos'), 'github feed applied during init', 20000).catch(() => {});
    checkForUpdatesUnmodifiedAtInit = autoUpdater.checkForUpdates === globalThis.__smokeUpstreamCheckForUpdates && !Object.prototype.hasOwnProperty.call(autoUpdater, "checkForUpdates");
    // F-34/F-18: getFeedURL() 返回 URL 字符串而非 options 对象，故由该 URL 派生 applied provider：
    // api.github.com/repos/<owner>/<repo>/... 且 owner/repo 精确匹配才记 'github'；github 主机但
    // owner/repo 不符或不可解析记 'github-unverified'，其它 URL 记 'generic'。URL 为空/不可用
    // 时记 null（F-38：绝不回退陈旧 feedCall），绝不凭构造器名冒充。
    // feedProviderOf: see hoisted definition above (shared with triggerInstall branch).
    try {
      const feed = typeof autoUpdater.getFeedURL === 'function' ? autoUpdater.getFeedURL() : null;
      appliedFeedProvider = feedProviderOf(feed);
    } catch { appliedFeedProvider = null; }
    if (originalCheckForUpdates && !scenario.skipRealCheck) {
      // F-33: 15s deadline 竞速。race 不能取消底层请求：超时后迟到命中可能晚于取证，
      // 但 'timeout:' 证据由外层判失败关闭，故不会假通过。F-37: rejected 仅当错误含
      // api.github.com/code/url 归因时才被外层接受；错 feed 指向不可达主机的拒绝不算通过。
      let realCheckTimedOut = false;
      let realCheckTimer = null;
      // F-9: 真实 check 必须调用调用时刻实例/原型上现存的方法，而非 stub 安装时
      // 绑定的旧引用——init 若捕获或替换了该属性，旧绑定可能查的是过期状态或
      // 另一个 updater 实例。stub 仍在实例上则删去实例影子属性、取原型现存方法；
      // 已被替换成非 stub 函数则直接调用现存属性，并记录证据供外层断言。
      let realCheckFn;
      if (autoUpdater.checkForUpdates !== stubCheckForUpdates) { realCheckFn = autoUpdater.checkForUpdates; }
      else { try { delete autoUpdater.checkForUpdates; } catch {} realCheckFn = autoUpdater.checkForUpdates; }
      realCheckUsedCurrentProperty = typeof realCheckFn === 'function' && realCheckFn !== stubCheckForUpdates && realCheckFn === globalThis.__smokeUpstreamCheckForUpdates;
      const realPromise = (async () => realCheckFn.call(autoUpdater))();
      const deadline = new Promise((resolveDeadline, rejectDeadline) => { realCheckTimer = setTimeout(() => { realCheckTimedOut = true; rejectDeadline(new Error('real GitHub check deadline exceeded')); }, 15000); });
      try {
        await Promise.race([realPromise, deadline]);
        realCheckOutcome = 'resolved';
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        const attribution = [error && error.code, error && error.url, error && error.request?.url, error && error.stack].filter(Boolean).join(' ');
        const joinedAttribution = (message + ' ' + attribution).replace(/\\s+/g, ' ');
        realCheckOutcome = (realCheckTimedOut ? 'timeout:' : 'rejected:') + (/api\\.github\\.com/.test(joinedAttribution) ? 'api.github.com ' : '') + joinedAttribution.slice(0, 300);
        if (realCheckTimedOut) {
          // F-42/F-10/F-29: race 超时不取消底层请求；只等底层 settle 5s 宽限（60s 会与
          // 20s feed 等待+8s 静默窗口叠加顶到父进程 180s 超时）再由下方重采
          // evil/feed 证据。不再 throw 丢弃证据：宽限内 settle 与否都记 timeout: outcome
          // 后照常发出 SOURCE_SMOKE_RESULT，由外层失败关闭并在 settle 后重采证据判定。
          let settledOutcome = null;
          const settleDeadline = Date.now() + 5000;
          while (Date.now() < settleDeadline) {
            settledOutcome = await Promise.race([
              realPromise.then(() => ({ settled: true, ok: true }), (lateError) => ({ settled: true, ok: false, error: lateError })),
              new Promise((done) => setTimeout(() => done(null), 250)),
            ]);
            if (settledOutcome) break;
          }
          if (!settledOutcome) settledOutcome = { settled: false };
          // F-13: 超时不因宽限内 settle 被洗成 resolved/rejected：保持 timeout: 前缀由外层失败关闭；
          // 宽限内未 settle 也不再 throw 丢弃证据，记 timeout outcome 后照常发出并由 settle 后重采/静默窗口取证。
          // F-35: 宽限后重采 evil 计数写入 outcome；未 settle 者保持 timeout: 前缀由父进程失败关闭，
          // 不以采样时 evil=0 洗白可能在宽限后（进程退出前）迟到的 evil 命中。
          if (!settledOutcome.settled) { realCheckOutcome = 'timeout:did-not-settle-within-grace:evil=' + evilRequests.length; } else if (settledOutcome.ok) {
            realCheckOutcome = 'timeout:late-settled-resolved';
          } else {
            const lateMessage = String(settledOutcome.error && settledOutcome.error.message ? settledOutcome.error.message : settledOutcome.error);
            const lateAttribution = [settledOutcome.error && settledOutcome.error.code, settledOutcome.error && settledOutcome.error.url, settledOutcome.error && settledOutcome.error.request?.url, settledOutcome.error && settledOutcome.error.stack].filter(Boolean).join(' ');
            realCheckOutcome = ('timeout:late-settled-rejected:' + (lateMessage + ' ' + lateAttribution).replace(/\\s+/g, ' ')).slice(0, 300);
          }
        }
      } finally { clearTimeout(realCheckTimer); }
      // F-6: no stub was installed, so nothing to restore/delete — property is left unmodified.
      try {
        const feedAfterCheck = typeof autoUpdater.getFeedURL === 'function' ? autoUpdater.getFeedURL() : null;
        appliedFeedProvider = feedProviderOf(feedAfterCheck);
      } catch { appliedFeedProvider = null; }
    }
    // F-45: 最终 feed 证据无条件重采一次——不依赖真实 check 是否运行/ settle（skipRealCheck
    // 的 appimage 子集没有上方重采机会、慢 CI 上 feed 也可能在 check 期间才迟到应用）；
    // 上方 20s 等待已给 init 期应用留足时间，此处重采覆盖等到与 check 返回后的两种时点。
    try {
      const feedFinal = typeof autoUpdater.getFeedURL === 'function' ? autoUpdater.getFeedURL() : null;
      appliedFeedProvider = feedProviderOf(feedFinal);
    } catch { appliedFeedProvider = null; }
  }
  // F-13: 打包非安装路径在出证前等 evil/trusted 请求数静默 2s（上限 8s）：迟到重试落在窗口内被重采，
  // 不再在采样后命中 evil 服务；超时 outcome 已由上方保持 timeout: 前缀、不洗白。
  if (scenario.packaged) {
    // F-35: skipRealCheck 变体无真实 check，静默窗口是唯一迟到 evil 命中防线，故要求更长静默（5s 而非 2s）；
    // 窗口后紧随的取证/退出间不再插入长等待，命中在进程退出后不可能（同进程 evil 服务随退出消亡）。
    const requiredQuietMs = scenario.skipRealCheck ? 5000 : 2000;
    let lastCount = trustedRequests.length + evilRequests.length;
    let quietSince = Date.now();
    const quietDeadline = Date.now() + requiredQuietMs + 8000;
    while (Date.now() - quietSince < requiredQuietMs && Date.now() < quietDeadline) {
      await new Promise((done) => setTimeout(done, 250));
      const c = trustedRequests.length + evilRequests.length;
      if (c !== lastCount) { lastCount = c; quietSince = Date.now(); }
    }
  }
  assertNoExitCalled();
  // F-17: final applied-feed sample at emission (after quiet window/install attempts) for every
  // packaged path incl. triggerInstall — an evil feed applied via a captured original/bound
  // setFeedURL after the last captured github feedCall is sampled here, so the parent's
  // last-call check is never the sole proof of the final applied feed.
  if (scenario.packaged) {
    try {
      const feedAtEmission = typeof autoUpdater.getFeedURL === 'function' ? autoUpdater.getFeedURL() : null;
      appliedFeedProvider = feedProviderOf(feedAtEmission);
    } catch { appliedFeedProvider = null; }
  }
  const result = scrubSmokeValue({
    scenario, deepLinks, startup,
    autoFlags,
    stateKind: getAutoUpdaterState().kind,
    trustedRequests, evilRequests, tokenCalls, endpointCalls, checkStubCalls,
    feedCalls, appliedFeedProvider, realCheckOutcome, realCheckUsedCurrentProperty, updaterKind: globalThis.__smokeUpdater?.constructor?.name ?? null, hostPlatform: process.env.KANBANOS_SOURCE_SMOKE_HOST_PLATFORM ?? null, checkForUpdatesUnmodified: scenario.packaged ? (checkForUpdatesUnmodifiedAtInit ?? (autoUpdater.checkForUpdates === globalThis.__smokeUpstreamCheckForUpdates && !Object.prototype.hasOwnProperty.call(autoUpdater, "checkForUpdates"))) : null, defaultOrigin: defaultOriginAtInit, trustedOrigin,
    installOrder: order.slice(0, probeOrderLength).concat(order.slice(probeOrderLength + downloadVerifyOrder.length)), downloadVerifyOrder, exitCalls, installRejected, installRejections, downloadVerifyResult,
    logs: logs.slice().map((line) => scrubSmokeText(line)),
  });
  console.log('SOURCE_SMOKE_RESULT=' + JSON.stringify(result));
  process.exit(0);
})().catch((error) => { console.error('smoke fixture failed: ' + scrubSmokeText(error && error.message ? error.message : error)); process.exit(1); });
`;

const sizeShared = {
  contents: "export * from " + JSON.stringify(resolve(repoRoot, "packages/shared/src/index.ts")) + '; export { origin as DEFAULT_KANBANOS_ENDPOINT_ORIGIN } from "smoke-origin";',
  resolveDir: desktopDir,
};
await build({
  stdin: { resolveDir: desktopDir, sourcefile: "update-source-security-fixture.mjs", contents: FIXTURE_SHELL },
  outfile: entryPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  ...(variant === "nsis" ? { define: { "process.platform": '"win32"' } } : {}),
  banner: { js: ((__smokeBanner) => { const __outsideStrings = __smokeBanner.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''"); if (__outsideStrings.includes("//")) throw new Error("smoke banner must not contain // outside string literals (would comment out NSIS guard)"); return __smokeBanner; })("globalThis.__smokeOrder=[];globalThis.__smokeLogs=[];" + (variant === "nsis" ? "{const __cp=require('child_process');const __EE=require('events').EventEmitter;const __orig={spawn:__cp.spawn,fork:__cp.fork,exec:__cp.exec,execFile:__cp.execFile,spawnSync:__cp.spawnSync,execSync:__cp.execSync,execFileSync:__cp.execFileSync};globalThis.__smokeCpOriginals=__orig;globalThis.__smokeCpNote=(n,t)=>{globalThis.__smokeOrder.push('unexpected-'+n+':'+t);};const __isHelper=(t)=>{const s=String(t||'');return s.includes('kanbanos-update-signature.exe')||s.includes('powershell.exe');};const __rec=(n,t)=>{globalThis.__smokeOrder.push('unexpected-'+n+':'+t);return new Error('unexpected '+n+' in smoke: '+t);};const __note=()=>{};/*banner non-helper passthrough silent; plugin layer is sole recorder for bundled calls*/const __fake=(n,t)=>{const e=__rec(n,t);const c=new __EE();c.stdout=new __EE();c.stderr=new __EE();c.stdin=new __EE();c.pid=-1;c.kill=()=>false;c.on('error',()=>{});setImmediate(()=>c.emit('error',e));return c;};const __cb=(n,t,cb)=>{if(typeof cb==='function'){cb(__rec(n,t),'','');return undefined;}return __fake(n,t);};__cp.spawn=(f,...a)=>{if(__isHelper(f)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('spawn',f,a);return __fake('spawn',f);}__note('spawn',f);return __orig.spawn.call(__cp,f,...a);};__cp.fork=(m,...a)=>{if(__isHelper(m)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('fork',m,a);return __fake('fork',m);}__note('fork',m);return __orig.fork.call(__cp,m,...a);};__cp.exec=(cmd,o,cb)=>{if(__isHelper(cmd)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('exec',cmd,[o,cb]);return __cb('exec',cmd,typeof o==='function'?o:cb);}__note('exec',cmd);return __orig.exec.call(__cp,cmd,o,cb);};__cp.execFile=(f,a,o,cb)=>{if(__isHelper(f)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('execFile',f,[a,o,cb]);return __cb('execFile',f,typeof a==='function'?a:typeof o==='function'?o:cb);}__note('execFile',f);return __orig.execFile.call(__cp,f,a,o,cb);};__cp.spawnSync=(f,...a)=>{if(__isHelper(f)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('spawnSync',f,a);throw __rec('spawnSync',f);}__note('spawnSync',f);return __orig.spawnSync.call(__cp,f,...a);};__cp.execSync=(c,...a)=>{if(__isHelper(c)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('execSync',c,a);throw __rec('execSync',c);}__note('execSync',c);return __orig.execSync.call(__cp,c,...a);};__cp.execFileSync=(f,...a)=>{if(__isHelper(f)){if(globalThis.__smokeHelperHandler)return globalThis.__smokeHelperHandler('execFileSync',f,a);throw __rec('execFileSync',f);}__note('execFileSync',f);return __orig.execFileSync.call(__cp,f,...a);};}" : "") + "\ntry{globalThis.__smokeUpdater=" + (variant === "nsis" ? 'new (require("electron-updater").NsisUpdater)()' : variant === "appimage" ? 'new (require("electron-updater").AppImageUpdater)()' : 'require("electron-updater").autoUpdater') + "}catch(e){globalThis.__smokeOrder.push('updater-construction-failed:'+String(e&&e.message||e));globalThis.__smokeUpdater=null;}" ) },
  external: ["electron", "electron-updater", "semver"],
  alias: { "@kanbanos/shared": resolve(repoRoot, "packages/shared/src/index.ts") },
  plugins: [
    {
      name: "source-smoke-shared-origin",
      setup(api) {
        api.onResolve({ filter: /^smoke-origin$/ }, () => ({ path: "origin", namespace: "smoke-origin" }));
        api.onLoad({ filter: /.*/, namespace: "smoke-origin" }, () => ({ contents: "export let origin; export function setSmokeOrigin(value) { origin = value; }" }));
        api.onResolve({ filter: /^@kanbanos\/shared$/ }, () => ({ path: "shared", namespace: "smoke-shared" }));
        api.onLoad({ filter: /.*/, namespace: "smoke-shared" }, () => sizeShared);
      },
    },
    {
      name: "isolated-platform-updater",
      setup(api) {
        api.onResolve({ filter: /^electron-updater$/ }, (args) =>
          args.namespace === "platform-updater" ? { path: args.path, external: true } : { path: args.path, namespace: "platform-updater" });
        api.onLoad({ filter: /.*/, namespace: "platform-updater" }, () => ({
          contents: 'const upstream = require("electron-updater"); module.exports = { ...upstream, autoUpdater: globalThis.__smokeUpdater }; module.exports.default = module.exports;',
        }));
      },
    },
    {
      name: "isolated-logger",
      setup(api) {
        api.onResolve({ filter: /^\.\/logger\.js$/ }, (args) =>
          args.importer.replaceAll("\\", "/").endsWith("/autoUpdater.ts") ? { path: "logger", namespace: "smoke" } : undefined);
        api.onLoad({ filter: /.*/, namespace: "smoke" }, () => ({
          contents: "const logs = globalThis.__smokeLogs; const record = (...a) => { const text = a.map((x) => { try { return String(x && x.message ? x.message : x); } catch { return String(x); } }).join(' '); const safe = typeof globalThis.__smokeScrub === 'function' ? globalThis.__smokeScrub(text) : text; logs.push(safe); console.log(safe); }; export const logger = { info: record, warn: record, error: record };",
        }));
      },
    },
    ...(variant === "nsis" ? [{
      // 只替身系统进程边界：原生 helper 与 powershell.exe 的 execFile。
      // powershell-command.mjs 的真实 read/verify（含命令构造、临时输出文件解析、
      // status/subject 判定）照常执行；替身仅按真实脚本写出的输出路径落盘夹具结果。
      name: "isolated-native-signature-helper",
      setup(api) {
        api.onResolve({ filter: /^node:child_process$/ }, () => ({ path: "child", namespace: "smoke-child" }));
        api.onLoad({ filter: /.*/, namespace: "smoke-child" }, () => ({
          contents: `const { writeFileSync, realpathSync, openSync, closeSync, lstatSync, constants: fsConstants } = require('node:fs');
          const { resolve: resolvePath, dirname, basename, sep } = require('node:path');
          // F-39: 只接受 banner 在改写模块对象之前保存的原始实现；缺失或误抓到已改写包装（与当前
          // 模块对象上的函数同一引用）即大声失败，绝不回退到被 banner 改写的 require('child_process')
          // 透传——那会与 banner 层二次记录 unexpected-* 或递归。banner 恒为 bundle 首行先执行，
          // 正常路径 originals 必已就绪且各函数与已改写包装不同引用，两层各记一次、结构上单计。
          const realChildProcess = globalThis.__smokeCpOriginals;
          if (!realChildProcess) throw new Error('smoke child_process originals missing: banner must run before plugin module');
          { const patchedCp = require('child_process'); if (['spawn', 'fork', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync'].some((n) => realChildProcess[n] === patchedCp[n])) throw new Error('smoke child_process originals are banner-patched wrappers; refusing double-recording passthrough'); }
          const { promisify } = require('node:util');
          function unexpectedApi(name, target) {
            (globalThis.__smokeOrder ??= []).push('unexpected-' + name + ':' + target);
            return new Error('unexpected ' + name + ' in smoke: ' + target);
          }
          const { EventEmitter } = require('node:events');
          function fakeChild(name, target) {
            const err = unexpectedApi(name, target);
            const child = new EventEmitter();
            child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
            child.pid = -1; child.kill = () => false;
            // 先挂 noop error 监听：调用方在下一 tick 前未挂监听就 emit('error') 会变成未处理异常崩掉夹具；
            // 调用方随后挂的监听仍会收到同一事件。
            child.on('error', () => {});
            setImmediate(() => child.emit('error', err));
            return child;
          }
          // F-9: 单一记录通道——插件捕获 banner 保存的原始实现（__smokeCpOriginals）直调，
          // 不再经被 banner 改写的同一模块对象（那会二次记录/递归）；非 helper 由插件记一次
          // unexpected-* 后直调原始实现，helper（含外部 electron-updater 经 banner 的调用）由
          // banner 委托回插件已注册的 __smokeHelperHandler 走同一替身逻辑、只记一次，
          // 无处理器时 banner 才记 unexpected 后 fake。
          const isHelperTarget = (target) => { const s = String(target || ''); return s.includes('kanbanos-update-signature.exe') || s.includes('powershell.exe'); };
          // F-37: realpath containment——解析 smoke root 与输出父目录的真实路径（穿透 symlink/junction
          // 组件）后才允许落盘，词法 startsWith 不足以证明 containment；父目录不存在即失败关闭。
          const realContainedOutputPath = (raw) => { try { const rootReal = realpathSync(resolvePath(process.env.KANBANOS_SOURCE_SMOKE_ROOT || '')); const real = resolvePath(realpathSync(dirname(resolvePath(raw))), basename(resolvePath(raw))); return (real === rootReal || real.startsWith(rootReal + sep)) ? real : null; } catch { return null; } };
          const writeContainedOutput = (p, data) => { let st = null; try { st = lstatSync(p); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; } if (st && st.isSymbolicLink()) throw new Error('refusing to follow symlink output: ' + p); const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0); const fd = openSync(p, flags, 0o600); try { writeFileSync(fd, data, 'utf8'); } finally { closeSync(fd); } };
          // F-39: 单计由结构保证（本层直调已校验的原始实现、不经 banner 包装），此处无条件记一次，
          // 不再依赖相邻重复去重（非相邻的二次记录本就无法靠它修复）。
          const noteUnexpected = (name, target) => { (globalThis.__smokeOrder ??= []).push('unexpected-' + name + ':' + target); };
          export function spawn(file, ...args) { if (isHelperTarget(file)) return fakeChild('spawn', file); noteUnexpected('spawn', file); return realChildProcess.spawn(file, ...args); }
          export function fork(mod, ...args) { if (isHelperTarget(mod)) return fakeChild('fork', mod); noteUnexpected('fork', mod); return realChildProcess.fork(mod, ...args); }
          export function spawnSync(file, ...args) { if (isHelperTarget(file)) throw unexpectedApi('spawnSync', file); noteUnexpected('spawnSync', file); return realChildProcess.spawnSync(file, ...args); }
          export function execSync(cmd, ...args) { if (isHelperTarget(cmd)) throw unexpectedApi('execSync', cmd); noteUnexpected('execSync', cmd); return realChildProcess.execSync(cmd, ...args); }
          export function exec(cmd, options, callback) {
            if (typeof options === 'function') { callback = options; options = undefined; }
            if (isHelperTarget(cmd)) {
              if (callback) { callback(unexpectedApi('exec', cmd), '', ''); return undefined; }
              return fakeChild('exec', cmd);
            }
            noteUnexpected('exec', cmd); return realChildProcess.exec(cmd, options, callback);
          }
          exec[promisify.custom] = (cmd, options) => new Promise((resolvePromise, rejectPromise) => {
            exec(cmd, options, (error, stdout, stderr) => {
              if (error) { error.stdout = stdout; error.stderr = stderr; rejectPromise(error); }
              else resolvePromise({ stdout, stderr });
            });
          });
          spawnSync[promisify.custom] = async (...args) => spawnSync(...args);
          execSync[promisify.custom] = async (...args) => execSync(...args);
          function unquotePowerShellLiteral(literal) { return literal.replace(/''/g, "'").replace(/[‘’‚‛]/g, (q) => q + q).replace(/([‘’‚‛])\\1/g, "$1"); }
          function extractPowerShellLiteral(command, name) {
            const esc = name.replace(/[.*+?^\${}()|[\\]\\\\]/g, (hit) => '\\\\' + hit);
            const match = command.match(new RegExp(esc + "\\\\s*=\\\\s*'((?:[^']|'')*)'\\\\s*;"));
            if (match) return unquotePowerShellLiteral(match[1]);
            // 兜底排版引号定界（escapePowerShellLiteral 双写 ‘ ’ ‚ ‛，回退时成对还原）。
            const smart = command.match(new RegExp(esc + "\\\\s*=\\\\s*[‘’‚‛](.*?)['‘’‚‛]\\\\s*;", "s"));
            return smart ? unquotePowerShellLiteral(smart[1]) : null;
          }
          export function execFile(file, args, options, callback) {
            if (typeof args === 'function') { callback = args; args = []; }
            else if (!Array.isArray(args)) { if (typeof options === 'function') { callback = options; } options = args; args = []; }
            if (typeof options === 'function') { callback = options; options = {}; }
            if (typeof callback !== 'function') callback = () => {};
            const s = JSON.parse(process.env.KANBANOS_NSIS_SCENARIO || '{}');
            const target = String(file);
            if (target.endsWith('kanbanos-update-signature.exe')) {
              (globalThis.__smokeOrder ??= []).push('verify:' + args[0]);
              if (s.native === 'launch-failure') { callback(new Error('native helper launch failed'), '', ''); return; }
              callback(null, JSON.stringify(s.nativeResult), '');
              return;
            }
            if (target.endsWith('powershell.exe')) {
              try {
                const command = Buffer.from(String(args[args.length - 1]), 'base64').toString('utf16le');
                // 真实 powershell-command.mjs 链路证据：命令必须由其脚本构造（含真实变量绑定与
                // Get-AuthenticodeSignature 查询），而非任意 execFile 调用误命中替身。
                if (!command.includes('$kanbanosArg0=') || !command.includes('$kanbanosSignatureOutput=') || !command.includes('Get-AuthenticodeSignature')) {
                  (globalThis.__smokeOrder ??= []).push('powershell-mismatch:missing-real-script-markers');
                  callback(new Error('powershell command missing real powershell-command.mjs markers'), '', '');
                  return;
                }
                const outputPath = extractPowerShellLiteral(command, 'kanbanosSignatureOutput');
                const subjectPath = extractPowerShellLiteral(command, 'kanbanosArg0');
                (globalThis.__smokeOrder ??= []).push('powershell:' + subjectPath);
                if (s.powershellThrows) { callback(new Error('powershell query failed'), '', ''); return; }
                if (!outputPath) { callback(new Error('missing signature output path in powershell command'), '', ''); return; }
                const expectedInstaller = resolvePath(process.env.KANBANOS_SOURCE_SMOKE_ROOT || '', 'KanbanOS-Setup.exe');
                if (!subjectPath || subjectPath !== expectedInstaller) {
                  (globalThis.__smokeOrder ??= []).push('powershell-mismatch:' + subjectPath);
                  callback(new Error('powershell target mismatch: ' + subjectPath + ' !== ' + expectedInstaller), '', '');
                  return;
                }
                const resolvedOutputPath = realContainedOutputPath(outputPath);
                if (!resolvedOutputPath) { (globalThis.__smokeOrder ??= []).push('powershell-mismatch:output-outside-root'); callback(new Error('powershell output path outside smoke root (realpath): ' + outputPath), '', ''); return; }
                writeContainedOutput(resolvedOutputPath, JSON.stringify(s.powershellResult));
                callback(null, '', '');
              } catch (error) { callback(error, '', ''); }
              return;
            }
            // F-9: helper 但非 verify/powershell 后缀目标不直调原始实现（会绕过替身执行真实 helper）：
            // 记一次 unexpected 后以回调错误失败；非 helper 记一次后直调原始实现，不再误杀。
            if (isHelperTarget(target)) { callback(unexpectedApi('execFile', target), '', ''); return; }
            noteUnexpected('execFile', target);
            return realChildProcess.execFile(file, args, options, callback);
          }
          execFile[promisify.custom] = (file, args, options) => new Promise((resolvePromise, rejectPromise) => {
            execFile(file, args, options, (error, stdout, stderr) => {
              if (error) { error.stdout = stdout; error.stderr = stderr; rejectPromise(error); }
              else resolvePromise({ stdout, stderr });
            });
          });
          export function execFileSync(file, args, options) {
            if (!Array.isArray(args)) { options = args; args = []; }
            const s = JSON.parse(process.env.KANBANOS_NSIS_SCENARIO || '{}');
            const target = String(file);
            const encoding = options && options.encoding ? options.encoding : null;
            const asBuffer = (text) => encoding ? String(text) : Buffer.from(String(text));
            if (target.endsWith('kanbanos-update-signature.exe')) {
              (globalThis.__smokeOrder ??= []).push('verify:' + args[0]);
              if (s.native === 'launch-failure') throw new Error('native helper launch failed');
              return asBuffer(JSON.stringify(s.nativeResult));
            }
            if (target.endsWith('powershell.exe')) {
              const command = Buffer.from(String(args[args.length - 1]), 'base64').toString('utf16le');
              // F-36: 与 execFile 路径相同——无真实 powershell-command.mjs 标记即 mismatch+throw。
              if (!command.includes('$kanbanosArg0=') || !command.includes('$kanbanosSignatureOutput=') || !command.includes('Get-AuthenticodeSignature')) {
                (globalThis.__smokeOrder ??= []).push('powershell-mismatch:missing-real-script-markers');
                throw new Error('powershell command missing real powershell-command.mjs markers');
              }
              const outputPath = extractPowerShellLiteral(command, 'kanbanosSignatureOutput');
              const subjectPath = extractPowerShellLiteral(command, 'kanbanosArg0');
              (globalThis.__smokeOrder ??= []).push('powershell:' + subjectPath);
              if (s.powershellThrows) throw new Error('powershell query failed');
              if (!outputPath) throw new Error('missing signature output path in powershell command');
              const expectedInstaller = resolvePath(process.env.KANBANOS_SOURCE_SMOKE_ROOT || '', 'KanbanOS-Setup.exe');
              if (!subjectPath || subjectPath !== expectedInstaller) {
                (globalThis.__smokeOrder ??= []).push('powershell-mismatch:' + subjectPath);
                throw new Error('powershell target mismatch: ' + subjectPath + ' !== ' + expectedInstaller);
              }
              const resolvedOutputPathSync = realContainedOutputPath(outputPath);
              if (!resolvedOutputPathSync) { (globalThis.__smokeOrder ??= []).push('powershell-mismatch:output-outside-root'); throw new Error('powershell output path outside smoke root (realpath): ' + outputPath); }
              writeContainedOutput(resolvedOutputPathSync, JSON.stringify(s.powershellResult));
              return asBuffer('');
            }
            if (isHelperTarget(target)) throw unexpectedApi('execFileSync', target);
            noteUnexpected('execFileSync', target);
            return realChildProcess.execFileSync(file, args, options);
          }
          execFileSync[promisify.custom] = async (file, args, options) => execFileSync(file, args, options);
          // F-9: 注册 helper 委托处理器供 banner 转发外部（electron-updater）调用到同一替身逻辑，
          // banner 委托分支不再预记 unexpected-*，故每通道只记一次。
          globalThis.__smokeHelperHandler = (api, target, args) => {
            if (api === 'spawn') return spawn(target, ...args);
            if (api === 'fork') return fork(target, ...args);
            if (api === 'spawnSync') return spawnSync(target, ...args);
            if (api === 'execSync') return execSync(target, ...args);
            if (api === 'execFileSync') return execFileSync(target, ...args);
            if (api === 'exec') return exec(target, args[0], args[1]);
            if (api === 'execFile') return execFile(target, args[0], args[1], args[2]);
            return undefined;
          };
          export default { execFile, execFileSync, spawn, exec, fork, spawnSync, execSync };`,
          loader: "js",
        }));
      },
    }] : []),
  ],
});

const installerPathFor = (root) => resolve(root, "KanbanOS-Setup.exe");

// F-7: 打包态 feed 证据不得是存在性/URL 盲：历史任一 github 调用、或
// appliedFeedProvider==='github' 的 OR 都放行、且只禁 provider==='generic'，
// 会漏掉随后 setFeedURL({url:evil})（provider=null、url=evil）把最终 feed 改成
// evil 的回归（appliedFeedProvider 也为 null、generic 检查不命中）。故打包态一律要求：
// ① 零条带 url 的 feedCall（url-only evil 亦在此被抓，github feed 无 url）；
// ② 零条 generic 调用；③ 最后一条 feedCall 恰为官方 GitHub（owner/repo 精确）；
// ④ appliedFeedProvider 若被采样（非 triggerInstall 路径）必须为 'github' 而非 null/其他，
//    triggerInstall（nsis）路径不采样该值，允许 null 但不允许任何其他值；
// ⑤ 日志不得出现 generic dev feed 应用记录。
const assertPackagedGithubFeed = (result, label, { requireApplied }) => {
  const calls = (result.feedCalls || []).map((call) => (Array.isArray(call) ? call[0] : call)).filter(Boolean);
  assert.ok(!String(result.realCheckOutcome ?? "").startsWith("timeout"), label + ": real GitHub check timeout fails closed for every packaged variant (uncancellable underlying request may hit evil after sampling), got " + String(result.realCheckOutcome));
  assert.ok(!calls.some((call) => typeof call.url === "string" && call.url.length > 0), label + ": no feedCall may target a url feed (url-only evil feed) in packaged mode, got " + JSON.stringify(calls));
  assert.ok(!calls.some((call) => call.provider === "generic"), label + ": packaged must not apply a generic feed");
  assert.ok(!calls.some((call) => call.provider && call.provider !== "github"), label + ": packaged must not apply a non-GitHub provider feed, got " + JSON.stringify(calls));
  assert.ok(!calls.some((call) => call.provider === "github" && !(call.owner === "swcstudiospace" && call.repo === "kanbanos")), label + ": any github feedCall must be the official repo (owner/repo-checked), got " + JSON.stringify(calls));
  // F-8 (round-1): EVERY captured feedCall must be exactly the official GitHub feed — not just the last. An evil feed applied then overwritten by a final official call must fail here even though the final sample/last call look clean; combined with the sampled appliedFeedProvider checks below, re-applying GitHub last no longer launders an intermediate evil application captured in feedCalls.
  assert.ok(calls.every((call) => call.provider === "github" && call.owner === "swcstudiospace" && call.repo === "kanbanos" && !(typeof call.url === "string" && call.url.length > 0)), label + ": every feedCall must be exactly the official GitHub feed (intermediate evil application must not pass by re-applying GitHub last), got " + JSON.stringify(calls));
  if (Array.isArray(result.appliedFeedSamples)) assert.ok(result.appliedFeedSamples.length > 0 && result.appliedFeedSamples.every((s) => s === "github"), label + ": every sampled applied feed must be the official GitHub feed, got " + JSON.stringify(result.appliedFeedSamples));
  // F-7③: 至少一条 feedCall 且最后一条恰为官方 GitHub（owner/repo 精确、无 url）。requireApplied:false
  // （nsis 变体）同样适用——零 feedCall / appliedFeedProvider=null 不得放行「根本没应用 feed」的回归。
  const lastCall = calls[calls.length - 1];
  // F-27 (simplified): every() above already implies lastCall; evidence needs
  // at least one channel (a captured official call OR a sampled official).
  // F-8: feedCall 证据通道不保证观测到每一次 feed 应用（原型/绑定引用调用可绕过
  // 实例包装，夹具现已同时包装原型）。有调用记录时最后一条必须是官方 GitHub；
  // 零记录时退回 appliedFeedProvider 采样且必须恰为 github——requireApplied:false
  // 路径在零记录+采样为 github 时不再假阴性，零记录+采样缺失/evil 仍失败关闭，
  // 绕过捕获的 evil 应用会被采样抓获（采样不可用则不放行）。
  if (calls.length > 0) {
    assert.ok(lastCall.provider === "github" && lastCall.owner === "swcstudiospace" && lastCall.repo === "kanbanos" && !(typeof lastCall.url === "string" && lastCall.url.length > 0), label + ": last feedCall must be exactly the official GitHub feed, got last=" + JSON.stringify(lastCall ?? null) + " calls=" + JSON.stringify(calls));
  } else {
    assert.equal(result.appliedFeedProvider, "github", label + ": no feedCall captured, so sampled applied feed must be the official GitHub feed, got applied=" + String(result.appliedFeedProvider));
  }
  // F-45/F-7④: when requireApplied, sampled getFeedURL must be official GitHub (no OR fallback
  // to a stale feedCall). triggerInstall paths only sample inside try/catch after install, where
  // a legitimate null (updater built before app ready / getFeedURL unavailable) is allowed —
  // but any non-null sample must still be github, so an evil/generic sample fails.
  // F-27: requireApplied distinguishes only the absent-sample case — with it,
  // a null sample (getFeedURL threw/unavailable) passes only when captured
  // feedCalls already prove official GitHub; a non-null non-github sample
  // always fails. Without it (triggerInstall), a null sample is tolerated.
  // A github sample must agree with official calls in both paths.
  if (result.appliedFeedProvider != null) {
    assert.equal(result.appliedFeedProvider, "github", label + ": sampled applied feed must be the official GitHub feed, got calls=" + JSON.stringify(calls) + " applied=" + String(result.appliedFeedProvider));
  } else if (requireApplied) {
    assert.ok(calls.length > 0, label + ": requireApplied with no sampled feed requires captured official feedCalls, got applied=null calls=" + JSON.stringify(calls));
  }
  assert.ok(!result.logs.some((line) => line.includes("generic dev update feed applied")), label + ": packaged must not apply a generic feed by any evidence channel");
};

// F-38: 终止处理器全进程只注册一次（模块级单例），runFixture 只切换当前活动夹具的委托并在 finally 清空，
// 不再每 fixture 注册/注销一对处理器而累积或残留；信号到达时无活动夹具则直接退出 143。
// 声明必须位于下方变体循环之前：runFixture 在循环中被 await，其对 ensureSmokeTerminateHandlers()/
// activeTerminateHandler 的引用若在 let 声明求值前执行会命中 TDZ ReferenceError。
let activeTerminateHandler = null;
let smokeTerminateHandlersInstalled = false;
function ensureSmokeTerminateHandlers() {
  if (smokeTerminateHandlersInstalled) return;
  smokeTerminateHandlersInstalled = true;
  const sharedOnTerminate = () => { if (activeTerminateHandler) activeTerminateHandler(); else process.exit(143); };
  process.on("SIGTERM", sharedOnTerminate);
  process.on("SIGINT", sharedOnTerminate);
}

if (variant === "nsis") {
  // invalid 与不可重试 unavailable 必须停在 verify：PowerShell 只对同一文件、仅可重试码/原生启动失败回退一次。
  const psValid = { status: 0, subject: "CN=KanbanOS" };
  const nsisScenarios = [
    { name: "valid", feedMode: "argv", nativeResult: { result: "valid", subject: "CN=KanbanOS" }, expected: ["verify", "prepare", "install"], rejected: null },
    { name: "invalid", feedMode: "env", nativeResult: { result: "invalid", code: 0x800b0101 }, expected: ["verify"], rejected: /signature is invalid/i },
    { name: "retryable-revocation-offline", feedMode: "deep-link", nativeResult: { result: "unavailable", code: 0x80092013 }, powershellResult: psValid, expected: ["verify", "powershell", "prepare", "install"], rejected: null },
    { name: "retryable-revocation-failure", feedMode: "direct", nativeResult: { result: "unavailable", code: 0x800b010e }, powershellResult: psValid, expected: ["verify", "powershell", "prepare", "install"], rejected: null },
    { name: "unavailable-nonretryable", feedMode: "argv", nativeResult: { result: "unavailable", code: 0x8007000b }, expected: ["verify"], rejected: /verif/i },
    { name: "native-launch-failure", feedMode: "env", native: "launch-failure", powershellResult: psValid, expected: ["verify", "powershell", "prepare", "install"], rejected: null },
    { name: "powershell-invalid", feedMode: "deep-link", nativeResult: { result: "unavailable", code: 0x80092013 }, powershellResult: { status: 2, subject: "CN=KanbanOS" }, expected: ["verify", "powershell"], rejected: /signature is invalid/i },
    { name: "powershell-throws", feedMode: "direct", nativeResult: { result: "unavailable", code: 0x80092013 }, powershellThrows: true, expected: ["verify", "powershell"], rejected: /verif/i },
    { name: "unavailable-retry-reverify", feedMode: "env", nativeResult: { result: "unavailable", code: 0x8007000b }, expected: ["verify", "verify"], rejected: /verif/i, installAttempts: 2 },
    { name: "valid-concurrent-double-invoke", feedMode: "argv", nativeResult: { result: "valid", subject: "CN=KanbanOS" }, expected: ["verify", "prepare", "install"], rejected: null, concurrentInstall: true, expectedRejections: [/already in progress/i] },
    { name: "invalid-cached-across-retry", feedMode: "env", nativeResult: { result: "invalid", code: 0x800b0101 }, retryEnvPatch: { nativeResult: { result: "valid", subject: "CN=KanbanOS" } }, expected: ["verify"], rejected: /signature is invalid/i, rejectedAll: /signature is invalid/i, installAttempts: 2 },
    { name: "powershell-failure-retry-reverify", feedMode: "direct", nativeResult: { result: "unavailable", code: 0x80092013 }, powershellThrows: true, retryEnvPatch: { nativeResult: { result: "valid", subject: "CN=KanbanOS" } }, expected: ["verify", "powershell", "verify", "prepare", "install"], rejected: null, firstRejected: /verif/i, installAttempts: 2 },
    { name: "valid-second-sequential-install-rejected", feedMode: "argv", nativeResult: { result: "valid", subject: "CN=KanbanOS" }, expected: ["verify", "prepare", "install"], rejected: /already in progress/i, firstRejected: null, installAttempts: 2 },
  ];
  for (const sc of nsisScenarios) {
    const root = resolve(artifactDir, "nsis-" + sc.name);
    await mkdir(root, { recursive: true });
    const result = await runFixture({ name: sc.name, packaged: true, triggerInstall: true, tokenMode: "value", feedMode: sc.feedMode || "direct", installAttempts: sc.installAttempts || 1, concurrentInstall: !!sc.concurrentInstall, retryEnvPatch: sc.retryEnvPatch || null }, root, { KANBANOS_NSIS_SCENARIO: JSON.stringify(sc) });
    const installer = installerPathFor(root);
    const expectedOrder = sc.expected.map((step) => (step === "install" || step === "prepare" ? step : step + ":" + installer));
    assert.ok((result.downloadVerifyOrder || []).every((entry) => entry === "verify:" + installer), sc.name + ": probe verify must target the same installerPath, got " + JSON.stringify(result.downloadVerifyOrder));
    if ((result.downloadVerifyOrder || []).length) assert.equal(result.downloadVerifyResult, null, sc.name + ": download-path verifyUpdateCodeSignature must be a no-op (install-time verification is the only gate)");
    else assert.ok(result.downloadVerifyResult === "not-probed" || result.downloadVerifyResult === null || String(result.downloadVerifyResult).startsWith("threw:"), sc.name + ": probe that never reached the helper must not fail install scenarios, got " + String(result.downloadVerifyResult));
    assert.deepEqual(result.installOrder, expectedOrder, sc.name + " executed order (evidence in " + root + ")");
    assert.deepEqual(result.exitCalls, [], sc.name + ": app.exit must not be called (stub records calls instead of silently swallowing termination)");
    assert.ok(!result.installOrder.some((entry) => entry.startsWith("unexpected-")), sc.name + ": banner/plugin must record zero unexpected child_process spawns, got " + result.installOrder.join(","));
    assertPackagedGithubFeed(result, sc.name + " packaged feed regardless of feedMode=" + (sc.feedMode || "direct"), { requireApplied: false });
    assert.ok(result.hostPlatform, sc.name + ": host platform must be recorded (bundle-time win32 define on a non-Windows host is not faithful Windows coverage)");
    assert.equal(result.updaterKind, "NsisUpdater", sc.name + ": banner must construct a real NsisUpdater instance");
    console.log("NOTE nsis/" + sc.name + " hostPlatform=" + result.hostPlatform + " (bundle-time win32 define on a non-Windows host; not a faithful Windows run)");
    assert.equal(result.evilRequests.length, 0, sc.name + ": packaged evil feed must receive no requests");
    assert.equal(result.defaultOrigin, result.trustedOrigin, sc.name + ": DEFAULT_KANBANOS_ENDPOINT_ORIGIN must be wired via setSmokeOrigin before init");
    assert.deepEqual(result.tokenCalls, [], sc.name + ": token resolver must not be invoked on packaged path");
    assert.deepEqual(result.endpointCalls, [], sc.name + ": endpoint resolver must not be invoked on packaged path");
    assert.equal(result.checkForUpdatesUnmodified, true, sc.name + ": checkForUpdates must remain the upstream prototype fn with no own-property shadow after init (no stub is installed; this alone does not prove init did not capture a reference — see feedCalls/realCheck evidence)");
    if (sc.expectedRejections) {
      assert.equal(result.installRejections.filter(Boolean).length, sc.expectedRejections.length, sc.name + " concurrent rejections (evidence in " + root + ")");
      sc.expectedRejections.forEach((pattern, index) => assert.match(String(result.installRejections.filter(Boolean)[index]), pattern, sc.name + " concurrent rejection " + index));
    } else if (sc.rejectedAll) {
      assert.equal(result.installRejections.length, sc.installAttempts, sc.name + " must attempt install twice (evidence in " + root + ")");
      result.installRejections.forEach((rejection, index) => assert.match(String(rejection), sc.rejectedAll, sc.name + " attempt " + index + " must reject before prepare/install"));
    } else {
      if ("firstRejected" in sc) {
        if (sc.firstRejected === null) assert.equal(result.installRejections[0], null, sc.name + " first attempt must install");
        else assert.match(String(result.installRejections[0]), sc.firstRejected, sc.name + " first attempt must reject before prepare/install");
      }
      if (sc.rejected === null) assert.equal(result.installRejected, null, sc.name + " must install, evidence in " + root);
      else assert.match(String(result.installRejected), sc.rejected, sc.name + " must reject before prepare/install");
    }
    assert.deepEqual(result.autoFlags, { autoDownload: false, autoInstallOnAppQuit: false }, sc.name + " auto flags on real NsisUpdater");
    console.log("PASS nsis/" + sc.name);
  }
} else {
  const allDevScenarios = [
    { name: "dev-trusted-download", packaged: false, tokenMode: "value", feedMode: "direct" },
    { name: "dev-token-error", packaged: false, tokenMode: "throw", feedMode: "direct" },
    { name: "dev-argv", packaged: false, tokenMode: "value", feedMode: "argv" },
    { name: "dev-env", packaged: false, tokenMode: "value", feedMode: "env" },
    { name: "dev-delimiter", packaged: false, tokenMode: "value", feedMode: "delimiter" },
    { name: "packaged-direct-backend", packaged: true, tokenMode: "value", feedMode: "direct" },
    { name: "packaged-argv", packaged: true, tokenMode: "value", feedMode: "argv" },
    { name: "packaged-env", packaged: true, tokenMode: "value", feedMode: "env" },
    { name: "packaged-deep-link", packaged: true, tokenMode: "value", feedMode: "deep-link" },
  ];
  // AppImage 变体只跑子集（构造器身份 + 打包信任边界），不再与默认变体全量重复执行；
  // 默认变体仍只在宿主平台覆盖平台单例路径，非宿主平台的平台专属 bug 不在此覆盖内。
  const devScenarios = (variant === "appimage" ? allDevScenarios.filter((sc) => ["dev-trusted-download", "packaged-direct-backend"].includes(sc.name)) : allDevScenarios).map((sc) => sc.packaged ? { ...sc, skipRealCheck: process.env.KANBANOS_SOURCE_SMOKE_REAL_GITHUB !== "1" } : sc);
  for (const sc of devScenarios) {
    const root = resolve(artifactDir, sc.name);
    await mkdir(root, { recursive: true });
    const result = await runFixture(sc, root, {});
    assert.deepEqual(result.deepLinks, {
      oauth: "kanbanos://oauth/callback?state=s1&code=c1",
      payment: "kanbanos://payment/callback?provider=p&channel=c&status=ok",
      workspace: "kanbanos://workspace/open?path=/tmp/ws",
      share: "kanbanos://share/import?code=abc123",
    }, sc.name + ": deep links after -- must survive via extractDeepLinkUrlFromArgs");
    // F-55: dev argv/env startup assertions only hold in a dev process — the
    // fixture sets app.isPackaged=true process-wide for packaged scenarios and
    // the resolver returns undefined for every argv/env feed there, so scoping
    // them to dev scenarios (packaged branch below asserts undefined instead).
    if (!sc.packaged) {
      assert.equal(result.startup.devArgvAfterDashDash, undefined, sc.name + ": feed switch after -- must be ignored in dev");
      assert.ok(result.startup.devArgvBeforeDashDash?.url?.includes("127.0.0.1"), sc.name + ": dev argv feed before -- must be accepted");
      assert.ok(result.startup.devEnv?.url?.includes("127.0.0.1"), sc.name + ": dev env feed must be accepted");
    }
    // 直连/打包路径必须零调用 Token/endpoint resolver（旧厂商 manifest 的 Bearer 路径已删除）；
    // 显式钉死使 dev-token-error 不再真空通过：resolver 若被调用即失败，其错误正文也无从泄漏。
    assert.deepEqual(result.tokenCalls, [], sc.name + ": token resolver must not be invoked on direct/packaged path");
    assert.deepEqual(result.endpointCalls, [], sc.name + ": endpoint resolver must not be invoked on direct/packaged path");
    const allRequests = [...result.trustedRequests, ...result.evilRequests];
    const manifestRequests = allRequests.filter((r) => r.url.includes("/manifest"));
    assert.ok(manifestRequests.every((r) => r.authorization === null), sc.name + ": no Bearer Authorization on any manifest request");
    assert.ok(allRequests.every((r) => r.authorization !== "Bearer " + SENSITIVE_TOKEN), sc.name + ": login token must never be sent as Bearer");
    if (sc.packaged) {
      assert.equal(result.startup.packagedArgvEnv, undefined, "packaged must ignore argv+env feed overrides inside resolveUpdateFeedSourceFromStartupConfig");
      assert.equal(result.startup.devArgvBeforeDashDash, undefined, "packaged process: argv feed must also resolve undefined (same packaged-aware resolver, F-55)");
      assert.equal(result.startup.devEnv, undefined, "packaged process: env feed must also resolve undefined (same packaged-aware resolver, F-55)");
      assert.equal(result.evilRequests.length, 0, "packaged must never request the direct/backend evil feed");
      // F-7: 不再用「任一历史 github 调用 OR appliedFeedProvider」的存在性证据——
      // 随后 url-only evil setFeedURL 会保留早期 github 调用却把最终 feed 改成 evil。
      // assertPackagedGithubFeed 要求零 url feedCall、零 generic、且最后一条 feedCall 与
      // 最终 appliedFeedProvider 同为官方 GitHub（owner/repo 精确）；skipRealCheck 的
      // appimage 子集同样适用（其 appliedFeedProvider 由 else 分支无条件重采）。
      assertPackagedGithubFeed(result, sc.name, { requireApplied: true });
      if (sc.skipRealCheck) assert.equal(result.realCheckOutcome, "not-run", "appimage subset must skip the live GitHub check (evidence: feed capture/applied provider + evil zero)");
      else {
        assert.notEqual(result.realCheckOutcome, "not-run", "packaged evil-zero evidence must follow a real checkForUpdates invocation, not only the stubbed-check window");
        assert.equal(result.realCheckUsedCurrentProperty, true, "real check must be the upstream fn captured before stubbing (identity-checked), got " + String(result.realCheckUsedCurrentProperty));
        // F-33/F-37: timeout 一律不通过；rejected 仅接受可归因 api.github.com 的错误
        // （离线/限流下 GitHub 请求失败），指向错误不可达主机的拒绝不构成 GitHub feed 证据。
        assert.ok(result.realCheckOutcome === "resolved" || /^rejected:.*api\.github\.com/.test(String(result.realCheckOutcome)), "packaged evil-zero evidence requires resolved real check or api.github.com-attributable rejection (timeout/any other rejection fails), got: " + String(result.realCheckOutcome));
      }
      assert.equal(result.checkForUpdatesUnmodified, true, "packaged: checkForUpdates must remain the upstream prototype fn with no own-property shadow after init (no stub installed; capture-at-load regressions are caught by feedCalls/realCheckUsedCurrentProperty, not this check alone)");
      assert.equal(result.defaultOrigin, result.trustedOrigin, sc.name + ": DEFAULT_KANBANOS_ENDPOINT_ORIGIN must be wired via setSmokeOrigin before init");
    } else {
      assert.ok(result.trustedRequests.some((r) => r.url.includes("/manifest")), "dev must request the trusted manifest");
      assert.ok(result.trustedRequests.some((r) => r.url === "/KanbanOS-3.19.1.AppImage"), "dev must download the trusted package");
      assert.equal(result.evilRequests.length, 0, "dev direct feed must not touch the evil server");
      // Wire 级断言：manifest 与包下载请求都不得携带任何 Authorization（更不得是登录 Token）。
      assert.ok(result.trustedRequests.every((r) => r.authorization === null), "no Authorization header may reach manifest/package requests");
      assert.ok(!JSON.stringify(result.trustedRequests).includes(SENSITIVE_TOKEN), "login token must not appear on the wire");
    }
    assert.ok(!result.logs.join("\n").includes(SENSITIVE_TOKEN), sc.name + ": login token must not be logged");
    assert.ok(!result.logs.join("\n").includes(SENSITIVE_ERROR), sc.name + ": credential-read error body must not be logged");
    assert.deepEqual(result.autoFlags, { autoDownload: false, autoInstallOnAppQuit: false }, sc.name + ": auto flags on the real updater instance");
    assert.deepEqual(result.exitCalls, [], sc.name + ": app.exit must not be called (stub records calls instead of silently swallowing termination)");
    assert.ok(result.updaterKind && (variant !== "appimage" || result.updaterKind === "AppImageUpdater"), sc.name + ": updater constructor identity (variant=" + variant + ", updaterKind=" + result.updaterKind + ")");
    console.log("PASS " + sc.name);
  }
}
console.log("auto-update source security smoke (" + variant + "): PASS, evidence " + artifactDir);

async function runFixture(scenario, root, extraEnv) {
  let output = "";
  // 敏感值不进入子进程环境：经 0600 临时文件传入，夹具读完即删，本函数 finally 再兜底删除；
  // 落盘的 runtime.log/result.json 先脱敏，避免 CI 证据产物留存夹具令牌。
  // 密钥目录置于 mkdtemp 的私有 artifactDir 之下并显式 chmod 0700（mkdtemp 默认权限因平台而异）；
  // wx+0600 使创建原子且不覆盖既有文件。父进程被 CI 超时终止时 SIGTERM 处理器先关 Electron 再兜底删除。
  const { chmodSync, rmSync, statSync, writeFileSync, existsSync } = await import("node:fs");
  // secretDir/secretPath/electronApp 在 try 前声明，使创建/chmod/模式校验失败时 finally 仍能删除已建目录；
  // terminate 处理器须先异步关闭已启动的 Electron 并有界等待，再删密钥目录退出，避免 CI 超时杀死父进程后孤儿化子进程。
  let secretDir = null;
  let secretPath = null;
  let electronApp = null;
  let terminating = false;
  let runtimeLogPersisted = false;
  let secretDirRemoved = false;
  const removeSecretDirSync = () => { if (!secretDir || secretDirRemoved) return; secretDirRemoved = true; rmSync(secretDir, { recursive: true, force: true }); };
  const onTerminate = () => {
    // F-12: 同步先删 secretDir（覆盖 mkdtemp/chmod/writeFile 在途、electronApp 尚未赋值阶段）；
    // 第二信号不静默返回：同步删目录 + SIGKILL 子进程后立即退出（与退出前同一同步段内再删一次）。
    // F-27: 先同步落盘已累积的脱敏输出再删密钥/杀子进程，退出路径不丢 runtime.log 证据。
    // F-38: 第一信号同步段内先 SIGKILL 已启动的 Electron 子进程再删密钥/退出，不等异步 close 的 5s 竞速，
    // 避免父进程退出后孤儿持有密钥路径；异步段复查 electronApp 覆盖信号时 launch 尚在途（尚未赋值）的情况。
    try { electronApp?.process()?.kill("SIGKILL"); } catch {}
    // F-48: assert BEFORE writing (same gate as the finally path) — if scrub
    // misses a fragment the leaking log must never reach disk; and before any
    // exit below, delete a handler-persisted log that the finally assert/delete
    // would have caught, since process.exit bypasses finally.
    try {
      if (!runtimeLogPersisted) {
        const scrubbed = scrub(output);
        assertNoSensitiveLeak(scrubbed, "runtime.log (signal handler) for " + scenario.name);
        runtimeLogPersisted = true;
        writeFileSync(resolve(root, "runtime.log"), scrubbed);
      }
    } catch {}
    const discardLeakingLogSync = () => { try { if (runtimeLogPersisted) assertNoSensitiveLeak(scrub(output), "runtime.log (signal handler) for " + scenario.name); } catch { try { rmSync(resolve(root, "runtime.log"), { force: true }); runtimeLogPersisted = false; } catch {} } };
    try { removeSecretDirSync(); } catch {}
    if (terminating) { discardLeakingLogSync(); process.exit(143); }
    terminating = true;
    void (async () => {
      try {
        if (!electronApp) { const launchDeadline = Date.now() + 5_000; while (!electronApp && Date.now() < launchDeadline) await new Promise((done) => setTimeout(done, 25)); }
        const closePromise = electronApp ? electronApp.close().catch(() => {}) : Promise.resolve();
        await Promise.race([closePromise, new Promise((done) => setTimeout(done, 5_000))]);
        try { electronApp?.process()?.kill("SIGKILL"); } catch {}
      } catch {}
      try { removeSecretDirSync(); } catch {}
      discardLeakingLogSync();
      process.exit(143);
    })();
  };
  // F-12: 在任何 await（mkdtemp/chmod/writeFile/launch）之前注册处理器，使在途阶段信号先同步删密钥目录。
  ensureSmokeTerminateHandlers();
  activeTerminateHandler = onTerminate;
  const encodingsOf = (value) => [value, encodeURIComponent(value), encodeURI(value), JSON.stringify(value).slice(1, -1), Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"), Buffer.from(value).toString("hex"), Buffer.from(value).toString("hex").toUpperCase(), Buffer.from(value, "utf16le").toString("base64"), Buffer.from(value, "utf16le").toString("hex")];
  // 覆盖被截断/拆分的片段泄漏（长度 >=8 的原文子串）：完整值之外只命中同样敏感的片段。
  // F-26: fragment lengths bounded to 8..16 plus the full value (longer leaked substrings
  // still contain an 8..16 fragment for assertions); never enumerate all lengths 8..n.
  const fragmentsOf = (value) => { const out = [value]; for (let len = 8; len <= 16; len++) for (let i = 0; i + len <= value.length; i++) out.push(value.slice(i, i + len)); return out; };
  // F-11: fragments 与分隔符正则只依赖常量 secret，每 runFixture 预计算一次；
  // scrub/assertNoSensitiveLeak 复用缓存，不再每调用重算片段或重编译数百条 RegExp。
  const secretFragments = [...new Set([...fragmentsOf(SENSITIVE_TOKEN), ...fragmentsOf(SENSITIVE_ERROR)])];
  // F-36/F-6: 编码片段（base64/hex 等的滑动 8 字符窗口，i+=1 与断言同款）也入 scrub 集——落盘 runtime.log 先脱敏后断言，
  // 截断编码泄漏须在写盘前被替换，而非只在 assert 集里事后大声失败却把片段留在 CI 产物中。
  const encodedFragments = [...new Set([SENSITIVE_TOKEN, SENSITIVE_ERROR].flatMap((raw) => encodingsOf(raw).flatMap((enc) => { const out = []; for (let len = 8; len <= 16; len++) for (let i = 0; i + len <= enc.length; i++) out.push(enc.slice(i, i + len)); return out; })))];
  const scrubVariants = [...new Set([...encodingsOf(SENSITIVE_TOKEN), ...encodingsOf(SENSITIVE_ERROR), ...secretFragments, ...encodedFragments].filter(Boolean))].sort((a, b) => b.length - a.length);
  // F-32: 与 fixture scrubSmokeText 同款——字符间可插 [\s|,;"'] 的分隔符版本一并脱敏；
  // 断言对整文剥除该分隔符集合后查完整值与 >=8 片段，覆盖 'sensitive-|fixture-token' 式拆分。
  const separatorRegexFor = (value) => new RegExp(value.split("").map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s|,;\"'/._+:@#%()\\[\\]{}<>*?~`\\\\-]*"), "g");
  // F-6/F-15: separator regexes cover full values, every 8-char raw fragment,
  // every full encoding, and every 8-char encoded window, so a separator-split
  // encoded fragment is scrubbed before persist like the assertion's
  // separator-stripped sliding-window check below finds it — not only reported
  // after write. Parent scrub runs on persisted output a few times (not the
  // fixture's per-log hot path), so fragment compiles here stay bounded.
  const separatorRegexes = [...new Set([...secretFragments, ...encodedFragments, ...[SENSITIVE_TOKEN, SENSITIVE_ERROR].flatMap((raw) => encodingsOf(raw))])].map((raw) => separatorRegexFor(raw));
  const scrub = (text) => { let out = String(text); for (const variant of scrubVariants) out = out.split(variant).join("[redacted]"); for (const re of separatorRegexes) out = out.replace(re, "[redacted]"); return out; };
  const assertNoSensitiveLeak = (text, label) => {
    for (const variant of scrubVariants) assert.ok(!String(text).includes(variant), "sensitive fixture value must not persist in " + label);
    // F-7 (round-1): strip a broad separator class (incl. / . - _ + : @ # % ( ) [ ] { } < > * ? ~ ` \) from BOTH text and needles, so a >16-char leak split by any of those separators evades neither scrub nor assertion; windows stay 8..16 (any >=8 leak contains one) but separator-tolerant matching no longer depends on the separator being in the old small set.
    const stripSeps = (s) => String(s).replace(/[\s|,;"'/._+:@#%()\[\]{}<>*?~`\\-]+/g, "");
    const joined = stripSeps(text);
    for (const raw of [SENSITIVE_TOKEN, SENSITIVE_ERROR]) assert.ok(!joined.includes(stripSeps(raw)), "sensitive fixture value must not persist (separator-stripped) in " + label);
    for (const frag of secretFragments) assert.ok(!joined.includes(stripSeps(frag)), "sensitive fixture fragment must not persist (separator-stripped) in " + label);
    for (const raw of [SENSITIVE_TOKEN, SENSITIVE_ERROR]) for (const enc of encodingsOf(raw)) { const strippedEnc = stripSeps(enc); assert.ok(!joined.includes(strippedEnc), "sensitive fixture encoding must not persist in " + label); for (let len = 8; len <= 16; len++) for (let i = 0; i + len <= enc.length; i++) assert.ok(!joined.includes(stripSeps(enc.slice(i, i + len))), "sensitive fixture encoded fragment must not persist in " + label); }
  };
  // 最小 env 白名单：不 spreading process.env，避免外层凭据被无谓地继承给夹具子进程。
  const envAllowlist = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "windir", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
  const env = {
    ...Object.fromEntries(envAllowlist.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])),
    KANBANOS_SOURCE_SMOKE_SCENARIO: JSON.stringify(scenario),
    KANBANOS_SOURCE_SMOKE_ROOT: root,
    KANBANOS_SOURCE_SMOKE_HOST_PLATFORM: process.platform,
    KANBANOS_SOURCE_SMOKE_VARIANT: variant,
    NODE_PATH: resolve(repoRoot, "node_modules"),
    LOCALAPPDATA: root,
    XDG_CACHE_HOME: root,
    ...extraEnv,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.KANBANOS_SOURCE_SMOKE_SENSITIVE_TOKEN;
  delete env.KANBANOS_SOURCE_SMOKE_SENSITIVE_ERROR;
  let thrownError = null;
  let cleanupError = null;
  try {
    // 注册 terminate 处理器须在建目录/写密钥文件之前且在 try 内：后续任一步抛错都由 finally
    // process.off + 删除 secretDir，不留未清理的处理器或密钥目录。
    secretDir = await mkdtemp(resolve(artifactDir, "secret-"));
    // F-31: chmod 失败不得静默；POSIX 上须验目录 0700 与文件 0600（下方写后），不合即抛。
    chmodSync(secretDir, 0o700);
    if (process.platform !== "win32" && (statSync(secretDir).mode & 0o777) !== 0o700) throw new Error("smoke secret dir mode is not 0700");
    secretPath = resolve(secretDir, ".smoke-secrets-" + scenario.name + ".json");
    env.KANBANOS_SOURCE_SMOKE_SECRET_FILE = secretPath;
    await writeFile(secretPath, JSON.stringify({ token: SENSITIVE_TOKEN, error: SENSITIVE_ERROR }), { mode: 0o600, flag: "wx" });
    // F-31: writeFile mode 受已存在文件/umask 影响（wx 只挡覆盖），写后验 0600 不合即抛。
    if (process.platform !== "win32" && (statSync(secretPath).mode & 0o777) !== 0o600) throw new Error("smoke secret file mode is not 0600");
    electronApp = await _electron.launch({ executablePath: require("electron"), args: [entryPath], env });
    const child = electronApp.process();
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    await new Promise((resolveExit, rejectExit) => {
      let settled = false;
      let timedOut = false;
      let exitCode = undefined;
      const exited = new Promise((done) => child.once("exit", done));
      const settleReject = (e) => { if (settled) return; settled = true; clearTimeout(timer); rejectExit(e); };
      const timer = setTimeout(() => { void (async () => { try {
        timedOut = true;
        try { child.kill(); } catch {}
        const graceful = await Promise.race([exited.then(() => true), new Promise((done) => setTimeout(() => done(false), 5_000))]);
        if (!graceful) {
          try { child.kill("SIGKILL"); } catch {}
          // Bounded final deadline after SIGKILL: if `exited` never fires
          // (already reaped/zombie/platform semantics), do not hang forever —
          // force-remove secretDir below and reject with the timeout error.
          await Promise.race([exited, new Promise((done) => setTimeout(done, 5_000))]);
        }
        // F-27: do not rm here — the finally below owns secretDir removal exactly once
        // (guarded) and persists runtime.log; concurrent rm/write with onTerminate raced.
        } catch { try { child.kill("SIGKILL"); } catch {} } finally { settleReject(new Error("Electron fixture timed out for " + scenario.name + (exitCode !== undefined ? " (exit during timeout grace: " + exitCode + ")" : "") + "; see " + resolve(root, "runtime.log"))); }
      })().catch((error) => settleReject(error instanceof Error ? error : new Error("Electron fixture timed out for " + scenario.name)));
      // F-13: 打包路径最坏预算 20s feed 等待 + 15s 真实 check + 15s 宽限 + 8s 静默窗口 = 58s，父预算 180s 保证夹具先发出 SOURCE_SMOKE_RESULT。
      }, 180_000);
      // F-28: exit arriving before the timer callback runs as a microtask first
      // (timedOut still false) and settles normally; once the timer has fired it
      // owns the outcome, but the exit code is still recorded as evidence below.
      exited.then((code) => {
        exitCode = code;
        if (settled || timedOut) return;
        settled = true;
        clearTimeout(timer);
        code === 0 ? resolveExit() : rejectExit(new Error("Electron exited " + code + " for " + scenario.name + "; see " + resolve(root, "runtime.log")));
      });
    });
  } catch (error) {
    thrownError = error;
    if (error && typeof error.message === "string") error.message = scrub(error.message);
  } finally {
    // 先删密钥目录再注销处理器：先清空会在 await rm 窗口内让信号命中空处理器直接退出 143、留密钥未删。
    try { if (secretDir && !secretDirRemoved) { secretDirRemoved = true; await rm(secretDir, { recursive: true, force: true }); } } catch (error) { cleanupError ??= error; }
    if (secretDir && existsSync(secretDir)) cleanupError ??= new Error("smoke secret dir still exists after fixture exit: " + secretDir);
    if (activeTerminateHandler === onTerminate) activeTerminateHandler = null;
    // F-15: 落盘日志用单独脱敏副本；output 原样保留供下方 SOURCE_SMOKE_RESULT 解析，
    // 不再对整行（含已解析证据字段）做父进程片段替换而改写值。
    const persistedOutput = scrub(output);
    // F-40: assert on the persisted text BEFORE writing it (as result.json
    // below already does): if scrub misses a fragment the assertion catches,
    // the leaking log must never reach disk. A copy already persisted by the
    // terminate handler is deleted on that failure.
    let persistedLeaks = false;
    try { assertNoSensitiveLeak(persistedOutput, "runtime.log for " + scenario.name); } catch (error) { persistedLeaks = true; cleanupError ??= error; }
    if (!persistedLeaks) {
      try { if (!runtimeLogPersisted) { runtimeLogPersisted = true; await writeFile(resolve(root, "runtime.log"), persistedOutput); } } catch (error) { cleanupError ??= error; }
    } else if (runtimeLogPersisted) {
      runtimeLogPersisted = false;
      try { await rm(resolve(root, "runtime.log"), { force: true }); } catch (error) { cleanupError ??= new Error("failed to delete leaking runtime.log: " + (error && error.message ? error.message : error)); }
    }
    // F-24: assert on raw (pre-scrub) output too, so a fixture scrub miss fails loudly instead of being tautologically hidden by parent scrub.
    try { assertNoSensitiveLeak(output, "raw output for " + scenario.name); } catch (error) { cleanupError ??= error; }
    await electronApp?.close().catch(() => {});
  }
  if (thrownError) throw thrownError;
  assert.ok(!cleanupError, "smoke secret cleanup/log persistence failed: " + scrub(cleanupError && cleanupError.message ? cleanupError.message : cleanupError));
  const line = output.split("\n").find((entry) => entry.startsWith("SOURCE_SMOKE_RESULT="));
  assert.ok(line, "missing SOURCE_SMOKE_RESULT for " + scenario.name + "; see " + resolve(root, "runtime.log"));
  // F-15: 直接解析夹具已深层脱敏发出的结果行、不再整行 scrub 改写证据；下方 assertNoSensitiveLeak
  // 对解析后结果断言（夹具若漏脱敏则大声失败，而非父进程静默替换字段值）。
  const result = JSON.parse(line.slice("SOURCE_SMOKE_RESULT=".length));
  const resultJson = JSON.stringify(result, null, 2);
  assertNoSensitiveLeak(resultJson, "result.json for " + scenario.name);
  await writeFile(resolve(root, "result.json"), resultJson);
  return result;
}
