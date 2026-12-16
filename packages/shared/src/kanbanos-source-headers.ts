import { DEFAULT_KANBANOS_ENDPOINT_ORIGIN } from "./kanbanosEndpoint.js";

export const KANBANOS_SOURCE_HEADERS = {
  "User-Agent": "KanbanOS/unknown",
  "HTTP-Referer": DEFAULT_KANBANOS_ENDPOINT_ORIGIN,
  "X-Title": "KanbanOS@electron",
} as const;

export interface BuildKanbanOSSourceHeadersFromContextOptions {
  appVersion?: string;
  arch?: string;
  clientLanguage?: string;
  clientTimezone?: string;
  deviceMid?: string;
  endpointOrigin?: string;
  osVersion?: string;
  platform?: string;
  releaseChannel?: string;
  sourceTitle?: string;
}

export function normalizeKanbanOSSourceHeaderValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^[\x20-\x7e]+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function buildKanbanOSSourceHeadersFromContext(
  options: BuildKanbanOSSourceHeadersFromContextOptions = {},
): Record<string, string> {
  const appVersion = normalizeKanbanOSSourceHeaderValue(options.appVersion);
  const arch = normalizeKanbanOSSourceHeaderValue(options.arch);
  const clientLanguage = normalizeKanbanOSSourceHeaderValue(options.clientLanguage) ?? "unknown";
  const clientTimezone = normalizeKanbanOSSourceHeaderValue(options.clientTimezone) ?? "unknown";
  const deviceMid = normalizeKanbanOSSourceHeaderValue(options.deviceMid);
  const endpointOrigin =
    normalizeKanbanOSSourceHeaderValue(options.endpointOrigin) ?? DEFAULT_KANBANOS_ENDPOINT_ORIGIN;
  const osVersion = normalizeKanbanOSSourceHeaderValue(options.osVersion);
  const platform = normalizeKanbanOSSourceHeaderValue(options.platform);
  const releaseChannel = normalizeKanbanOSSourceHeaderValue(options.releaseChannel);
  const sourceTitle = normalizeKanbanOSSourceHeaderValue(options.sourceTitle) ?? "electron";

  return {
    ...KANBANOS_SOURCE_HEADERS,
    "HTTP-Referer": endpointOrigin,
    "User-Agent": `KanbanOS/${appVersion ?? "unknown"}`,
    ...(appVersion ? { "X-KanbanOS-App-Version": appVersion } : {}),
    "X-Title": `KanbanOS@${sourceTitle}`,
    ...(platform && arch ? { "X-Platform": `${platform}-${arch}` } : {}),
    ...(releaseChannel ? { "X-Release-Channel": releaseChannel } : {}),
    "X-Client-Language": clientLanguage,
    "X-Client-Timezone": clientTimezone,
    ...(platform ? { "X-Os-Category": normalizeOsCategory(platform) } : {}),
    ...(osVersion ? { "X-Os-Version": osVersion } : {}),
    ...(deviceMid ? { "X-Device-Mid": deviceMid } : {}),
  };
}

function normalizeOsCategory(platform: string): string {
  switch (platform) {
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    default:
      return "linux";
  }
}
