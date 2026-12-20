// Muse AI 桥接连接端口（规格：specs/muse-bridge.md）。
// 接受 Muse AI 提供的不透明桥接 token，向桥接端点发起真实的主动校验（GET + Bearer），
// 成功后把 token/端点/校验时间写入共享凭据库；任何结果、错误或日志都不包含 token。
import {
  createSharedKanbanOSCredentialStore,
  type SharedKanbanOSCredentialStore,
} from "@kanbanos/adapters";
import type {
  KanbanOSMuseBridgeConnectParams,
  KanbanOSMuseBridgeConnectResult,
  KanbanOSMuseBridgeFailureReason,
  KanbanOSMuseBridgeStatus,
  KanbanOSMuseBridgeVerifyResult,
} from "@kanbanos/shared";
import type { KanbanOSProtocolMuseBridgePort } from "./kanbanos-protocol/server-types.js";

export const KANBANOS_MUSE_BRIDGE_URL_ENV = "KANBANOS_MUSE_BRIDGE_URL";
export const MUSE_BRIDGE_TOKEN_KEY = "muse-bridge:token";
export const MUSE_BRIDGE_ENDPOINT_KEY = "muse-bridge:endpoint";
export const MUSE_BRIDGE_VERIFIED_AT_KEY = "muse-bridge:verified_at";
const MUSE_BRIDGE_VERIFY_TIMEOUT_MS = 10_000;

export interface MuseBridgeCredentialStore {
  loadMany(keys: readonly string[]): Promise<Record<string, string | null>>;
  updateMany(entries: Readonly<Record<string, string | null>>): Promise<void>;
}

export type MuseBridgeFetch = (input: string, init?: RequestInit) => Promise<Response>;

type ProbeOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: KanbanOSMuseBridgeFailureReason;
      readonly detail?: string;
    };

export interface CreateMuseBridgePortOptions {
  readonly store: Pick<MuseBridgeCredentialStore, "loadMany" | "updateMany">;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: MuseBridgeFetch;
  readonly now?: () => number;
  readonly verifyTimeoutMs?: number;
  /** 验证成功后的可选联动（例如 provider-login 链的 personal provider 物化）；失败不影响连接结论。 */
  readonly onConnected?: (token: string) => Promise<void> | void;
}

function normalizeEndpoint(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/** 只接受 http(s) 且不含 userinfo 的端点；返回值仅用于校验。 */
function validateEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.username.length === 0 && url.password.length === 0;
}

async function probeBridgeEndpoint(
  endpoint: string,
  token: string,
  options: {
    readonly fetchFn: MuseBridgeFetch;
    readonly timeoutMs: number;
  },
): Promise<ProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetchFn(endpoint, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: controller.signal,
    });
    if (response.ok) return { ok: true };
    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: "token_rejected", detail: `HTTP ${response.status}` };
    }
    return { ok: false, reason: "unexpected_response", detail: `HTTP ${response.status}` };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? "timeout" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/** 组装 Muse AI 桥接端口；凭据通道与 provider-login 链共用共享凭据库。 */
