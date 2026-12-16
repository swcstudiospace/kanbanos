import {
  buildRuntimeKanbanOSEndpointUrls,
  KANBANOS_ENV,
  type RuntimeKanbanOSEndpointEnv,
} from "@kanbanos/shared";

interface RendererImportMetaEnv {
  VITE_KANBANOS_BASE_URL?: string;
  VITE_KANBANOS_ENDPOINT_ORIGIN?: string;
}

function readRendererImportMetaEnv(): RendererImportMetaEnv {
  return ((import.meta as ImportMeta & { env?: RendererImportMetaEnv }).env ??
    {}) as RendererImportMetaEnv;
}

export function createRendererKanbanOSEndpointEnv(
  env: RendererImportMetaEnv = readRendererImportMetaEnv(),
): RuntimeKanbanOSEndpointEnv {
  return {
    KANBANOS_ENV,
    // UI 侧的 kanbanos-plan 占位 provider 以前只看 KANBANOS_ENV，
    // 没有消费 Vite 注入的 base url，导致自定义测试域名时 renderer 和 host/service 可能不一致。
    KANBANOS_BASE_URL: env.VITE_KANBANOS_BASE_URL,
    KANBANOS_ENDPOINT_ORIGIN: env.VITE_KANBANOS_ENDPOINT_ORIGIN,
  };
}

export const RENDERER_KANBANOS_ENDPOINT_URLS = buildRuntimeKanbanOSEndpointUrls(
  createRendererKanbanOSEndpointEnv(),
);
