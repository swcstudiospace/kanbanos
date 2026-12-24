# 桌面端开发态自动更新验证

## 目的

开发态默认不初始化自动更新。需要验证自动更新交互时显式开启。旧 manifest provider 已移除，dev app 不再请求 `GET /api/v1/releases/electron/manifest`（也不再向该接口传递 platform/channel/device_mid）。未打包开发态若设置了 update feed URL（`KANBANOS_UPDATE_FEED_URL` 或 `--kanbanos-update-feed-url`，经 `updateFeedSource` 传入），electron-updater 的 generic provider 直接拉取该 feed 根目录的 `latest.yml`，安装包/blockmap 下载 URL 取自 `latest.yml` 的文件条目（相对 URL 以 feed URL 为 base）；未设置 feed URL 时开发态走与打包态相同的公开 GitHub Releases provider。

## 启动方式

先准备一个 generic feed：根目录放 `latest.yml` 与清单中引用的安装包/blockmap（例如用本地静态服务器托管版本化产物目录，或指向测试环境中保存 `latest.yml` 的目录），再把其根 URL 传给 dev app：

```bash
KANBANOS_UPDATE_FEED_URL="http://localhost:8081" \
KANBANOS_AUTO_UPDATE_DEV=1 \
KANBANOS_AUTO_UPDATE_DEV_VERSION=3.3.1 \
pnpm dev:desktop:test
```

- `pnpm dev:desktop:test` 注入 `KANBANOS_ENV=test`，只影响应用 endpoint 环境；更新检查走下面的 generic feed（设置了 `KANBANOS_UPDATE_FEED_URL` 时），不再请求测试环境 manifest 接口。
- `KANBANOS_AUTO_UPDATE_DEV=1` 只在开发态显式开启；未设置保持不检查。
- `KANBANOS_AUTO_UPDATE_DEV_VERSION` 模拟当前版本，例如 `3.3.1` 对 feed 中 `latest.yml` 声明的 `3.3.2` 验证「发现更新」。generic feed 本身不做 stable/preview 分流；preview 资格只作用于打包 GitHub provider 的 `allowPrerelease`。

## 行为边界

- 生产包不读取开发态开关；自定义更新源只接受未打包开发态配置，`--` 后开关一律忽略。
- 开发态设置 `forceDevUpdateConfig` 并读取 `packages/desktop/dev-app-update.yml` 占位初始化缓存；设置 `KANBANOS_UPDATE_FEED_URL` 后 generic provider 以该 URL 为 feed 根，真实下载 URL 来自该 feed 的 `latest.yml` 文件条目。
- 开发态“重启以更新”只重启 dev app，不接管真实安装器。

## 本地手动烟测（不是 CI 门禁）

> generic 路径行为冒烟（F-11/F-12：主命令含 `--platform-leg`（Linux/win32 上构成 AppImage/NSIS 证据，其他平台该腿以退出码 1 失败关闭、无平台证据；`:generic` 别名仅源码检查+默认 generic 腿、不含 `--platform-leg`、不构成平台证据），不是打包 GitHub HTTP 线缆门禁，平台证据须在 Linux/win32 runner 经主命令的 `--platform-leg` 腿或独立 `:platform-leg`/`:appimage`/`:nsis` 脚本取得；非打包 GitHub 线缆门禁、不是打包路径安全门禁；不得引用其通过作为打包 GitHub HTTP 线缆无凭据证据，在 electron-updater provider 构造处（`applyGitHubUpdateProvider` 之外）新增的 `requestHeaders`/`Authorization` 本冒烟不会检出）：`pnpm --filter @kanbanos/desktop test:auto-update-source-security-smoke` 以真实 Electron + 真实 updater 对本地 generic 开发态 feed 运行 present/switch/logout/illegal/throw 登录场景，断言该 generic 路径上线缆/下载/日志/URL 不含凭据且 resolver 从不被调用（主命令为源码检查 + 默认 generic 行为腿 + `--platform-leg`，在 Linux 上构成 AppImage 证据、在 win32 上构成 NSIS 证据，其他平台该腿以退出码 1 失败关闭（不再 SKIP+exit 0，主门禁在 macOS 等平台不构成 AppImage/NSIS 证据，须在 Linux/win32 runner 由该腿或独立腿提供；macOS 上仅可单独运行默认 generic 腿且不构成平台证据）；legacy `--appimage-if-linux`/`--nsis-if-windows` 链式腿在错平台 SKIP 通过（恢复旧契约），AppImage 证据还可来自 Linux 独立脚本 `:appimage`，NSIS 运行时证据还可来自 win32 独立脚本 `pnpm --filter @kanbanos/desktop test:auto-update-source-security-smoke:nsis`（`--nsis` 错平台失败）；行为夹具以 mocked `isPackaged` 在 `setFeedURL` 边界执行验证打包 feed 选择，`--nsis` 在 win32 另执行 packaged verify override 调用与 NSIS 运行时验签场景，但真实 GitHub HTTP 线缆与真实打包 app 内强制验签仍属打包 Windows 验收）。源码文本检查 `auto-update-source-security-smoke` 仅作补充，不得替代该门禁：
> 源码文本检查（补充）`auto-update-source-security-smoke`：`pnpm --filter @kanbanos/desktop test:auto-update-source-check` 单次运行，源码级断言打包态忽略 feed 覆盖、恒走 GitHub provider、`applyGitHubUpdateProvider` 函数体内无 resolver 调用/`requestHeaders`/`Authorization` 且全文件无 resolver 调用点、`autoDownload`/`autoInstallOnAppQuit` 为 false、`autoUpdater instanceof AppImageUpdater` 选择、win32+packaged 的 `pkg.NsisUpdater` 验签分支（在 provider 应用前安装）与 `--` 分隔符处理。注意该源码夹具本身是源码/配置级检查、不是安全门禁或在线打包线缆证据：它不覆盖登录态行为，打包 GitHub 路径的下载不带 token、日志不泄漏与 NSIS 运行时验签行为无可执行行为覆盖（generic 行为夹具只覆盖 generic 路径），打包 GitHub 路径的线缆结论未由行为夹具验证。Authorization 契约见 `docs/desktop/auto-update-service-manifest.md`「Authorization 与凭据契约」。
