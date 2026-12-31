// 工具包（Core / Ultrathink / Substrate / Swarm / Realm / Cosmo）启动、开关与 Control Centre 的线格式。
// 规格：specs/five-tools-boot-runtime.md、specs/provider-onboarding.md、specs/agentic-kanban-board.md。
// 与 trace.ts 同级的独立文件：App（services/ui）与 CLI（bootstrap）共用这里的严格 schema，index.ts 统一导出。
// 凭据字段只出现在请求里，任何 result / 事件 / 日志都不得回显。
import { z } from "zod";
import { providerLoginAuthKindSchema } from "../providerLoginRules.js";

export * from "./muse-bridge.js";

const nonEmptyString = z.string().trim().min(1);

// ── 六个工具与状态机 ──
export const KANBANOS_TOOLKIT_TOOL_IDS = [
  "core",
  "ultrathink",
  "substrate",
  "swarm",
  "realm",
  "cosmo",
] as const;
export const kanbanosToolkitToolIdSchema = z.enum(KANBANOS_TOOLKIT_TOOL_IDS);
export type KanbanOSToolkitToolId = z.infer<typeof kanbanosToolkitToolIdSchema>;

/** 机器可读的不可用原因；每个原因对应一条面向用户的下一步（规格「Product rules」）。 */
export const kanbanosToolkitUnavailableReasonSchema = z.enum([
  "not-bundled",
  "missing-prerequisite",
  "credentials-missing",
  "platform-unsupported",
  "daemon-unreachable",
]);
export type KanbanOSToolkitUnavailableReason = z.infer<
  typeof kanbanosToolkitUnavailableReasonSchema
>;

export const kanbanosToolkitToolStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("idle") }).strict(),
  z.object({ state: z.literal("starting") }).strict(),
  z.object({ state: z.literal("ready") }).strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: kanbanosToolkitUnavailableReasonSchema,
      /** `missing-prerequisite` 时的前置条件名（如 `python>=3.12`）。 */
      prerequisite: nonEmptyString.optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("failed"),
      reason: nonEmptyString,
      retryable: z.boolean(),
    })
    .strict(),
  z.object({ state: z.literal("disabled"), source: nonEmptyString }).strict(),
]);
export type KanbanOSToolkitToolState = z.infer<typeof kanbanosToolkitToolStateSchema>;

export const kanbanosToolkitToolEntrySchema = z
  .object({
    id: kanbanosToolkitToolIdSchema,
    status: kanbanosToolkitToolStateSchema,
    version: nonEmptyString.optional(),
    checkedAt: nonEmptyString,
    /** 用户是否可用 slash 命令关闭（六个工具均为 true）。 */
    toggleable: z.boolean(),
  })
  .strict();
export type KanbanOSToolkitToolEntry = z.infer<typeof kanbanosToolkitToolEntrySchema>;

const toolkitToolsRecordSchema = z
  .object({
    core: kanbanosToolkitToolEntrySchema,
    ultrathink: kanbanosToolkitToolEntrySchema,
    substrate: kanbanosToolkitToolEntrySchema,
    swarm: kanbanosToolkitToolEntrySchema,
    realm: kanbanosToolkitToolEntrySchema,
    cosmo: kanbanosToolkitToolEntrySchema,
  })
  .strict();

export const kanbanosToolkitSnapshotSchema = z
  .object({ tools: toolkitToolsRecordSchema, generatedAt: nonEmptyString })
  .strict();
export type KanbanOSToolkitSnapshot = z.infer<typeof kanbanosToolkitSnapshotSchema>;

export const kanbanosToolkitSnapshotParamsSchema = z.object({}).strict();
export type KanbanOSToolkitSnapshotParams = z.infer<typeof kanbanosToolkitSnapshotParamsSchema>;

/**
 * 开关只改本 CLI 进程内的 connector 覆盖（`registry.setEnabled`）。跨重启的持久化归 Host 的偏好存储：
 * Host 在启动时用同一方法重放已保存的开关（`source: "host:preferences"`），CLI 不自建持久化。
 */