export function createMuseBridgePort(
  options: CreateMuseBridgePortOptions,
): KanbanOSProtocolMuseBridgePort {
  const env = options.env ?? {};
  const fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.verifyTimeoutMs ?? MUSE_BRIDGE_VERIFY_TIMEOUT_MS;

  const envEndpoint = (): string | undefined =>
    normalizeEndpoint(env[KANBANOS_MUSE_BRIDGE_URL_ENV]);

  const status = async (): Promise<KanbanOSMuseBridgeStatus> => {
    const stored = await options.store.loadMany([
      MUSE_BRIDGE_TOKEN_KEY,
      MUSE_BRIDGE_ENDPOINT_KEY,
      MUSE_BRIDGE_VERIFIED_AT_KEY,
    ]);
    const endpoint = normalizeEndpoint(stored[MUSE_BRIDGE_ENDPOINT_KEY]) ?? envEndpoint();
    const verifiedAt = stored[MUSE_BRIDGE_VERIFIED_AT_KEY]?.trim() ?? "";
    const connected = Boolean(stored[MUSE_BRIDGE_TOKEN_KEY] && verifiedAt.length > 0);
    return {
      connected,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(connected ? { verifiedAt } : {}),
    };
  };

  return {
    status,

    async connect(
      params: KanbanOSMuseBridgeConnectParams,
    ): Promise<KanbanOSMuseBridgeConnectResult> {
      const stored = await options.store.loadMany([MUSE_BRIDGE_ENDPOINT_KEY]);
      const endpoint =
        normalizeEndpoint(params.endpoint) ??
        normalizeEndpoint(stored[MUSE_BRIDGE_ENDPOINT_KEY]) ??
        envEndpoint();
      if (endpoint === undefined) return { ok: false, reason: "not_configured" };
      if (!validateEndpoint(endpoint)) return { ok: false, reason: "invalid_endpoint" };
      const probe = await probeBridgeEndpoint(endpoint, params.token, { fetchFn, timeoutMs });
      if (!probe.ok) {
        return {
          ok: false,
          reason: probe.reason,
          ...(probe.detail === undefined ? {} : { detail: probe.detail }),
        };
      }
      const verifiedAt = new Date(now()).toISOString();
      await options.store.updateMany({
        [MUSE_BRIDGE_TOKEN_KEY]: params.token,
        [MUSE_BRIDGE_ENDPOINT_KEY]: endpoint,
        [MUSE_BRIDGE_VERIFIED_AT_KEY]: verifiedAt,
      });
      try {
        await options.onConnected?.(params.token);
      } catch {
        // 连接已经由主动校验确认；下游联动失败（例如 provider 配置不可写）不回滚已保存的桥接凭据。
      }
      return { ok: true, status: await status() };
    },

    async verify(): Promise<KanbanOSMuseBridgeVerifyResult> {
      const stored = await options.store.loadMany([
        MUSE_BRIDGE_TOKEN_KEY,
        MUSE_BRIDGE_ENDPOINT_KEY,
      ]);
      const token = stored[MUSE_BRIDGE_TOKEN_KEY]?.trim() ?? "";
      if (token.length === 0) return { ok: false, reason: "not_connected" };
      const endpoint = normalizeEndpoint(stored[MUSE_BRIDGE_ENDPOINT_KEY]) ?? envEndpoint();
      if (endpoint === undefined) return { ok: false, reason: "not_configured" };
      if (!validateEndpoint(endpoint)) return { ok: false, reason: "invalid_endpoint" };
      const probe = await probeBridgeEndpoint(endpoint, token, { fetchFn, timeoutMs });
      if (!probe.ok) {
        if (probe.reason === "token_rejected") {
          await options.store.updateMany({
            [MUSE_BRIDGE_TOKEN_KEY]: null,
            [MUSE_BRIDGE_VERIFIED_AT_KEY]: null,
          });
        }
        return {
          ok: false,
          reason: probe.reason,
          ...(probe.detail === undefined ? {} : { detail: probe.detail }),
        };
      }
      const verifiedAt = new Date(now()).toISOString();
      await options.store.updateMany({ [MUSE_BRIDGE_VERIFIED_AT_KEY]: verifiedAt });
      return { ok: true, status: await status() };
    },

    async disconnect(): Promise<KanbanOSMuseBridgeStatus> {
      await options.store.updateMany({
        [MUSE_BRIDGE_TOKEN_KEY]: null,
        [MUSE_BRIDGE_ENDPOINT_KEY]: null,
        [MUSE_BRIDGE_VERIFIED_AT_KEY]: null,
      });
      return status();
    },
  };
}

/** 按 env 组装端口；共享凭据库在默认数据目录下，无任何 env 也返回可用的端口。 */
export function createMuseBridgePortFromEnv(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly onConnected?: (token: string) => Promise<void> | void;
  readonly fetchFn?: MuseBridgeFetch;
  readonly store?: Pick<SharedKanbanOSCredentialStore, "loadMany" | "updateMany">;
}): KanbanOSProtocolMuseBridgePort {
  const store =
    options.store ??
    createSharedKanbanOSCredentialStore({ env: { ...options.env } });
  return createMuseBridgePort({
    store,
    env: options.env,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    ...(options.onConnected === undefined ? {} : { onConnected: options.onConnected }),
  });
}
