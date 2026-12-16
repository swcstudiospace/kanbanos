export interface E2ETestBridgeEnvironment {
  VITE_KANBANOS_E2E_STORE_BRIDGE?: string;
  KANBANOS_E2E_RUN_ID?: string;
}

/**
 * Main/preload 的 E2E 能力必须同时命中专用 build flag 和真实 runner run id。
 * KANBANOS_ENV=test 只是产品环境，不能据此扩大 renderer 可读面。
 */
export function shouldEnableE2ETestBridge(env: E2ETestBridgeEnvironment): boolean {
  return env.VITE_KANBANOS_E2E_STORE_BRIDGE === "1" && Boolean(env.KANBANOS_E2E_RUN_ID?.trim());
}
