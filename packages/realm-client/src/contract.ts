/**
 * realm-client 对外契约：调用方要想正确使用这个包，必须知道的一切都在这里；
 * 其余实现细节对外不可见。
 *
 * - `RealmCliClient` 是唯一的 Realm CLI 入口：`status`/`up` 走 CLI 子进程，
 *   工具调用（exec/read/write/list）只能通过注入的 `RealmToolCaller` 分发；
 *   没有注入传输时调用以 `tool_transport_unavailable` 拒绝，绝不伪造结果（UR-8）。
 * - 端口（`RealmExecutionPort` / `RealmFileSystemPort`）是 CLI 侧端口契约的
 *   结构副本；Realm 没有等价能力的方法以类型化的 `RealmRefusal` 拒绝，
 *   绝不回退到宿主进程或宿主文件系统（specs/realm/realm-isolation.md 规则 1、2、5）。
 * - 所有拒绝都是 `RealmRefusal`（代码见 `RealmRefusalCode`）；文件系统层面的
 *   缺失/过大是 `FileSystemPortError`。路径先按会话 worktree 收敛并过凭据
 *   denylist，再交给 Realm 工具。
 * - 租约（`LeaseStore` / `RealmLeaseRecord`）是会话所有权的唯一记录形状；
 *   过期与对账规则见 lease.ts 与 CONTRACT.md 的不变量。
 */
export type { Exec, ExecResult } from "./exec.js";
export type { RealmRefusalCode, RealmRefusalDetails } from "./errors.js";
export type { RealmMode, RealmModeResolution } from "./mode.js";
export type { RealmDaemonState, RealmSessionState } from "./state.js";
export type {
  RealmCliClientOptions,
  RealmDaemonStatus,
  RealmToolCall,
  RealmToolCaller,
  RealmToolName,
  RealmToolOutcome,
} from "./client.js";
export type {
  BackgroundExecutionStartResult,
  ExecutionCommand,
  ExecutionEvent,
  ExecutionRequest,
  ExecutionResult,
  ExecutionRunOptions,
  FileSystemErrorCode,
  FileSystemListDirectoryResult,
  FileSystemReadBytesResult,
  FileSystemReadTextRangeResult,
  FileSystemReadTextResult,
  FileSystemRevision,
  FileSystemStatResult,
  FileSystemWriteTextResult,
  RealmExecutionPort,
  RealmFileSystemPort,
  RealmPortsOptions,
} from "./ports.js";
export type {
  Clock,
  LeaseStore,
  RealmLeaseRecord,
  ReconcileAction,
  ReconcilePlanInput,
  ReconcileResult,
} from "./lease.js";
export type { SessionPlacement, SessionWorktreeIdentity, WorkspaceGitProbe } from "./worktree.js";
