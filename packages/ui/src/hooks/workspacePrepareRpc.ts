/**
 * workspace prepare 的协议 RPC 收口。
 *
 * 拆出原因：useWorkspacePrepare.ts 只保留可单测的轻量判定入口；
 * 这里只读取 workspace presentation（mode/slash commands）；模型选择事实由目标 Host View 提供。
 */
import type { IKanbanOSSessionService } from "@kanbanos/services";
import { type KanbanOSProvider, type KanbanOSWorkspacePrepareResult } from "@kanbanos/shared";
import { getChatErrorMessage } from "@/lib/chatPrepareError.js";
import { logger } from "@/logger.js";
import { kanbanosWorkspacePresentationToConfigOptions } from "@/lib/kanbanosSessionProjection.js";

export async function prepareWorkspaceWithKanbanOSSessionService(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  provider: KanbanOSProvider;
  kanbanosSessionService: Pick<IKanbanOSSessionService, "readWorkspacePresentation">;
}): Promise<KanbanOSWorkspacePrepareResult> {
  const startedAt = Date.now();
  logger.info("[kanbanos-workspace-presentation] workspace prepare start", {
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity ?? null,
    provider: params.provider,
  });

  let presentation: Awaited<ReturnType<IKanbanOSSessionService["readWorkspacePresentation"]>>;
  try {
    presentation = await params.kanbanosSessionService.readWorkspacePresentation({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    });
  } catch (error) {
    logger.warn("[kanbanos-workspace-presentation] readWorkspacePresentation failed", {
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity ?? null,
      provider: params.provider,
      durationMs: Date.now() - startedAt,
      error: getChatErrorMessage(error),
    });
    throw error;
  }

  const readPresentationDurationMs = Date.now() - startedAt;
  const configOptions = kanbanosWorkspacePresentationToConfigOptions(presentation.mode);
  const totalDurationMs = Date.now() - startedAt;
  logger.info("[kanbanos-workspace-presentation] readWorkspacePresentation done", {
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity ?? null,
    provider: params.provider,
    readPresentationDurationMs,
    totalDurationMs,
    configOptionsCount: configOptions.length,
    modeCurrent: presentation.mode,
  });

  return {
    workspacePath: params.workspacePath,
    preparedSessionId: "",
    version: "KanbanOS Protocol/1",
    provider: params.provider,
    configOptions,
    slashCommands: presentation.slashCommands,
  };
}