export const kanbanosToolkitToggleParamsSchema = z
  .object({
    tool: kanbanosToolkitToolIdSchema,
    enabled: z.boolean(),
    /** 触发来源，如 `slash:/toolkit`、`ui:settings`、`host:preferences`。 */
    source: nonEmptyString,
  })
  .strict();
export type KanbanOSToolkitToggleParams = z.infer<typeof kanbanosToolkitToggleParamsSchema>;

export const kanbanosToolkitToggleResultSchema = z
  .object({ applied: z.boolean(), entry: kanbanosToolkitToolEntrySchema })
  .strict();
export type KanbanOSToolkitToggleResult = z.infer<typeof kanbanosToolkitToggleResultSchema>;

// ── Core 自动路由记录（每条提示词一条，可见、可关闭）──
export const kanbanosCoreRouteRecordSchema = z
  .object({
    sessionId: nonEmptyString,
    promptId: nonEmptyString,
    /** 命中的 Core 套件入口；`none` 表示未触发。 */
    route: nonEmptyString,
    routed: z.boolean(),
    at: nonEmptyString,
  })
  .strict();
export type KanbanOSCoreRouteRecord = z.infer<typeof kanbanosCoreRouteRecordSchema>;

// ── Swarm 名册与健康 ──
export const kanbanosSwarmRosterEntrySchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    description: z.string(),
    tools: z.array(nonEmptyString),
    skills: z.array(nonEmptyString),
  })
  .strict();
export type KanbanOSSwarmRosterEntry = z.infer<typeof kanbanosSwarmRosterEntrySchema>;

const SWARM_DOWN_REASONS = [
  "already-running",
  "bearer_rejected",
  "runtime-exit",
  "not-bundled",
  "preflight-failed",
] as const;
const SWARM_STOPPED_REASONS = ["drained", "drain-timeout", "cancelled"] as const;

export const kanbanosSwarmHealthSchema = z
  .object({
    status: z.enum(["down", "starting", "ok", "port-collision", "draining", "stopped"]),
    /** 仅 `down`/`stopped` 携带；首次启动之前的 `down` 没有原因。 */
    reason: z.enum([...SWARM_DOWN_REASONS, ...SWARM_STOPPED_REASONS]).optional(),
    /** Phoenix 回环端口（127.0.0.1）；未分配端口时缺席。 */
    port: z.number().int().min(1).max(65535).optional(),
    /** 监督 episode 计数；消费方丢弃比已应用值更旧的消息。 */
    generation: z.number().int().nonnegative(),
    roster: z.array(kanbanosSwarmRosterEntrySchema),
    /** 名册中被隔离的畸形条目（id 或原因），不会让整个名册失败。 */
    quarantined: z.array(z.object({ id: z.string(), reason: nonEmptyString }).strict()),
  })
  .strict()
  .refine(
    ({ status, reason }) => {
      if (status === "stopped")
        return (SWARM_STOPPED_REASONS as readonly string[]).includes(reason ?? "");
      if (reason === undefined) return true;
      return status === "down" && (SWARM_DOWN_REASONS as readonly string[]).includes(reason);
    },
    { message: "swarm health reason does not match status", path: ["reason"] },
  );
export type KanbanOSSwarmHealth = z.infer<typeof kanbanosSwarmHealthSchema>;

// ── Substrate 凭据（桌面 Settings ↔ Electron Main；token 只写不读）──
/** 凭据库保留键前缀：`ICredentialService` RPC 一律拒绝读写。 */
export const SUBSTRATE_CREDENTIAL_KEY_PREFIX = "substrate:";
export const SUBSTRATE_CREDENTIAL_KEYS = {
  token: "substrate:token",
  serverKeyFingerprint: "substrate:server-key-fingerprint",
} as const;
export const kanbanosSubstrateCredentialFieldSchema = z.enum(["token", "serverKeyFingerprint"]);
export type KanbanOSSubstrateCredentialField = z.infer<
  typeof kanbanosSubstrateCredentialFieldSchema
