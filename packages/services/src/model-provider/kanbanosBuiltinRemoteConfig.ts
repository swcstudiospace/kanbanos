import {
  downloadKanbanOSBuiltinRelease,
  type KanbanOSBuiltinDownloadResult,
} from "@kanbanos/provider-node";
import type { ApiClient, KanbanOSJwtTokenResolver } from "@kanbanos/shared";

export interface FetchKanbanOSBuiltinRemoteReleaseOptions {
  readonly apiClient: ApiClient;
  readonly endpointOrigin: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly signal?: AbortSignal;
  readonly resolveKanbanOSJwtToken?: KanbanOSJwtTokenResolver;
  readonly reuseUrl?: string;
}

/** Services 仅注入既有网络装配；URL、预算与 Release 校验由 provider-node 唯一实现。 */
export async function fetchKanbanOSBuiltinRemoteRelease(
  options: FetchKanbanOSBuiltinRemoteReleaseOptions,
): Promise<KanbanOSBuiltinDownloadResult> {
  return downloadKanbanOSBuiltinRelease({
    endpointOrigin: options.endpointOrigin,
    appVersion: options.appVersion,
    platform: options.platform,
    signal: options.signal,
    resolveKanbanOSJwtToken: options.resolveKanbanOSJwtToken,
    request: (url, init) => options.apiClient.request(url, init),
    ...(options.reuseUrl ? { reuseUrl: options.reuseUrl } : {}),
  });
}
