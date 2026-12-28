import http from "node:http";
import https from "node:https";
import { getIpAddressVersion, getPublicEgressIpBlockReason } from "@kanbanos/contracts";
import { ProxyAgent } from "proxy-agent";
import {
  Agent as UndiciAgent,
  ProxyAgent as UndiciProxyAgent,
  WebSocket as UndiciWebSocket,
  type Dispatcher,
} from "undici";
import {
  loadTlsCaBundle,
  resolveProxyUrlForRequest,
  resolveTlsCaCertFile,
} from "./http-config.js";
import { readIncomingResponse, toWebResponse } from "./incoming-response.js";
import type { NetworkEgressEnvPolicy } from "./subprocess-env.js";

export type NetworkFetch = typeof globalThis.fetch;

interface NetworkProxyFetchOptions {
  caCertFile?: string;
  /** 该 origin 不经代理（调用方配置的本机/私网本地供应商）；loopback 目标总是直连，无需声明。 */
  directOrigin?: string;
  env?: Record<string, string | undefined>;
  fetch?: NetworkFetch;
  httpProxy?: string;
  noProxy?: string;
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
      requestUrl.origin === options.directOrigin || isLoopbackHost(requestUrl.hostname)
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
    const pinnedAddress = pinned
      ? resolveProxyPinnedAddress(dispatcher, requestUrl, proxyUrl)
      : undefined;
    const request = await normalizeFetchRequest(input, init);
    return fetchWithAgent(request, {
      ca: caCertFile ? getTlsCaBundle() : undefined,
      pinnedAddress,
      proxyUrl,
    });
  };
}

/**
 * 按代理 / CA 设置建连的 WebSocket 构造器，与 createNetworkProxyFetch 同一套规则。
 * 根因：运行时全局 WebSocket 不认配置的代理与自定义 CA。
 * 代理只支持 undici ProxyAgent 认得的协议；不支持的代理让构造抛错，不退回直连。
 */
export function createNetworkWebSocketCtor(options: {
  env?: Record<string, string | undefined>;
  network?: NetworkEgressEnvPolicy;
}): new (url: string) => UndiciWebSocket {
  const policy = {
    env: options.env ?? process.env,
    httpProxy: options.network?.httpProxy,
    noProxy: options.network?.noProxy,
    caCertFile: options.network?.caCertFile,
  };
  const dispatcherFor = (url: URL): Dispatcher | undefined => {
    // 代理规则按 http(s) 解析，ws/wss 先换成对应协议。
    const httpUrl = new URL(url.href.replace(/^ws/i, "http"));
    const proxyUrl = isLoopbackHost(url.hostname)
      ? undefined
      : resolveProxyUrlForRequest(httpUrl, policy);
    const ca = loadTlsCaBundle(policy);
    if (proxyUrl) {
      // 根因：undici 只认 socks5/socks，socks5h 会让构造抛错；它的 SOCKS 通道本来就由代理解析域名。
      const uri = proxyUrl.replace(/^socks5h:/i, "socks5:");
      return new UndiciProxyAgent({ uri, requestTls: { ca }, proxyTls: { ca } });
    }
    return ca ? new UndiciAgent({ connect: { ca } }) : undefined;
  };
  return class NetworkWebSocket extends UndiciWebSocket {
    constructor(url: string) {
      super(url, { dispatcher: dispatcherFor(new URL(url)) });
    }
  };
}

function hasNetworkFetchPolicy(options: NetworkProxyFetchOptions): boolean {
  return Boolean(options.caCertFile || options.env || options.httpProxy || options.noProxy);
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  return (
    getIpAddressVersion(host) !== 0 &&
    (getPublicEgressIpBlockReason(host)?.reason.startsWith("loopback") ?? false)
  );
}

function resolveProxyPinnedAddress(
  dispatcher: unknown,
  url: URL,
  proxyUrl: string | undefined,
): string {
  const addresses =
    typeof dispatcher === "object" && dispatcher !== null
      ? pinnedDispatcherAddresses.get(dispatcher)
      : undefined;
  // 根因：解析结果按 verbatim 顺序常以 IPv6 开头，代理没有 IPv6 出口时固定取首个会让请求全部失败。
  // 代理路径只能给一个连接目标，优先取 IPv4。
  const address = (addresses?.find((entry) => entry.family === 4) ?? addresses?.[0])?.address;
  // 只有 SOCKS 代理保证连到给定地址：其余代理转发明文 http 时按 Host 头拼绝对 URI、自行解析域名；
  // PAC（pac+*）还会拿钉住的 IP 而非域名做规则判断，并可能返回 HTTP 代理。两者都失败关闭。
  const proxyProtocol = proxyUrl ? new URL(proxyUrl).protocol : "";
  const proxyResolvesHost =
    proxyProtocol.startsWith("pac+") ||
    (url.protocol === "http:" && !proxyProtocol.startsWith("socks"));
  if (!address || proxyResolvesHost) {
    throw new Error(`代理无法兑现供应商请求 DNS 钉住: ${url.protocol}//${url.host}`);
  }
  return address;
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
        agent: createRequestAgent(request.url, { ...options, signal }),
        // 钉住时连接目标换成校验地址，Host 头与 TLS servername 保持原 host（虚拟主机与证书校验）。
        headers: {
          ...(options.pinnedAddress ? { host: request.url.host } : {}),
          ...headersToOutgoing(request.headers),
        },
        // IPv6 字面量的 URL.hostname 带方括号，原样交给 http.request 会被当域名解析（ENOTFOUND）。
        hostname: options.pinnedAddress ?? request.url.hostname.replace(/^\[|\]$/g, ""),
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
  options: { ca?: (string | Buffer)[]; proxyUrl?: string; signal?: AbortSignal },
): http.Agent | https.Agent | ProxyAgent {
  if (options.proxyUrl) {
    return new ProxyAgent({
      ca: options.ca,
      // CONNECT 返回前 socket 尚未归属 ClientRequest，取消必须抵达建连层。
      signal: options.signal,
      getProxyForUrl: () => options.proxyUrl ?? "",
      httpsAgent: options.ca ? new https.Agent({ ca: options.ca }) : undefined,
    }) as unknown as http.Agent;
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
