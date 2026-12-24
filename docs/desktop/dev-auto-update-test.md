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

> 运行时夹具 `auto-update-source-security-smoke`（`pnpm --filter @kanbanos/desktop manual:auto-update-source-security-smoke`，含 `--appimage`/`--nsis` 运行，回滚夹具仅覆盖 generic 本地源真实线缆、不证明打包 GitHub provider 请求头）：该夹具以假 electron-updater/原生 helper 边界与假 PowerShell 进程边界驱动真实 `initAutoUpdater` 分支（真实 PowerShell reader 的脚本构造、同文件参数与输出解析经假 `execFile` 覆盖），不发真实 HTTP、不验真实 Authenticode，不能替代真实更新源与签名包验收，亦不得单独充当真实线缆放行门禁；凭据序列在同一进程内依次跑 present→switch→logout→illegal→throw→present 恢复，每阶段断言请求切片/`computeRequestHeaders()` 无 Authorization 且 host 侧断言 `tokenCalls===0`，generic 本地源的真实逐请求线缆断言见本地 HTTP 的 `auto-update-rollback-pending-smoke`，打包 GitHub provider 请求头无真实线缆门禁、须以完整签名包验收为准；
> 在 Electron 进程中执行 `resolveUpdateFeedSourceFromStartupConfig`/`initAutoUpdater`，断言打包态忽略 argv/env/direct/`--` 后及 endpoint/deep-link 风格覆盖、恒走由打包配置派生的 GitHub provider、检查与下载请求均不发送 Authorization 且凭据读取失败不进日志、`autoDownload`/`autoInstallOnAppQuit` 为 false，并且 `--appimage` 实际选中 `AppImageUpdater`；`--nsis` 以受控的原生 helper/PowerShell 边界结果驱动真实验签分支，覆盖无效/不可用不安装、吊销离线回退 PowerShell、重试后恢复安装及验签先于 prepare 的顺序。Authorization 契约见 `docs/desktop/auto-update-service-manifest.md`「Authorization 与凭据契约」。仅为源码 Electron 夹具验收，不冒充完整签名包验收。