>;
export const kanbanosSubstrateCredentialUpdateSchema = z
  .object({
    // 进 HTTP 头：只接受可见 ASCII。
    token: z
      .string()
      .trim()
      .max(4096)
      .regex(/^[\x21-\x7e]+$/)
      .optional(),
    serverKeyFingerprint: z.string().trim().min(1).max(4096).optional(),
  })
  .strict()
  .refine((update) => update.token !== undefined || update.serverKeyFingerprint !== undefined);
export type KanbanOSSubstrateCredentialUpdate = z.infer<
  typeof kanbanosSubstrateCredentialUpdateSchema
>;
export type KanbanOSSubstrateCredentialSource = "stored" | "environment" | "none" | "unreadable";
export interface KanbanOSSubstrateCredentialStatus {
  token: { source: KanbanOSSubstrateCredentialSource };
  serverKeyFingerprint: { source: KanbanOSSubstrateCredentialSource; value?: string };
}
export type KanbanOSSubstrateCredentialResult =
  | { ok: true; status: KanbanOSSubstrateCredentialStatus }
  | { ok: false; error: "invalid-token" | "invalid-fingerprint" | "storage-unavailable" };

// ── Substrate 会话接入与 Live Session Steering ──
export const kanbanosSubstrateAttachStateSchema = z.enum([
  "attaching",
  "attached",
  "needs-credentials",
  "offline",
  "detached",
]);
export type KanbanOSSubstrateAttachState = z.infer<typeof kanbanosSubstrateAttachStateSchema>;

export const kanbanosSubstrateAttachStatusSchema = z
  .object({
    sessionId: nonEmptyString,
    state: kanbanosSubstrateAttachStateSchema,
    /** 接入后 Substrate 侧的 Agent 标识。 */
    agentId: nonEmptyString.optional(),
    /** `needs-credentials` 的下一步：补凭据、换凭据或核验服务端身份（specs/phoenix-supervision.md §5）。 */
    subreason: z.enum(["missing", "credentials-rejected", "server-unverified"]).optional(),
    /** 暂停后不再自动应用 steering（规格：自动应用，可暂停）。 */
    steeringPaused: z.boolean(),
  })
  .strict()
  .superRefine((status, context) => {
    if ((status.state === "attached") !== (status.agentId !== undefined)) {
      context.addIssue({ code: "custom", message: "agentId is present iff attached" });
    }
    if ((status.state === "needs-credentials") !== (status.subreason !== undefined)) {
      context.addIssue({ code: "custom", message: "subreason is present iff needs-credentials" });
    }
  });
export type KanbanOSSubstrateAttachStatus = z.infer<typeof kanbanosSubstrateAttachStatusSchema>;

/** CLI → Host 通知：会话在本进程开始/结束，Host 转交 Electron Main 的接入注册表。 */
export const kanbanosSubstrateSessionLifecycleSchema = z
  .object({ sessionId: nonEmptyString, event: z.enum(["start", "end"]) })
  .strict();

/**
 * Host → CLI `substrate/sessionBinding`：本会话客户端进程的本地 socket 地址；缺省 `proxy` 表示撤销。
 * 不含任何密钥：代理密钥只由 Main 经继承管道交给客户端进程。
 */
export const kanbanosSubstrateSessionBindingParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    proxy: z.object({ url: nonEmptyString, agentId: nonEmptyString }).strict().optional(),
  })
  .strict();
export type KanbanOSSubstrateSessionBindingParams = z.infer<
  typeof kanbanosSubstrateSessionBindingParamsSchema
>;
export const kanbanosSubstrateSessionBindingResultSchema = z.object({}).strict();

/**
 * 被签名或代表身份的文本按原字节通过。修复原因：`nonEmptyString` 会 trim，改写了发送方签过名的
 * 字段（例如以换行结尾的 message），验签必然失败，展示的原文也不再是收到的原文。
 */
const exactString = z.string().min(1);

