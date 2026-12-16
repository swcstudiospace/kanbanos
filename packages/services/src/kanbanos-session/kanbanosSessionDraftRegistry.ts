import type { KanbanOSSessionStateSnapshot } from "@kanbanos/shared";
import type {
  KanbanOSSessionWorkspaceTarget,
  KanbanOSTaskTarget,
} from "#src/kanbanos-session/kanbanosSession.js";

function getWorkspaceKey(target: KanbanOSSessionWorkspaceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

function getSessionScopedKey(target: KanbanOSTaskTarget): string {
  return `${getWorkspaceKey(target)}\0${target.sessionId}`;
}

export function createKanbanOSDeferredDraftRegistry() {
  const sessionKeys = new Set<string>();

  return {
    remember(params: KanbanOSSessionWorkspaceTarget, snapshot: KanbanOSSessionStateSnapshot): void {
      sessionKeys.add(
        getSessionScopedKey({
          workspacePath: snapshot.session.workspace.workspacePath,
          workspaceIdentity:
            snapshot.session.workspace.workspaceIdentity ?? params.workspaceIdentity,
          sessionId: snapshot.session.sessionId,
        }),
      );
    },

    has(target: KanbanOSTaskTarget): boolean {
      return sessionKeys.has(getSessionScopedKey(target));
    },

    forget(target: KanbanOSTaskTarget): void {
      sessionKeys.delete(getSessionScopedKey(target));
    },
  };
}
