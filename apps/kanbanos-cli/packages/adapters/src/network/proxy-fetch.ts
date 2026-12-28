import http from "node:http";
import https from "node:https";
import { getIpAddressVersion, getPublicEgressIpBlockReason } from "@kanbanos/contracts";
import { ProxyAgent } from "proxy-agent";
import {
  loadTlsCaBundle,
  resolveProxyUrlForRequest,
  resolveTlsCaCertFile,
} from "./http-config.js";
import { readIncomingResponse, toWebResponse } from "./incoming-response.js";

export type NetworkFetch = typeof globalThis.fetch;

interface NetworkProxyFetchOptions {
  caCertFile?: string;
  /** 该 origin 不经代理（调用方配置的本机/私网本地供应商）；loopback 目标总是直连，无需声明。 */
  directOrigin?: string;
  env?: Record<string, string | undefined>;
  fetch?: NetworkFetch;
  httpProxy?: string;
  noProxy?: string;
  /** F-8: explicit opt-in to proxy loopback targets (e.g. a local mitmproxy
   * on loopback); loopback is direct by default. */
  proxyLoopback?: boolean;
}

interface NormalizedFetchRequest {
  body?: Buffer;
  headers: Headers;
  method: string;
  signal?: AbortSignal | null;
  url: URL;
}

interface PinnedDispatcherAddress {
  address: string;
  family: number;
}

/** 钉住 dispatcher → 出口校验过的地址；经代理发送时据此连到校验地址，而不是交给代理重新解析 host。 */
const pinnedDispatcherAddresses = new WeakMap<object, readonly PinnedDispatcherAddress[]>();

/** 创建 DNS 钉住 dispatcher 的一方登记其校验地址，代理路径才能兑现同一钉住。 */
export function registerPinnedDispatcherAddresses(
  dispatcher: object,
  addresses: readonly PinnedDispatcherAddress[],
): void {
  pinnedDispatcherAddresses.set(dispatcher, addresses);
}

