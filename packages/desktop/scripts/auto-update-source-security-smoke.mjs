// 更新源信任边界回归夹具：打包构建不得被 argv/env/直传/后端/深链覆盖到非官方更新源，
// 更新请求不得携带或泄漏登录 Token，自动下载/自动安装保持关闭，
// Windows NSIS 验签必须先原生路径、仅在可重试不可用时才回退 PowerShell。
// 源码级断言直接锁定 autoUpdater.ts 的信任决策点，避免用替身冒充真实产品代码。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const desktopDir = resolve(import.meta.dirname, "..");
const source = await readFile(resolve(desktopDir, "src/main/autoUpdater.ts"), "utf8");
const indexOf = (needle) => {
  const index = source.indexOf(needle);
  assert.notEqual(index, -1, `autoUpdater.ts must contain: ${needle}`);
  return index;
};
const count = (needle) => source.split(needle).length - 1;

// 打包态忽略一切调试更新源覆盖：resolveUpdateFeedSourceFromStartupConfig
// 必须在读取 argv/env 开关之前对 packaged 返回 undefined。
const packagedGuard = indexOf("if (app.isPackaged) return undefined;");
const startupConfig = source.slice(indexOf("export function resolveUpdateFeedSourceFromStartupConfig"));
assert.ok(
  packagedGuard < indexOf("readSwitchValue(argv, UPDATE_FEED_URL_SWITCH)"),
  "packaged builds must ignore argv/env update-feed overrides before reading them",
);
assert.match(startupConfig, /UPDATE_FEED_URL_SECRET|KANBANOS_UPDATE_FEED_URL|--kanbanos-update-feed-url/);

// `--` 后的深链参数不得被重新解释为更新器开关。
assert.match(source, /if \(arg === "--"\) break;/);

// 直传的 updateFeedSource 同样只对未打包开发态生效；打包态固定官方 GitHub provider。
assert.match(
  source,
  /const devFeedUrl = app\.isPackaged \? undefined : options\.updateFeedSource\?\.url\.trim\(\);/,
);
assert.match(source, /provider: "github",\s*owner: "swcstudiospace",\s*repo: "kanbanos"/);

// 登录 Token 不进入更新链路：解析器仅在选项类型中声明，更新器从不调用它，
// 也不构造 Authorization 头，因此既不会把 Token 发给清单/下载请求，
// 更不会把凭据读取异常正文写进日志。
assert.equal(
  count("resolveKanbanOSJwtToken"),
  1,
  "autoUpdater must never invoke the login-token resolver",
);
assert.equal(count("resolveEndpointOrigin"), 1, "autoUpdater must never resolve a backend endpoint origin");
assert.ok(!source.includes("Authorization"), "update requests must carry no Authorization header");
assert.ok(!source.includes("toBearerAuthorization"), "update feed must not build a Bearer header");

// electron-updater 的自动行为保持关闭：只允许显式入口下载与安装。
assert.match(source, /autoUpdater\.autoDownload = false;/);
assert.match(source, /autoUpdater\.autoInstallOnAppQuit = false;/);

// Windows NSIS：下载阶段不验签（保留上游哈希校验），安装入口统一先走原生
// WinVerifyTrust 辅助进程；仅原生查询失败或明确可重试的吊销不可用码时，
// 才对同一文件回退一次 PowerShell Get-AuthenticodeSignature。
assert.match(
  source,
  /if \(process\.platform === "win32" && app\.isPackaged && autoUpdater instanceof pkg\.NsisUpdater\) \{[\s\S]*?autoUpdater\.verifyUpdateCodeSignature = async \(\) => null;/,
);
const nativeHelper = indexOf('"windows-update-signature"');
const powershellFallback = indexOf("readWindowsAuthenticodeSignature(installerPath)");
const verifyFn = indexOf("async function verifyWindowsUpdateInstaller");
const installEntry = indexOf("async function quitAndInstallUpdate");
assert.ok(verifyFn < installEntry, "signature verification must be defined before the install entry");
assert.ok(
  nativeHelper < powershellFallback,
  "native signature verification must precede the PowerShell fallback",
);
assert.match(source, /RETRYABLE_NATIVE_TRUST_CODES\.has\(result\.code\)/);
assert.ok(
  source.indexOf("trying Windows PowerShell signature verification once") > nativeHelper,
  "PowerShell fallback must only run after the native query fails",
);
// 验签只发生在打包态 Windows 的显式安装入口，且在退出准备之前。
assert.match(source, /if \(process\.platform === "win32" && app\.isPackaged\) \{/);
assert.ok(
  indexOf("await verifyWindowsUpdateInstaller(installerPath)") > indexOf("quitAndInstallState = \"preparing\""),
  "installer must be verified inside the guarded install entry",
);

console.log("auto-update source security smoke: PASS");
