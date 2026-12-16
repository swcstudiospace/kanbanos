const KANBANOS_PROCESS_PREFIX = "kanbanos";
const MAX_PROCESS_NAME_SEGMENT_LENGTH = 24;

function sanitizeProcessNameSegment(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!normalized) {
    return null;
  }

  return normalized.slice(0, MAX_PROCESS_NAME_SEGMENT_LENGTH);
}

function joinKanbanOSProcessName(...segments: Array<string | null | undefined>): string {
  const sanitizedSegments = segments
    .map((segment) => sanitizeProcessNameSegment(segment))
    .filter((segment): segment is string => Boolean(segment));
  return [KANBANOS_PROCESS_PREFIX, ...sanitizedSegments].join("-");
}

function pickWorkspaceTag(workspacePath: string | null | undefined): string | undefined {
  const trimmedPath = workspacePath?.trim();
  if (!trimmedPath) {
    return undefined;
  }

  const parts = trimmedPath.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? trimmedPath;
}

export function formatKanbanOSMainProcessName(): string {
  return joinKanbanOSProcessName("main");
}

export function formatKanbanOSGpuProcessName(): string {
  return joinKanbanOSProcessName("gpu");
}

export function formatKanbanOSHostProcessName(label?: string): string {
  return joinKanbanOSProcessName("host", label);
}

export function formatKanbanOSRendererProcessName(windowTitle?: string): string {
  const normalizedTitle = windowTitle?.trim();
  if (!normalizedTitle || normalizedTitle === "KanbanOS") {
    return joinKanbanOSProcessName("renderer", "main");
  }

  if (normalizedTitle === "Resource Manager") {
    return joinKanbanOSProcessName("renderer", "resource-manager");
  }

  const remoteWindowPrefix = "KanbanOS - ";
  if (normalizedTitle.startsWith(remoteWindowPrefix)) {
    return joinKanbanOSProcessName(
      "renderer",
      "remote",
      normalizedTitle.slice(remoteWindowPrefix.length),
    );
  }

  return joinKanbanOSProcessName("renderer", normalizedTitle);
}

export function formatKanbanOSAgentProcessName(provider: string, workspacePath?: string): string {
  return joinKanbanOSProcessName("agent", provider, pickWorkspaceTag(workspacePath));
}

export function formatKanbanOSUtilityProcessName(name?: string, type = "utility"): string {
  return joinKanbanOSProcessName(type, name);
}
