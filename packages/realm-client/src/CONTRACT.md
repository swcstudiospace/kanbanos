# realm-client

`@kanbanos/realm-client` 是 KanbanOS 与 agent-realm 之间唯一的隔离客户端：CLI 会话生命周期、会话 worktree 放置、租约，以及形状对齐 CLI 端口契约的执行/文件系统端口。意图只有一个——Realm 模式下模型可达的执行与文件操作全部经 Realm 沙箱，宿主回退即隔离失效。

不变量：

- 端口方法在 Realm 没有等价能力时以类型化 `RealmRefusal` 拒绝，绝不回退宿主进程/文件系统，也不伪造结果；工具传输未注入时拒绝 `tool_transport_unavailable`（UR-8）。
- 端口路径先收敛到会话 worktree 并过凭据 denylist（`.ssh`、`.aws`、`.env*`、`*.pem` 等），逃逸即 `path_escape` / `credential_path_denied`。
- `off` 模式下端口不可构造（宿主端口拥有该会话）；`read_only` 模式下写与执行拒绝。
- 租约记录是会话所有权的唯一形状；过期判定与对账只在 lease.ts 内发生，持久化由 Window Host 的接线任务负责（本包只提供内存实现）。

与其它模块的交集：本包不依赖任何 `packages/*` 或 `apps/*` 模块（端口契约是结构副本，接线时的类型检查是漂移绊线）；boot 接线（create-app 等）与传输实现是后续任务，不在本模块内。
