import type { IKanbanOSAgentService, ISettingService } from "@kanbanos/services";

/**
 * 启动期拉起内置五工具（specs/five-tools-boot-runtime.md）。调用方不得 await。
 *
 * 根因：以前只有打开工作区或设置页才会起 CLI 进程，空启动时五工具从未启动或探测。
 * agent service 只存在于 Window Host（Main 拿不到），因此触发点在本机 Host 服务就绪处。
 * 此时渲染端还没推运行时偏好，须先从设置读出，否则持久化的「关闭」不会被重放。
 */
export async function startFiveTools(deps: {
  agentService: Pick<IKanbanOSAgentService, "syncAppRuntimePreferences" | "getToolkitSnapshot">;
  settingService: Pick<ISettingService, "get">;
  warn(message: string, error: unknown): void;
}): Promise<void> {
  if (process.env.KANBANOS_E2E_RUN_ID?.trim()) return;
  try {
    const settings = await deps.settingService.get();
    await deps.agentService.syncAppRuntimePreferences({
      askUserQuestionAutoResolutionEnabled:
        settings?.askUserQuestionAutoResolutionEnabled !== false,
      modelIoFullRetentionEnabled: settings?.modelIoFullRetentionEnabled === true,
      pluginAutoRecommendationEnabled: settings?.pluginAutoRecommendationEnabled === true,
      toolkitDisabledTools: settings?.toolkitDisabledTools ?? [],
    });
    await deps.agentService.getToolkitSnapshot();
  } catch (error) {
    deps.warn("five tools eager boot failed", error);
  }
}
