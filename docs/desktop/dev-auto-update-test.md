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

> 已退役（2026-12-22，SPE-52290）：`auto-update-source-security-smoke` 夹具已删除。
> 其断言的 ManifestUpdateProvider 登录态 Bearer 合同已随 `applyGitHubUpdateProvider` 删除
> （打包态恒走 GitHub 且不发送 Authorization 头，见 `autoUpdater.ts`）；剩余不变量
> 「打包忽略 feed 覆盖」为结构性保证，NSIS 发布者校验由 `electronBuilderSecurity.test.ts` 部分覆盖。
> 后端恢复 manifest 路径须另建夹具，不得复用已删除夹具名。
