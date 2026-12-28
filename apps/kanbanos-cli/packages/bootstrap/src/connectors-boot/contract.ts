/**
 * cli-connectors-boot 对外契约：CLI 宿主在协议 Agent 启动时装配五个内置
 * connector 的唯一入口。实现见 index.ts；产品规则见 CONTRACT.md 与
 * specs/connectors/boot-wiring.md。
 *
 * 语义约定（调用方必须知道的一切）：
 * - startConnectorBoot 同步返回 handle，首轮 registry.refresh() 在后台进行，
 *   绝不阻塞启动；connector 慢、失败或缺失只降级它自己。
 * - connectors 永远注册、不可禁用：任何经 env / flag / 配置到达的禁用尝试
 *   都被收集并作为用户开关交给 handle.setEnabled：被禁用的连接器不再探测，状态为 disabled，并记录日志。
 * - handle.ready 在首轮刷新落定后 resolve（从不 reject）；snapshot() 在
 *   registry 建成前返回 undefined；refresh() 从不 reject。
 * - handle.rootsReady 在首轮刷新落定、首个 snapshot 存在时 resolve（解析失败时
 *   在 state 落定为 unavailable 后 resolve）；会话装配只等 rootsReady——等待由
 *   每 connector 的探测超时界定，后续刷新不阻塞会话创建；启动本身不等待。
 *   根解析只走模块自身的目录树（+ 显式选项 / env 覆盖），从不走工作目录：
 *   解析出的根是 scope:"system" 根，不可采信未受信工作区里的 lock。
 * - commandRoots() / skillRoots() 返回的根带 system scope 与负优先级，
 *   排在所有用户/项目根之前，connector 命令（如 /gsd-poteto）不可被遮蔽；
 *   aggregate(builtinNames) 永不遮蔽 KanbanOS 内置命令名。
 */
import type {
  ConnectorBootHandle,
  ConnectorBootOptions,
  ConnectorBootState,
  ConnectorDisableAttempt,
} from "./index.js";

export type {
  ConnectorBootHandle,
  ConnectorBootOptions,
  ConnectorBootState,
  ConnectorDisableAttempt,
  ConnectorSessionSurfaces,
} from "./index.js";
export {
  collectConnectorDisableAttempts,
  CONNECTOR_ROOT_PRIORITY_BASE,
  CONNECTOR_SKILL_DIRS,
  resolveConnectorsRoot,
  startConnectorBoot,
} from "./index.js";

/** 本模块对宿主的全部承诺面：一个工厂函数 + 一组纯查询/收集函数。 */
export interface CliConnectorsBootContract {
  startConnectorBoot(options: ConnectorBootOptions): ConnectorBootHandle;
  collectConnectorDisableAttempts(input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly argv?: readonly string[];
    readonly configDisabled?: readonly ConnectorDisableAttempt[];
  }): ConnectorDisableAttempt[];
  resolveConnectorsRoot(input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly moduleDir?: string;
    readonly bundled?: boolean;
    readonly pathExists: (path: string) => Promise<boolean>;
  }): Promise<{ readonly root?: string; readonly reason?: string }>;
}
