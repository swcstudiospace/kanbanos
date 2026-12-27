# duet-connector

存在的意图：把 substrate-mcp、swarm 与 gsd-pstack 的少量函数收束为一个 MCP 服务，供 Claude Duet 在 VPS 上调用。Realm 与 Ultrathink 不在此服务内。

不变量：

- 仓库路径只有真实路径落在 `DUET_REPO_ROOTS` 某个根之下时才会被使用。文件参数（`changed_file`）必须是该仓库内的普通文件。
- 子进程使用固定参数向量，不经过 shell，超时 120 秒，输出上限 256 KiB，并且不继承 `SUBSTRATE_TOKEN` 与 `DUET_MCP_TOKEN`。
- 脚本退出码 0 与 1 是结果，1 表示 findings。其它退出码、超时、截断，以及退出码 1 却没有报告，都是错误结果。
- 结构化工具的脚本输出必须是一个 JSON 对象。
- 返回给调用方的文本先去除两个 token 的值。
- 缺少某模块的配置只使该模块的工具不可用，服务本身照常运行。

与其它模块的交点：无。本模块不导入仓库内其它包，也不被其它包导入。它与 substrate-mcp 只通过 MCP 协议交互。