/** `substrate/steering`：`signature` 覆盖域标签与其余五个字段（specs/phoenix-supervision.md §6）。 */
export const kanbanosSteeringRequestSchema = z
  .object({
    /** 发送方任选，因此限定为短的安全记号：它进日志与持久化记录，不能夹带正文。 */
    requestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/),
    targetSessionId: exactString,
    fromAgentId: exactString.max(256),
    message: exactString.max(8_000).refine((message) => message.trim() !== ""),
    /** base64url Ed25519，发送方 Agent 在 fabric 登记的密钥。 */
    signature: exactString.max(128),
    /** ISO-8601 UTC。 */
    expiresAt: z.string().datetime(),
  })
  .strict();
export type KanbanOSSteeringRequest = z.infer<typeof kanbanosSteeringRequestSchema>;

export const kanbanosSteeringDropReasonSchema = z.enum([
  "unknown-session",
  "detached",
  "paused",
  "self",
  "duplicate",
  "unverified-sender",
  "untrusted-sender",
  "idempotency-full",
  "visibility-unavailable",
  "persist-failed",
  "queue-full",
  "invalid-content",
]);
export type KanbanOSSteeringDropReason = z.infer<typeof kanbanosSteeringDropReasonSchema>;

export const kanbanosSteeringReceiveResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted"), requestId: nonEmptyString }).strict(),
  z
    .object({
      status: z.literal("dropped"),
      requestId: nonEmptyString,
      reason: kanbanosSteeringDropReasonSchema,
    })
    .strict(),
]);
export type KanbanOSSteeringReceiveResult = z.infer<typeof kanbanosSteeringReceiveResultSchema>;

/**
 * CLI → Host `substrate/steeringDrain`（轮次边界）。`visible`：本进程能否写时间线条目；
 * `deadlineMs`：CLI 放弃等待的时刻（epoch ms），过后 Main 不再记为已应用。
 */
export const kanbanosSteeringDrainParamsSchema = z
  .object({
    sessionId: nonEmptyString,
    visible: z.boolean(),
    deadlineMs: z.number().int().positive(),
  })
  .strict();
export const kanbanosSteeringApplicationSchema = z
  .object({ requestId: exactString, fromAgentId: exactString, message: exactString })
  .strict();
export type KanbanOSSteeringApplication = z.infer<typeof kanbanosSteeringApplicationSchema>;
export const kanbanosSteeringDrainResultSchema = z
  .object({ applications: z.array(kanbanosSteeringApplicationSchema) })
  .strict();

/** CLI → Host `substrate/steeringRelease`：时间线条目写入失败，释放已持久化的 id。 */
export const kanbanosSteeringReleaseParamsSchema = z
  .object({ sessionId: nonEmptyString, requestIds: z.array(nonEmptyString) })
  .strict();
export const kanbanosSteeringReleaseResultSchema = z.object({}).strict();

/** `substrate/trustedSteeringSenders`：可信发送方名单的唯一写入口，一次一个发送方。 */
export const kanbanosTrustedSteeringSendersParamsSchema = z
  .object({ sessionId: nonEmptyString, agentId: exactString, trusted: z.boolean() })
  .strict();
export type KanbanOSTrustedSteeringSendersParams = z.infer<
  typeof kanbanosTrustedSteeringSendersParamsSchema
>;

export const kanbanosSteeringSenderSchema = z
  // 名称来自 fabric 登记表：一个空白名称不能让整份名单作废。
  .object({ agentId: exactString, name: z.string().optional(), trusted: z.boolean() })
  .strict();
export type KanbanOSSteeringSender = z.infer<typeof kanbanosSteeringSenderSchema>;

export const kanbanosSteeringPauseParamsSchema = z
  .object({ sessionId: nonEmptyString, paused: z.boolean() })
  .strict();
export type KanbanOSSteeringPauseParams = z.infer<typeof kanbanosSteeringPauseParamsSchema>;

/** `substrate/steeringPause` 的结果就是暂停后该会话的最新接入状态；未知会话由 handler 返回 typed unknown-session 错误，不新建状态。 */
export const kanbanosSteeringPauseResultSchema = kanbanosSubstrateAttachStatusSchema;
export type KanbanOSSteeringPauseResult = z.infer<typeof kanbanosSteeringPauseResultSchema>;

