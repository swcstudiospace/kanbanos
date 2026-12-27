import type { ProviderEndpointRoutingPort, TraceContext } from "@kanbanos/contracts";

const TRACE_HEADER = "x-kanbanos-trace-id";

export type ProviderEndpointRoutingFetch = typeof globalThis.fetch;

export function createProviderEndpointRoutingFetch(options: {
  fetch: ProviderEndpointRoutingFetch;
  routingPort: ProviderEndpointRoutingPort;
  apiKeyId?: string;
}): ProviderEndpointRoutingFetch {
  return async (input, init) => {
    const requestUrl = readRequestUrl(input);
    if (!requestUrl) {
      return await options.fetch(input, init);
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // 配置接口只接受账号 owner 返回的 ID，禁止从模型 PAT 或手工 Key 推导。
    const apiKeyId = options.apiKeyId;
    const decision = await options.routingPort.resolve(requestUrl, {
      ...(apiKeyId ? { apiKeyId } : {}),
      signal: signal ?? undefined,
      trace: readTraceContext(input, init),
    });
    if (!decision.routed) {
      return await options.fetch(input, init);
    }

    // 上游为原 host 钉住的 DNS dispatcher 不能带到改路由后的另一台 host（TLS/地址错配）。
    // init 与 Request 输入上的 dispatcher 都要去掉：Request 作为 init 重建时 undici 会把它拷进新 Request。
    const crossHost = new URL(decision.url).hostname !== new URL(requestUrl).hostname;
    const rewrittenInput = rewriteInput(input, decision.url, crossHost);
    let nextInit = routedRequestInit(input, init, decision.headers);
    if (nextInit && crossHost) {
      const { dispatcher: _pinned, ...rest } = nextInit as RequestInit & { dispatcher?: unknown };
      nextInit = rest;
    }
    return await options.fetch(rewrittenInput, nextInit);
  };
}

/**
 * 把 Request 展开为普通 init（不含 dispatcher）：不经 `new Request(url, request)` 重建，
 * 避免拷走 Request 携带的 dispatcher；流式 body 补上 `duplex: "half"`。
 */
export function plainInitFromRequest(source: Request): RequestInit {
  const body = source.body;
  return {
    method: source.method,
    headers: new Headers(source.headers),
    signal: source.signal,
    redirect: source.redirect,
    credentials: source.credentials,
    cache: source.cache,
    mode: source.mode,
    referrer: source.referrer,
    referrerPolicy: source.referrerPolicy,
    integrity: source.integrity,
    keepalive: source.keepalive,
    ...(body ? { body, duplex: "half" } : {}),
  } as RequestInit;
}

function routedRequestInit(
  input: Parameters<ProviderEndpointRoutingFetch>[0],
  init: Parameters<ProviderEndpointRoutingFetch>[1],
  decisionHeaders: Readonly<Record<string, string>> | undefined,
): Parameters<ProviderEndpointRoutingFetch>[1] {
  const inputHeaders = input instanceof Request ? input.headers : undefined;
  if (!init?.headers && !inputHeaders && !decisionHeaders) {
    return init;
  }
  const headers = new Headers(init?.headers ?? inputHeaders);
  headers.delete("host");
  for (const [name, value] of Object.entries(decisionHeaders ?? {})) {
    headers.set(name, value);
  }
  return { ...init, headers };
}

function readRequestUrl(input: Parameters<ProviderEndpointRoutingFetch>[0]): string | undefined {
  try {
    if (input instanceof Request) {
      return input.url;
    }
    if (input instanceof URL) {
      return input.href;
    }
    return new URL(String(input)).href;
  } catch {
    return undefined;
  }
}

function rewriteInput(
  input: Parameters<ProviderEndpointRoutingFetch>[0],
  targetUrl: string,
  dropDispatcher: boolean,
): Parameters<ProviderEndpointRoutingFetch>[0] {
  if (input instanceof Request) {
    return new Request(targetUrl, dropDispatcher ? plainInitFromRequest(input) : input);
  }
  if (input instanceof URL) {
    return new URL(targetUrl);
  }
  return targetUrl;
}

function readTraceContext(
  input: Parameters<ProviderEndpointRoutingFetch>[0],
  init: Parameters<ProviderEndpointRoutingFetch>[1],
): TraceContext | undefined {
  const traceId = readRequestHeaders(input, init).get(TRACE_HEADER)?.trim();
  return traceId ? { traceId: traceId as TraceContext["traceId"] } : undefined;
}

function readRequestHeaders(
  input: Parameters<ProviderEndpointRoutingFetch>[0],
  init: Parameters<ProviderEndpointRoutingFetch>[1],
): Headers {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
}
