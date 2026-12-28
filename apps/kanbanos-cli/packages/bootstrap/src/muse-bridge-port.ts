// Muse AI 桥接连接端口（规格：specs/muse-bridge.md）。
// 接受 Muse AI 提供的不透明桥接 token，向桥接端点发起真实的主动校验（GET + Bearer），
// 成功后把 token/端点/校验时间写入共享凭据库；任何结果、错误或日志都不包含 token。
import {
  createMcpTransportFetch,
  type NetworkEgressEnvPolicy,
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
  updateMany(entries: Readonly<Record<string, string | null>>): Promise<unknown>;
}

export type MuseBridgeFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** WebSocket 桥（wss://…/bridge/v1）的最小结构接口；默认用运行时全局 WebSocket，测试可注入假实现。 */
export interface MuseBridgeWebSocket {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export type MuseBridgeWebSocketCtor = new (url: string) => MuseBridgeWebSocket;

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
  /** 未注入 fetchFn 时，默认出口使用的代理/CA 设置。 */
  readonly network?: NetworkEgressEnvPolicy;
  readonly webSocketCtor?: MuseBridgeWebSocketCtor;
  readonly now?: () => number;
  readonly verifyTimeoutMs?: number;
  /** 验证成功后的可选联动（例如 provider-login 链的 personal provider 物化）；失败不影响连接结论。 */
  readonly onConnected?: (token: string) => Promise<void> | void;
}

function normalizeEndpoint(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/** 只接受 http(s)/ws(s) 且不含 userinfo 的端点；返回值仅用于校验。
 * 明文 http/ws 只允许回环目标（本地开发桥），非回环端点必须 https/wss，
 * 避免 Bearer token 经明文请求发送到任意远端 origin。 */
function validateEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
  if (url.username.length > 0 || url.password.length > 0) return false;
  if (url.protocol === "http:" || url.protocol === "ws:") {
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const isLoopback =
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "[::1]" ||
      /^127\.\d+\.\d+\.\d+$/.test(host);
    if (!isLoopback) return false;
  }
  return true;
}

function bridgeClientPlatform(): string {
  const platform = typeof process !== "undefined" ? process.platform : "linux";
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

/**
 * WebSocket 桥校验：握手本身不带凭据（网关对未授权升级也回 101），必须走完
 * connect.challenge → connect(auth.token) → hello-ok 才算 token 被接受；
 * AUTH_TOKEN_MISMATCH 映射为 token_rejected，其余错误响应为 unexpected_response。
 */
function probeWebSocketBridgeEndpoint(
  endpoint: string,
  token: string,
  options: {
    readonly webSocketCtor?: MuseBridgeWebSocketCtor;
    readonly timeoutMs: number;
  },
): Promise<ProbeOutcome> {
  const Ctor = options.webSocketCtor ?? (globalThis.WebSocket as MuseBridgeWebSocketCtor | undefined);
  if (Ctor === undefined) return Promise.resolve({ ok: false, reason: "unreachable", detail: "websocket unavailable" });
  return new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), options.timeoutMs);
    let socket: MuseBridgeWebSocket;
    try {
      socket = new Ctor(endpoint);
    } catch {
      finish({ ok: false, reason: "unreachable" });
      return;
    }
    socket.addEventListener("message", (event) => {
      let msg: {
        type?: string;
        id?: string;
        ok?: boolean;
        event?: string;
        payload?: { nonce?: unknown };
        error?: { code?: unknown; details?: { code?: unknown } };
      };
      try {
        msg = JSON.parse(String(event.data ?? "")) as typeof msg;
      } catch {
        return;
      }
      if (msg.event === "connect.challenge") {
        const nonce = msg.payload?.nonce;
        if (typeof nonce !== "string" || nonce.length === 0) {
          finish({ ok: false, reason: "unexpected_response", detail: "missing nonce" });
          return;
        }
        socket.send(
          JSON.stringify({
            type: "req",
            id: "muse-bridge-connect",
            method: "connect",
            params: {
              auth: { token },
              role: "operator",
              scopes: ["operator.read", "operator.write"],
              minProtocol: 3,
              maxProtocol: 4,
              client: { id: "gateway-client", version: "1.0.0", platform: bridgeClientPlatform(), mode: "backend" },
            },
          }),
        );
        return;
      }
      if (msg.type === "res" && msg.id === "muse-bridge-connect") {
        if (msg.ok === true) {
          finish({ ok: true });
          return;
        }
        const code = msg.error?.details?.code ?? msg.error?.code;
        finish({
          ok: false,
          reason: code === "AUTH_TOKEN_MISMATCH" || code === "UNAUTHORIZED" ? "token_rejected" : "unexpected_response",
          ...(typeof code === "string" ? { detail: code } : {}),
        });
      }
    });
    socket.addEventListener("error", () => finish({ ok: false, reason: "unreachable" }));
    socket.addEventListener("close", () => finish({ ok: false, reason: "unreachable" }));
  });
}