/** `substrate/attachStatus` 查询参数：带 `sessionId` 查单个会话，缺省返回注册表中的全部会话快照。 */
export const kanbanosSubstrateAttachStatusParamsSchema = z
  .object({ sessionId: nonEmptyString.optional() })
  .strict();
export type KanbanOSSubstrateAttachStatusParams = z.infer<
  typeof kanbanosSubstrateAttachStatusParamsSchema
>;

export const kanbanosSubstrateAttachStatusResultSchema = z
  .object({ sessions: z.array(kanbanosSubstrateAttachStatusSchema) })
  .strict();
export type KanbanOSSubstrateAttachStatusResult = z.infer<
  typeof kanbanosSubstrateAttachStatusResultSchema
>;

// ── Provider 登录（首次启动引导与设置共用）──
export const kanbanosProviderAuthKindSchema = z.enum([
  "api-key",
  "oauth-code",
  "device-code",
  "cloud-credential",
  "custom",
  "local",
]);
export type KanbanOSProviderAuthKind = z.infer<typeof kanbanosProviderAuthKindSchema>;

export const kanbanosProviderLoginBeginParamsSchema = z
  .object({
    providerId: nonEmptyString,
    authKind: kanbanosProviderAuthKindSchema,
    /** 少数登录流需要的额外输入（例如 Snowflake 的账号标识）；键名由各 provider 定义。 */
    fields: z.record(nonEmptyString, z.string()).optional(),
  })
  .strict();
export type KanbanOSProviderLoginBeginParams = z.infer<
  typeof kanbanosProviderLoginBeginParamsSchema
>;

export const kanbanosProviderLoginBeginResultSchema = z
  .object({
    loginId: nonEmptyString,
    /** device-code：用户访问的地址与代码；oauth-code：授权地址。 */
    verificationUri: z.string().url().optional(),
    userCode: nonEmptyString.optional(),
    intervalSeconds: z.number().int().min(1).optional(),
    expiresAt: nonEmptyString.optional(),
  })
  .strict();
export type KanbanOSProviderLoginBeginResult = z.infer<
  typeof kanbanosProviderLoginBeginResultSchema
>;

export const kanbanosProviderLoginPollParamsSchema = z
  .object({
    loginId: nonEmptyString,
    /** oauth-code 手动回填：用户从浏览器复制的回调 URL（自定义 scheme 重定向，如 vscode://…）。 */
    callbackUrl: nonEmptyString.optional(),
  })
  .strict();
export type KanbanOSProviderLoginPollParams = z.infer<typeof kanbanosProviderLoginPollParamsSchema>;

export const kanbanosProviderLoginPollResultSchema = z
  .object({
    status: z.enum(["pending", "slow_down", "complete", "expired", "denied", "cancelled"]),
    /** `slow_down` 时调用方应采用的新间隔。 */
    intervalSeconds: z.number().int().min(1).optional(),
  })
  .strict();
export type KanbanOSProviderLoginPollResult = z.infer<typeof kanbanosProviderLoginPollResultSchema>;

export const kanbanosProviderLoginCancelParamsSchema = z
  .object({ loginId: nonEmptyString })
  .strict();
export type KanbanOSProviderLoginCancelParams = z.infer<
  typeof kanbanosProviderLoginCancelParamsSchema
>;

/** 凭据只在请求里出现；result 只回报结论。 */
export const kanbanosProviderValidateParamsSchema = z
  .object({
    providerId: nonEmptyString,
    fields: z.record(nonEmptyString, z.string()),
  })
  .strict();
export type KanbanOSProviderValidateParams = z.infer<typeof kanbanosProviderValidateParamsSchema>;

export const kanbanosProviderValidateResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("configured") }).strict(),
  z
    .object({ status: z.literal("partial"), missingFields: z.array(nonEmptyString).min(1) })
    .strict(),
  z
    .object({
      status: z.literal("invalid"),
      reason: z.enum(["rejected", "network", "unsupported"]),
    })
    .strict(),
]);
export type KanbanOSProviderValidateResult = z.infer<typeof kanbanosProviderValidateResultSchema>;

