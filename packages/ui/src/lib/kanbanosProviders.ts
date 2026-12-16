import {
  KANBANOS_AGENT_PROVIDER,
  KANBANOS_AGENT_PROVIDER_LABEL,
  type KanbanOSProvider,
} from "@kanbanos/shared";

export const KANBANOS_AGENT_PROVIDERS: KanbanOSProvider[] = [KANBANOS_AGENT_PROVIDER];

export const KANBANOS_AGENT_PROVIDER_LABELS: Record<KanbanOSProvider, string> = {
  glm: KANBANOS_AGENT_PROVIDER_LABEL,
};

export function supportsKanbanOSSessionFork(provider: KanbanOSProvider): boolean {
  void provider;
  // 功能开关：fork 入口恢复对所有 KanbanOS provider 开放；实际可操作性仍由 task 状态、
  // assistant 目标和运行中保护 guard 控制，避免把 active/failed 分支暴露为可 fork。
  return true;
}

export function shouldHideKanbanOSSessionForkAction(provider: KanbanOSProvider): boolean {
  return !supportsKanbanOSSessionFork(provider);
}