async function probeBridgeEndpoint(
  endpoint: string,
  token: string,
  options: {
    readonly fetchFn: MuseBridgeFetch;
    readonly webSocketCtor?: MuseBridgeWebSocketCtor;
    readonly timeoutMs: number;
  },
): Promise<ProbeOutcome> {
  if (endpoint.startsWith("ws://") || endpoint.startsWith("wss://")) {
    return probeWebSocketBridgeEndpoint(endpoint, token, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetchFn(endpoint, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: controller.signal,
    });
    // 校验只看状态码；释放响应体以免连接滞留到超时（假响应可能无 body）。
    void response.body?.cancel().catch(() => undefined);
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
  // 根因：默认值曾是裸全局 fetch，不认代理与自定义 CA；默认经 Adapter 网络边界发送。
  const fetchFn =
    options.fetchFn ?? createMcpTransportFetch({ env: { ...env }, network: options.network });
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.verifyTimeoutMs ?? MUSE_BRIDGE_VERIFY_TIMEOUT_MS;
  const webSocketCtor = options.webSocketCtor;

  const envEndpoint = (): string | undefined =>
    normalizeEndpoint(env[KANBANOS_MUSE_BRIDGE_URL_ENV]);

  // 端点解析唯一入口：请求覆盖 → 已保存端点 → 环境变量；状态/连接/校验三处共用，避免优先级漂移。
  const resolveEndpoint = (
    storedEndpoint: string | null | undefined,
    override?: string,
  ): string | undefined =>
    normalizeEndpoint(override) ?? normalizeEndpoint(storedEndpoint) ?? envEndpoint();

  const status = async (): Promise<KanbanOSMuseBridgeStatus> => {
    const stored = await options.store.loadMany([
      MUSE_BRIDGE_TOKEN_KEY,
      MUSE_BRIDGE_ENDPOINT_KEY,
      MUSE_BRIDGE_VERIFIED_AT_KEY,
    ]);
    const endpoint = resolveEndpoint(stored[MUSE_BRIDGE_ENDPOINT_KEY]);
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
      const endpoint = resolveEndpoint(stored[MUSE_BRIDGE_ENDPOINT_KEY], params.endpoint);
      if (endpoint === undefined) return { ok: false, reason: "not_configured" };
      if (!validateEndpoint(endpoint)) return { ok: false, reason: "invalid_endpoint" };
      const token = params.token.trim();
      if (token.length === 0) return { ok: false, reason: "token_rejected", detail: "empty token" };
      const probe = await probeBridgeEndpoint(endpoint, token, { fetchFn, webSocketCtor, timeoutMs });
      if (!probe.ok) {
        return {
          ok: false,
          reason: probe.reason,
          ...(probe.detail === undefined ? {} : { detail: probe.detail }),
        };
      }
      const verifiedAt = new Date(now()).toISOString();
      await options.store.updateMany({
        [MUSE_BRIDGE_TOKEN_KEY]: token,
        [MUSE_BRIDGE_ENDPOINT_KEY]: endpoint,
        [MUSE_BRIDGE_VERIFIED_AT_KEY]: verifiedAt,
      });
      try {
        await options.onConnected?.(token);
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
      const endpoint = resolveEndpoint(stored[MUSE_BRIDGE_ENDPOINT_KEY]);
      if (endpoint === undefined) return { ok: false, reason: "not_configured" };
      if (!validateEndpoint(endpoint)) return { ok: false, reason: "invalid_endpoint" };
      const probe = await probeBridgeEndpoint(endpoint, token, { fetchFn, webSocketCtor, timeoutMs });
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
  readonly network?: NetworkEgressEnvPolicy;
  readonly webSocketCtor?: MuseBridgeWebSocketCtor;
  readonly store?: Pick<SharedKanbanOSCredentialStore, "loadMany" | "updateMany">;
}): KanbanOSProtocolMuseBridgePort {
  const store =
    options.store ??
    createSharedKanbanOSCredentialStore({ env: { ...options.env } });
  return createMuseBridgePort({
    store,
    env: options.env,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.webSocketCtor === undefined ? {} : { webSocketCtor: options.webSocketCtor }),
    ...(options.onConnected === undefined ? {} : { onConnected: options.onConnected }),
  });
}