// ── Provider 登录目录（UI 的 auth-kind 子表单数据源）──
export const kanbanosProviderLoginCatalogProviderSchema = z
  .object({
    id: nonEmptyString,
    name: nonEmptyString,
    authKind: providerLoginAuthKindSchema,
    /** 已能由登录引擎直接执行（声明式规则，无 hook 依赖）。 */
    supported: z.boolean(),
    /** supported=false 时的原因（需要的 hook、缺字段或无需凭据）。 */
    reason: nonEmptyString.optional(),
    /** 登录开始前需要用户先填的字段名列表（如 Snowflake 的 account、AI Gateway 的 token/accountId/gatewayId）。 */
    requiredFields: z.array(nonEmptyString).min(1).optional(),
    /** 可填可不填的字段名（如 Bedrock 的 sessionToken、Kiro 的 profileArn）。 */
    optionalFields: z.array(nonEmptyString).min(1).optional(),
  })
  .strict();
export type KanbanOSProviderLoginCatalogProvider = z.infer<
  typeof kanbanosProviderLoginCatalogProviderSchema
>;

export const kanbanosProviderLoginCatalogParamsSchema = z.object({}).strict();
export type KanbanOSProviderLoginCatalogParams = z.infer<
  typeof kanbanosProviderLoginCatalogParamsSchema
>;

export const kanbanosProviderLoginCatalogResultSchema = z
  .object({ providers: z.array(kanbanosProviderLoginCatalogProviderSchema) })
  .strict();
export type KanbanOSProviderLoginCatalogResult = z.infer<
  typeof kanbanosProviderLoginCatalogResultSchema
>;

// ── Control Centre 看板快照 ──
export const KANBANOS_BOARD_COLUMNS = [
  "failed",
  "blocked",
  "running",
  "done",
  "backlog",
  "unclassified",
] as const;
export const kanbanosBoardColumnSchema = z.enum(KANBANOS_BOARD_COLUMNS);
export type KanbanOSBoardColumn = z.infer<typeof kanbanosBoardColumnSchema>;

export const kanbanosBoardSnapshotParamsSchema = z
  .object({ workspaceKey: nonEmptyString, includeArchived: z.boolean().optional() })
  .strict();
export type KanbanOSBoardSnapshotParams = z.infer<typeof kanbanosBoardSnapshotParamsSchema>;

export const kanbanosBoardSnapshotResultSchema = z
  .object({
    columns: z.array(
      z
        .object({
          column: kanbanosBoardColumnSchema,
          taskIds: z.array(nonEmptyString),
        })
        .strict(),
    ),
    /** 会话已失联或长时间无活动的任务，叠加在列之上的标记。 */
    staleTaskIds: z.array(nonEmptyString),
    generatedAt: nonEmptyString,
  })
  .strict();
export type KanbanOSBoardSnapshotResult = z.infer<typeof kanbanosBoardSnapshotResultSchema>;

// ── 方法名（独立于 legacy 方法表；handler 随各 lane 接入）──
export const KANBANOS_TOOLKIT_METHODS = {
  toolkitSnapshot: "toolkit/snapshot",
  toolkitToggle: "toolkit/toggle",
  substrateAttachStatus: "substrate/attachStatus",
  substrateSteeringPause: "substrate/steeringPause",
  substrateSteering: "substrate/steering",
  substrateSteeringDrain: "substrate/steeringDrain",
  substrateSteeringRelease: "substrate/steeringRelease",
  substrateTrustedSteeringSenders: "substrate/trustedSteeringSenders",
  providerLoginCatalog: "provider/loginCatalog",
  providerLoginBegin: "provider/loginBegin",
  providerLoginPoll: "provider/loginPoll",
  providerLoginCancel: "provider/loginCancel",
  providerValidate: "provider/validate",
  museBridgeStatus: "museBridge/status",
  museBridgeConnect: "museBridge/connect",
  museBridgeVerify: "museBridge/verify",
  museBridgeDisconnect: "museBridge/disconnect",
  boardSnapshot: "board/snapshot",
} as const;