export function createNetworkProxyFetch(options: NetworkProxyFetchOptions): NetworkFetch {
  const directFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  if (!hasNetworkFetchPolicy(options)) {
    return directFetch;
  }

  let tlsCaBundle: (string | Buffer)[] | undefined;
  let tlsCaBundleLoaded = false;

  const getTlsCaBundle = (): (string | Buffer)[] | undefined => {
    if (!tlsCaBundleLoaded) {
      tlsCaBundle = loadTlsCaBundle(options);
      tlsCaBundleLoaded = true;
    }
    return tlsCaBundle;
  };

  return async (input, init) => {
    const requestUrl = readFetchInputUrl(input);
    if (!requestUrl || (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:")) {
      return directFetch(input, init);
    }

    // 根因：此前 loopback 也按代理规则解析，localhost 的钉住无法经代理兑现而整体失败，
    // 字面量 loopback 则把提示词和密钥发给代理（代理连到的是它自己的 loopback）。
    // 修复：loopback 与调用方声明的本地 origin 一律直连。
    const proxyUrl =
      requestUrl.origin === options.directOrigin ||
      (options.proxyLoopback !== true && isLoopbackHost(requestUrl.hostname))
        ? undefined
        : resolveProxyUrlForRequest(requestUrl, options);
    const caCertFile = resolveTlsCaCertFile(options);
    // 带 DNS 钉住 dispatcher 的直连请求不能改走自建 Agent（会重新解析 DNS）；
    // 创建 dispatcher 的一方负责把自定义 CA 带进连接参数。
    const dispatcher = (init as { dispatcher?: unknown } | undefined)?.dispatcher;
    const pinned = dispatcher !== undefined;
    if (!proxyUrl && (pinned || !caCertFile)) {
      return directFetch(input, init);
    }

    // 根因：此前配置代理时直接丢弃钉住，代理按域名重新解析并建连，出口校验与实际连接之间可被
    // DNS rebinding 绕过。修复：经代理隧道连到出口校验过的地址（TLS SNI/证书仍用原 host），
    // 兑现不了钉住时失败关闭，不退回未钉住的代理请求。
    const pinnedAddresses = pinned
      ? resolveProxyPinnedAddresses(dispatcher, requestUrl, proxyUrl)
      : undefined;
    const request = await normalizeFetchRequest(input, init);
    return fetchWithAgent(request, {
      ca: caCertFile ? getTlsCaBundle() : undefined,
      pinnedAddresses,
      proxyUrl,
    });
  };
}

function hasNetworkFetchPolicy(options: NetworkProxyFetchOptions): boolean {
  return Boolean(options.caCertFile || options.env || options.httpProxy || options.noProxy);
}

function isLoopbackHost(hostname: string): boolean {
  // F-4: strip brackets/trailing dots BEFORE IP classification so
  // `127.0.0.1.` is recognised; contracts helpers canonicalise
  // shorthand IPv4 forms (`0177.0.0.1`, `0x7f000001`) themselves.
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (getIpAddressVersion(host) === 0) return false;
  // F-4: unspecified addresses (0.0.0.0/8, ::) are this-machine too —
  // proxying them would reach the proxy's own loopback, so direct.
  const reason = getPublicEgressIpBlockReason(host)?.reason ?? "";
  return reason.startsWith("loopback") || reason.startsWith("unspecified");
}

function resolveProxyPinnedAddresses(
  dispatcher: unknown,
  url: URL,
  proxyUrl: string | undefined,
): string[] {
  const addresses =
    typeof dispatcher === "object" && dispatcher !== null
      ? pinnedDispatcherAddresses.get(dispatcher)
      : undefined;
  // F-5: order IPv4 first (a proxy may lack IPv6 egress) but keep the
  // rest as fallbacks — fetchWithAgent tries each validated address
  // in turn instead of letting one dead IPv4 fail every request.
  const ordered = [
    ...(addresses?.filter((entry) => entry.family === 4) ?? []),
    ...(addresses?.filter((entry) => entry.family !== 4) ?? []),
  ].map((entry) => entry.address);
  // 只有 SOCKS 代理保证连到给定地址：其余代理转发明文 http 时按 Host 头拼绝对 URI、自行解析域名；
  // PAC（pac+*）还会拿钉住的 IP 而非域名做规则判断，并可能返回 HTTP 代理。两者都失败关闭。
  const proxyProtocol = proxyUrl ? new URL(proxyUrl).protocol : "";
  const proxyResolvesHost =
    proxyProtocol.startsWith("pac+") ||
    (url.protocol === "http:" && !proxyProtocol.startsWith("socks"));
  if (ordered.length === 0 || proxyResolvesHost) {
    throw new Error(`代理无法兑现供应商请求 DNS 钉住: ${url.protocol}//${url.host}`);
  }
  return ordered;
}

function readFetchInputUrl(input: Parameters<NetworkFetch>[0]): URL | undefined {
  try {
    if (input instanceof URL) {
      return input;
    }
    if (input instanceof Request) {
      return new URL(input.url);
    }
    return new URL(String(input));
  } catch {
    return undefined;
  }
}

async function normalizeFetchRequest(
  input: Parameters<NetworkFetch>[0],
  init: Parameters<NetworkFetch>[1],
): Promise<NormalizedFetchRequest> {
  const request = new Request(input, init);
  const method = request.method.toUpperCase();
  const arrayBuffer =
    method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
  const body = arrayBuffer && arrayBuffer.byteLength > 0 ? Buffer.from(arrayBuffer) : undefined;

  return {
    body,
    headers: request.headers,
    method,
    // 临时 Request 的 controller 可被 GC，不能把其从属 signal 留作取消来源。
    signal:
      init?.signal !== undefined
        ? init.signal
        : input instanceof Request
          ? input.signal
          : undefined,
    url: new URL(request.url),
  };
}

function fetchWithAgent(
  request: NormalizedFetchRequest,
  options: { ca?: (string | Buffer)[]; pinnedAddresses?: string[]; proxyUrl?: string },
): Promise<Response> {
  // F-5: try each validated pinned address (IPv4 first) until one
  // establishes the tunnel; a failure before response headers falls
  // through to the next family instead of failing every request.
  const addresses = options.pinnedAddresses?.length ? options.pinnedAddresses : [undefined];
  const attempt = async (index: number): Promise<Response> => {
    try {
      return await attemptFetchWithAgent(request, {
        ...options,
        pinnedAddress: addresses[index],
      });
    } catch (error) {
      if (request.signal?.aborted || index + 1 >= addresses.length) {
        throw error;
      }
      return attempt(index + 1);
    }
  };
  return attempt(0);
}

function attemptFetchWithAgent(
  request: NormalizedFetchRequest,
  options: { ca?: (string | Buffer)[]; pinnedAddress?: string; proxyUrl?: string },
): Promise<Response> {
  const transport = request.url.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const signal = request.signal ?? undefined;
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }

    let settled = false;
    let responseMessage: http.IncomingMessage | undefined;
    let clientRequest: http.ClientRequest | undefined;

    const cleanupAll = (): void => {
      signal?.removeEventListener("abort", onAbort);
      clientRequest?.off("close", onRequestClose);
      responseMessage?.off("close", cleanupAll);
      responseMessage?.off("error", onResponseError);
    };
    const rejectOnce = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanupAll();
      reject(error);
    };
    const onRequestError = (error: Error): void => {
      rejectOnce(error);
    };
    const onRequestClose = (): void => {
      if (!responseMessage && settled) cleanupAll();
    };
    const onResponseError = (): void => {
      // The web Response body receives the stream error through Readable.toWeb;
      // this listener only prevents Node from treating abort destroy as unhandled.
    };
    const onAbort = (): void => {
      const error = abortReason(signal);
      responseMessage?.destroy(error);
      clientRequest?.destroy(error);
      if (!settled) {
        settled = true;
        reject(error);
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    clientRequest = transport.request(
      {
        agent: createRequestAgent(request.url, {
          ...options,
          servername: options.pinnedAddress ? request.url.hostname : undefined,
          signal,
        }),
        // 钉住时连接目标换成校验地址，Host 头与 TLS servername 保持原 host（虚拟主机与证书校验）。
        headers: {
          ...(options.pinnedAddress ? { host: request.url.host } : {}),
          ...headersToOutgoing(request.headers),
        },
        hostname: options.pinnedAddress ?? request.url.hostname,
        ...(options.pinnedAddress ? { servername: request.url.hostname } : {}),
        method: request.method,
        path: `${request.url.pathname}${request.url.search}`,
        port: request.url.port || undefined,
        protocol: request.url.protocol,
      },
      (message) => {
        responseMessage = message;
        responseMessage.once("close", cleanupAll);
        responseMessage.once("error", onResponseError);
        // 回调里抛出的东西没人接得住、会打死整个 agent 进程（network/incoming-response.ts）：
        // 表示不了的状态码只让这一次请求失败。
        let response: Response;
        try {
          response = toWebResponse(readIncomingResponse(message));
        } catch (error) {
          message.destroy();
          rejectOnce(error);
          return;
        }
        settled = true;
        resolve(response);
      },
    );

    // 响应读完后 MCP 会立即取消代理连接，底层 socket 与 TLS 可在请求 close 后各转发一次错误。
    // 监听随请求对象回收，不能提前移除或只监听一次，否则单次 MCP 失败会带崩 Agent。
    clientRequest.on("error", onRequestError);
    clientRequest.once("close", onRequestClose);
    clientRequest.end(request.body);
  });
}

function abortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }

  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function createRequestAgent(
  url: URL,
  options: {
    ca?: (string | Buffer)[];
    proxyUrl?: string;
    servername?: string;
    signal?: AbortSignal;
  },
): http.Agent | https.Agent | ProxyAgent {
  if (options.proxyUrl) {
    const agent = new ProxyAgent({
      ca: options.ca,
      // CONNECT 返回前 socket 尚未归属 ClientRequest，取消必须抵达建连层。
      signal: options.signal,
      getProxyForUrl: () => options.proxyUrl ?? "",
      httpsAgent:
        options.ca || options.servername
          ? new https.Agent({ ca: options.ca, servername: options.servername })
          : undefined,
    }) as unknown as http.Agent & {
      createConnection: (...args: unknown[]) => unknown;
    };
    // F-1: for a pinned proxied HTTPS request the CONNECT authority is
    // the validated IP, so the TLS SNI/certificate name must be forced
    // to the original hostname at the agent layer — the top-level
    // `servername` on transport.request does not survive the
    // proxy-agent/node-tls path. Inject it into the createConnection
    // options the proxy agent forwards to the TLS handshake.
    if (options.servername) {
      const servername = options.servername;
      const originalCreateConnection = agent.createConnection.bind(agent);
      agent.createConnection = (...args: unknown[]) => {
        const connectOptions = args[1];
        if (connectOptions && typeof connectOptions === "object") {
          (connectOptions as Record<string, unknown>).servername = servername;
        }
        return originalCreateConnection(...args);
      };
    }
    return agent;
  }

  if (url.protocol === "https:") {
    return new https.Agent({ ca: options.ca });
  }
  return new http.Agent();
}

function headersToOutgoing(headers: Headers): http.OutgoingHttpHeaders {
  const outgoing: http.OutgoingHttpHeaders = {};
  headers.forEach((value, key) => {
    outgoing[key] = value;
  });
  return outgoing;
}
