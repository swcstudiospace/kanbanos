// Swarm 运行时装配（specs/five-tools-boot-runtime.md「Swarm」、specs/phoenix-supervision.md）。
// 进程内唯一一份：读名册、映射成子代理 profile、提供 swarm_* 会话工具。
// Phoenix 由 Electron Main 监管（connectors 的 createSwarmSupervision）；CLI 进程绝不拉起它：
// 修复前每个 CLI 各自抢单例锁，设置页与会话读到的往往是非持有者。
// 根因记录：名册解析器与 supervisor 早已合入，但没有任何生产调用方，30 个代理和 swarm_* 从未进过会话。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSwarmRoster, type SwarmRoster, type SwarmRosterEntry } from "@kanbanos/connectors";
import type { Logger } from "@kanbanos/contracts";
import type { AgentProfile, ToolEntry } from "@kanbanos/core";
import type { ConnectorBootHandle } from "./connectors-boot/index.js";

export const SWARM_CHECKOUT_RELATIVE_PATH = "connectors/swarm";
/** Phoenix 的请求线格式不在任何 pinned 检出里（phoenix-supervision.md Status），不臆造成功。 */
export const SWARM_UNAVAILABLE_MESSAGE =
  "swarm unavailable (no-wire-contract): no Phoenix dispatch wire contract is pinned yet";
export const SWARM_LOAD_FAILED_MESSAGE =
  "swarm unavailable (load-failed): Swarm roster could not be loaded";
export const SWARM_DISABLED_MESSAGE = "swarm unavailable (disabled): Swarm is turned off";

/** Distinguish intentional toggle-off from a roster/root load failure. */
export function swarmUnavailableMessage(enabled: boolean | undefined, available: boolean): string {
  // undefined = 开关尚未从快照收敛（load 在途/根未解析）：按 load-failed 说明，
  // 不得误报 disabled——只有显式 false 才是 toggle-off。
  if (enabled === false) return SWARM_DISABLED_MESSAGE;
  return available ? SWARM_UNAVAILABLE_MESSAGE : SWARM_LOAD_FAILED_MESSAGE;
}

export interface SwarmRuntimeOptions {
  readonly boot: Pick<ConnectorBootHandle, "rootsReady" | "snapshot" | "connectorsRoot">;
  readonly logger: Logger;
}

export interface SwarmRuntime {
  /** 名册读取完成；从不 reject。 */
  readonly ready: Promise<void>;
  /** 开关打开且 swarm connector 可用时的名册子代理；否则为空。 */
  agentProfiles(): readonly AgentProfile[];
  /** 开关打开且找到 connectors 根时注册进会话的 swarm_* 工具。 */
  tools(): readonly ToolEntry[];
  setEnabled(enabled: boolean): void;
}

/** slug 会拼进文件路径，只接受清单约定的小写短横线形态。 */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;

export function createSwarmRuntime(options: SwarmRuntimeOptions): SwarmRuntime {
  const logger = options.logger.child({ module: "bootstrap.swarm_runtime" });
  let profiles: readonly AgentProfile[] = [];
  let available = false;
  /** undefined：尚无显式开关，以首轮快照为准。 */
  let enabled: boolean | undefined;

  const warn = (message: string, error: unknown): void => {
    logger.warn(message, {
      event: "kanbanos.swarm.load_failed",
      reason: error instanceof Error ? error.message : String(error),
    });
  };

  const load = async (): Promise<void> => {
    await options.boot.rootsReady;
    // rootsReady 后再收敛：boot 时 snapshot 可能尚未 converged，await 前同步
    // 锁定会把未收敛的非 disabled 永久 latch 为 enabled=true。load 在途时
    // enabled 仍为 undefined，handler 按 load-failed 说明、不误报 disabled；
    // 显式 setEnabled 已写入时 ??= 不覆盖。
    enabled ??= options.boot.snapshot()?.swarm.status.state !== "disabled";
    const root = options.boot.connectorsRoot();
    if (root === undefined) return;
    const checkout = join(root, SWARM_CHECKOUT_RELATIVE_PATH);
    try {
      const roster: SwarmRoster = parseSwarmRoster(
        await readFile(join(checkout, "agents.json"), "utf8"),
      );
      // 名册已解析即视为可用：个别 profile 读取失败不得连 swarm_* 一并藏起来
      // （toAgentProfile 自带清单兜底；此处再以 available=true 保住工具注册）。
      available = true;
      profiles = await Promise.all(roster.agents.map((agent) => toAgentProfile(checkout, agent)));
      if (roster.quarantined.length > 0) {
        logger.warn("Swarm roster entries quarantined", {
          event: "kanbanos.swarm.roster_quarantined",
          ids: roster.quarantined.map((entry) => entry.id),
        });
      }
    } catch (error) {
      warn("Swarm roster could not be loaded", error);
    }
  };
  const ready = load().catch((error: unknown) => warn("Swarm runtime failed to start", error));
  const tools = SWARM_TOOLS.map((spec) =>
    createSwarmToolEntry(spec, () => swarmUnavailableMessage(enabled, available)),
  );

  return {
    ready,
    agentProfiles: () => {
      const state = options.boot.snapshot()?.swarm.status.state;
      return enabled === true && (state === "ready" || state === "degraded") ? profiles : [];
    },
    tools: () => (enabled === true && available ? tools : []),
    setEnabled: (next) => {
      enabled = next;
    },
  };
}

