# 桌面端开发态自动更新验证

## 目的

开发态默认不初始化自动更新，避免日常联调误触发下载、安装和重启流程。需要验证自动更新交互时，可以显式开启开发态自动更新，让 dev app 直接请求测试环境的服务端 manifest 接口。

测试环境已经提供：

```text
GET /api/v1/releases/electron/manifest
```

因此本地验证不再依赖 mock manifest server。

## 启动方式

```bash
KANBANOS_AUTO_UPDATE_DEV=1 \
KANBANOS_AUTO_UPDATE_DEV_VERSION=3.3.1 \
pnpm dev:desktop:test
```

- `pnpm dev:desktop:test` 会注入 `KANBANOS_ENV=test`，manifest provider 会请求测试环境 endpoint。
- `KANBANOS_AUTO_UPDATE_DEV=1` 只在开发态显式开启自动更新；未设置时保持开发态不检查更新。
- `KANBANOS_AUTO_UPDATE_DEV_VERSION` 用于模拟当前客户端版本，例如当前版本按 `3.3.1` 比较，测试环境 stable 返回 `3.3.2`、preview 返回 `3.3.3` 时即可验证通道切换。

## 行为边界

- 生产包不读取这些开发态开关，仍按打包配置和服务端 manifest provider 检查更新。
- 自定义更新源只接受未打包开发态配置；`--` 后的开关一律忽略。
- 开发态会设置 `electron-updater` 的 `forceDevUpdateConfig`，并读取 `packages/desktop/dev-app-update.yml` 作为本地缓存初始化占位；真实下载 URL 仍来自测试环境 manifest 响应。
- 开发态点击“重启以更新”只重启当前 dev app，用于验证 UI 状态闭环，不尝试让未打包应用接管真实安装器。

## 本地手动烟测（不是 CI 门禁）

仅本地/手动按变体单独运行 `pnpm --filter @kanbanos/desktop test:auto-update-source-security-smoke:default`／`:appimage`／`:nsis`（对应 `packages/desktop/scripts/auto-update-source-security-smoke.mjs`），以便每个变体单独计时；旧合并名 `test:auto-update-source-security-smoke` 已恢复为兼容 shim（依次调用 `:default`／`:appimage` 并在 win32 上条件追加 `:nsis`——旧名调用不再缺脚本失败、win32 调用方不丢 NSIS 覆盖，非 win32 不运行 `:nsis` 以免其退出 2 使整体失败）：外部 CI/手动调用方须改调拆分名 `:default`／`:appimage`／`:nsis` 并各自预留超时与网络预算（默认变体含真实 GitHub check，15s deadline 超时硬失败且不发出证据结果，需网络）。`--appimage` 子集中的打包场景跳过真实 GitHub check（仅凭 owner/repo 严格核对的 feed 捕获/`getFeedURL()` 显式 `provider==='github'` 派生 applied provider 与 evil 零请求取证）；默认变体打包场景真实 check 须在 15s deadline 内 resolved，或 rejected 且错误可归因于 `api.github.com`（离线/限流的 GitHub 请求失败）并配合严格 GitHub feed 证据——超时（`timeout:`）或任何其它拒绝（含错 feed 指向不可达主机）均判证据失败、不可通过。本变更不包含 CI 配置变更（仓库内 `.gitlab-ci.yml`／`.github/workflows` 无该脚本引用），因此不得据此声称 updater／manifest／深链／endpoint 相关 MR、schedule 或 release 流水线已将其设为门禁；CI 接入需另行添加配置并在该配置中声明超时预算。打包态发往 GitHub 的请求不在本夹具本地网络观测内（令牌若经真实打包二进制泄漏到 GitHub 需网络捕获 E2E 覆盖），且直连/打包路径钉死 Token/endpoint resolver 零调用是当前已删除后端 manifest Bearer 路径的产品行为，后端路径若恢复须另建夹具。该夹具在真实 Electron 进程中打包并执行 `autoUpdater.ts` 与 `desktopDeepLinkUrl.ts`：默认变体以 `electron-updater` 平台原生单例 `autoUpdater`（宿主平台解析，如 macOS CI 的 `MacUpdater`）和本机 HTTP 更新源验证开发态真实下载不携带 Authorization、`--appimage` 变体另以强制构造的隔离 `AppImageUpdater` 实例只跑子集场景（构造器身份与打包信任边界）；打包态直传／后端更新源被忽略；`--nsis` 变体以真实 `NsisUpdater` 执行验签安装入口（仅替身原生 helper 与 `powershell.exe` 进程执行边界，真实 `powershell-command.mjs` 的读取与判定逻辑照常执行），验证无效签名与不可重试不可用结果在退出准备前被阻断、可重试不可用才对同一文件回退一次 PowerShell。打包态通过进程内 `app.isPackaged` 切换（仅开发态设 `forceDevUpdateConfig`、打包态用 GitHub 版 `app-update.yml` 夹具），不是真实打包二进制或安装器验收：按真实打包二进制/内嵌配置键入的回归不在本夹具覆盖内，需真实打包 E2E；`--nsis` 变体仅允许在真实 win32 宿主（Windows runner）上运行，非 win32 宿主直接退出 2 失败关闭：bundle 时 `process.platform='win32'` 定义无法改变 electron-updater 运行时读取的真实平台，banner 构造前的运行时改写仅为纵深防御，不在 macOS 等宿主上假通过。`--appimage` 变体只跑 `dev-trusted-download` 与 `packaged-direct-backend` 子集（验证 `AppImageUpdater` 构造器身份与同一信任边界），不再与默认变体重复全量场景；默认变体的平台单例路径只在宿主平台被执行。
