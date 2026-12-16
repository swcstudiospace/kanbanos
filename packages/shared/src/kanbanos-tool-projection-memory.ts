import type { KanbanOSStreamingToolInputState } from "./streaming-tool-input-preview.js";

export interface KanbanOSToolProjectionMemory {
  completeToolInputById?: Map<string, unknown>;
  streamingToolInputById?: Map<string, KanbanOSStreamingToolInputState>;
  toolNameById?: Map<string, string>;
}

export interface KanbanOSToolProjectionMetadata {
  hasInput: boolean;
  input?: unknown;
  toolName?: string;
}

export function createKanbanOSToolProjectionMemory(): KanbanOSToolProjectionMemory {
  return {
    completeToolInputById: new Map<string, unknown>(),
    streamingToolInputById: new Map<string, KanbanOSStreamingToolInputState>(),
    toolNameById: new Map<string, string>(),
  };
}

export function ensureKanbanOSToolProjectionMemory(
  memory: KanbanOSToolProjectionMemory,
): KanbanOSToolProjectionMemory {
  memory.completeToolInputById ??= new Map<string, unknown>();
  memory.streamingToolInputById ??= new Map<string, KanbanOSStreamingToolInputState>();
  memory.toolNameById ??= new Map<string, string>();
  return memory;
}

export function resolveKanbanOSToolProjectionMetadata(
  payload: Record<string, unknown>,
  toolId: string,
  memory: KanbanOSToolProjectionMemory,
): KanbanOSToolProjectionMetadata {
  const toolName = readNonEmptyString(payload.toolName) ?? memory.toolNameById?.get(toolId);
  if (toolName) {
    memory.toolNameById?.set(toolId, toolName);
  }

  if ("input" in payload) {
    return {
      hasInput: payload.input !== undefined,
      input: payload.input,
      toolName,
    };
  }

  if (memory.completeToolInputById?.has(toolId)) {
    return {
      hasInput: true,
      input: memory.completeToolInputById.get(toolId),
      toolName,
    };
  }

  return {
    hasInput: false,
    toolName,
  };
}

export function finalizeKanbanOSToolProjectionInput(
  toolId: string,
  input: unknown,
  memory: KanbanOSToolProjectionMemory,
): void {
  memory.completeToolInputById ??= new Map<string, unknown>();
  memory.completeToolInputById.set(toolId, input);
  const streamingState = memory.streamingToolInputById?.get(toolId);
  if (streamingState) {
    streamingState.lastPreviewRawInputLength = streamingState.rawInput.length;
    streamingState.rawInput = "";
  }
}

export function forgetKanbanOSToolProjectionMetadata(
  toolId: string,
  memory: KanbanOSToolProjectionMemory,
): void {
  memory.completeToolInputById?.delete(toolId);
  memory.streamingToolInputById?.delete(toolId);
  memory.toolNameById?.delete(toolId);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
