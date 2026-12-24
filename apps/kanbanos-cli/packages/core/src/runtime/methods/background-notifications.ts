import {
  createMessageId,
  createSessionId,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  traceContextToLogContext,
} from "../deps.js";
import { createRuntimeUserEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import { isStaleBranchRuntimeCommand } from "./runtime-command-generation.js";
import type { MessageId, MessageWithParts, SessionId, TraceContext } from "../deps.js";
import type {
  BackgroundResultOriginMeta,
  SessionInputRecord,
  ToolStateCompleted,
} from "@kanbanos/contracts";
import { createRuntimeCommandId, type TaskNotificationRuntimeCommand } from "../command-queue.js";
import { runtimeInputMetadata } from "../../agent/runtime-input-presentation.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { SealBackgroundTaskNotificationsInput } from "../types.js";
import { shouldSuppressSealedSubagentBashNotification } from "../../runtime-task/notification-policy.js";
import { joinTaskNotificationBatch } from "../../runtime-task/notification.js";
import { formatLocalAgentTaskNotification } from "../../subagent/completion-notification.js";
import {
  hasStructuredSubagentFacts,
  readLegacySubagentRunMetadata,
  readSubagentRunMetadata,
  type SubagentRunMetadata,
} from "../../subagent/runner.js";
import { isSubagentDispatchToolName } from "../../tool/compat.js";
import { isBackgroundSubagentStallReminderCurrent } from "../../subagent/background-stall.js";

export function enqueueBackgroundTaskNotification(
  this: AgentRuntimeInternal,
  notification: {
    originMeta?: BackgroundResultOriginMeta;
    taskId?: string;
    text: string;
    toolName?: string;
    traceContext: TraceContext;
  },
): void {
  if (this.shuttingDown) {
    // 防御直接调用路径：session teardown 期间只允许任务状态收口，不能再启动模型轮次。
    this.logger?.info?.("Dropped background task notification during runtime shutdown", {
      ...traceContextToLogContext(notification.traceContext),
      event: "runtime.background_task_notification.shutdown_dropped",
      module: "core.runtime",
      taskId: notification.taskId,
      toolName: notification.toolName,
    });
    return;
  }
  const task = notification.taskId ? this.runtimeTaskRegistry.get(notification.taskId) : undefined;
  // 任务卡已取消的迟到通知不入账：账本里的 admitted 记录会在恢复后重新投递。
  if (task?.offPeakCancelled) return;
  const branchGeneration = task?.branchGeneration ?? this.branchGeneration;
  if (branchGeneration !== this.branchGeneration) {
    this.logger?.debug("Dropped stale-branch background task notification", {
      ...traceContextToLogContext(notification.traceContext),
      branchGeneration,
      currentBranchGeneration: this.branchGeneration,
      event: "runtime.background_task_notification.stale_branch_dropped",
      module: "core.runtime",
      taskId: notification.taskId,
    });
    return;
  }
  const commandId = createRuntimeCommandId();
  this.enqueueRuntimeCommand({
    branchGeneration,
    createdAt: new Date(),
    id: commandId,
    mode: "task-notification",
    priority: "next",
    source: "background_task",
    originMeta: notification.originMeta,
    taskId: notification.taskId,
    text: notification.text,
    toolName: notification.toolName,
    traceContext: notification.traceContext,
  });
  // wake 入账本（admitted）。runtime 命令队列是纯内存的，账本是唯一 durable 痕迹：
  // 进程在投递前退出时，记录保持 admitted，resume 后随下一轮送达。
  const admission = this.sessionStore?.saveSessionInput?.({
    id: String(commandId),
    sessionID: this.sessionId,
    kind: "backgroundNotification",
    delivery: "queue",
    payload: {
      text: notification.text,
      branchGeneration,
      ...(notification.toolName ? { toolName: notification.toolName } : {}),
      ...(notification.taskId ? { taskId: notification.taskId } : {}),
      ...(notification.originMeta ? { originMeta: notification.originMeta } : {}),
    },
  });
  if (admission) {
    rememberBackgroundNotificationAdmission(this, String(commandId), admission);
    void this.trackResidencyBlockingWork(admission).catch((error) => {
      this.logger?.warn("Failed to admit background notification to ledger", {
        ...traceContextToLogContext(notification.traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.admit_failed",
        module: "core.runtime",
        status: "failed",
      });
    });
  }
}

export function sealBackgroundTaskNotifications(
  this: AgentRuntimeInternal,
  input: SealBackgroundTaskNotificationsInput,
): void {
  if (this.config.taskType !== "subagent_child") return;
  this.backgroundTaskNotificationsSealed = true;
  this.backgroundTaskNotificationSealReason = input.reason;
  this.logger?.info?.("Subagent runtime background task notifications sealed", {
    ...traceContextToLogContext(input.traceContext ?? this.rootTraceContext),
    event: "runtime.background_task_notifications.sealed",
    module: "core.runtime",
    reason: input.reason,
  });
}

export async function persistBackgroundTaskNotificationCommand(
  this: AgentRuntimeInternal,
  command: TaskNotificationRuntimeCommand,
): Promise<MessageId> {
  const persisted = await persistBackgroundTaskNotificationBatch.call(this, [command], true);
  return persisted.messageId;
}

export interface PersistedBackgroundTaskNotificationBatch {
  /** 仅整批来源一致时存在；混合/缺失来源不能从代表任务推断。 */
  backgroundSource?: BackgroundResultOriginMeta["backgroundSource"];
  messageId: MessageId;
  originMeta?: BackgroundResultOriginMeta;
  text: string;
}

const MAX_BACKGROUND_RESULT_TITLES = 3;

/**
 * 后台 Agent 的无进展提醒与中间通知（parked 时发出）都不是这次运行的结果：不计入「消费了后台 Agent 结果」，
 * 也不决定这一轮的 message_source。三处埋点判断（合批轮、回合中途消费、来源）共用这一个函数。
 */
export function isBackgroundSubagentNotice(
  originMeta: BackgroundResultOriginMeta | undefined,
): boolean {
  return originMeta?.subagentStall !== undefined || originMeta?.subagentInterim === true;
}

function resolveBackgroundTaskNotificationSource(
  commands: readonly [TaskNotificationRuntimeCommand, ...TaskNotificationRuntimeCommand[]],
): BackgroundResultOriginMeta["backgroundSource"] | undefined {
  // 无进展提醒、中间通知不是后台结果：不让它把这一轮记成「由 subagent completion 唤起」
  // （message_source=background_subagent）。整批只有这类通知时不带来源（!3563 评审 SG-01）。
  const results = commands.filter((command) => !isBackgroundSubagentNotice(command.originMeta));
  const source = results[0]?.originMeta?.backgroundSource;
  if (!source || results.some((command) => command.originMeta?.backgroundSource !== source)) {
    // 展示 metadata 只保留代表任务，不能把首项来源当作整批因果来源；
    // 混合或缺失来源留空，避免 notification 到达顺序改变 message_source。
    return undefined;
  }
  return source;
}

export function resolveBackgroundTaskNotificationOriginMeta(
  commands: readonly [TaskNotificationRuntimeCommand, ...TaskNotificationRuntimeCommand[]],
): BackgroundResultOriginMeta | undefined {
  // 单条：originMeta 整体透传，workflowNotification 载荷免费搭车（manifest 渲染的唯一数据源）。
  if (commands.length === 1) return commands[0].originMeta;

  const originMetas: BackgroundResultOriginMeta[] = [];
  for (const command of commands) {
    const originMeta = command.originMeta;
    if (!originMeta?.workId.trim() || !originMeta.title.trim()) return undefined;
    originMetas.push(originMeta);
  }

  const representative = originMetas[0];
  if (!representative) return undefined;
  const visibleTitles = originMetas
    .slice(0, MAX_BACKGROUND_RESULT_TITLES)
    .map((originMeta) => originMeta.title.trim());
  const remainingCount = originMetas.length - visibleTitles.length;
  const title = [...visibleTitles, ...(remainingCount > 0 ? [`+${remainingCount}`] : [])].join(
    " · ",
  );

  // 多 notification 共用一个 turn 后若直接丢弃 originMeta，后台结果会退化为
  // 普通 assistant 渲染。这里复用首个任务的展示锚点并只合成 title，不引入 batch schema。
  //
  // workflowNotification 载荷**刻意不合成**：manifest 是「一轮 ↔ 一张」的对应，批量下这条关系不成立——谎报第一条的
  // 载荷比整轮退化成裸标题行更坏。只保留 {backgroundSource, title, workId} 三个基字段，
  // 整轮据此退回现状标题行。
  return {
    backgroundSource: representative.backgroundSource,
    title,
    workId: representative.workId,
  };
}

const TASK_NOTIFICATION_OPEN = "<task-notification>";

/**
 * 标准 `<task-notification>` 排在前面，无进展提醒、workflow 运行中通知等其它正文排在后面（各自保持
 * 原有顺序）。修复原因：App 与 V4 产品投影只在整段输入以 `<task-notification>` 开头时才逐条解析
 * 终态；合批的第一条若是提醒，同批其它 Agent 的终态就不会更新到它们的工具行。
 * 展示用的 originMeta（标题顺序、代表任务的 workId）按同一顺序取，标题不会以「no progress」开头、
 * 而正文却先是终态。
 */
function orderTaskNotificationsForParsing(
  commands: readonly [TaskNotificationRuntimeCommand, ...TaskNotificationRuntimeCommand[]],
): [TaskNotificationRuntimeCommand, ...TaskNotificationRuntimeCommand[]] {
  const isNotification = (command: TaskNotificationRuntimeCommand) =>
    command.text.trimStart().startsWith(TASK_NOTIFICATION_OPEN);
  return [
    ...commands.filter(isNotification),
    ...commands.filter((command) => !isNotification(command)),
  ] as [TaskNotificationRuntimeCommand, ...TaskNotificationRuntimeCommand[]];
}

export async function persistBackgroundTaskNotificationBatch(
  this: AgentRuntimeInternal,
  commands: readonly [TaskNotificationRuntimeCommand, ...TaskNotificationRuntimeCommand[]],
  midTurn = false,
): Promise<PersistedBackgroundTaskNotificationBatch> {
  const firstCommand = commands[0];
  const backgroundSource = resolveBackgroundTaskNotificationSource(commands);
  const ordered = orderTaskNotificationsForParsing(commands);
  const originMeta = resolveBackgroundTaskNotificationOriginMeta(ordered);
  const texts = ordered.map((command) => command.text);
  // 这一轮的输入文本仍以 "\n\n" 相连，App 据此逐条解析任务卡片。
  const text = joinTaskNotificationBatch(texts);
  // 修复原因：整批原来存成一个连接字符串，投影时再按 <task-notification> 开头猜每条的边界；
  // workflow 运行中通知不以它开头，会被并进前一条通知的包装。空闲整批的每条通知改为同一条消息的
  // 一个文本块，模型看到的和冷恢复读回的都按块包装，边界不靠猜。轮中通知每条单独入队，不成批。
  const blocks = !midTurn && texts.length > 1 ? texts : undefined;
  await this.ensureContextInitialized(firstCommand.traceContext);
  const messageID = createMessageId();
  const inputPresentation = midTurn ? "task_notification_steer" : "task_notification";
  this.messageHistory.addUser(
    blocks ? blocks.map((block) => ({ type: "text" as const, text: block })) : text,
    runtimeInputMetadata(inputPresentation),
  );
  await this.persistSyntheticUserNoticeForSession({
    messageID,
    metadata: {
      inputPresentation,
      ...(originMeta ? { originMeta } : {}),
      visibility: "model-only",
    },
    sessionId: this.sessionId,
    source: "background_task",
    text: blocks ?? text,
    traceContext: firstCommand.traceContext,
    visibility: "model-only",
  });
  // outer drain 过去逐条持久化并逐条启动模型轮，pending 数量会线性放大
  // request 数。整批只写一条 synthetic message，同时仍逐项结算 ledger 身份。
  for (const command of commands) {
    await this.sessionStore
      ?.markSessionInputPromoted?.({
        id: String(command.id),
        sessionID: this.sessionId,
        promotedMessageID: messageID,
      })
      .catch((error) => {
        this.logger?.warn("Failed to mark background notification promoted", {
          ...traceContextToLogContext(command.traceContext),
          commandId: command.id,
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "session_input.promote_mark_failed",
          module: "core.runtime",
          status: "failed",
        });
      });
  }
  return {
    ...(backgroundSource ? { backgroundSource } : {}),
    messageId: messageID,
    ...(originMeta ? { originMeta } : {}),
    text,
  };
}

/**
 * 入账（saveSessionInput）是异步的，出队丢弃时它可能还没写完：先等它，再结算，否则 settle 落空、
 * 随后写入的 admitted 永远留在账本里。按 runtime 记、入账完成后即删，不随会话增长。
 */
const backgroundNotificationAdmissions = new WeakMap<object, Map<string, Promise<unknown>>>();

function rememberBackgroundNotificationAdmission(
  runtime: AgentRuntimeInternal,
  commandId: string,
  admission: Promise<unknown>,
): void {
  let admissions = backgroundNotificationAdmissions.get(runtime);
  if (!admissions) {
    admissions = new Map();
    backgroundNotificationAdmissions.set(runtime, admissions);
  }
  const pending = admission.catch(() => undefined);
  admissions.set(commandId, pending);
  void pending.then(() => {
    if (admissions.get(commandId) === pending) admissions.delete(commandId);
  });
}

/**
 * 出队丢弃的通知要在账本里结算为 discarded（!3563 评审第四轮 CR-02）：内存命令已移除，留下的
 * admitted 记录会在下次 resume 时被认领并重新投递。
 * 结算算作常驻阻塞工作，完成前不会误判空闲。
 */
/**
 * 同一命令对象在本 runtime 内只结算一次：shouldSuppress 是谓词、可能被重复求值
 * （如 held 投递失败后下一轮重试），重复 settle 同一账本 id 会覆盖先前的结算。
 * 按对象记（WeakSet）不随会话增长；结算失败时摘除，允许下次求值重试。
 */
const settledDroppedBackgroundNotifications = new WeakMap<object, WeakSet<object>>();

export function settleDroppedBackgroundNotification(
  runtime: AgentRuntimeInternal,
  command: TaskNotificationRuntimeCommand,
  reason: string,
): void {
  const settle = runtime.sessionStore?.settleSessionInput;
  if (!settle) return;
  let settled = settledDroppedBackgroundNotifications.get(runtime);
  if (!settled) {
    settled = new WeakSet();
    settledDroppedBackgroundNotifications.set(runtime, settled);
  }
  if (settled.has(command)) return;
  settled.add(command);
  const commandId = String(command.id);
  const work = (async () => {
    // 出队可能就发生在入队的同一同步片里（空闲时入队即开轮），那时 enqueue 还没调用
    // saveSessionInput：让出一个微任务，等入队同步片走完、入账登记好再取。
    await Promise.resolve();
    await backgroundNotificationAdmissions.get(runtime)?.get(commandId);
    await settle.call(runtime.sessionStore, {
      id: commandId,
      sessionID: runtime.sessionId,
      status: "discarded",
      reason,
    });
  })();
  // 谓词调用方（shouldSuppress 的过滤点）不能被结算登记的同步抛错打断：
  // track 抛错时退回未追踪的 work 本身，结算仍会异步完成。
  let tracked: Promise<unknown>;
  try {
    tracked = Promise.resolve(runtime.trackResidencyBlockingWork?.(work) ?? work);
  } catch {
    tracked = work;
  }
  void tracked.catch((error: unknown) => {
    settled!.delete(command);
    try {
      runtime.logger?.warn("Failed to settle dropped background notification", {
        ...traceContextToLogContext(command.traceContext),
        commandId,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.settle_failed",
        module: "core.runtime",
        reason,
        status: "failed",
      });
    } catch {
      // 日志本身抛错不能变成未捕获拒绝。
    }
  });
}

/** 结算失败只记日志、绝不抛出：held 投递的毒记录丢弃路径靠它收口，不能反过来打断本轮输入准备。 */
function settleDroppedBackgroundNotificationLenient(
  runtime: AgentRuntimeInternal,
  command: TaskNotificationRuntimeCommand,
  reason: string,
): void {
  try {
    settleDroppedBackgroundNotification(runtime, command, reason);
  } catch (error) {
    try {
      runtime.logger?.warn("Failed to settle dropped background notification", {
        ...traceContextToLogContext(command.traceContext),
        commandId: String(command.id),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.settle_failed",
        module: "core.runtime",
        reason,
        status: "failed",
      });
    } catch {
      // 日志本身抛错不能变成未捕获拒绝。
    }
  }
}

export function shouldSuppressTaskNotificationRuntimeCommand(
  this: AgentRuntimeInternal,
  command: TaskNotificationRuntimeCommand,
): boolean {
  if (isStaleBranchRuntimeCommand(this, command)) {
    settleDroppedBackgroundNotification(this, command, "stale_branch");
    return true;
  }
  const registryTask = command.taskId ? this.runtimeTaskRegistry.get(command.taskId) : undefined;
  // 无进展提醒出队时已不成立（Agent 已结束、有新进展、在等审批或已恢复成新执行）：丢弃。
  // 终态通知会单独送达，模型不会先读到过时的「无进展」。
  const stall = command.originMeta?.subagentStall;
  if (stall !== undefined && !isBackgroundSubagentStallReminderCurrent(registryTask, stall)) {
    this.logger?.info?.("Dropped stale background subagent stall reminder", {
      ...traceContextToLogContext(command.traceContext),
      commandId: command.id,
      event: "runtime.background_task_notification.stall_reminder_stale",
      module: "core.runtime",
      taskId: command.taskId,
      taskStatus: registryTask?.status,
    });
    settleDroppedBackgroundNotification(this, command, "subagent_stall_reminder_stale");
    return true;
  }
  if (
    !shouldSuppressSealedSubagentBashNotification({
      isSubagentChildRuntime: this.config.taskType === "subagent_child",
      notificationSealed: this.backgroundTaskNotificationsSealed,
      registryTask,
      toolName: command.toolName,
    })
  ) {
    return false;
  }

  this.logger?.info?.("Suppressed sealed subagent background Bash notification", {
    ...traceContextToLogContext(command.traceContext),
    commandId: command.id,
    event: "runtime.background_task_notification.suppressed",
    module: "core.runtime",
    reason: this.backgroundTaskNotificationSealReason,
    taskId: command.taskId,
    toolName: command.toolName,
  });
  settleDroppedBackgroundNotification(this, command, "subagent_notifications_sealed");
  return true;
}

/** 上一代进程入账但未投递的通知：从账本记录还原成命令，branchGeneration 缺省视为当前分支。
 * 账本记录可能来自旧版本或已损坏：text 不是字符串或 originMeta 不是普通对象时返回
 * undefined，调用方须结算该记录而不是投递一条正文缺失的命令。 */
export function heldBackgroundNotificationCommand(
  record: SessionInputRecord,
  currentBranchGeneration: number,
  traceContext: TraceContext,
): TaskNotificationRuntimeCommand | undefined {
  const { branchGeneration, originMeta, taskId, text, toolName } = record.payload;
  if (typeof text !== "string") return undefined;
  if (
    originMeta !== undefined &&
    (originMeta === null || typeof originMeta !== "object" || Array.isArray(originMeta))
  )
    return undefined;
  return {
    branchGeneration:
      typeof branchGeneration === "number" ? branchGeneration : currentBranchGeneration,
    createdAt: new Date(record.time.created),
    id: record.id as TaskNotificationRuntimeCommand["id"],
    mode: "task-notification",
    priority: "next",
    source: "background_task",
    ...(originMeta ? { originMeta: originMeta as BackgroundResultOriginMeta } : {}),
    ...(typeof taskId === "string" ? { taskId } : {}),
    text,
    ...(typeof toolName === "string" ? { toolName } : {}),
    traceContext,
  };
}

/** 同一条 held 通知连续持久化失败的上限：到限后按丢弃结算，避免毒记录永久堵住队首。 */
const MAX_HELD_BACKGROUND_DELIVERY_ATTEMPTS = 3;
const heldBackgroundDeliveryAttempts = new WeakMap<object, Map<string, number>>();

function heldBackgroundAttemptsFor(runtime: AgentRuntimeInternal): Map<string, number> {
  let attempts = heldBackgroundDeliveryAttempts.get(runtime);
  if (!attempts) {
    attempts = new Map();
    heldBackgroundDeliveryAttempts.set(runtime, attempts);
  }
  return attempts;
}

/**
 * 在用户的下一轮里投递 resume 时认领的通知（不为它单独开轮）。逐条落盘并结算账本；
 * 中途失败时未投递的仍留在队首，账本保持 admitted；同一条连续失败到上限后结算为
 * discarded 并移除，让后面的通知在本轮继续投递。
 */
export async function deliverHeldBackgroundNotifications(
  this: AgentRuntimeInternal,
): Promise<RuntimeMessageEntry[]> {
  const held = this.heldBackgroundNotifications;
  const entries: RuntimeMessageEntry[] = [];
  while (held?.length) {
    const command = held[0]!;
    if (typeof command.text !== "string") {
      settleDroppedBackgroundNotificationLenient(this, command, "malformed_background_notification");
      held.shift();
      continue;
    }
    // 抑制判定与持久化分开：判定同步抛错（多半是结算登记）不能算成投递失败
    // 重试——重试会重复调用 shouldSuppress、重复结算同一命令。判定抛错按毒记录
    // 直接丢弃（结算由 lenient 包装兜底，重复结算另有去重），不堵本轮输入准备。
    let suppressed: boolean;
    try {
      suppressed = shouldSuppressTaskNotificationRuntimeCommand.call(this, command);
    } catch (error) {
      settleDroppedBackgroundNotificationLenient(this, command, "held_background_delivery_failed");
      this.logger?.warn("Failed to evaluate held background notification suppression", {
        ...traceContextToLogContext(command.traceContext),
        commandId: command.id,
        discarded: true,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.held_background_delivery_failed",
        module: "core.runtime",
        status: "failed",
      });
      heldBackgroundAttemptsFor(this).delete(String(command.id));
      held.shift();
      continue;
    }
    try {
      if (!suppressed) {
        await persistBackgroundTaskNotificationCommand.call(this, command);
        entries.push(
          createRuntimeUserEntry(command.text, runtimeInputMetadata("task_notification_steer")),
        );
      }
    } catch (error) {
      // 单条持久化失败不能中断本轮用户输入准备：已收集的条目照常返回，
      // 失败项留在队首等待下一轮重试，账本保持 admitted。同一条连续失败到
      // 上限必是确定性毒记录：结算为 discarded 并移除，否则它会永久堵住
      // 后面所有 held 通知、账本记录也永远停在 admitted。
      const attempts = heldBackgroundAttemptsFor(this);
      const attempt = (attempts.get(String(command.id)) ?? 0) + 1;
      const exhausted = attempt >= MAX_HELD_BACKGROUND_DELIVERY_ATTEMPTS;
      if (exhausted) {
        attempts.delete(String(command.id));
        settleDroppedBackgroundNotificationLenient(this, command, "held_background_delivery_failed");
      } else {
        attempts.set(String(command.id), attempt);
      }
      this.logger?.warn("Failed to deliver held background notification", {
        ...traceContextToLogContext(command.traceContext),
        attempt,
        commandId: command.id,
        discarded: exhausted,
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session_input.held_background_delivery_failed",
        module: "core.runtime",
        status: "failed",
      });
      if (exhausted) {
        held.shift();
        continue;
      }
      break;
    }
    heldBackgroundAttemptsFor(this).delete(String(command.id));
    held.shift();
  }
  return entries;
}

const PREVIOUS_RUNTIME_EXIT_REASON = "the KanbanOS runtime process exited before it finished";
const BACKGROUND_LAUNCH_ACK_PREFIX = "Async agent launched successfully.";
// 只认 `<task-notification>` 块里的 task-id：无进展提醒（`<background-agent-stall>`）也带同一个
// task-id，但它不是终态通知，不能让崩溃前收到过提醒的 Agent 被当成「已通知」。取整个块（到结束标签或
// 下一个块之前），同时读 task-id 与 status。
const TASK_NOTIFICATION_BLOCK_PATTERN = /<task-notification>(?:(?!<\/?task-notification>)[\s\S])*/g;
const TASK_ID_PATTERN = /<task-id>([^<]+)<\/task-id>/;
const TASK_STATUS_PATTERN = /<status>([^<]+)<\/status>/;

interface PreviousRuntimeBackgroundLaunch {
  agentId: string;
  childSessionId: string;
  /** 旧 part 的回执可能没有 output_file 行（父代理没有 Read / Bash）。 */
  outputFile?: string;
  /** 读输出目录里的 metadata.json：新 part 只按记下的 outputFile 读，旧 part 按原来的逻辑找。 */
  readRun: () => Promise<SubagentRunMetadata | undefined>;
}

/**
 * 后台启动的 Agent part 的身份、child 与输出文件；不是后台启动时返回 undefined。
 *
 * 修复原因（2026-11-10）：原来按启动回执前缀判断后台启动，再用正则从回执文本里取 agentId 与
 * output_file；父代理没有 Read / Bash 时回执不带 output_file 行，只能按当前配置猜目录。新 part 只读
 * Agent 工具结算写进 part.metadata 的结构化事实，不解析回执文本。
 *
 * 修复原因（2026-11-11）：只认结构化字段时，升级前写下的旧 part 都被跳过。v3.18.0 崩溃遗留、升级后才
 * 打开的会话里，子会话目录按旧逻辑把这个 Agent 显示为结束，模型却收不到「被中断」提醒，会一直等它回报。
 * 没有结构化字段的旧 part 按原来的逻辑读回执，与引入这些字段之前一模一样；新旧判据与子会话目录查询共用
 * hasStructuredSubagentFacts。
 */
function previousRuntimeBackgroundLaunch(
  partMetadata: Record<string, unknown> | undefined,
  state: ToolStateCompleted,
  legacyOutputRoot: { outputRootDir?: string; parentSessionId: string },
): PreviousRuntimeBackgroundLaunch | undefined {
  if (hasStructuredSubagentFacts(partMetadata)) {
    if (partMetadata.background !== true) return undefined;
    const { agentId, childSessionId, outputFile } = partMetadata;
    return {
      agentId,
      childSessionId,
      outputFile,
      readRun: () => readSubagentRunMetadata({ agentId, outputFile }),
    };
  }
  const output = state.output;
  if (typeof output !== "string" || !output.startsWith(BACKGROUND_LAUNCH_ACK_PREFIX)) {
    return undefined;
  }
  const agentId = output.match(/(?:^|\n)agentId:\s*([^\s(]+)/)?.[1];
  if (!agentId) return undefined;
  // 取到行尾：Windows 的用户目录可能带空格。
  const outputFile = output.match(/(?:^|\n)output_file:[ \t]*([^\r\n]+)/)?.[1]?.trim();
  const metadata = { ...partMetadata, ...state.metadata };
  const childSessionId =
    typeof metadata.childSessionId === "string"
      ? metadata.childSessionId
      : createSessionId(`subagent_${agentId}`);
  return {
    agentId,
    childSessionId,
    outputFile,
    readRun: () => readLegacySubagentRunMetadata({ agentId, outputFile, ...legacyOutputRoot }),
  };
}

/**
 * 上一代 runtime 进程退出时仍在后台运行、且没有交回结果的 Agent，汇总成给模型的提醒正文。
 *
 * 背景：同一个 workspace 的父会话与全部后台 Agent 跑在同一个进程里，进程崩溃（如系统内存耗尽）
 * 后 child 随之结束，却没有 task-notification；模型只看到「已在后台启动」，会一直等或自己排查。
 * 这里在父会话恢复时对账：后台启动早于本进程启动、本进程 registry 没有该任务、transcript
 * 里没有它的通知、输出目录的 metadata.json 仍是 running 或 parked、child 在本进程启动后没有落盘、child 也
 * 没有终态——才判为被中断。中间通知（status 为 parked）不算已通知；这次运行 parked 过时不看 child 终态。
 *
 * 修复原因（!3562 评审 CR-01）：正常关闭时 runtime 会统一停止后台 Agent，失败的 Agent 也已有终态，
 * 只是通知在关闭或崩溃前没送达。最初只看「通知是否送达」，会把这些也报成「进程意外退出」，覆盖
 * 真实的停止者和错误原因。区分两者的持久化事实是 metadata.json：SubagentStopped 只在进程内存的
 * event store 里，新进程读不到。
 *
 * 通知按「最近一次运行」去重（!3562 评审第二轮 CR-02）：SendMessage 恢复沿用同一个 agentId，
 * 之前那次运行的完成通知还在 transcript 里；只有晚于 metadata.json 里 resumedAt 的通知才算这次
 * 运行已经通知过，否则恢复后的运行崩溃会被旧通知挡掉。
 * 正文沿用标准 local_agent 通知（status=failed），由下一轮请求前作为 task_status 提醒落盘送达；
 * 恢复本身不开新轮，打开旧会话不消耗 token，也不在内存仍紧张时立刻重新派发。
 */
export async function collectPreviousRuntimeAgentInterruptions(
  this: AgentRuntimeInternal,
  messages: readonly MessageWithParts[],
  runtimeStartedAt: number = performance.timeOrigin,
): Promise<string | undefined> {
  if (!this.sessionStore) return undefined;
  // taskId → 最近一条通知（含本对账自己落盘的提醒）的写入时间；parked 是最近一条中间通知的写入时间，
  // 中间通知不算 notified。
  const lastNotifiedAt = new Map<string, { notified?: number; parked?: number }>();
  // held 里可能有绕过 claim 时 typeof 检查的畸形条目、part.text 也可能不是字符串：
  // 对账只跳过这类条目（投递时由 deliverHeld 结算丢弃），不能让 matchAll 抛错打断恢复。
  const recordNotifications = (text: unknown, time: number) => {
    if (typeof text !== "string" || !Number.isFinite(time)) return;
    for (const [block] of text.matchAll(TASK_NOTIFICATION_BLOCK_PATTERN)) {
      const taskId = block.match(TASK_ID_PATTERN)?.[1]?.trim();
      if (!taskId) continue;
      const entry = lastNotifiedAt.get(taskId) ?? {};
      const key =
        block.match(TASK_STATUS_PATTERN)?.[1]?.trim() === "parked" ? "parked" : "notified";
      entry[key] = Math.max(entry[key] ?? 0, time);
      lastNotifiedAt.set(taskId, entry);
    }
  };
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "text") recordNotifications(part.text, message.info.time.created);
    }
  }
  // 账本里待投递的通知也算已通知，避免同一 Agent 再报一次「被中断」。
  for (const command of this.heldBackgroundNotifications ?? []) {
    recordNotifications(command.text, command.createdAt?.getTime?.() ?? Number.NaN);
  }

  const notifications: string[] = [];
  for (const message of messages) {
    if (message.info.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "tool" || !isSubagentDispatchToolName(part.tool)) continue;
      if (part.state.status !== "completed") continue;
      const launch = previousRuntimeBackgroundLaunch(part.metadata, part.state, {
        outputRootDir: this.config.subagents?.outputRootDir,
        parentSessionId: this.sessionId,
      });
      if (!launch || part.state.time.start >= runtimeStartedAt) continue;
      const { agentId, childSessionId, outputFile } = launch;
      if (this.runtimeTaskRegistry.get(agentId)) continue;
      // 已写下终态（完成、失败、被停止，含正常关闭时的统一停止）：不是被崩溃中断的。
      // 读不到 metadata.json（旧版本、目录被清理）时退回下面按 child 会话判断。
      const run = await launch.readRun();
      // 属于这次运行：晚于最近一次恢复（没有恢复记录时任何通知都算）。
      const inThisRun = (time: number | undefined) =>
        time !== undefined && (run?.resumedAt === undefined || time >= run.resumedAt);
      const notified = lastNotifiedAt.get(agentId);
      // 已通知过。中间通知（status 为 parked，07-subagent.md「子代理自己的后台工作」）不算：这次运行没有结束。
      if (inThisRun(notified?.notified)) continue;
      if (run !== undefined && run.status !== "running" && run.status !== "parked") continue;
      // 这次运行 parked 过：metadata.json 是 parked，或 transcript 里有这次运行的中间通知。开始新的一轮后
      // metadata.json 已写回 running，main 正忙时中间通知还在内存队列里：这时进程退出会漏报（07-subagent.md 已知限制）。
      const parked = run?.status === "parked" || inThisRun(notified?.parked);
      const child = await this.sessionStore.getSession(childSessionId as SessionId);
      // child 在本进程启动后仍有落盘：另一个进程正在运行它，不是遗留。
      if (!child || child.time.updated >= runtimeStartedAt) continue;
      // parked 前那一轮的回复看起来像终态（开始新的一轮、child 还没落盘新内容时也是），parked 过就不看 child。
      if (
        !parked &&
        childHasTerminalOutcome(await this.sessionStore.messages({ sessionID: child.id }))
      ) {
        continue;
      }
      const input = part.state.input as Record<string, unknown>;
      notifications.push(
        formatLocalAgentTaskNotification({
          agentId,
          description:
            typeof input.description === "string" && input.description.trim()
              ? input.description
              : "Subagent",
          error: PREVIOUS_RUNTIME_EXIT_REASON,
          outputFile: outputFile ?? "",
          parentToolCallId: part.callID,
          status: "failed",
        }),
      );
    }
  }
  if (notifications.length === 0) return undefined;
  return [
    "The previous KanbanOS runtime process for this workspace exited unexpectedly (for example, because the system ran out of memory).",
    `${notifications.length === 1 ? "This background agent was" : "These background agents were"} still running and stopped with it. ${notifications.length === 1 ? "It" : "They"} will not report back.`,
    "Before relaunching, check what each agent already changed, then decide whether the work still needs to run. Tell the user if they are waiting on it.",
    "",
    ...notifications,
  ].join("\n");
}

/**
 * 与 sessions 查询（subagent-session-query.ts 的 lastChildOutcome）同一判据：最后一条 assistant
 * 带错误（失败、取消），或不含工具调用且已完成，就是终态。stream recovery 作废的半截回复不算，
 * 子会话会从锚点重发。进程崩溃时最后一条停在工具调用或流式输出中，没有错误也没有完成标记。
 */
function childHasTerminalOutcome(messages: readonly MessageWithParts[]): boolean {
  const last = messages.findLast((message) => message.info.role === "assistant");
  if (!last || last.info.role !== "assistant") return false;
  if (last.info.error) return last.info.error.name !== STREAM_RECOVERY_DISCARDED_ERROR_NAME;
  if (last.parts.some((part) => part.type === "tool")) return false;
  return Boolean(last.info.time.completed || last.info.finish);
}
