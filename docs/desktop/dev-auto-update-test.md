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

> 运行时夹具 `auto-update-source-security-smoke` 已退役（2026-12-24，SPE-52290）：其断言的登录态 Bearer 合同随 `applyGitHubUpdateProvider` 删除，夹具本体曾在修复循环中损坏/截断，故删除夹具与手动脚本入口；剩余不变量见 `autoUpdater.ts` 与工程测试。
> 该夹具原先在 Electron 进程中执行的断言（打包态忽略 feed 覆盖、恒走 GitHub provider、检查与下载不发送 Authorization、凭据失败不进日志、`autoDownload`/`autoInstallOnAppQuit` 为 false、`--appimage` 选中 `AppImageUpdater`、`--nsis` 验签分支等）目前无可执行夹具覆盖，属未经夹具验证的声明，仅由 `autoUpdater.ts` 源码与工程测试支撑，不得引用为已实测结论。Authorization 契约见 `docs/desktop/auto-update-service-manifest.md`「Authorization 与凭据契约」。
