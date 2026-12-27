// Swarm 运行时装配（specs/five-tools-boot-runtime.md「Swarm」、specs/phoenix-supervision.md）。
// 进程内唯一一份：读名册、映射成子代理 profile、持有唯一的 PhoenixSupervisor、提供 swarm_* 会话工具。
// 根因记录：名册解析器与 supervisor 早已合入，但没有任何生产调用方，30 个代理和 swarm_* 从未进过会话。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseSwarmRoster,
  PhoenixDispatchError,
  PhoenixSupervisor,
  type SwarmHealthWire,
  type SwarmRoster,
  type SwarmRosterEntry,
} from "@kanbanos/connectors";
import type { Logger } from "@kanbanos/contracts";
import type { AgentProfile, ToolEntry } from "@kanbanos/core";
import type { ConnectorBootHandle } from "./connectors-boot/index.js";

export const SWARM_CHECKOUT_RELATIVE_PATH = "connectors/swarm";
/** Phoenix 可执行文件在 swarm 检出中的位置；缺席时 supervisor 停在 `down`（not-bundled）。 */
export const SWARM_PHOENIX_BINARY_RELATIVE_PATH = "bin/phoenix";

export type SwarmUnavailableReason = "down" | "draining" | "no-wire-contract";

export class SwarmUnavailableError extends Error {
  constructor(readonly reason: SwarmUnavailableReason) {
    super(
      reason === "no-wire-contract"
        ? "swarm unavailable (no-wire-contract): Phoenix is listening but no dispatch wire contract is pinned yet"
        : `swarm unavailable (${reason}): the Phoenix runtime is not accepting work`,
    );
    this.name = "SwarmUnavailableError";
  }
}

export type SwarmSupervisorPort = Pick<
  PhoenixSupervisor,
  "start" | "drain" | "dispatch" | "healthWire"
>;

export interface SwarmRuntimeOptions {
  readonly boot: Pick<ConnectorBootHandle, "rootsReady" | "snapshot" | "connectorsRoot">;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger: Logger;
  /** 可替换的 supervisor 构造（测试）。 */
  readonly createSupervisor?: (input: {
    binaryPath: string;
    baseEnv: NodeJS.ProcessEnv;
  }) => SwarmSupervisorPort;
}

export interface SwarmRuntime {
  /** 名册读取与首次启动决策完成；从不 reject，也不等待 Phoenix 就绪。 */
  readonly ready: Promise<void>;
  /** 开关打开且 swarm connector 可用时的名册子代理；否则为空。 */
  agentProfiles(): readonly AgentProfile[];
  /** 开关打开且找到 connectors 根时注册进会话的 swarm_* 工具，与 Phoenix 状态无关。 */
  tools(): readonly ToolEntry[];
  /** 开 → 后台启动；关 → drain。不阻塞调用方。 */
  setEnabled(enabled: boolean): void;
  health(): Promise<SwarmHealthWire>;
  /** 进程退出：drain 并禁止之后再启动。 */
  dispose(): Promise<void>;
}

const EMPTY_ROSTER: SwarmRoster = { agents: [], quarantined: [] };
/** slug 会拼进文件路径，只接受清单约定的小写短横线形态。 */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;

export function createSwarmRuntime(options: SwarmRuntimeOptions): SwarmRuntime {
  const logger = options.logger.child({ module: "bootstrap.swarm_runtime" });
  const createSupervisor =
    options.createSupervisor ?? ((input) => new PhoenixSupervisor(input));
  let roster: SwarmRoster = EMPTY_ROSTER;
  let profiles: readonly AgentProfile[] = [];
  let supervisor: SwarmSupervisorPort | undefined;
  /** undefined：尚无显式开关，以首轮快照为准。 */
  let enabled: boolean | undefined;
  let disposed = false;

  const warn = (message: string, error: unknown): void => {
    logger.warn(message, {
      event: "kanbanos.swarm.load_failed",
      reason: error instanceof Error ? error.message : String(error),
    });
  };

  const load = async (): Promise<void> => {
    await options.boot.rootsReady;
    enabled ??= options.boot.snapshot()?.swarm.status.state !== "disabled";
    const root = options.boot.connectorsRoot();
    if (root === undefined) return;
    const checkout = join(root, SWARM_CHECKOUT_RELATIVE_PATH);
    try {
      roster = parseSwarmRoster(await readFile(join(checkout, "agents.json"), "utf8"));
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
    if (disposed) return;
    supervisor = createSupervisor({
      binaryPath: join(checkout, SWARM_PHOENIX_BINARY_RELATIVE_PATH),
      baseEnv: options.env ?? process.env,
    });
    // 不等待：Phoenix 就绪探测最长 10s，绝不能挡住会话装配。
    if (enabled) void supervisor.start();
  };
  const ready = load().catch((error: unknown) => warn("Swarm runtime failed to start", error));

  const call = async (): Promise<never> => {
    if (supervisor === undefined) throw new SwarmUnavailableError("down");
    try {
      return await supervisor.dispatch(async (): Promise<never> => {
        // Phoenix 的请求线格式不在任何 pinned 检出里（phoenix-supervision.md Status），不臆造成功。
        throw new SwarmUnavailableError("no-wire-contract");
      });
    } catch (error) {
      if (error instanceof PhoenixDispatchError) throw new SwarmUnavailableError(error.reason);
      throw error;
    }
  };
  const tools = SWARM_TOOLS.map((tool) => createSwarmToolEntry(tool, call));

  return {
    ready,
    agentProfiles: () => {
      const state = options.boot.snapshot()?.swarm.status.state;
      return enabled === true && (state === "ready" || state === "degraded") ? profiles : [];
    },
    tools: () => (enabled === true && supervisor !== undefined ? tools : []),
    setEnabled: (next) => {
      enabled = next;
      if (disposed || supervisor === undefined) return;
      void (next ? supervisor.start() : supervisor.drain()).catch((error: unknown) =>
        warn("Swarm runtime toggle failed", error),
      );
    },
    health: async () => {
      await ready;
      if (supervisor !== undefined) return supervisor.healthWire(roster);
      return { status: "down", generation: 0, roster: [], quarantined: [...roster.quarantined] };
    },
    dispose: async () => {
      disposed = true;
      await supervisor?.drain().catch((error: unknown) => warn("Swarm drain failed", error));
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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

function createSwarmToolEntry(spec: SwarmToolSpec, call: () => Promise<never>): ToolEntry {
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
    handler: async () => {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof SwarmUnavailableError)) throw error;
        return { result: false, errorCode: 1, message: error.message };
      }
    },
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
