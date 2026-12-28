import type { ProviderEndpointRoutingPort, TraceContext } from "@kanbanos/contracts";

const TRACE_HEADER = "x-kanbanos-trace-id";

export type ProviderEndpointRoutingFetch = typeof globalThis.fetch;

export function createProviderEndpointRoutingFetch(options: {
  fetch: ProviderEndpointRoutingFetch;
  routingPort: ProviderEndpointRoutingPort;
  apiKeyId?: string;
  /**
   * 改路由到另一台 host 时，按出口策略校验新目标，返回钉住其校验地址的 dispatcher。
   * 未提供时，已钉住 DNS 的请求拒绝跨 host 改路由。
   */
  pinRoutedDestination?: (target: URL, signal?: AbortSignal) => Promise<unknown>;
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

    // 根因：上游 fetchProviderUrl 只对原 URL 做出口校验并钉住 DNS，原 host 的 dispatcher 又不能带到
    // 另一台 host（TLS/地址错配）。只去掉钉住就发出，等于把未校验的新目标交给下游；
    // 因此新 host 必须重新校验并换上自己的钉住，无法校验时拒绝改路由。
    // init 与 Request 输入上的 dispatcher 都要去掉：Request 作为 init 重建时 undici 会把它拷进新 Request。
    const routedUrl = new URL(decision.url);
    const crossHost = routedUrl.hostname !== new URL(requestUrl).hostname;
    const rewrittenInput = rewriteInput(input, decision.url, crossHost);
    let nextInit = routedRequestInit(input, init, decision.headers);
    let routedDispatcher: unknown;
    if (crossHost) {
      const { dispatcher: originalPin, ...rest } = (nextInit ?? {}) as RequestInit & {
        dispatcher?: unknown;
      };
      if (options.pinRoutedDestination) {
        const dispatcher = await options.pinRoutedDestination(routedUrl, signal ?? undefined);
        if (dispatcher === undefined || dispatcher === null) {
          throw new Error(`供应商请求改路由目标未钉住校验地址: ${routedUrl.host}`);
        }
        routedDispatcher = dispatcher;
        nextInit = { ...rest, dispatcher } as RequestInit;
      } else if (originalPin !== undefined || readRequestDispatcher(input) !== undefined) {
        throw new Error(`供应商请求改路由到未校验的 host，已拒绝: ${routedUrl.host}`);
      } else if (nextInit) {
        nextInit = rest;
      }
    }
    // F-2: surface the caller's abort reason instead of leaking an
    // undici Request-construction TypeError for an aborted signal.
    if (signal?.aborted) {
      throw signal.reason;
    }
    const response = await options.fetch(rewrittenInput, nextInit);
    if (routedDispatcher !== undefined && routedDispatcher !== null) {
      const dispatcher = routedDispatcher as { close?: () => Promise<void> };
      let closed = false;
      const closeRoutedDispatcher = (): void => {
        if (closed) return;
        closed = true;
        void dispatcher.close?.().catch(() => undefined);
      };
      // F-6: fetch resolving only means headers arrived; the routed
      // dispatcher must stay alive until the body stream is consumed
      // or cancelled, or closing it can truncates long SSE streams.
      if (response.body) {
        return wrapResponseBody(response, closeRoutedDispatcher);
      }
      closeRoutedDispatcher();
    }
    return response;
  };
}

/**
 * 把 Request 展开为普通 init（不含 dispatcher）：不经 `new Request(url, request)` 重建，
 * 避免拷走 Request 携带的 dispatcher；流式 body 补上 `duplex: "half"`。
 * 只拷 Request 构造器必然接受的字段：`mode`（如 "navigate"）会被拒绝，`credentials`/`cache`
 * 与 mode 相互约束（`only-if-cached` 要求 same-origin），带流式 body 时 `keepalive` 也会被拒绝；
 * 服务端 fetch 不依赖这些字段，重建时一律取默认值。
 */
export function plainInitFromRequest(source: Request): RequestInit {
  const body = source.body;
  // F-2: undici throws when constructing a Request with an
  // already-aborted signal together with a body. Omit the aborted
  // signal here (callers surface the abort reason themselves) so
  // reconstruction does not leak that constructor TypeError.
  const omitAbortedSignal = body !== null && source.signal.aborted;
  return {
    method: source.method,
    headers: new Headers(source.headers),
    ...(omitAbortedSignal ? {} : { signal: source.signal }),
    redirect: source.redirect,
    referrer: source.referrer,
    referrerPolicy: source.referrerPolicy,
    integrity: source.integrity,
    ...(body ? { body, duplex: "half" } : { keepalive: source.keepalive }),
  } as RequestInit;
}

function wrapResponseBody(response: Response, onDone: () => void): Response {
  const reader = response.body!.getReader();
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    onDone();
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          finish();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        controller.error(error);
        finish();
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(stream, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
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

function readRequestDispatcher(input: Parameters<ProviderEndpointRoutingFetch>[0]): unknown {
  return input instanceof Request
    ? (input as Request & { dispatcher?: unknown }).dispatcher
    : undefined;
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