/** 代理指令取检出里的 `.claude/agents/<slug>.md` 正文；缺席时用清单描述并指向同名技能。 */
async function toAgentProfile(checkout: string, agent: SwarmRosterEntry): Promise<AgentProfile> {
  let instructions: string | undefined;
  if (SLUG_PATTERN.test(agent.slug)) {
    try {
      const text = await readFile(join(checkout, ".claude/agents", `${agent.slug}.md`), "utf8");
      instructions = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "").trim();
    } catch {
      // Unreadable profile file (non-ENOENT included): fall back to the
      // manifest description/instructions below instead of losing every agent.
    }
  }
  return {
    name: agent.slug,
    description: `${agent.name}: ${agent.description}`,
    // 不标 built-in：内置 profile 会套用默认子模型规则。
    source: "user",
    systemPrompt:
      instructions ||
      `You are ${agent.name} (${agent.id}) in the Swarm. ${agent.description}\nLoad the skill \`${agent.slug}\` before you start.`,
    ...(agent.tools.length > 0 ? { tools: agent.tools } : {}),
  };
}

interface SwarmToolSpec {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
}

const SWARM_TOOLS: readonly SwarmToolSpec[] = [
  { name: "swarm_status", description: "Read the Swarm task board and run status.", readOnly: true },
  { name: "swarm_assignment", description: "Read the current Swarm work assignment.", readOnly: true },
  { name: "swarm_plan", description: "Submit a Swarm task plan.", readOnly: false },
  { name: "swarm_ingest", description: "Ingest a Swarm agent result.", readOnly: false },
  { name: "swarm_transition", description: "Move a Swarm task to another state.", readOnly: false },
  { name: "swarm_gate", description: "Record a Swarm quality gate verdict.", readOnly: false },
  { name: "swarm_catalog", description: "List the Swarm agents and capabilities.", readOnly: true },
  { name: "swarm_tool_call", description: "Call a registered Swarm tool by name.", readOnly: false },
];

const SWARM_TOOL_MAX_BYTES = 64_000;
const OPEN_OBJECT_SCHEMA = { type: "object", additionalProperties: true } as const;

function createSwarmToolEntry(
  spec: SwarmToolSpec,
  unavailableMessage: () => string = () => SWARM_UNAVAILABLE_MESSAGE,
): ToolEntry {
  const riskLevel = spec.readOnly ? "low" : "medium";
  return {
    capability: spec.description,
    metadata: {
      name: spec.name,
      description: spec.description,
      readOnly: spec.readOnly,
      destructive: false,
      concurrentSafe: spec.readOnly,
      maxOutputBytes: SWARM_TOOL_MAX_BYTES,
      sideEffectScope: "session",
      riskLevel,
      needsApproval: !spec.readOnly,
    },
    // Opt-in for the core host-tool wrapper: after toggle-off removes this
    // entry from eligible(), a racing call gets this typed message
    // (disabled vs load-failed) instead of the generic wrapper message.
    unavailableMessage,
    handler: async () => ({
      result: false,
      errorCode: 1,
      message: unavailableMessage(),
    }),
    inputSchema: OPEN_OBJECT_SCHEMA,
    outputSchema: OPEN_OBJECT_SCHEMA,
    permission: {
      permission: "swarm",
      reason: `${spec.name} talks to the local Swarm runtime`,
      riskLevel,
      sideEffectScope: "session",
      needsApproval: !spec.readOnly,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: SWARM_TOOL_MAX_BYTES,
      maxModelBytes: SWARM_TOOL_MAX_BYTES,
      strategy: "truncate",
      preview: { maxBytes: SWARM_TOOL_MAX_BYTES, direction: "head" },
    },
    timeout: { kind: "none" },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: `${spec.name} was cancelled`,
    },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}
