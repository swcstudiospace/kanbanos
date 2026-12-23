# 桌面端开发态自动更新验证

## 目的

开发态默认不初始化自动更新。需要验证自动更新交互时显式开启，dev app 直接请求测试环境 manifest 接口（本地验证不再依赖 mock manifest server）：

```text
GET /api/v1/releases/electron/manifest
```

## 启动方式

```bash
KANBANOS_AUTO_UPDATE_DEV=1 \
KANBANOS_AUTO_UPDATE_DEV_VERSION=3.3.1 \
pnpm dev:desktop:test
```

- `pnpm dev:desktop:test` 注入 `KANBANOS_ENV=test`，请求测试环境 endpoint。
- `KANBANOS_AUTO_UPDATE_DEV=1` 只在开发态显式开启；未设置保持不检查。
- `KANBANOS_AUTO_UPDATE_DEV_VERSION` 模拟当前版本，例如 `3.3.1` 对 stable `3.3.2` / preview `3.3.3` 验证通道切换。

## 行为边界

- 生产包不读取开发态开关；自定义更新源只接受未打包开发态配置，`--` 后开关一律忽略。
- 开发态设置 `forceDevUpdateConfig` 并读取 `packages/desktop/dev-app-update.yml` 占位；真实下载 URL 来自测试环境 manifest。
- 开发态“重启以更新”只重启 dev app，不接管真实安装器。

## 本地手动烟测（不是 CI 门禁）

仓库内无 CI 配置引用该脚本，不得据此声称任何流水线门禁；CI 接入需另行添加配置并声明超时预算。按变体单独运行以便各自计时：

```bash
pnpm --filter @kanbanos/desktop test:auto-update-source-security-smoke:default
pnpm --filter @kanbanos/desktop test:auto-update-source-security-smoke:appimage
pnpm --filter @kanbanos/desktop test:auto-update-source-security-smoke:nsis   # 仅真实 win32 宿主，非 win32 退出 2
```

旧合并名 `test:auto-update-source-security-smoke` 是兼容 shim（`scripts/auto-update-source-security-smoke-all.mjs`，win32 经 `where` 解析 basename 确为 `pnpm.cmd`/`pnpm.exe` 的绝对路径并以引号路径经 cmd.exe 启动，兼容 `.cmd` shim 与独立 `pnpm.exe`；`where` 找不到时退出 1 并拒绝裸 `pnpm` 回退）：无条件依次跑 `:default`、`:appimage`、`:nsis`，退出码原样传播。

兼容性：与旧合并链一致，`:nsis` 在所有宿主上无条件运行——非 win32 上它退出 2 使整体显式失败（而非静默跳过），因为 `:nsis` 是 NsisUpdater 验签→PowerShell→prepare→install 链的唯一覆盖；在非 win32 流水线应改用拆分名 `:default`/`:appimage`，不得依赖合并名假绿。

- 默认离线确定性：打包场景默认不做真实 GitHub 请求（`skipRealCheck`），证据为 feed 捕获/`getFeedURL()` 派生 applied provider（owner/repo 严格核对）+ evil 零请求；stub 期零请求只是附带证据。
- 真实 GitHub check 仅显式 opt-in：`KANBANOS_SOURCE_SMOKE_REAL_GITHUB=1` 时打包场景在 15s deadline 内调用 stub 安装前捕获的上游 `checkForUpdates` 原型方法（身份核对，不声称绕过捕获引用的绝对真实性），`timeout:` 一律失败关闭，`rejected:` 仅当错误可归因 `api.github.com` 时接受。离线/沙箱环境不要开启 opt-in，以免网络依赖使烟测 flaky。
- 打包态发往 GitHub 的请求不在本夹具本地网络观测内（令牌经真实打包二进制泄漏到 GitHub 需网络捕获 E2E）；直连/打包路径 Token/endpoint resolver 零调用是当前已删除后端 manifest Bearer 路径的产品行为，后端路径恢复须另建夹具。
- 夹具在真实 Electron 进程执行 `autoUpdater.ts`/`desktopDeepLinkUrl.ts`：默认变体用平台原生单例 `autoUpdater` + 本机 HTTP 源验证开发态真实下载不带 Authorization；`--appimage` 只跑 `dev-trusted-download` 与 `packaged-direct-backend` 子集（强制 `AppImageUpdater`，验证构造器身份与同一信任边界）；`--nsis` 用真实 `NsisUpdater` 执行验签安装入口（仅替身原生 helper 与 `powershell.exe` 执行边界，真实 `powershell-command.mjs` 读取/判定照常），验证无效签名与不可重试不可用在退出准备前阻断、可重试不可用才对同一文件回退一次 PowerShell。
- 打包态用进程内 `app.isPackaged` 切换，不是真实打包二进制/安装器验收；按真实打包二进制/内嵌配置的回归需真实打包 E2E。`--nsis` 的 bundle 期 `process.platform='win32'` define 无法改变运行时真实平台，banner 改写仅纵深防御，非 win32 不假通过。
- 清理边界：父进程 SIGTERM/SIGINT 处理器同步删密钥目录并杀子进程；SIGKILL/CI 硬终止无法运行处理器，`60600` 密钥文件可能残留在私有 artifact 目录内（`0700`），靠 artifact 目录整体清理回收，不声称硬终止下必删。
