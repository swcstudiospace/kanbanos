import { z } from "zod";
import type { CommandAgentSource } from "./command-types.js";
import type { KanbanOSProvider } from "./kanbanos-task-types-core.js";

export const KANBANOS_AGENT_PROVIDER = "glm" satisfies KanbanOSProvider;
export const KANBANOS_AGENT_PROVIDER_LABEL = "KanbanOS Agent";
export const KANBANOS_COMMAND_AGENT_SOURCE = "kanbanosAgent" satisfies CommandAgentSource;

/**
 * 解析持久化/relay 数据时的 provider 归一 schema：
 * 已移除的第三方 provider 历史值仅作为归一化输入保留，统一收敛为 glm；
 * 其它非法值保持拒绝，与收窄前的校验边界一致。
 */
export const legacyKanbanOSProviderSchema = z
  .enum(["claude", "opencode", "gemini", "codex", "glm"])
  .transform((): typeof KANBANOS_AGENT_PROVIDER => KANBANOS_AGENT_PROVIDER);

export const KANBANOS_ENABLED_AGENT_PROVIDERS = [
  KANBANOS_AGENT_PROVIDER,
] as const satisfies readonly KanbanOSProvider[];

export const KANBANOS_COMMAND_AGENT_SOURCES = [
  KANBANOS_COMMAND_AGENT_SOURCE,
] as const satisfies readonly CommandAgentSource[];

export function normalizeAgentProviderToKanbanOSAgent(
  _provider?: KanbanOSProvider | null,
): KanbanOSProvider {
  return KANBANOS_AGENT_PROVIDER;
}

export function normalizeAgentProvidersToKanbanOSAgent(
  _providers?: ReadonlyArray<KanbanOSProvider> | null,
): KanbanOSProvider[] {
  return [...KANBANOS_ENABLED_AGENT_PROVIDERS];
}

export function normalizeCommandAgentSourceToKanbanOSAgent(
  _agentSource?: CommandAgentSource | null,
): CommandAgentSource {
  return KANBANOS_COMMAND_AGENT_SOURCE;
}

export function isKanbanOSAgentProvider(
  provider: KanbanOSProvider | null | undefined,
): provider is typeof KANBANOS_AGENT_PROVIDER {
  return provider === KANBANOS_AGENT_PROVIDER;
}
