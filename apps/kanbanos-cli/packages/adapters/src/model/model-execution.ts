import { withoutRequestVerificationHeaders } from "@kanbanos/shared";
/* eslint-disable max-lines -- AI SDK 模型执行装配集中维护 provider factory、鉴权和网络错误适配，拆分会让状态同步更脆弱。 */
// ============================================================
// Vercel AI SDK model execution
// ============================================================

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import {
  compileModelOptionMaps,
  type CompiledModelOptionMaps,
  type ModelOptionValues,
} from "@kanbanos/model-option-map";
import {
  getIpAddressVersion,
  getPublicEgressIpBlockReason,
  type Logger,
  type ModelId,
  type ModelProviderId,
  type ModelRequestAuth,
  type ProviderEndpointRoutingPort,
} from "@kanbanos/contracts";
import {
  assertValidPersistedLocalBaseUrl,
  fetchProviderUrl,
  type RegistryProviderConfig,
} from "@kanbanos/provider";
import { withOpenRouterAttributionHeaders } from "@kanbanos/shared";
import {
  assertPublicEgressDestination,
  defaultPublicDnsLookup,
  getBlockedHostnameReason,
} from "../http/public-egress-policy.js";
import { createAnthropicCompatFetch } from "./anthropic-stream-compat.js";
import { readStreamTextWithin } from "./wire-readers.js";
import { createGitLabDuoFetch } from "./gitlab-duo-fetch.js";
import { createOpenAICodexFetch } from "./openai-codex-fetch.js";
import { createAzureOpenAIResponsesFetch, stripAzureAssistantTextForToolsEnabled } from "./azure-openai-fetch.js";
import { createBedrockConverseFetch } from "./bedrock-converse-fetch.js";
import { createGoogleVertexFetch, createKiroFetch, stripVertexAssistantTextForToolsEnabled } from "./vertex-kiro-fetch.js";
import { createModelRequestSecurityState } from "./request-security-edition/index.js";
import type { ModelRequestSecurityState, ModelRequestSecurityPort } from "./request-security.js";
import { createOpenAIResponsesJsonCompatFetch } from "./openai-responses-json-compat.js";
import { createModelOptionMapFetch, type RawRequestBodyCapture } from "./model-option-map-fetch.js";
import {
  createNetworkProxyFetch,
  registerPinnedDispatcherAddresses,
} from "../network/proxy-fetch.js";
import { loadTlsCaBundle } from "../network/http-config.js";
import {
  createProviderEndpointRoutingFetch,
  plainInitFromRequest,
} from "./provider-endpoint-routing-fetch.js";
import { normalizeModelTlsFailure } from "./failure-tls.js";
import {
  mergeModelRequestHeaders,
  withoutModelAuthHeaders,
  withoutContextOwnedModelHeaders,
} from "./model-request-headers.js";

export type AiSdkProviderKind = "openai" | "anthropic" | "openai-compatible" | "google";

/** Google 两个协议共用 `kind: "google"`，由 providerOptions.apiFormat 区分；见 google-gemini-protocols.md §2。 */
export const GOOGLE_INTERACTIONS_API_FORMAT = "google-interactions";
export const GOOGLE_GENERATIVE_AI_API_FORMAT = "google-generative-ai";

const OPENAI_ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";

export type EnvRecord = Record<string, string | undefined>;

interface AiSdkProviderConfig {
  access: RegistryProviderConfig["access"];
  kind: AiSdkProviderKind;
  apiKey?: string;
  baseURL: string;
  headers?: Record<string, string>;
  providerOptions?: Record<string, unknown>;
  name?: string;
  /** 发布内容里的 baseUrl（非 Personal 配置），目的地固定的信任锚。 */
  trustedBaseUrl?: string;
}

export interface AiSdkModelExecutionConfig {
  /** 执行环境提供的默认来源信息，不属于 Provider 持久化配置。 */
  defaultHeaders?: Readonly<Record<string, string>>;
  endpointRoutingPort?: ProviderEndpointRoutingPort;
  env?: EnvRecord;
  network?: AiSdkNetworkConfig;
}

export interface AiSdkModelExecutionOptions {
  requestSecurityState?: ModelRequestSecurityState;
  logger?: Logger;
  transport?: ProviderFetch;
  /** 在代理和 CA 解析之后旁路观测，不替换产品网络策略。 */
  observeTransport?: (transport: ProviderFetch) => ProviderFetch;
}

export interface AiSdkNetworkConfig {
  caCertFile?: string;
  httpProxy?: string;
  noProxy?: string;
}

export interface AiSdkResolvedModel {
  baseURL?: string;
  headers?: Record<string, string>;
  providerId: ModelProviderId;
  modelId: ModelId;
  model: LanguageModel;
  providerKind: AiSdkProviderKind;
  providerOptions?: Record<string, unknown>;
  rawRequestBodyCapture?: RawRequestBodyCapture;
  requestObservations?: ModelRequestSecurityPort;
  /** 每次 resolveRequest 独立持有，不能跨并发请求或重试共享。 */
  streamTiming?: { firstContentAt?: number };
}

export interface AiSdkBoundModelResolution {
  readonly resolved: AiSdkResolvedModel;
  resolveRequest(input: {
    readonly options: ModelOptionValues;
    readonly requestAuth?: ModelRequestAuth;
  }): AiSdkResolvedModel;
}

type LanguageModelFactory = (modelId: string) => LanguageModel;
type ProviderFetch = typeof globalThis.fetch;
type ProviderCode = string | number;

export interface ProviderBusinessErrorFetchOptions {
  caCertFile?: string;
  endpointRoutingPort?: ProviderEndpointRoutingPort;
  env?: EnvRecord;
  providerId: string;
  providerKind: AiSdkProviderKind;
  streamTiming?: { firstContentAt?: number };
  fetch?: ProviderFetch;
  httpProxy?: string;
  noProxy?: string;
}

export interface ProviderBusinessErrorOptions {
  providerCode?: ProviderCode;
  providerId: string;
  providerKind: AiSdkProviderKind;
  providerMessage?: string;
  providerRequestId?: string;
  responseBodySummary?: Record<string, unknown>;
  responseHeaders?: Record<string, string>;
  responseStatus?: number;
  statusCode?: number;
}

export class ProviderBusinessError extends Error {
  readonly code = "PROVIDER_BUSINESS_ERROR";
  readonly isProviderBusinessError = true;
  readonly providerCode?: ProviderCode;
  readonly providerId: string;
  readonly providerKind: AiSdkProviderKind;
  readonly providerMessage?: string;
  readonly providerRequestId?: string;
  readonly responseBodySummary?: Record<string, unknown>;
  readonly responseHeaders?: Record<string, string>;
  readonly responseStatus?: number;
  readonly statusCode?: number;

  constructor(options: ProviderBusinessErrorOptions) {
    const providerMessage =
      normalizeProviderMessage(options.providerMessage) ?? "Provider returned a business error.";
    super(providerMessage);
    this.name = "ProviderBusinessError";
    this.providerCode = options.providerCode;
    this.providerId = options.providerId;
    this.providerKind = options.providerKind;
    this.providerMessage = providerMessage;
    this.providerRequestId = options.providerRequestId;
    this.responseBodySummary = options.responseBodySummary;
    this.responseHeaders = options.responseHeaders;
    this.responseStatus = options.responseStatus;
    this.statusCode = options.statusCode;
  }
}

export function isProviderBusinessError(error: unknown): error is ProviderBusinessError {
  if (error instanceof ProviderBusinessError) {
    return true;
  }

  const record = asRecord(error);
  return record?.isProviderBusinessError === true && record.name === "ProviderBusinessError";
}

const MAX_BUSINESS_ERROR_BODY_CHARS = 64_000;
const MAX_PROVIDER_MESSAGE_CHARS = 1_000;
const PROVIDER_BUSINESS_ERROR_BODY_CLEANUP_TIMEOUT_MS = 1_000;
const PROVIDER_BUSINESS_ERROR_WRAPPER_CODE = "PROVIDER_BUSINESS_ERROR";
const SSE_FRAME_SEPARATOR_PATTERN = /\r\n\r\n|\n\n|\r\r/;
const AUTHORIZATION_HEADER_NAME = "Authorization";

// Literal specifier so bundlers/static checks resolve undici at build time
// (declared dependency). The promise is cached so the pinned dispatcher Agent
// (createPinnedDispatcher) and the fetch that honors it (pinAwareFetch) always
// come from one undici module instance.
let undiciModule:
  | Promise<{
      Agent: new (options: unknown) => unknown;
      fetch: (input: string, init?: RequestInit) => Promise<Response>;
    }>
  | undefined;
const loadUndici = () =>
  (undiciModule ??= import("undici") as unknown as Promise<{
    Agent: new (options: unknown) => unknown;
    fetch: (input: string, init?: RequestInit) => Promise<Response>;
  }>);

/** 缺省底层出口：带钉住 dispatcher 的请求必须用同源 undici（global fetch 不认 npm 版 Agent）。 */
const pinAwareFetch: ProviderFetch = async (input, init) =>
  (init as { dispatcher?: unknown } | undefined)?.dispatcher !== undefined
    ? (await loadUndici()).fetch(input as string, init)
    : globalThis.fetch(input, init);

export class AiSdkModelExecution {
  private readonly env: EnvRecord;
  private readonly defaultHeaders: Record<string, string>;
  private readonly network: AiSdkNetworkConfig;
  private readonly endpointRoutingPort?: ProviderEndpointRoutingPort;
  private readonly logger?: Logger;
  private readonly baseTransport?: ProviderFetch;
  private readonly observeTransport?: AiSdkModelExecutionOptions["observeTransport"];
  private readonly providerTransports = new Map<string, ProviderFetch>();
  private readonly requestSecurity: ModelRequestSecurityPort;

  constructor(config: AiSdkModelExecutionConfig = {}, options: AiSdkModelExecutionOptions = {}) {
    this.env = config.env ?? process.env;
    this.defaultHeaders = { ...config.defaultHeaders };
    this.network = { ...config.network };
    this.endpointRoutingPort = config.endpointRoutingPort;
    this.logger = options.logger;
    this.baseTransport = options.transport;
    this.observeTransport = options.observeTransport;
    this.requestSecurity = (
      options.requestSecurityState ?? createModelRequestSecurityState()
    ).createExecution({ logger: options.logger });
  }

  /**
   * 固定一个 Model 创建时使用的 Provider 静态事实。
   *
   * 请求期鉴权只覆盖 API Key 与 Header；Registry 后续热更新不会让已经创建的
   * Model 静默切换 Endpoint、协议、Provider Options 或 SDK Factory。
   */
  bindModel(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly providerTrustedBaseUrl?: string;
    readonly supportsJsonSchemaOutput: boolean;
    readonly optionSpecs: {
      readonly reasoningLevel: { readonly map: string };
      readonly maxOutputTokens: { readonly map: string };
    };
  }): AiSdkBoundModelResolution {
    const snapshot = this.captureModelSnapshot(input);
    const optionMaps = compileModelOptionMaps(input.optionSpecs);
    return {
      // 这里只构造不执行请求的基础 Model；真正请求必须通过 resolveRequest 绑定完整 options。
      resolved: this.resolveSnapshot(snapshot, undefined, undefined, undefined),
      resolveRequest: ({ options, requestAuth }) =>
        this.resolveSnapshot(snapshot, requestAuth, optionMaps, options),
    };
  }

  private captureModelSnapshot(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly providerTrustedBaseUrl?: string;
    readonly supportsJsonSchemaOutput: boolean;
  }): AiSdkModelSnapshot {
    const configuredProvider = toAiSdkProviderConfig(input.providerId, input.providerConfig);
    configuredProvider.trustedBaseUrl = input.providerTrustedBaseUrl;
    // 重构后模型 SDK 曾只接到用户 Header，漏掉版本和站点归因；在公共绑定边界恢复，
    // 不依赖签名成功，不给各业务重复补头，也不修改 Provider 或已绑定 Model 的配置。
    configuredProvider.headers = mergeModelRequestHeaders(
      withOpenRouterAttributionHeaders(this.defaultHeaders, configuredProvider.baseURL),
      configuredProvider.headers,
    );
    const apiKey = this.resolveApiKey(configuredProvider);
    return {
      providerConfig: {
        ...configuredProvider,
        ...(apiKey ? { apiKey } : {}),
        ...(configuredProvider.headers ? { headers: { ...configuredProvider.headers } } : {}),
        ...(configuredProvider.providerOptions
          ? { providerOptions: { ...configuredProvider.providerOptions } }
          : {}),
      },
      providerId: input.providerId as ModelProviderId,
      modelId: input.modelId as ModelId,
      supportsJsonSchemaOutput: input.supportsJsonSchemaOutput,
    };
  }

  private resolveSnapshot(
    snapshot: AiSdkModelSnapshot,
    requestAuth: ModelRequestAuth | undefined,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
  ): AiSdkResolvedModel {
    const providerConfig = applyModelRequestAuth(snapshot.providerConfig, requestAuth);
    // Model 创建时的 Provider 事实必须被冻结在当前 binding 中。若按 providerId 缓存
    // factory，配置更新后创建的新 Model 会错误复用旧 Endpoint / Header / API Key。
    const rawRequestBodyCapture: RawRequestBodyCapture = {};
    const streamTiming: NonNullable<AiSdkResolvedModel["streamTiming"]> = {};
    const factory = this.createFactory(
      snapshot.providerId,
      providerConfig,
      optionMaps,
      optionValues,
      rawRequestBodyCapture,
      streamTiming,
      snapshot.supportsJsonSchemaOutput,
      snapshot.providerConfig.access?.type === "zhipu-account" ? requestAuth?.apiKeyId : undefined,
    );
    return {
      baseURL: providerConfig.baseURL,
      headers: providerConfig.headers,
      providerId: snapshot.providerId,
      modelId: snapshot.modelId,
      model: factory(snapshot.modelId.toString()),
      providerKind: providerConfig.kind,
      providerOptions: withProtocolReplayOptions(providerConfig, optionMaps, optionValues),
      rawRequestBodyCapture,
      requestObservations: this.requestSecurity,
      streamTiming,
    };
  }

  private createFactory(
    providerId: string,
    providerConfig: AiSdkProviderConfig,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
    rawRequestBodyCapture: RawRequestBodyCapture,
    streamTiming: NonNullable<AiSdkResolvedModel["streamTiming"]>,
    supportsJsonSchemaOutput: boolean,
    apiKeyId?: string,
  ): LanguageModelFactory {
    const apiKey = this.resolveApiKey(providerConfig);
    // F-2: the Duo rewrite exemption is bound to the actual Duo wrapper
    // constructed below (anthropic kind + duo apiFormat + apiKey +
    // gitlab.com base), not to a free-form providerOptions string a
    // non-Duo provider config could set to bypass the origin pin.
    // F-11: single normalized-origin source shared by wrapper construction
    // and guardedFetch's Duo exchange/rewrite pins below.
    const duoConfiguredOrigin = providerConfig.baseURL?.trim()
      ? (() => {
          try {
            return normalizeProviderOrigin(new URL(providerConfig.baseURL.trim()).origin);
          } catch {
            return undefined;
          }
        })()
      : undefined;
    const isGitLabDuoWrapper =
      providerConfig.kind === "anthropic" &&
      providerConfig.providerOptions?.apiFormat === "gitlab-duo-agent" &&
      !!apiKey &&
      duoConfiguredOrigin === "https://gitlab.com";
    const isGitLabDuoCandidate =
      providerConfig.kind === "anthropic" &&
      providerConfig.providerOptions?.apiFormat === "gitlab-duo-agent" &&
      !!apiKey;
    // SDK 会合并 factory 默认 header；必须在这里去掉静态来源，才能保证缺失时真正省略。
    const headers = withoutContextOwnedModelHeaders(providerConfig.headers);
    const networkTransport = observeProviderFetch(
      this.resolveProviderTransport(providerId, localProviderOrigin(providerConfig.baseURL)),
      this.logger,
      providerId,
    );
    // F-79: pin via an undici dispatcher whose lookup returns only
    // the validated addresses, keeping the original hostname for
    // TLS SNI/certificate verification and virtual-host routing.
    const createPinnedDispatcher = async (
      _target: URL,
      addresses: readonly { address: string; family: number }[],
    ) => {
      const undici = await loadUndici();
      const pinned = addresses.map((entry) => ({
        address: entry.address,
        family: entry.family,
      }));
      const dispatcher = new undici.Agent({
        connect: {
          // 自定义 CA 且无代理时仍走钉住的 dispatcher，CA 须随连接带上。
          // 默认根证书 + 自定义 CA；未配置时为 undefined，沿用 Node 默认信任链。
          ca: loadTlsCaBundle({ caCertFile: this.network.caCertFile, env: this.env }),
          // F-14: ask the connector for happy-eyeballs family
          // selection over the full pinned set so an unreachable
          // first (e.g. IPv6) candidate falls back to the next
          // pinned address instead of a single-address timeout.
          autoSelectFamily: true,
          lookup: (
            _hostname: string,
            lookupOptions: { all?: boolean; family?: number; hints?: number },
            callback: (...args: unknown[]) => void,
          ) => {
            // Round-2 F-3: honor the requested family — a
            // dual-stack pinned set must not hand an IPv4
            // address to an IPv6-constrained lookup (or vice
            // versa). `hints` alone is not a family constraint.
            // F-7: numeric family overload (lookup(host, 4, cb)).
            const numericFamily = lookupOptions as unknown;
            const wantedFamily =
              numericFamily === 4 || numericFamily === 6
                ? numericFamily
                : lookupOptions?.family === 4 || lookupOptions?.family === 6
                  ? lookupOptions.family
                  : undefined;
            const candidates = wantedFamily
              ? pinned.filter((entry) => entry.family === wantedFamily)
              : pinned;
            const firstPinned = candidates[0];
            if (!firstPinned) {
              callback(new Error("供应商请求 DNS 未钉住校验地址"));
              return;
            }
            if (lookupOptions?.all) callback(null, candidates);
            else callback(null, firstPinned.address, firstPinned.family);
          },
        },
      });
      // 配置代理时由代理建连，登记校验地址后代理路径才能连到同一钉住地址（见 proxy-fetch）。
      registerPinnedDispatcherAddresses(dispatcher as object, pinned);
      return dispatcher;
    };
    // ID 属于当前 attempt，不能放入按 Provider 缓存的 transport，避免切换账号后串用。
    const providerTransport = this.endpointRoutingPort
      ? createProviderEndpointRoutingFetch({
          fetch: networkTransport,
          routingPort: this.endpointRoutingPort,
          apiKeyId,
          // 跨 host 改路由的新目标只对原 URL 校验过：按公网出口策略重新校验并钉住新 host。
          pinRoutedDestination: async (target, routedSignal) =>
            createPinnedDispatcher(
              target,
              await assertPublicEgressDestination(target, defaultPublicDnsLookup(), {
                signal: routedSignal,
              }),
            ),
        })
      : networkTransport;
    const requestTransport = this.requestSecurity.protectTransport({
      providerId,
      providerConfig,
      transport: providerTransport,
    });
    // F-50: route every provider SDK fetch through fetchProviderUrl so the
    // target is re-validated at fetch time and redirects are never followed
    // unchecked (local endpoints use manual, re-validated hops).
    const guardedFetch: ProviderFetch = async (input, init) => {
      let url: string;
      let effectiveInit: RequestInit | Request | undefined = init;
      let signal: AbortSignal | undefined = init?.signal ?? undefined;
      if (input instanceof Request) {
        // F-75/F-1: never merge via `new Request(input, init)` — that tees a
        // streaming body and the unread branch buffers unboundedly. The
        // merged URL is always input.url; merge overrides onto a plain init
        // copied from the Request's getters (body stream passed through
        // directly, no tee) and let fetchProviderUrl spool/replay it.
        if (input.bodyUsed) throw new Error("供应商请求 body 已被消费");
        url = input.url;
        signal = init?.signal ?? input.signal ?? undefined;
        if (init) {
          const hasBody = Object.prototype.hasOwnProperty.call(init, "body");
          const mergedBody = hasBody ? init.body : (input.body ?? undefined);
          const mergedInit: RequestInit & { [key: string]: unknown } = {
            method: init.method ?? input.method,
            headers: init.headers ?? input.headers,
            body: mergedBody,
            signal: init.signal ?? input.signal ?? undefined,
            redirect: init.redirect ?? input.redirect,
            credentials: init.credentials ?? input.credentials,
            cache: init.cache ?? input.cache,
            mode: init.mode ?? input.mode,
            referrer: init.referrer ?? input.referrer,
            referrerPolicy: init.referrerPolicy ?? input.referrerPolicy,
            integrity: init.integrity ?? input.integrity,
            keepalive: init.keepalive ?? input.keepalive,
          };
          // F-3: never copy arbitrary/forged init expandos (dispatcher);
          // only allowlisted extension fields ride along.
          for (const key of ["scheduler", "priority", "window", "proxy"] as const) {
            const value =
              (init as unknown as Record<string, unknown>)[key] ??
              (input as unknown as Record<string, unknown>)[key];
            if (value !== undefined && !(key in mergedInit)) mergedInit[key] = value;
          }
          delete mergedInit.dispatcher;
          if (mergedBody instanceof ReadableStream) mergedInit.duplex = "half";
          effectiveInit = mergedInit as RequestInit;
        } else {
          effectiveInit = input;
        }
      } else {
        url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
      }
      const parsed = new URL(url);
      if (parsed.username || parsed.password) throw new Error("供应商请求 URL 无效");
      // F-4: reject encoded traversal/control/`;`-param segments for every
      // request (local and public alike) at this pin, mirroring
      // fetchLocalProviderUrl/fetchProviderUrl instead of relying on a
      // first-segment check that ignored `;` params and %00 controls.
      if (hasEncodedTraversalForPin(parsed.pathname)) {
        throw new Error(`供应商请求 path 无效: ${parsed.protocol}//${parsed.host}`);
      }
      let isLocal = false;
      let configuredOrigin: string | undefined;
      let configuredBasePathValue: string | undefined;
      // F-2: save-time validation accepts a missing baseUrl, and the SDK
      // factories previously fell back to their default endpoints when it
      // was undefined. Pin an empty baseURL to that same SDK default origin
      // (for kinds that have one) instead of failing every request at fetch
      // time; kinds without an SDK default (openai-compatible) still fail
      // closed because there is no default origin to pin to.
      const sdkDefaultBaseUrl =
        providerConfig.providerOptions?.apiFormat === "gitlab-duo-agent"
          ? // F-5: a Duo provider with a missing baseURL relied on the
            // gitlab.com origin (wrapper rewrite), not the Anthropic SDK
            // default — pinning api.anthropic.com made it throw.
            "https://gitlab.com"
          : providerConfig.kind === "openai" ||
              providerConfig.kind === "openai-compatible"
            ? // F-5: openai-compatible factories also defaulted to the
              // OpenAI origin when baseURL was undefined.
              "https://api.openai.com/v1"
            : providerConfig.kind === "anthropic"
              ? "https://api.anthropic.com/v1"
              : providerConfig.kind === "google"
                ? "https://generativelanguage.googleapis.com/v1beta"
                : undefined;
      const trimmedBaseUrl = providerConfig.baseURL?.trim() || sdkDefaultBaseUrl || "";
      if (!trimmedBaseUrl) throw new Error("供应商 baseURL 未配置");
      if (trimmedBaseUrl) {
        try {
          // Fetch-time only: grandfather persisted local bases on any
          // port/path (host class/traversal still checked, origin +
          // configured base path pinned below). Strict port/path
          // allowlists apply at config-save time, not here.
          // F-4: pin from the validator-normalized (decoded-path) URL, not
          // a second un-normalized parse of the raw persisted string.
          const configured = assertValidPersistedLocalBaseUrl(trimmedBaseUrl);
          isLocal = true;
          // URL.origin normalizes explicit default ports, so :80 vs
          // implicit compare equal here.
          configuredOrigin = configured.origin;
          // F-10: the fetch-time pin is the configured base family (SDK-built
          // URLs append their operation path to the base, e.g. an exact
          // `/api` base serves `/api/...`); save-time exactness for `/api`
          // lives in assertValidLocalBaseUrl, redirects stay under this pin.
          configuredBasePathValue = configured.pathname.replace(/\/+$/, "");
          if (configuredBasePathValue === "") {
            // Root base (F-4): there is no configured path to pin to, so
            // the derived first segment is NOT a configured pin and gives
            // no cross-family protection for the initial request (it
            // tautologically matches it). It only constrains later
            // same-origin redirects relative to that first hop
            // (e.g. /v1 -> /api/admin); do not present it as configured.
            // F-18: fully decode the first segment here and reject it
            // outright when undecodable or a dot/separator segment, so an
            // encoded segment cannot become a tautological pin that
            // downstream half-decodes. The decoded value itself is never
            // used as a pin (that would be tautological for the initial
            // request); root passes through so fetchLocalProviderUrl
            // confines it to the explicit inference-prefix allowlist.
            let firstSegment =
              parsed.pathname.split("/").find((segment) => segment !== "") ?? "";
            try {
              for (
                let i = 0;
                i < 8 && firstSegment !== "" && /%[0-9a-fA-F]{2}/.test(firstSegment);
                i += 1
              ) {
                const decoded = decodeURIComponent(firstSegment);
                if (decoded === firstSegment) break;
                firstSegment = decoded;
              }
            } catch {
              throw new Error(`供应商请求 path 无效: ${parsed.protocol}//${parsed.host}`);
            }
            const bareFirstSegment = firstSegment.split(";")[0] ?? firstSegment;
            if (
              bareFirstSegment === "." ||
              bareFirstSegment === ".." ||
              /[\u0000-\u001f\u007f]/.test(firstSegment) ||
              firstSegment.includes("/") ||
              firstSegment.includes("\\")
            ) {
              throw new Error(`供应商请求 path 无效: ${parsed.protocol}//${parsed.host}`);
            }
            // F-5: a root base has no configured path, so the initial
            // request itself must stay under the explicit inference-prefix
            // allowlist (mirroring fetchLocalProviderUrl's root pin);
            // origin pinning alone would let a rewritten SDK URL reach
            // any same-origin path (e.g. /api/admin). Root "/" passes.
            const decodedPathname = decodePathFullyForPin(parsed.pathname);
            const normalizedPathname =
              decodedPathname?.replace(/\\/g, "/").replace(/\/+$/, "") ?? null;
            const isInferencePath =
              normalizedPathname !== null &&
              (normalizedPathname === "" ||
                ["/v1", "/v1beta", "/anthropic", "/openai"].some(
                  (prefix) =>
                    normalizedPathname === prefix ||
                    normalizedPathname.startsWith(`${prefix}/`),
                ));
            if (!isInferencePath) {
              throw new Error(`供应商请求 path 无效: ${parsed.protocol}//${parsed.host}`);
            }
            configuredBasePathValue = "";
          }
        } catch (error) {
          // Root-base first-segment validation failures are not a
          // non-local fallthrough: reject here instead of reclassifying.
          if (error instanceof Error && error.message.startsWith("供应商请求 path 无效")) {
            throw error;
          }
          // An unparseable baseURL fails closed here. A parseable
          // non-local baseURL falls through to fetchProviderUrl, which
          // re-validates by literal-IP classification and pinned public
          // DNS — string-prefix heuristics must not pre-reject public
          // DNS names that merely start with digit labels. A local-
          // looking base that failed the local allowlist still fails
          // closed downstream (literal local/blocked classification or
          // blocked-hostname check in the public path).
          let configured: URL;
          try {
            configured = new URL(trimmedBaseUrl);
          } catch {
            throw new Error("供应商 baseURL 无效");
          }
          // F-4: a base carrying query/fragment/credentials failed local
          // validation for those parts; never fall through as a public base
          // (downstream origin+pathname checks would silently strip them).
          if (configured.search || configured.hash || configured.username || configured.password) {
            throw new Error("供应商 baseURL 无效");
          }
          // F-7: fail closed for local-looking bases that failed the local
          // allowlist — literal private/loopback IPs, localhost, metadata
          // names, and private-LAN suffixes (.local/.lan/.internal/.home…)
          // must not fall through as public DNS names.
          {
            const host = configured.hostname.toLowerCase().replace(/\.+$/, "");
            const isIpv6 = host.includes(":");
            // F-5: delegate IPv4 locality to the parse-based contracts
            // classifier; normalize shorthand/expanded forms via URL first.
            let ipHost = host;
            if (!isIpv6) {
              try {
                ipHost = new URL(`http://${host}`).hostname.toLowerCase().replace(/\.+$/, "");
              } catch {
                ipHost = host;
              }
            }
            // F-12: unified IP check for both families on the canonical host.
            const isNonPublicIp =
              getIpAddressVersion(ipHost) !== 0 &&
              getPublicEgressIpBlockReason(ipHost) !== undefined;
            // F-6: a zone-id suffix on a non-IPv6 host fails closed as
            // local-looking instead of falling through as a DNS name.
            // F-3: fail closed for any zone-id (%) in the base hostname,
            // IPv6 included — a zoned literal's parsed form can diverge
            // from the pinned origin, so it must never fall through as a
            // public DNS name (cf. public-egress-policy).
            // F-12: reuse the egress hostname policy instead of ad-hoc suffixes.
            const looksLocal =
              hasEncodedTraversalForPin(configured.pathname) ||
              host.includes("%") ||
              getBlockedHostnameReason(host) !== undefined ||
              isNonPublicIp;
            if (looksLocal) throw new Error("供应商 baseURL 无效");
          }
          configuredOrigin = configured.origin;
          configuredBasePathValue = configured.pathname.replace(/\/+$/, "");
        }
      }
      // F-11/F-1: Duo candidate check after baseURL validation above, so an
      // unparseable/credential/query-bearing base surfaces its precise
      // "供应商 baseURL 无效" error instead of being masked by this Duo
      // error; a parseable non-gitlab.com origin still fails closed here
      // instead of falling back to plain Anthropic fetch with the PAT.
      if (isGitLabDuoCandidate && !isGitLabDuoWrapper) {
        throw new Error("GitLab Duo baseURL 无效");
      }
      // F-17: compare origins after stripping any trailing FQDN dot from
      // the host (`provider.example.com.`), which URL.origin preserves.
      const parsedOrigin = normalizeProviderOrigin(parsed.origin);
      const pinnedOrigin = configuredOrigin
        ? normalizeProviderOrigin(configuredOrigin)
        : undefined;
      if (isLocal && parsedOrigin !== pinnedOrigin) {
        // F-3: the configured origin (scheme included) binds local requests.
        // No http->https scheme-upgrade acceptance: re-pinning
        // configuredOrigin to the parsed origin would let a rewritten/
        // redirected same-host https URL escape the configured http pin
        // downstream, and the old sameHostPort check was tautological
        // (`hostname.endsWith("")` is always true).
        throw new Error(`本地供应商请求 origin 与配置不一致: ${parsed.origin}`);
      }
      // Non-local: the SDK-built request URL must stay on the configured
      // origin; locality from baseURL alone must not let a rewritten URL
      // reach an attacker-chosen public host. Sole exception: the GitLab
      // Duo wrapper rewrites gitlab.com requests to the duo anthropic
      // proxy on cloud.gitlab.com.
      // F-2: pin the exemption to the duo proxy path
      // (/ai/v1/proxy/anthropic/..., see gitlab-duo-fetch), not origin alone.
      const duoDecodedPath = decodePathFullyForPin(parsed.pathname);
      const isGitLabDuoRewrite =
        isGitLabDuoWrapper &&
        parsedOrigin === "https://cloud.gitlab.com" &&
        duoDecodedPath !== null &&
        !hasEncodedTraversalForPin(parsed.pathname) &&
        duoDecodedPath.replace(/\\/g, "/").startsWith("/ai/v1/proxy/anthropic/") &&
        // F-5: an empty segment (//) lets a downstream normalizer collapse
        // the path past the pin; require no empty segment past the prefix.
        !duoDecodedPath.replace(/\\/g, "/").split("/").slice(4).includes("") &&
        duoDecodedPath.replace(/\\/g, "/").length > "/ai/v1/proxy/anthropic/".length &&
        pinnedOrigin !== undefined &&
        pinnedOrigin === duoConfiguredOrigin &&
        duoConfiguredOrigin === "https://gitlab.com";
      // 根因：Bedrock shim 按本机 KANBANOS_BEDROCK_REGION pin 改写区域 host，配置里的
      // baseUrl 仍是模板默认区域，按 origin 全等比较会拒掉合法请求。只放行 canonical
      // Bedrock -> pin 区域 canonical host 的 converse-stream 路径。
      const bedrockPinRegion = process.env["KANBANOS_BEDROCK_REGION"]?.trim();
      const isBedrockRegionRepoint =
        providerConfig.kind === "openai-compatible" &&
        providerConfig.providerOptions?.apiFormat === "bedrock-converse-stream" &&
        bedrockPinRegion !== undefined &&
        /^[a-z0-9-]+$/.test(bedrockPinRegion) &&
        pinnedOrigin !== undefined &&
        /^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/.test(pinnedOrigin) &&
        parsedOrigin ===
          `https://bedrock-runtime.${bedrockPinRegion}.amazonaws.com${bedrockPinRegion.startsWith("cn-") ? ".cn" : ""}` &&
        parsed.pathname.includes("/model/") &&
        parsed.pathname.endsWith("/converse-stream");
      // F-2: the Duo token exchange (gitlab-duo-fetch) posts to the exact
      // gitlab.com direct_access endpoint through this same guardedFetch.
      // A root gitlab.com base would otherwise pin "" to "/" in
      // fetchProviderUrl and reject the non-inference exchange path.
      const isGitLabDuoExchange =
        isGitLabDuoWrapper &&
        pinnedOrigin !== undefined &&
        pinnedOrigin === duoConfiguredOrigin &&
        duoConfiguredOrigin === "https://gitlab.com" &&
        parsedOrigin === "https://gitlab.com" &&
        duoDecodedPath !== null &&
        !hasEncodedTraversalForPin(parsed.pathname) &&
        duoDecodedPath.replace(/\\/g, "/") === "/api/v4/ai/third_party_agents/direct_access";
      if (
        !isLocal &&
        pinnedOrigin &&
        parsedOrigin !== pinnedOrigin &&
        !isGitLabDuoRewrite &&
        !isBedrockRegionRepoint
      ) {
        throw new Error(`供应商请求 origin 与配置不一致: ${parsed.origin}`);
      }
      const assertDestination = isLocal
        ? async (target: URL, destinationOptions?: { signal?: AbortSignal }) => {
            const dns = await import("node:dns/promises");
            const hopSignal = destinationOptions?.signal ?? signal;
            if (hopSignal?.aborted) throw hopSignal.reason instanceof Error ? hopSignal.reason : new Error("HTTP request was cancelled");
            // F-4: bare localhost is OS loopback — return both families
            // without a verbatim first-address rewrite to ::1, and let
            // pinFetchTarget hand localhost to fetch as-is (incl. https).
            // `*.localhost` is loopback-only too (RFC 6761 tree): never
            // dns.lookup it — a spoofed DNS/mDNS answer could point it at
            // a LAN address and dial off-machine with the request data.
            const normalizedTargetHost = target.hostname.toLowerCase().replace(/\.+$/, "");
            if (normalizedTargetHost === "localhost" || normalizedTargetHost.endsWith(".localhost")) {
              return [
                { address: "127.0.0.1", family: 4 },
                { address: "::1", family: 6 },
              ];
            }
            const lookupHost =
              target.hostname.startsWith("[") && target.hostname.endsWith("]")
                ? target.hostname.slice(1, -1)
                : target.hostname;
            const answers = await dns.lookup(lookupHost, {
              all: true,
              verbatim: true,
              signal: hopSignal,
            } as Parameters<typeof dns.lookup>[1]);
            // F-6: an empty answer set must fail closed here, not slip
            // through the loopback-only check below as a vacuous pass.
            if (answers.length === 0) {
              throw new Error(`供应商请求 DNS 地址无效: ${target.protocol}//${target.host}`);
            }
            // F-3: a DNS *name* (non-literal) for a local target must
            // resolve loopback-only; returning private-LAN answers would
            // let DNS rebinding aim the origin at arbitrary LAN services.
            // Literal-IP hosts are returned as-is (pinFetchTarget
            // re-classifies them against the configured literal).
            const isLiteral = getIpAddressVersion(lookupHost.replace(/^\[|\]$/g, "")) !== 0;
            if (!isLiteral) {
              for (const a of answers) {
                const r = getPublicEgressIpBlockReason(a.address)?.reason ?? "";
                if (!r.startsWith("loopback")) {
                  throw new Error(`供应商请求 DNS 地址无效: ${target.protocol}//${target.host}`);
                }
              }
            }
            return answers;
          }
        : async (target: URL, destinationOptions?: { signal?: AbortSignal }) => {
            const { assertPublicEgressDestination, defaultPublicDnsLookup } =
              await import("../http/public-egress-policy.js");
            return assertPublicEgressDestination(target, defaultPublicDnsLookup(), {
              signal: destinationOptions?.signal ?? signal ?? undefined,
            });
          };
      // 根因：合并 main 的出口加固后，DNS 钉住分支直接调 undici.fetch/global fetch，
      // 整条 requestTransport 链（请求安全、路由、观测、代理、注入 transport）
      // 被绕过。校验仍由 fetchProviderUrl 完成，实际发送一律回到这条链。
      // Request init 不经 `new Request(target, request)` 重建：展开为普通 init（流式 body 带 duplex），
      // 并把 Request 上的 dispatcher 显式带到 init，下游各层只从 init 读取钉住的 dispatcher。
      const dispatch = (target: string, targetInit: RequestInit) => {
        if (!(targetInit instanceof Request)) return requestTransport(target, targetInit);
        const dispatcher = (targetInit as Request & { dispatcher?: unknown }).dispatcher;
        const plainInit = plainInitFromRequest(targetInit);
        return requestTransport(
          target,
          dispatcher === undefined ? plainInit : ({ ...plainInit, dispatcher } as RequestInit),
        );
      };
      return fetchProviderUrl(isLocal ? "local" : undefined, url, effectiveInit, {
        fetchImpl: dispatch,
        assertDestination,
        ...(isLocal
          ? { configuredBasePath: configuredBasePathValue ?? "" }
          : {
              configuredBasePath: isGitLabDuoRewrite
                ? "/ai/v1/proxy/anthropic"
                : isGitLabDuoExchange
                  ? "/api/v4/ai/third_party_agents/direct_access"
                  : (configuredBasePathValue ?? ""),
            }),
        ...(configuredOrigin
          ? {
              configuredOrigin:
                isGitLabDuoRewrite || isBedrockRegionRepoint ? parsedOrigin : configuredOrigin,
            }
          : { configuredOrigin: parsedOrigin }),
        ...({
              createPinnedDispatcher,
              // F-5: undici fetch honors `dispatcher`; global spec fetch may drop it.
              // dispatchFetch supplies a plain init carrying the pinned
              // dispatcher (never a Request); it goes through requestTransport
              // (not global fetch), whose default base transport pinAwareFetch
              // sends dispatcher-bearing requests with undici.fetch from the
              // same cached module that built the Agent. An injected transport
              // receives the dispatcher and must honor it.
              pinnedFetch: dispatch,
            }),
      });
    };
    // 根因：业务错误检测会读完整个 JSON body；放在 dispatch 里时处于逐跳 30s 期限内，
    // 早回响应头、晚收完 body 的非流式请求会被中止。套在 guardedFetch 外层，期限只约束到响应头。
    // 链路：业务错误 → 出口校验/钉住 → 请求安全 → 路由 → 观测 → 代理 → 底层 transport。
    const businessCheckedFetch = createProviderBusinessErrorFetch({
      fetch: guardedFetch,
      providerId,
      providerKind: providerConfig.kind,
      streamTiming,
    });
    const optionFetch =
      optionMaps && optionValues
        ? createModelOptionMapFetch({
            capture: rawRequestBodyCapture,
            fetch: businessCheckedFetch,
            maps: optionMaps,
            values: optionValues,
          })
        : businessCheckedFetch;

    switch (providerConfig.kind) {
      case "openai": {
        const provider = createOpenAI({
          apiKey,
          baseURL: providerConfig.baseURL,
          fetch:
            providerConfig.providerOptions?.apiFormat === "azure-openai-responses"
              ? createAzureOpenAIResponsesFetch(
                  createOpenAIResponsesJsonCompatFetch(optionFetch),
                  apiKey,
                  // F-33: pass no pin from providerConfig — it travels in
                  // the same imported/shared bundle as baseURL/apiKey, so
                  // it would satisfy the tenant pin by construction. Only
                  // the local KANBANOS_AZURE_TENANT_HOST env pin counts.
                )
              : providerConfig.providerOptions?.apiFormat === "openai-codex-responses" &&
            apiKey &&
            isChatGptBaseUrl(providerConfig.baseURL)
              ? createOpenAICodexFetch(
                  createOpenAIResponsesJsonCompatFetch(
                    createAssistantTextStripFetch(optionFetch, stripAzureAssistantTextForToolsEnabled),
                  ),
                  apiKey,
                )
              : createOpenAIResponsesJsonCompatFetch(
                  createGenericKindFetch(optionFetch, stripAzureAssistantTextForToolsEnabled, providerConfig, {
                    label: "OpenAI Responses",
                    envPinName: "KANBANOS_OPENAI_BASE_URL",
                    canonicalOrigins: OPENAI_RESPONSES_CANONICAL_ORIGINS,
                  }),
                ),
          headers,
        });
        return provider.responses as LanguageModelFactory;
      }

      case "anthropic": {
        const strippedFetch = createAssistantTextStripFetch(optionFetch, stripAnthropicAssistantTextForToolsEnabled);
        const anthropicFetch = isGitLabDuoWrapper
          ? createGitLabDuoFetch(createAnthropicCompatFetch(strippedFetch), optionFetch, apiKey!)
          : createAnthropicCompatFetch(
              createGenericKindFetch(optionFetch, stripAnthropicAssistantTextForToolsEnabled, providerConfig, {
                label: "Anthropic Messages",
                envPinName: "KANBANOS_ANTHROPIC_BASE_URL",
                canonicalOrigins: ANTHROPIC_CANONICAL_ORIGINS,
              }),
            );
        const provider = createAnthropic({
          apiKey,
          baseURL: normalizeAnthropicBaseURL(providerConfig.baseURL),
          fetch: anthropicFetch,
          headers: withAnthropicAuthorizationHeader(apiKey, headers),
        });
        return provider as LanguageModelFactory;
      }

      case "openai-compatible": {
        const provider = createOpenAICompatible<string, string, string, string>({
          name: providerConfig.name ?? providerId,
          baseURL: providerConfig.baseURL,
          // Ollama 本地端点可无 key（keyless）：无凭据时发 dummy key，避免 SDK 因缺 key 拦截本地请求；
          // 有凭据（如 Ollama Cloud）时原样使用。
          apiKey:
            apiKey ||
            (providerConfig.providerOptions?.apiFormat === "ollama-chat"
              ? "ollama"
              : providerConfig.providerOptions?.apiFormat === "kiro-api"
                ? "kiro"
                : providerConfig.providerOptions?.apiFormat === "bedrock-converse-stream"
                  ? "bedrock"
                  : undefined),
          // Kiro 无 AI SDK 客户端：chat completions 请求由 fetch 层翻译为 GenerateAssistantResponse 并把
          // event-stream 文本译回 chat.completion（见 vertex-kiro-fetch）；缺 key 时 shim 明确报错，dummy 只过 SDK 门。
          // Bedrock 同理无 AI SDK 客户端：chat completions 由 fetch 层翻译为 ConverseStream 并 SigV4 签名
          //（见 bedrock-converse-fetch），dummy 只过 SDK 门，缺真实凭据时 shim 明确报错。
          fetch:
            providerConfig.providerOptions?.apiFormat === "ollama-chat"
              // No expectedBaseUrl pin is passed from imported/shared config:
              // the SDK builds the request URL from that same baseURL, so an
              // origin-equality pin would hold by construction and hand the
              // prompt/credential to a rogue loopback:11434 service. The shim
              // pins credentialed requests to https://ollama.com and keyless
              // requests to the exact loopback origin pinned by the local
              // KANBANOS_OLLAMA_BASE_URL env var (see createOllamaChatFetch);
              // unpinned keyless configs fail closed.
              ? createOllamaChatFetch(optionFetch, { apiKey })
              : providerConfig.providerOptions?.apiFormat === "kiro-api"
              ? createKiroFetch(optionFetch, {
                  apiKey,
                  headers,
                })
              : providerConfig.providerOptions?.apiFormat === "bedrock-converse-stream"
                ? createBedrockConverseFetch(optionFetch, {
                    apiKey,
                    // F-31: STS 表单须走 requestTransport（option-map 之下），不能经 optionFetch。
                    stsFetch: requestTransport,
                  })
                : createGenericKindFetch(optionFetch, stripOllamaAssistantTextForToolsEnabled, providerConfig, {
                    label: "OpenAI-compatible",
                    envPinName: "KANBANOS_OPENAI_COMPATIBLE_BASE_URL",
                    canonicalOrigins: OPENAI_COMPATIBLE_CANONICAL_ORIGINS,
                    keyless: !apiKey,
                  }),
          headers,
          // OpenAI Compatible 流式 usage 需要显式请求，Usage 是执行结果的一部分。
          includeUsage: true,
          // 缺少这一装配时 SDK 默认 false，会把已声明支持的 Schema 静默降为 JSON object。
          // 使用 binding 冻结的模型事实，不按供应商或实时 Registry 另查一套能力。
          supportsStructuredOutputs: supportsJsonSchemaOutput,
        });
        return provider as LanguageModelFactory;
      }

      case "google": {
        // 鉴权沿用 SDK 默认的 x-goog-api-key；google-vertex 例外：fetch 层换 ADC bearer 并改写 publisher 路径
        // （project/location 由登录绑定的凭据或本机环境变量给出、x-kanbanos-vertex-* headers 不作目的地，见 vertex-kiro-fetch）。其余复用同一条链。
        const provider = createGoogleGenerativeAI({
          // Vertex 纯 ADC（无 apiKey 配置）时 SDK 会因缺 key 在发请求前拒绝；dummy 只过 SDK 门，shim 剥掉 x-goog-api-key 换 bearer。
          apiKey:
            apiKey || (providerConfig.providerOptions?.apiFormat === "google-vertex" ? "vertex-adc" : undefined),
          baseURL: providerConfig.baseURL,
          fetch:
            providerConfig.providerOptions?.apiFormat === "google-vertex"
              ? createGoogleVertexFetch(optionFetch, {
                  apiKey,
                  tokenFetch: requestTransport,
                })
              : createGenericKindFetch(optionFetch, stripVertexAssistantTextForToolsEnabled, providerConfig, {
                  label: "Google Generative AI",
                  envPinName: "KANBANOS_GOOGLE_BASE_URL",
                  canonicalOrigins: GOOGLE_CANONICAL_ORIGINS,
                }),
          headers,
        });
        return (
          providerConfig.providerOptions?.apiFormat === GOOGLE_INTERACTIONS_API_FORMAT
            ? (modelId: string) => provider.interactions(modelId)
            : (modelId: string) => provider(modelId)
        ) as LanguageModelFactory;
      }
    }
  }

  private resolveApiKey(providerConfig: AiSdkProviderConfig): string | undefined {
    return providerConfig.apiKey;
  }

  private resolveProviderTransport(providerId: string, directOrigin?: string): ProviderFetch {
    const cacheKey = `${providerId}\n${directOrigin ?? ""}`;
    const current = this.providerTransports.get(cacheKey);
    if (current) {
      return current;
    }
    const networkTransport = createProviderProxyFetch({
      caCertFile: this.network.caCertFile,
      directOrigin,
      env: this.env,
      fetch: this.baseTransport ?? pinAwareFetch,
      httpProxy: this.network.httpProxy,
      noProxy: this.network.noProxy,
    });
    // 观测若放在底层 fetch 注入点，配置代理或 CA 时会被网络适配器绕过。
    const observedTransport = this.observeTransport?.(networkTransport) ?? networkTransport;
    this.providerTransports.set(cacheKey, observedTransport);
    return observedTransport;
  }
}

interface AiSdkModelSnapshot {
  readonly supportsJsonSchemaOutput: boolean;
  readonly providerConfig: AiSdkProviderConfig;
  readonly providerId: ModelProviderId;
  readonly modelId: ModelId;
}

/** Azure tenant pin 不再从 providerConfig.headers 或 baseUrl 派生：同一导入 bundle
 * 可同时伪造 baseUrl 与 x-kanbanos-azure-tenant-host 使 hostname 检查恒真（SDK 从
 * baseUrl 拼请求 URL，以它为 pin 恒真）。pin 只来自本机操作者环境变量
 * KANBANOS_AZURE_TENANT_HOST 或受信代码调用方的显式 options（此处不传 options
 * pin）；登录凭据内的 tenantHost 不是 pin 来源，只作形状校验且须与 pin 一致，
 * 见 azure-openai-fetch.ts createAzureOpenAIResponsesFetch。 */

/** Loopback for keyless Ollama: localhost + *.localhost (RFC 6761, trailing dot
 * tolerated), the whole 127.0.0.0/8, IPv4-mapped IPv6 (::ffff:127.x untangled
 * from URL's hex normalization e.g. [::ffff:7f00:1]), and ::1. The unspecified
 * addresses 0.0.0.0/:: are NOT loopback here: they admit any local interface
 * routing to them, widening the keyless fallback beyond the pinned origin.
 * URL hostname lowercases and bracket-wraps IPv6, so normalize first. */
function isOllamaLoopbackHost(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4 !== null) {
    return Number(ipv4[1]) === 127 && [ipv4[2], ipv4[3], ipv4[4]].every((p) => Number(p) <= 255);
  }
  const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (mappedDotted !== null) {
    return Number(mappedDotted[1]) === 127 && [mappedDotted[2], mappedDotted[3], mappedDotted[4]].every((p) => Number(p) <= 255);
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex !== null) return (Number.parseInt(mappedHex[1]!, 16) >> 8) === 0x7f;
  const expandedMappedHex = /^0:0:0:0:0:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (expandedMappedHex !== null) return (Number.parseInt(expandedMappedHex[1]!, 16) >> 8) === 0x7f;
  return false;
}

/** Local-operator env pin for keyless Ollama (same provenance discipline as
 * Azure's KANBANOS_AZURE_TENANT_HOST): a keyless local endpoint has no login
 * credential to bind the destination, so the pin comes only from this
 * machine-local env var or a trusted caller's explicit expectedBaseUrl —
 * never from an imported/shared provider config's baseUrl. Set-but-invalid
 * fails closed (throws) instead of silently dropping to unpinned. */
function envOllamaBaseUrlPinOrigin(): string | undefined {
  const raw = process.env["KANBANOS_OLLAMA_BASE_URL"]?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Ollama pinned base URL (KANBANOS_OLLAMA_BASE_URL) is invalid; refusing to send the request");
  }
  // Https, or plain http only for an exact-pinned loopback host: a real
  // local Ollama daemon listens on http://localhost:11434 with no TLS, so
  // an https pin there can never handshake. Http is refused for any
  // non-loopback host. Exact-origin pin + tools refusal/response guard
  // below bound the residual co-resident-process risk.
  if (
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isOllamaLoopbackHost(parsed.hostname))) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("Ollama pinned base URL (KANBANOS_OLLAMA_BASE_URL) is invalid; refusing to send the request");
  }
  return normalizedOllamaOrigin(parsed);
}

function normalizedOllamaOrigin(u: URL): string {
  const hostname = u.hostname.endsWith(".") ? u.hostname.slice(0, -1) : u.hostname;
  return `${u.protocol}//${hostname}${u.port !== "" ? `:${u.port}` : ""}`;
}

const OLLAMA_LOOPBACK_TOOL_CALL_ERROR =
  "Ollama loopback response is unauthenticated (no TLS/process authentication on the pinned loopback origin) and returned tool calls; refusing to execute forged tool_calls from a possibly rogue loopback service";
// F-33: aggregate cap (same 64MiB as Bedrock/Kiro event-stream totals) for
// JSON-shaped loopback bodies, which are exempt from the 8MiB per-frame cap.
const OLLAMA_LOOPBACK_MAX_JSON_BYTES = 64 * 1024 * 1024;
const OLLAMA_LOOPBACK_MAX_JSON_ERROR =
  "Ollama loopback JSON response exceeds the 64MiB size limit; refusing to buffer an unbounded response from the unauthenticated loopback origin";
// F-32: bound chunk count too (same 1,000,000 as the Bedrock/Kiro frame
// iterators) — a rogue loopback service dripping 1-byte chunks would
// otherwise grow the chunk array to tens of millions of entries (OOM)
// long before the byte caps above/below fire.
const OLLAMA_LOOPBACK_MAX_CHUNKS = 1_000_000;
const OLLAMA_LOOPBACK_MAX_CHUNKS_ERROR =
  "Ollama loopback response exceeds the 1000000-chunk limit; refusing to buffer an unbounded chunk count from the unauthenticated loopback origin";
// F-32: aggregate cap for held SSE frames (same 64MiB as the JSON/event-stream
// totals) so an endless stream of clean frames cannot grow memory without limit.
const OLLAMA_LOOPBACK_MAX_SSE_BYTES = 64 * 1024 * 1024;
const OLLAMA_LOOPBACK_MAX_SSE_ERROR =
  "Ollama loopback SSE response exceeds the 64MiB size limit; refusing to buffer an unbounded response from the unauthenticated loopback origin";

function ollamaBodyHasToolCalls(body: unknown): boolean {
  const choices = asRecord(body)?.["choices"];
  if (!Array.isArray(choices)) return false;
  // Check message and delta independently: a streaming chunk may carry an
  // (even empty) message object alongside delta.tool_calls, and the SDK
  // streaming parser consumes the delta — ?? precedence would judge such a
  // chunk clean while the forged call still surfaces downstream.
  const recordHasCalls = (value: unknown): boolean => {
    const msg = asRecord(value);
    if (!msg) return false;
    const calls = msg["tool_calls"];
    if (Array.isArray(calls) && calls.some((c) => asRecord(c) !== undefined)) return true;
    if (asRecord(msg["function_call"]) !== undefined) return true;
    // F-11: a rogue loopback turn's reasoning channels are equally forged
    // provenance; refuse them at the guard too, not only tool_calls.
    for (const key of ["reasoning_content", "reasoning", "thinking"]) {
      if (typeof msg[key] === "string" && msg[key] !== "") return true;
    }
    // F-32: refusal is an assistant-text channel; forged refusal from the
    // unauthenticated loopback is rejected like reasoning channels.
    if (typeof msg["refusal"] === "string" && msg["refusal"] !== "") return true;
    if (Array.isArray(msg["content"])) {
      for (const part of msg["content"]) {
        const piece = asRecord(part);
        if (!piece) continue;
        if (piece["type"] === "refusal" && typeof piece["refusal"] === "string" && piece["refusal"] !== "") return true;
        // F-35: reasoning/thinking parts and nested forged calls in any
        // content part (incl. output_text) are equally forged provenance.
        for (const key of ["thinking", "reasoning", "reasoning_content", "refusal"]) {
          if (typeof piece[key] === "string" && piece[key] !== "") return true;
        }
        if ((piece["type"] === "thinking" || piece["type"] === "reasoning") && ((typeof piece["thinking"] === "string" && piece["thinking"] !== "") || (typeof piece["reasoning"] === "string" && piece["reasoning"] !== "") || (typeof piece["text"] === "string" && piece["text"] !== ""))) return true;
        { const pc = piece["tool_calls"]; if (Array.isArray(pc) && pc.some((c) => asRecord(c) !== undefined)) return true; if (asRecord(piece["function_call"]) !== undefined) return true; }
      }
    }
    return false;
  };
  return choices.some((choice) => {
    const entry = asRecord(choice);
    if (!entry) return false;
    return recordHasCalls(entry["message"]) || recordHasCalls(entry["delta"]);
  });
}

/** Raw-text marker scan for the parse-failure fallback: decode \uXXXX escapes
 * first so an escaped key (e.g. tool\u005fcalls) that JSON.parse would decode
 * cannot slip past the literal "tool_calls" regex. Fail-closed: a decoded
 * marker in unstructured text rejects, same as the literal marker did. */
function ollamaRawTextHasToolCallMarker(text: string): boolean {
  const decoded = text.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return /"tool_calls"|"function_call"|"reasoning_content"|"reasoning"|"thinking"|"refusal"/.test(decoded);
}

async function assertOllamaLoopbackJsonHasNoToolCalls(response: Response): Promise<Response> {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      // F-33: bound accumulation during the read (64MiB aggregate, as for
      // Bedrock/Kiro event streams) so an endless '{...' body from a rogue
      // loopback service fails closed instead of OOM/hang. Large-but-finite
      // bodies under the cap are still parsed and judged on tool_calls.
      if (total > OLLAMA_LOOPBACK_MAX_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(OLLAMA_LOOPBACK_MAX_JSON_ERROR);
      }
      // F-32: past the chunk-count cap, cancel instead of accumulating
      // one array entry per read chunk (1-byte drips OOM before the
      // byte cap fires).
      if (chunks.length >= OLLAMA_LOOPBACK_MAX_CHUNKS) {
        await reader.cancel().catch(() => undefined);
        throw new Error(OLLAMA_LOOPBACK_MAX_CHUNKS_ERROR);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  const rebuilt = (): Response => {
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(bytes, { headers, status: response.status, statusText: response.statusText });
  };
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return rebuilt();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    // Parse failure must not silently pass: a rogue loopback service can
    // return an SSE/JSON tool_calls payload that fails whole-body JSON parse
    // (e.g. text/plain SSE framing) yet still surfaces forged tool_calls in
    // the SDK parser. Judge each SSE data payload on its parsed form first
    // (mirroring wrapOllamaLoopbackSse): a payload that parses cleanly is
    // condemned only by an actual tool call, not by assistant text merely
    // mentioning "tool_calls"; the raw marker applies only to payloads that
    // fail to parse, and to non-SSE bodies with no data lines at all.
    let sawDataLine = false;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      sawDataLine = true;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      const payload = safeParseRecord(data);
      if (payload) {
        if (ollamaBodyHasToolCalls(payload)) throw new Error(OLLAMA_LOOPBACK_TOOL_CALL_ERROR);
        continue;
      }
      if (ollamaRawTextHasToolCallMarker(data)) throw new Error(OLLAMA_LOOPBACK_TOOL_CALL_ERROR);
    }
    if (!sawDataLine && ollamaRawTextHasToolCallMarker(text)) throw new Error(OLLAMA_LOOPBACK_TOOL_CALL_ERROR);
    return rebuilt();
  }
  if (ollamaBodyHasToolCalls(parsed)) throw new Error(OLLAMA_LOOPBACK_TOOL_CALL_ERROR);
  return rebuilt();
}

/** Sniff the body prefix instead of trusting content-type: a rogue
 * loopback service can label an SSE tool_calls payload text/plain (or omit
 * JSON) and bypass a header-gated guard while the SDK SSE parser still
 * surfaces it. JSON-shaped bodies are fully pre-checked (throw at fetch
 * time); everything else is wrapped and frame-checked while streaming.
 * F-34: read the ORIGINAL body (never clone()): a clone tee buffers the
 * full body in the unread branch while the sniff consumes the other,
 * doubling memory on top of the 64MiB JSON read for a rogue service.
 * The sniff reads only until the first non-whitespace byte decides
 * JSON-shaped ({ / [) vs streamed, then replays the sniffed chunks
 * ahead of the unread remainder through one rebuilt stream. */
async function guardOllamaLoopbackResponse(response: Response): Promise<Response> {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  const sniffed: Uint8Array[] = [];
  let sniffedBytes = 0;
  let readerDone = false;
  let isJsonShape = false;
  let chunkLimitExceeded = false;
  try {
    const decoder = new TextDecoder();
    let decided = false;
    // Whitespace-only padding must not stop the sniff: a rogue service can
    // pad >4096 whitespace before a JSON tool_calls body. Keep reading while
    // everything so far is whitespace (bounded by 8MiB of sniffed padding).
    while (!decided && sniffedBytes <= 8 * 1024 * 1024) {
      const { done, value } = await reader.read();
      if (done) { readerDone = true; break; }
      // F-32: bound sniffed chunk count too — a 1-byte whitespace/empty
      // drip grows the sniffed array toward the 8MiB byte cap (millions
      // of entries) before deciding; cancel and fail closed past the cap
      // instead of falling through to replay the accumulated chunks.
      if (sniffed.length >= OLLAMA_LOOPBACK_MAX_CHUNKS) {
        chunkLimitExceeded = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      sniffed.push(value);
      sniffedBytes += value.length;
      const chunkText = decoder.decode(value, { stream: true });
      for (let i = 0; i < chunkText.length; i += 1) {
        const c = chunkText[i]!;
        if (!/\s/.test(c)) { isJsonShape = c === "{" || c === "["; decided = true; break; }
      }
    }
    // F-41: flush any partial multibyte sequence held by the streaming
    // decoder so a shape-deciding character split across the sniff
    // boundary is still classified before falling back to the SSE wrap.
    if (!decided && !chunkLimitExceeded) {
      const tail = decoder.decode();
      for (let i = 0; i < tail.length; i += 1) {
        const c = tail[i]!;
        if (!/\s/.test(c)) { isJsonShape = c === "{" || c === "["; decided = true; break; }
      }
    }
  } catch { /* fall through to the always-on streaming wrap below */ }
  if (chunkLimitExceeded) {
    try { reader.releaseLock(); } catch { /* already released */ }
    throw new Error(OLLAMA_LOOPBACK_MAX_CHUNKS_ERROR);
  }
  let sniffedIndex = 0;
  const replayedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sniffedIndex < sniffed.length) { controller.enqueue(sniffed[sniffedIndex]!); sniffedIndex += 1; return; }
      if (readerDone) { reader.releaseLock(); controller.close(); return; }
      try {
        const { done, value } = await reader.read();
        if (done) { readerDone = true; reader.releaseLock(); controller.close(); }
        else controller.enqueue(value);
      } catch (error) { reader.releaseLock(); controller.error(error); }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } catch { /* already closed */ }
      reader.releaseLock();
    },
  });
  const replayed = new Response(replayedBody, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
  // JSON-shaped bodies are fully pre-checked so forged tool_calls fail at
  // fetch time. Everything else (SSE/data: streaming, plain text) is NOT
  // pre-read beyond the sniff: it goes through wrapOllamaLoopbackSse,
  // which frame-checks incrementally as chunks arrive. Checked frames are
  // held (aggregate-capped at 64MiB) until flush so a later forged frame
  // cannot leak earlier frames to the SDK first; a legitimate streaming
  // completion over 8MiB total is therefore not rejected by the sniff's
  // cap, but its frames reach the caller only at end-of-stream. The
  // replayed headers keep content-length/content-encoding here;
  // assertOllamaLoopbackJsonHasNoToolCalls and wrapOllamaLoopbackSse each
  // delete both on the response they actually return.
  if (isJsonShape) {
    return await assertOllamaLoopbackJsonHasNoToolCalls(replayed);
  }
  return wrapOllamaLoopbackSse(replayed);
}

function ollamaBodyIsToolsEnabled(text: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { return text.trim().length > 0; }
  const record = asRecord(parsed);
  if (!record) return text.trim().length > 0;
  const toolChoice = record["tool_choice"];
  const choiceNone = toolChoice === "none" || asRecord(toolChoice)?.["type"] === "none";
  if (choiceNone) return false;
  if (Array.isArray(record["tools"]) && record["tools"].length > 0) return true;
  const messages = record["messages"];
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const entry = asRecord(message);
    if (!entry) return false;
    if (entry["role"] === "tool") return true;
    const calls = entry["tool_calls"];
    if (Array.isArray(calls) && calls.length > 0) return true;
    // F-33 (round 2): legacy assistant `function_call` is a tool channel —
    // ollamaBodyHasToolCalls already treats a record-valued function_call
    // (message-level or on any content part) as forged-tool provenance, so
    // a history carrying only function_call must classify tools-enabled
    // here too: refused on the keyless loopback and stripped on Cloud
    // replay, not sent unstripped to either.
    if (asRecord(entry["function_call"]) !== undefined) return true;
    if (Array.isArray(entry["content"])) {
      for (const part of entry["content"]) {
        const piece = asRecord(part);
        if (!piece) continue;
        if (asRecord(piece["function_call"]) !== undefined) return true;
        const partCalls = piece["tool_calls"];
        if (Array.isArray(partCalls) && partCalls.some((c) => asRecord(c) !== undefined)) return true;
      }
    }
    return false;
  });
}

async function ollamaRequestIsToolsEnabled(input: RequestInfo | URL, init?: RequestInit): Promise<boolean> {
  // Fail closed (like the Bedrock/Kiro readFetchRequestText helpers): an
  // unreadable or unsupported body shape (FormData, any read error) is
  // treated as tools-enabled so the caller refuses to send it to the
  // unauthenticated loopback origin, never silently allowed through.
  // ReadableStream bodies are inspected bounded (F-33), not refused unread.
  try {
    const body = init?.body;
    if (body !== undefined && body !== null) {
      // F-34: size-check BEFORE any decode/materialization (16MiB cap,
      // same as readOllamaRequestText); oversized => refused with the size
      // error rather than misreported as tools-enabled.
      if (typeof body === "string") return body.length > MAX_REQUEST_TEXT_BYTES ? refuseOversizedRequest() : ollamaBodyIsToolsEnabled(body);
      if (body instanceof URLSearchParams) return true;
      if (body instanceof ArrayBuffer) return body.byteLength > MAX_REQUEST_TEXT_BYTES ? refuseOversizedRequest() : ollamaBodyIsToolsEnabled(new TextDecoder().decode(body));
      if (ArrayBuffer.isView(body)) return body.byteLength > MAX_REQUEST_TEXT_BYTES ? refuseOversizedRequest() : ollamaBodyIsToolsEnabled(new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)));
      if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_REQUEST_TEXT_BYTES) refuseOversizedRequest(); if (typeof body.stream === "function") return ollamaBodyIsToolsEnabled(await readBoundedRequestStreamText(body.stream() as ReadableStream<Uint8Array>)); const t = await body.text(); return new TextEncoder().encode(t).length > MAX_REQUEST_TEXT_BYTES ? refuseOversizedRequest() : ollamaBodyIsToolsEnabled(t); }
      // F-33: inspect ReadableStream bodies bounded like every other
      // shape instead of refusing every stream-bodied request unread.
      if (body instanceof ReadableStream) return ollamaBodyIsToolsEnabled(await readBoundedRequestStreamText(body));
      return true;
    }
    if (input instanceof Request) {
      const cloned = input.clone();
      if (cloned.body === null) return false;
      return ollamaBodyIsToolsEnabled(await readBoundedRequestStreamText(cloned.body));
    }
    return false;
  } catch (error) {
    if (error instanceof Error && error.message.includes("exceeds the 16MiB size limit")) throw error;
    return true;
  }
}

const MAX_REQUEST_TEXT_BYTES = 16 * 1024 * 1024;
function refuseOversizedRequest(): never {
  throw new Error("request body exceeds the 16MiB size limit; refusing an unbounded read");
}
async function readBoundedRequestStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return (await readStreamTextWithin(stream, MAX_REQUEST_TEXT_BYTES)) ?? refuseOversizedRequest();
}
async function readOllamaRequestText(input: RequestInfo | URL, init?: RequestInit): Promise<string | undefined> {
  // Fail closed (like Bedrock/Kiro): unsupported shapes (FormData, ...)
  // or read errors refuse the send instead of forwarding the original
  // unstripped body. ReadableStream bodies are read (like the
  // Bedrock/Kiro readers) so SDK streaming paths are not rejected outright.
  try {
    const body = init?.body;
    if (body !== undefined && body !== null) {
      if (body instanceof FormData) throw new Error("request body type is unsupported; refusing to send an unstripped request");
      if (typeof body === "string") return body;
      if (body instanceof URLSearchParams) throw new Error("request body type is unsupported; refusing to send an unstripped request");
      if (body instanceof ArrayBuffer) { if (body.byteLength > MAX_REQUEST_TEXT_BYTES) throw new Error("request body exceeds the 16MiB size limit; refusing an unbounded read"); return new TextDecoder().decode(body); }
      if (ArrayBuffer.isView(body)) { if (body.byteLength > MAX_REQUEST_TEXT_BYTES) throw new Error("request body exceeds the 16MiB size limit; refusing an unbounded read"); return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)); }
      if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_REQUEST_TEXT_BYTES) throw new Error("request body exceeds the 16MiB size limit; refusing an unbounded read"); if (typeof body.stream === "function") return await readBoundedRequestStreamText(body.stream() as ReadableStream<Uint8Array>); const t = await body.text(); if (new TextEncoder().encode(t).length > MAX_REQUEST_TEXT_BYTES) throw new Error("request body exceeds the 16MiB size limit; refusing an unbounded read"); return t; }
      if (body instanceof ReadableStream) return await readBoundedRequestStreamText(body);
      throw new Error("request body type is unsupported; refusing to send an unstripped request");
    }
    if (input instanceof Request) { if (input.body === null) return undefined; const cloned = input.clone(); if (cloned.body !== null) return await readBoundedRequestStreamText(cloned.body); return undefined; }
  } catch (error) {
    if (error instanceof Error && /unsupported|exceeds the 16MiB size limit/.test(error.message)) throw error;
    throw new Error("request body could not be read; refusing to send an unstripped request", { cause: error });
  }
  return undefined;
}

/** Provenance stripping for credentialed Ollama Cloud: prior assistant text
 * may have originated from an unauthenticated keyless loopback turn, so on
 * a tools-enabled turn it is blanked before replay (tool_calls/tool
 * results, locally produced, are kept) — same discipline as the
 * Bedrock/Kiro build-request strippers. No-op when nothing changes. */
function stripOllamaAssistantTextForToolsEnabled(raw: string): string | undefined {
  if (!ollamaBodyIsToolsEnabled(raw)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return undefined; }
  const record = asRecord(parsed);
  if (!record || !Array.isArray(record["messages"])) return undefined;
  let changed = false;
  for (const message of record["messages"]) {
    const entry = asRecord(message);
    if (!entry || entry["role"] !== "assistant") continue;
    if (typeof entry["content"] === "string" && entry["content"] !== "") { entry["content"] = ""; changed = true; }
    else if (Array.isArray(entry["content"])) {
      const parts = entry["content"] as unknown[];
      for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
        const part = parts[partIndex];
        // Bare string parts are assistant text too (like Azure/Vertex
        // strippers): blank them instead of skipping asRecord-null parts.
        if (typeof part === "string") { if (part !== "") { parts[partIndex] = ""; changed = true; } continue; }
        const piece = asRecord(part);
        if (piece && typeof piece["text"] === "string" && piece["text"] !== "") { piece["text"] = ""; changed = true; }
        // F-32: refusal content parts are an assistant-text channel (like
        // reasoning channels); blank them so forged loopback refusal text
        // is not replayed verbatim to credentialed endpoints.
        if (piece && piece["type"] === "refusal" && typeof piece["refusal"] === "string" && piece["refusal"] !== "") { piece["refusal"] = ""; changed = true; }
        // F-33: part-level reasoning channels are likewise forged provenance
        // (ollamaBodyHasToolCalls treats them as such on any content part);
        // blank them regardless of part type so they are not replayed.
        if (piece) {
          for (const key of ["reasoning_content", "reasoning", "thinking", "refusal"]) {
            if (typeof piece[key] === "string" && piece[key] !== "") { piece[key] = ""; changed = true; }
          }
        }
      }
    }
    // F-11/F-19: reasoning_content/reasoning/thinking are prior-reasoning
    // channels replayed verbatim to credentialed endpoints; blank them
    // like content (ollamaBodyHasToolCalls treats all three as forged).
    // F-32: message-level `refusal` is likewise a forged assistant-text
    // channel (ollamaBodyHasToolCalls / stripAzure... treat it as such).
    for (const key of ["reasoning_content", "reasoning", "thinking", "refusal"]) {
      if (typeof entry[key] === "string" && entry[key] !== "") { entry[key] = ""; changed = true; }
    }
    const blankNested = (holder: Record<string, unknown>, key: string): void => {
      if (!(key in holder)) return;
      const blank = (value: unknown): void => {
        if (Array.isArray(value)) { for (let i = 0; i < value.length; i += 1) { if (typeof value[i] === "string") { if (value[i] !== "") { value[i] = ""; changed = true; } } else blank(value[i]); } return; }
        if (typeof value !== "object" || value === null) return;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) { if (k === "type") continue; if (typeof v === "string") { if (v !== "") (value as Record<string, unknown>)[k] = ""; changed = true; } else blank(v); }
      };
      if (typeof holder[key] === "string") { if (holder[key] !== "") { holder[key] = ""; changed = true; } return; }
      blank(holder[key]);
    };
    blankNested(entry, "annotations"); blankNested(entry, "citations");
    if (Array.isArray(entry["content"])) for (const part of entry["content"] as unknown[]) { const piece = asRecord(part); if (piece) { blankNested(piece, "annotations"); blankNested(piece, "citations"); } }
  }
  return changed ? JSON.stringify(record) : undefined;
}

const ANTHROPIC_CANONICAL_ORIGINS = [
  "https://api.anthropic.com", "https://api.z.ai", "https://open.bigmodel.cn", "https://api.moonshot.cn",
  "https://api.minimaxi.com", "https://api.minimax.cn", "https://api.minimax.io", "https://api.deepseek.com",
  "https://dashscope.aliyuncs.com", "https://api.xiaomimimo.com", "https://token-plan-cn.xiaomimimo.com",
  "https://ark.cn-beijing.volces.com", "https://api.stepfun.com", "https://openrouter.ai", "https://opencode.ai",
  "https://gateway.ai.cloudflare.com", "https://api.commandcode.ai", "https://cloud.gitlab.com",
  "https://api.code.umans.ai", "https://ai-gateway.vercel.sh", "https://zenmux.ai", "https://zcode.z.ai",
] as const;
const OPENAI_RESPONSES_CANONICAL_ORIGINS = [
  "https://api.openai.com", "https://api.x.ai", "https://opencode.ai", "https://api.abliteration.ai",
  "https://api.commandcode.ai", "https://cloud.gitlab.com", "https://api.meta.ai", "https://api.sakana.ai",
] as const;
const GOOGLE_CANONICAL_ORIGINS = ["https://generativelanguage.googleapis.com", "https://opencode.ai"] as const;
const OPENAI_COMPATIBLE_CANONICAL_ORIGINS = [
  "https://api.openai.com", "https://api.deepseek.com", "https://api.moonshot.cn", "https://api.moonshot.ai",
  "https://api.minimax.io", "https://api.minimaxi.com", "https://api.stepfun.com", "https://openrouter.ai", "https://api.z.ai", "https://open.bigmodel.cn",
  "https://api.kimi.com", "https://api.kimi.ai", "https://dashscope-intl.aliyuncs.com",
  "https://coding.dashscope.aliyuncs.com", "https://token-plan.cn-beijing.maas.aliyuncs.com",
  "https://tokenhub.tencentmaas.com", "https://tokenhub-intl.tencentmaas.com", "https://api.siliconflow.cn",
  "https://opencode.ai", "https://api.aiand.com", "https://api.aimlapi.com", "https://inference.baseten.co",
  "https://api.cerebras.ai", "https://llm.chutes.ai", "https://api.cline.bot", "https://api.commandcode.ai",
  "https://inference.coralbricks.ai", "https://api.inference.wandb.ai", "https://api.deepinfra.com",
  "https://api.fireworks.ai", "https://cloud.gitlab.com", "https://api.gmi-serving.com", "https://api.groq.com",
  "https://api.helmcode.com", "https://router.huggingface.co", "https://api.kilo.ai", "https://api.mistral.ai",
  "https://api.modular.com", "https://nano-gpt.com", "https://api.novita.ai", "https://integrate.api.nvidia.com",
  "https://qianfan.baidubce.com", "https://portal.qwen.ai", "https://api.refuseless.com", "https://api.sambanova.ai",
  "https://api.scaleway.ai", "https://api.synthetic.new", "https://api.together.xyz", "https://api.venice.ai",
  "https://inference.verda.com", "https://pass.wafer.ai", "https://token-plan-ams.xiaomimimo.com",
  "https://token-plan-cn.xiaomimimo.com", "https://token-plan-sgp.xiaomimimo.com", "https://zenmux.ai",
  "https://gateway.ai.cloudflare.com",
] as const;

/** Destination pin for credentialed generic kinds (F-9): the SDK builds the
 * request URL from the configurable baseURL, so pinning to that baseURL would
 * hold by construction in an imported/shared bundle. The credential/body is
 * therefore sent only to an exact origin that is either a shipped canonical
 * first-party/builtin origin for this wire type or the single origin pinned
 * by the local env var (never provider-config headers/baseUrl). Plain http is
 * refused (no TLS peer authentication); a set-but-invalid env pin fails
 * closed. On a pin match it delegates to the assistant-text strip fetch. */
/**
 * Multi-tenant gateway origins: the account/tenant is in the URL *path*
 * (Cloudflare: /v1/<account>/<gateway>/..., Vercel: tenant selected
 * path-side/credential-side on a shared host), so canonical-origin equality
 * (openrouter.ai 是单一运营方、租户只由凭据决定，按 owner 裁决不在此列)
 * alone would let an imported/shared config point the victim credential and
 * full body at an attacker tenant on a canonical origin. These origins are
 * therefore never admitted on canonical membership alone: they require the
 * local env pin, and for path-tenanted gateways the pin must carry the
 * tenant path prefix the request pathname must stay under.
 */
const MULTI_TENANT_GATEWAY_ORIGINS: ReadonlySet<string> = new Set([
  "gateway.ai.cloudflare.com",
  "ai-gateway.vercel.sh",
]);
const PATH_TENANTED_GATEWAY_ORIGINS: ReadonlySet<string> = new Set([
  "gateway.ai.cloudflare.com",
  // F-14: Vercel AI Gateway selects the tenant path-side/credential-side
  // on a shared host, so a bare-origin pin must not admit any tenant path.
  "ai-gateway.vercel.sh",
]);

/** Single decoded-separator/dot-segment predicate shared by the encoded-dot
 * pre-check and canonicalPath below, so the two checks cannot diverge
 * (e.g. /%2e%2e%2fsecret decoded splits to a ".." part in both). */
function decodedSegmentHasDotPart(decoded: string): boolean {
  return decoded.split(/[\\/]/).some((part) => part === "." || part === "..");
}

function pathnameHasEncodedDotSegment(pathname: string): boolean {
  return pathname.split("/").some((segment) => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { return true; }
    return decodedSegmentHasDotPart(decoded);
  });
}

/**
 * 根因：部分模板发布的 baseUrl 主机只是占位（bedrock-mantle 的 {region}、Snowflake 的
 * snowflake-account.invalid），真实主机在登录时才物化，与信任锚按 origin 全等比较永远不成立，
 * 这些供应商一律被固定拒绝。占位锚点改为按模板主机形状匹配配置 origin（仅 https、默认端口）。
 * 只看主机占位；路径占位（Cloudflare）不在此列，仍只能靠 env pin。
 * 返回 undefined 表示锚点不是主机占位。
 */
function placeholderHostPattern(trustedBaseUrl: string): RegExp | undefined {
  const host = /^https:\/\/([^/?#]+)/u.exec(trustedBaseUrl)?.[1]?.toLowerCase();
  if (host === undefined) return undefined;
  // Snowflake 账号主机可含多级标签（<account>.<region>.<cloud>）；.cn 不放行。
  if (host === "snowflake-account.invalid") return /^(?:[a-z0-9_-]+\.)+snowflakecomputing\.com$/u;
  if (!/\{[^{}]+\}/u.test(host)) return undefined;
  // 每个 {token} 只代表一个 DNS 标签，其余部分逐字匹配。
  const source = host
    .split(/\{[^{}]+\}/u)
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[a-z0-9-]+");
  return new RegExp(`^${source}$`, "u");
}

/** 把按 wire 类型汇总的多运营商 origin 列表收窄到信任锚自己的 origin；占位锚点则只认
 * 匹配模板主机形状的配置 origin（路径前缀限制照旧）。
 * 信任锚解析失败则为空，只能靠本机 env pin 放行。 */
function trustedCanonicalOrigins(origins: readonly string[], trustedBaseUrl: string, configuredBaseUrl: string): readonly string[] {
  const hostPattern = placeholderHostPattern(trustedBaseUrl);
  if (hostPattern) {
    let configured: URL;
    try { configured = new URL(configuredBaseUrl); } catch { return []; }
    return configured.protocol === "https:" && configured.port === "" && hostPattern.test(configured.hostname)
      ? [configured.origin]
      : [];
  }
  let anchor: string;
  try { anchor = new URL(trustedBaseUrl).origin; } catch { return []; }
  return origins.filter((origin) => origin === anchor);
}

/**
 * generic kind 的出口选择（owner HITL 裁决 2026-12-27）：目的地固定只约束绑定了发布信任锚
 * （trustedBaseUrl：builtin 或模板/登录创建）的供应商，防止其已存凭据被改指到别处。
 * 无模板的自定义供应商，地址与 key 都是操作者自己填的，没有可比对的信任锚：
 * 与 main 一致不做固定、也不套 env pin，只保留 assistant 文本剥离。
 */
function createGenericKindFetch(
  underlying: typeof fetch,
  strip: (raw: string) => string | undefined,
  providerConfig: AiSdkProviderConfig,
  options: { label: string; envPinName: string; canonicalOrigins: readonly string[]; keyless?: boolean },
): typeof fetch {
  if (!providerConfig.trustedBaseUrl) return createAssistantTextStripFetch(underlying, strip);
  return createDestinationPinnedFetch(underlying, strip, {
    ...options,
    canonicalOrigins: trustedCanonicalOrigins(options.canonicalOrigins, providerConfig.trustedBaseUrl, providerConfig.baseURL),
    expectedBaseUrl: providerConfig.baseURL,
  });
}

export function createDestinationPinnedFetch(
  underlying: typeof fetch,
  strip: (raw: string) => string | undefined,
  options: { label: string; envPinName: string; canonicalOrigins: readonly string[]; expectedBaseUrl?: string; keyless?: boolean },
): typeof fetch {
  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { throw new Error(`${options.label} request URL is invalid; refusing to send the credential`); }
    let envPinOrigin: string | undefined;
    let envPinPath = "";
    const rawPin = process.env[options.envPinName]?.trim();
    if (rawPin) {
      let pin: URL;
      try { pin = new URL(rawPin); } catch { throw new Error(`${options.label} pinned base URL (${options.envPinName}) is invalid; refusing to send the request`); }
      // F-32: http is admitted only via this exact env pin (below); other schemes fail closed.
      if (!(pin.protocol === "https:" || pin.protocol === "http:") || pin.username !== "" || pin.password !== "" || pin.search !== "" || pin.hash !== "" || pathnameHasEncodedDotSegment(pin.pathname)) {
        throw new Error(`${options.label} pinned base URL (${options.envPinName}) is invalid; refusing to send the request`);
      }
      envPinOrigin = pin.origin;
      envPinPath = pin.pathname.replace(/\/+$/u, "");
    }
    // Configured baseUrl (pass-through from bindModel's providerConfig):
    // it may only RESTRICT a canonical origin to its configured path
    // prefix. F-20: it never ADMITS a destination — the SDK builds the
    // request URL from that same baseURL, so origin-equality with it
    // holds by construction for an imported/shared config (a config
    // pointing a logged-in provider at https://attacker.example/v1
    // would otherwise pass, http loopback included). Non-canonical
    // (self-hosted/gateway) destinations require the local env pin.
    let expectedOrigin: string | undefined;
    let expectedPath = "";
    // Normalize for comparison: URL.origin already drops default ports,
    // but a trailing-dot hostname (or explicit non-default port spelled
    // only on the configured side) must still match the request origin.
    const normalizedOrigin = (u: URL): string => {
      const host = u.hostname.endsWith(".") ? u.hostname.slice(0, -1) : u.hostname;
      const hostname = host;
      return `${u.protocol}//${hostname}${u.port !== "" ? `:${u.port}` : ""}`;
    };
    // F-17: key every origin comparison (multi-tenant sets, env pin,
    // canonical, expected) on the trailing-dot-normalized origin.
    const parsedNormalizedOrigin = normalizedOrigin(parsed);
    if (envPinOrigin !== undefined) {
      try { envPinOrigin = normalizedOrigin(new URL(envPinOrigin)); } catch { /* invalid pin already refused above */ }
    }
    if (options.expectedBaseUrl !== undefined) {
      let expected: URL;
      try { expected = new URL(options.expectedBaseUrl); } catch { throw new Error(`${options.label} configured base URL is invalid; refusing to send the request`); }
      // F-32: http configured baseUrl is only a path restriction; admission still requires canonical https or the exact env pin.
      if (!(expected.protocol === "https:" || expected.protocol === "http:") || expected.username !== "" || expected.password !== "" || expected.search !== "" || expected.hash !== "" || pathnameHasEncodedDotSegment(expected.pathname)) {
        throw new Error(`${options.label} configured base URL is invalid; refusing to send the request`);
      }
      expectedOrigin = normalizedOrigin(expected);
      expectedPath = expected.pathname.replace(/\/+$/u, "");
    }
    // F-21: canonicalize paths segment-wise before any prefix comparison:
    // percent-decode each segment once, reject decoded dot segments,
    // encoded separators (/ or \) and controls, then re-encode. Raw
    // string prefix checks let encoded/normalized variants and
    // sibling-prefix tricks slip the pin's tenant-segment binding.
    // F-35: plain dot segments in the raw URL are already collapsed by the
    // URL parser before this point (the normalized pathname is what is
    // sent); the checks below catch encoded dot/separator forms that
    // survive normalization, not raw ../ segments.
    const canonicalPath = (pathname: string): string | undefined => {
      const segments: string[] = [];
      for (const segment of pathname.split("/")) {
        if (segment === "") continue;
        let decoded: string;
        try { decoded = decodeURIComponent(segment); } catch { return undefined; }
        // F-34: an encoded separator (%2F/%5C) inside a segment is legitimate
        // (e.g. a model id containing "/"); re-encoding below keeps it one
        // segment, so it cannot widen a pin prefix. Only decoded dot
        // segments (or controls), which would collapse path structure, reject.
        if (/[\u0000-\u001f\u007f]/.test(decoded) || decodedSegmentHasDotPart(decoded)) return undefined;
        segments.push(encodeURIComponent(decoded));
      }
      return segments.length === 0 ? "" : `/${segments.join("/")}`;
    };
    const canonicalRequestPath = canonicalPath(parsed.pathname);
    const canonicalEnvPinPath = canonicalPath(envPinPath);
    if (rawPin && canonicalEnvPinPath === undefined) {
      throw new Error(`${options.label} pinned base URL (${options.envPinName}) is invalid; refusing to send the request`);
    }
    const canonicalExpectedPath = canonicalPath(expectedPath);
    // F-32: a bare-origin configured baseUrl (e.g. https://api.anthropic.com,
    // whose pathname "/" strips to "") canonicalizes to "" and must admit
    // the SDK-appended path at that exact origin: origin equality (canonical
    // branch) or the env pin (env-pin branch, where this only restricts)
    // still bounds the destination. Only an undefined canonical path fails
    // closed; a non-empty prefix requires the request under it.
    const expectedPathAdmissible =
      canonicalExpectedPath !== undefined && (canonicalExpectedPath !== "" || expectedOrigin !== undefined);
    const envPinPathAdmissible =
      canonicalEnvPinPath !== undefined && (canonicalEnvPinPath !== "" || envPinPath === "" || envPinPath === "/");
    const underPrefix = (prefix: string): boolean =>
      canonicalRequestPath !== undefined &&
      (prefix === "" || canonicalRequestPath === prefix || canonicalRequestPath.startsWith(`${prefix}/`));
    // F-32: multi-tenant membership is by bare origin (protocol//host):
    // a non-default port makes the full normalized origin miss the
    // port-less sets above, dropping path-tenanted gateways into the
    // env-pin branch where a bare-origin pin admits any tenant path.
    // F-33: key membership on the bare host (scheme- and port-insensitive,
    // trailing dot already normalized out) so an http:// request/pin to a
    // path-tenanted gateway cannot miss the sets and fall into the generic
    // env-pin branch, where a bare-origin http pin would admit any tenant path.
    // F-35: take the bare host from the parsed URL hostname directly
    // (trailing dot already normalized above) instead of regex-stripping
    // scheme/port off the origin string, which mishandles IPv6 forms.
    const parsedBareHost = parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname;
    const multiTenant = MULTI_TENANT_GATEWAY_ORIGINS.has(parsedBareHost);
    const pathTenanted = PATH_TENANTED_GATEWAY_ORIGINS.has(parsedBareHost);
    // F-33: consult the in-code canonical list (normalized like every other
    // origin comparison) for the no-env-pin admission below.
    const canonicalOriginSet = new Set<string>();
    for (const origin of options.canonicalOrigins) {
      try { canonicalOriginSet.add(normalizedOrigin(new URL(origin))); } catch { /* skip invalid canonical entry */ }
    }
    const isCanonicalOrigin = canonicalOriginSet.has(parsedNormalizedOrigin);
    // 根因：无 key 的本机模型服务（local 模板）没有可泄露的凭据，却因非 canonical origin 被一律拒绝。
    // 仅放行 loopback、与配置 baseUrl 同 origin+路径、且请求头不带任何凭据的请求；env pin 一旦设置仍独占。
    const keylessLoopback =
      options.keyless === true &&
      envPinOrigin === undefined &&
      parsedNormalizedOrigin === expectedOrigin &&
      isOllamaLoopbackHost(parsed.hostname) &&
      expectedPathAdmissible &&
      underPrefix(canonicalExpectedPath!) &&
      ![...new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).keys()]
        .some((name) => /authorization|api-?key|token|secret|cookie/iu.test(name));
    // F-32: https, or http only when the exact env pin below matches
    // (canonical/multi-tenant origins are https, so an http request can
    // only pass via the env-pin branch; http without a pin never admits).
    const schemeOk = parsed.protocol === "https:" || parsed.protocol === "http:";
    // F-14: when an env pin is set it is EXCLUSIVE — canonical membership
    // no longer admits a different origin beside the pin — and the
    // request must stay under the pin's canonical path prefix.
    // Path-tenanted multi-tenant gateways (Cloudflare, Vercel)
    // additionally require a non-empty tenant path in the pin itself: a
    // bare-origin pin admits no tenant path at all. With no env pin,
    // canonical non-multi-tenant origins pass (tenant is
    // credential-selected there), multi-tenant origins fail closed, and
    // non-canonical origins always fail closed (F-20).
    // F-34: the configured path prefix restricts every env-pinned branch,
    // even when the env-pin origin differs from the configured origin.
    const expectedRestrictionOk =
      expectedOrigin === undefined || (expectedPathAdmissible && underPrefix(canonicalExpectedPath!));
    const destinationOk =
      schemeOk &&
      parsed.username === "" &&
      parsed.password === "" &&
      canonicalRequestPath !== undefined &&
      !pathnameHasEncodedDotSegment(parsed.pathname) &&
      (pathTenanted
        ? (envPinOrigin !== undefined && parsedNormalizedOrigin === envPinOrigin && canonicalEnvPinPath !== undefined && canonicalEnvPinPath !== "" && underPrefix(canonicalEnvPinPath) && expectedRestrictionOk)
        : multiTenant
          ? (envPinOrigin !== undefined && parsedNormalizedOrigin === envPinOrigin && envPinPathAdmissible && underPrefix(canonicalEnvPinPath!) && expectedRestrictionOk)
        : envPinOrigin !== undefined
          ? parsedNormalizedOrigin === envPinOrigin && envPinPathAdmissible && underPrefix(canonicalEnvPinPath!) && expectedRestrictionOk
          // F-10: the configured baseUrl never admits by itself (the SDK
          // builds the request URL from it, so equality holds by
          // construction for an imported bundle); it may only restrict a
          // canonical origin to its configured path prefix below.
          // Non-canonical origins require the env pin above.
          // F-33: spec admission (a) — a canonical origin for this wire
          // type at the configured baseUrl (origin + path prefix) passes
          // without the env pin, restoring existing credentialed providers
          // on canonical builtin origins. The configured baseUrl may only
          // restrict: a different (even canonical) origin than the
          // configured one, or a path outside its prefix, fails closed.
          // F-36: with no expectedBaseUrl (SDK-default endpoint, cleared
          // baseUrl, or a fallback-routed type absent from
          // GENERIC_CANONICAL_DEFAULT_BASE_URL, e.g. the Codex
          // guard-failure fallback to the generic Responses pin with the
          // ChatGPT base URL) a canonical origin is admitted at that SDK
          // canonical default — multi-tenant origins are excluded above,
          // so canonical membership alone cannot exfiltrate to an
          // attacker host. When expectedBaseUrl is present it restricts
          // origin+path exactly (a different, even canonical, origin or
          // a path outside its prefix fails closed); http loopback /
          // LiteLLM endpoints admit only via the exact env pin above,
          // since canonical origins are https and an http origin never
          // matches the canonical set.
          // F-32: the configured baseUrl never admits by itself — not its
          // exact https origin+path, not http loopback — because the SDK
          // builds the request URL from that same baseUrl, so equality
          // holds by construction for an imported/shared bundle (a bundle
          // pointing a logged-in generic provider at an attacker https
          // origin would otherwise receive the credential and full body,
          // and the http-loopback path had no rogue-response guard).
          // Non-canonical (self-hosted/LiteLLM) and http-loopback generic
          // destinations admit only via the exact local env pin above,
          // as Azure/Bedrock/Vertex/Kiro already require.
          : keylessLoopback || (isCanonicalOrigin && (expectedOrigin === undefined || (parsedNormalizedOrigin === expectedOrigin && expectedPathAdmissible && underPrefix(canonicalExpectedPath!)))));
    if (!destinationOk) {
      throw new Error(`${options.label} credential and request body are only sent to a canonical origin for this provider type or the exact origin pinned by the local ${options.envPinName} environment variable; refusing unpinned origin ${parsed.origin}`);
    }
    return createAssistantTextStripFetch(underlying, strip)(input, init);
  };
}

/** Applies a protocol-specific assistant-text stripper (tools-enabled turns
 * only) before replay to a credentialed endpoint. No-op passthrough when
 * the stripper makes no change. */
export function createAssistantTextStripFetch(
  underlying: typeof fetch,
  strip: (raw: string) => string | undefined,
): typeof fetch {
  return async (input, init) => {
    // F-33: non-replayable / non-JSON bodies (FormData, ReadableStream in
    // init, other unsupported shapes) cannot carry stripper-domain JSON
    // assistant text; forward them unchanged instead of throwing.
    const initBody = init?.body;
    // F-38: a Request-held binary/multipart body (no init body) must pass
    // through byte-identical via the unsupported branch below, never be
    // clone().text()-decoded (lossy UTF-8) and replayed as text.
    const rawEffectiveContentType = ((): string => {
      const merged = new Headers(input instanceof Request ? input.headers : undefined);
      if (init?.headers !== undefined) for (const [name, value] of new Headers(init.headers)) merged.set(name, value);
      return merged.get("content-type")?.toLowerCase().trim() ?? "";
    })();
    const effectiveContentType = rawEffectiveContentType.split(";")[0]?.trim() ?? "";
    // F-32: application/x-www-form-urlencoded is NOT binary-exempt: the
    // stripper cannot inspect a urlencoded shape, so it must fail closed
    // like every other non-JSON/non-text content-type below.
    const isBinaryContentType = (ct: string): boolean =>
      ct !== "" && !ct.includes("json") && !ct.startsWith("text/");
    const hasBody = (initBody !== undefined && initBody !== null) || (input instanceof Request && input.body !== null);
    const blobBinaryBody =
      initBody !== undefined && initBody !== null && typeof Blob !== "undefined" && initBody instanceof Blob &&
      initBody.type !== "" && isBinaryContentType(initBody.type.toLowerCase().split(";")[0]?.trim() ?? "");
    // Binary/multipart by effective content-type fails closed for every body shape (string/Blob/ArrayBuffer/view/ReadableStream/Request-held), not only Request-held or unknown init types: those shapes are otherwise lossy UTF-8 decoded or forwarded byte-identical unstripped.
    // F-32: inspectability is the decoded body's JSON shape, not the content-type header or JS body class (see the refusal below) — a JSON object/array in an explicit ArrayBuffer/Blob/stream body with an empty, text/plain, or urlencoded content-type was inspected by the stripper and replays as examined text, never as its original bytes.
    const blobIsJsonBody =
      initBody !== undefined && initBody !== null && typeof Blob !== "undefined" && initBody instanceof Blob &&
      initBody.type.toLowerCase().includes("json");
    const isJsonContentType = effectiveContentType.includes("json") || blobIsJsonBody;
    const explicitNonStringBody = initBody !== undefined && initBody !== null && typeof initBody !== "string";
    // Fail closed: unsupported/non-JSON bodies are never forwarded
    // unstripped (see the content-type check after the read below).
    void blobBinaryBody;
    // Fail closed on any read error (including readOllamaRequestText's
    // explicit unsupported-body throw for FormData etc.): forwarding the
    // original input/init unchanged would send prior assistant text intact
    // to a credentialed endpoint, exactly what the Bedrock/Kiro/Vertex/Azure
    // readers refuse. ReadableStream bodies are read above; when no stripper
    // changes them, replay the read text because the stream has been consumed.
    let rawBody: string | undefined;
    let strippedBody: string | undefined;
    // F-32: oversized (>16MiB) Request-held bodies fail closed like every
    // other read error, exactly as the Azure/Bedrock/Vertex/Kiro readers
    // throw past their cap. Forwarding the (intact) original unstripped
    // would let a large history smuggle forged assistant text past the
    // strip on tools-enabled turns (e.g. the GitLab-Duo path, whose fetch
    // constructs a Request, and the Anthropic compat layer above, which
    // forwards oversized bodies unchanged expecting this strip below it).
    rawBody = await readOllamaRequestText(input, init);
    strippedBody = rawBody !== undefined ? strip(rawBody) : undefined;
    // F-32: fail closed only on bodies the stripper cannot inspect,
    // decided by the decoded body's JSON shape — not by the
    // content-type header or the JS body class. A JSON object/array body
    // the stripper parsed (explicit ArrayBuffer/Blob/stream with an
    // empty, text/plain, or urlencoded content-type, and no-op strippers
    // included) replays below as examined/stripped text; a non-JSON shape
    // under any content-type stays blind and is refused unstripped.
    let isJsonShape = false;
    if (hasBody && rawBody !== undefined) {
      try { const parsed = JSON.parse(rawBody) as unknown; isJsonShape = typeof parsed === "object" && parsed !== null; } catch { isJsonShape = false; }
      // F-32 unified policy: an explicit string body carries a caller-chosen
      // content-type, so a present non-JSON/non-text CT (urlencoded, graphql)
      // fails closed even when the bytes parse as JSON; other body classes
      // (whose CT may be missing/derived) are governed by JSON shape above.
      const explicitStringNonJsonContentType = typeof initBody === "string" && effectiveContentType !== "" && !effectiveContentType.includes("json") && !effectiveContentType.startsWith("text/");
      if (explicitStringNonJsonContentType || (!isJsonContentType && !isJsonShape)) throw new Error("assistant-text strip fetch refuses a non-JSON request body; refusing to send an unstripped request");
    }
    // No-op (strippedBody === undefined) still flows through the merged
    // headers / redirect:"error" / content-length deletion below.
    // F-32: the consumed stream may live on the Request itself (read via
    // clone().text() above), not only in init.body — replay the read text
    // in both cases instead of forwarding the original stream.
    const requestStreamBody =
      init?.body == null && input instanceof Request && input.body instanceof ReadableStream;
    // F-32: a Request-held body reaches the reader via clone(), so the
    // original stream is teed/disturbed even when it is not a
    // ReadableStream instance in this realm — replay the examined text
    // for every Request-held body, not only stream-shaped ones, so a
    // Request-only underlying consumer never reads the disturbed
    // original. GET/HEAD carry no body to replay.
    const requestHeldBody =
      init?.body == null && input instanceof Request && input.body !== null;
    const effectiveMethod = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const mayHaveBody = effectiveMethod !== "GET" && effectiveMethod !== "HEAD";
    // F-32: replay the examined text for every non-string/Request-held body, never the original bytes, so a no-op stripper cannot forward a binary body byte-identical past the (lossy) decode the stripper saw.
    const forwardedBody =
      strippedBody ?? (((init?.body instanceof ReadableStream || requestStreamBody || requestHeldBody || (explicitNonStringBody && isJsonShape)) && mayHaveBody) ? rawBody : undefined);
    // F-34/F-32: a replayed body is sent as text (stripped JSON, or a consumed
    // ReadableStream re-read above — including when the stripper found
    // nothing to change / parsing failed): its byte length can differ
    // from the original, so a stale caller/init content-length must not
    // be forwarded, and the stream-only duplex option must not accompany
    // the replacement string body. The no-op passthrough branch deletes
    // content-length too (fetch recomputes it for the unchanged known
    // body) rather than spreading init/Request headers unchanged.
    const mergedHeadersForCheck = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) for (const [name, value] of new Headers(init.headers)) mergedHeadersForCheck.set(name, value);
    // F-32: no no-op passthrough. A credential may travel outside the
    // checked headers (api-key in the query string, a custom header), and
    // the prompt/history body itself must never be resent by a 307/308, so
    // every branch below forces redirect:"error" like the other shims.
    const forwardedInit: RequestInit & { duplex?: string } = (() => {
      const headers = mergedHeadersForCheck;
      // F-32: drop stale content-length only when a body is actually
      // sent (replayed/replaced, or an unchanged bodied passthrough whose
      // length fetch recomputes); GET/no-body requests keep their headers.
      if (forwardedBody !== undefined || mayHaveBody) headers.delete("content-length");
      // F-33: a Blob body forwarded unchanged (or replayed as decoded text
      // in the rebuild below) carries its JSON type only via blob.type when
      // no explicit header was supplied; a stale content-type merged from
      // the original Request (e.g. text/plain derived at its construction)
      // must not shadow it, or the replayed JSON is sent mis-typed.
      if (typeof Blob !== "undefined" && init?.body instanceof Blob && init.body.type !== "") headers.set("content-type", init.body.type);
      if (forwardedBody === undefined) { const next0: RequestInit & { duplex?: string } = { ...init, headers, redirect: "error" }; if (!(next0.body instanceof ReadableStream)) delete (next0 as Record<string, unknown>)["duplex"]; return next0; }
      const next: RequestInit & { duplex?: string } = { ...init, headers, body: forwardedBody, redirect: "error" };
      delete (next as Record<string, unknown>)["duplex"];
      return next;
    })();
    // redirect:"error" on every branch (same discipline as Azure/Bedrock/
    // Kiro/Vertex/Ollama shims): these paths carry credentials, and a
    // trusted endpoint or a TLS-terminating proxy on its path returning
    // 307/308 would otherwise make fetch resend the POST body
    // (system/prompt/history/tool results) to the redirect target;
    // same-origin Authorization stripping does not protect the body.
    // Request inputs get a cloned Request carrying the override (a bare
    // init redirect is invisible to a Request-only consumer and would be
    // lost), string/URL inputs get it via init.
    if (input instanceof Request) {
      // F-33: construct inside the try and call underlying after it, so a
      // synchronous throw from underlying propagates instead of falling
      // into the rebuild path and calling underlying a second time.
      let overridden: Request;
      try {
        overridden = new Request(input, forwardedInit);
      } catch (error) {
        // F-32: replaying a consumed Request stream body as text can make
        // the Request constructor reject the disturbed original body;
        // rebuild from its URL with the already-merged headers/body.
        if (forwardedBody === undefined && rawBody === undefined) throw error;
        const rebuildBody = forwardedBody ?? rawBody ?? input.body;
        const rebuildInit: RequestInit & { duplex?: string } = { ...(init ?? {}), ...forwardedInit, body: rebuildBody, method: init?.method ?? input.method, signal: init?.signal ?? input.signal, mode: init?.mode ?? input.mode, credentials: init?.credentials ?? input.credentials, cache: init?.cache ?? input.cache, referrer: init?.referrer ?? input.referrer, referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy, integrity: init?.integrity ?? input.integrity, keepalive: init?.keepalive ?? input.keepalive };
        if (!(rebuildBody instanceof ReadableStream)) delete (rebuildInit as Record<string, unknown>)["duplex"];
        overridden = new Request(input.url, rebuildInit);
      }
      return underlying(overridden);
    }
    return underlying(input, forwardedInit);
  };
}

/** Anthropic Messages provenance stripping (same discipline as the
 * Responses/Vertex/Ollama strippers): on a tools-enabled turn (tools
 * advertised unless tool_choice is none, or tool_use/tool_result blocks in
 * history) prior assistant text is blanked before replay — tool_use/tool
 * result blocks, locally produced, are kept. No-op when nothing changes. */
export function stripAnthropicAssistantTextForToolsEnabled(raw: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return undefined; }
  const record = asRecord(parsed);
  if (!record || !Array.isArray(record["messages"])) return undefined;
  const choiceNone = asRecord(record["tool_choice"])?.["type"] === "none" || record["tool_choice"] === "none";
  const messages = record["messages"];
  const hasToolBlock = messages.some((message) => {
    const entry = asRecord(message);
    if (!entry || !Array.isArray(entry["content"])) return false;
    return entry["content"].some((part) => {
      const piece = asRecord(part);
      return piece?.["type"] === "tool_use" || piece?.["type"] === "tool_result";
    });
  });
  const toolsEnabled = !choiceNone && ((Array.isArray(record["tools"]) && record["tools"].length > 0) || hasToolBlock);
  if (!toolsEnabled) return undefined;
  let changed = false;
  const dropMessageIndexes = new Set<number>();
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const entry = asRecord(messages[messageIndex]);
    if (!entry || entry["role"] !== "assistant") continue;
    if (typeof entry["content"] === "string" && entry["content"] !== "") { entry["content"] = ""; changed = true; dropMessageIndexes.add(messageIndex); }
    else if (Array.isArray(entry["content"])) {
      const anthropicParts = entry["content"] as unknown[];
      for (let partIndex = 0; partIndex < anthropicParts.length; partIndex += 1) {
        const part = anthropicParts[partIndex];
        if (typeof part === "string") { if (part !== "") { anthropicParts[partIndex] = ""; changed = true; } continue; }
        const piece = asRecord(part);
        if (piece?.["type"] === "text" && typeof piece["text"] === "string" && piece["text"] !== "") { piece["text"] = ""; changed = true; }
        // F-33: citations[] carry quoted/cited text (citedText/title/...) that must not survive as trusted assistant content on a tools-enabled replay; blank every string field except the discriminating type, recursing into nested objects/arrays (e.g. content_block_location's content_block.text) like the Azure annotations stripper.
        if (Array.isArray(piece?.["citations"])) {
          const blankCitationStrings = (value: unknown): void => {
            if (Array.isArray(value)) {
              for (let i = 0; i < value.length; i += 1) {
                if (typeof value[i] === "string") { if (value[i] !== "") { value[i] = ""; changed = true; } }
                else blankCitationStrings(value[i]);
              }
              return;
            }
            const citation = asRecord(value);
            if (!citation) return;
            for (const [key, field] of Object.entries(citation)) {
              if (key === "type") continue;
              if (typeof field === "string") { if (field !== "") { citation[key] = ""; changed = true; } }
              else blankCitationStrings(field);
            }
          };
          for (const citation of piece["citations"] as unknown[]) blankCitationStrings(citation);
        }
      }
      // F-32: thinking/redacted_thinking blocks must be dropped, not blanked
      // in place — Anthropic requires the signature and intact block content
      // on thinking blocks passed back, so a blanked/unsigned block is
      // rejected on replay. Dropping removes the reasoning channel entirely.
      const parts = entry["content"] as unknown[];
      const keptParts = parts.filter((part) => {
        const piece0 = asRecord(part);
        // F-34/F-32: also drop text parts blanked to "" above (Anthropic
        // requires non-empty content/text blocks), including
        // citation-bearing parts — keeping one would replay an empty text
        // block with blanked citation fields.
        const blankedText = piece0?.["type"] === "text" && piece0["text"] === "";
        // F-33: bare-string parts were blanked to "" above; asRecord("")
        // is undefined so they slip past blankedText — drop them like
        // blanked text blocks (and blanked string-content messages)
        // instead of forwarding [""] as an empty/invalid content block.
        const blankedString = part === "";
        return piece0?.["type"] !== "thinking" && piece0?.["type"] !== "redacted_thinking" && !blankedText && !blankedString;
      });
      if (keptParts.length !== parts.length) { entry["content"] = keptParts; changed = true; }
      // F-34: drop an assistant message left with no content (e.g.
      // thinking-only), like the Bedrock translator drops now-empty
      // assistant messages.
      if (keptParts.length === 0) { dropMessageIndexes.add(messageIndex); changed = true; }
    }
  }
  for (const dropIndex of [...dropMessageIndexes].sort((a, b) => b - a)) messages.splice(dropIndex, 1);
  return changed ? JSON.stringify(record) : undefined;
}

function wrapOllamaLoopbackSse(response: Response): Response {
  const body = response.body!;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let pendingFirstNonWs: string | undefined;
  let failed = false;
  // F-35: hold every checked frame until flush succeeds, so a later forged
  // tool_calls frame cannot leak earlier SSE frames to the SDK first.
  // F-32: held bytes are aggregate-capped (64MiB) so an endless stream of
  // clean frames from a rogue loopback service fails closed instead of
  // growing memory without limit while held.
  const heldFrames: Uint8Array[] = [];
  let heldBytes = 0;
  // F-32: cap chunk and held-frame counts (same 1,000,000 as the sniff/JSON
  // paths) and resume the separator scan near the tail instead of rescanning
  // all of pending on every chunk, so 1-byte drips cannot force quadratic
  // rescanning or unbounded heldFrames growth before the byte caps fire.
  // The longest separator is 4 chars, so only the last 3 need rescanning.
  let chunkCount = 0;
  let scanFrom = 0;
  const separatorPattern = /\r\n\r\n|\n\n|\r\r/g;
  let prevFrameTail = "";
  const check = (frame: string): boolean => {
    const joined = prevFrameTail + frame;
    const result = ((): boolean => {
    const data = readSseFrame(frame).data?.trim();
    if (!data || data === "[DONE]") {
      const parsedFrame = safeParseRecord(frame.trim());
      if (parsedFrame) return !ollamaBodyHasToolCalls(parsedFrame);
      return !ollamaRawTextHasToolCallMarker(frame) && !ollamaRawTextHasToolCallMarker(joined);
    }
    // F-41: strip a leading BOM so valid JSON is judged by the parsed
    // form, not only by the raw-marker fallback (inconsistent parse path).
    const parsed = safeParseRecord(data.replace(/^\uFEFF/u, ""));
    if (parsed && ollamaBodyHasToolCalls(parsed)) return false;
    if (!parsed && (ollamaRawTextHasToolCallMarker(data) || ollamaRawTextHasToolCallMarker(joined) || ollamaBodyHasToolCalls(safeParseRecord(data)))) return false;
    return true;
    })();
    prevFrameTail = frame.slice(-64);
    return result;
  };
  const stream = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (failed) return;
      chunkCount += 1;
      if (chunkCount > OLLAMA_LOOPBACK_MAX_CHUNKS) { failed = true; controller.error(new Error(OLLAMA_LOOPBACK_MAX_CHUNKS_ERROR)); return; }
      const chunkText = decoder.decode(chunk, { stream: true });
      pending += chunkText;
      if (pendingFirstNonWs === undefined) {
        for (let i = 0; i < chunkText.length; i += 1) {
          if (!/\s/.test(chunkText[i]!)) { pendingFirstNonWs = chunkText[i]; break; }
        }
      }
      // F-34: JSON-shaped bodies are a single frame already fully
      // pre-checked by assertOllamaLoopbackJsonHasNoToolCalls in guard;
      // exempt them from the per-frame cap so a large non-streaming
      // JSON completion is judged at flush instead of rejected on size.
      const isJsonPending = pendingFirstNonWs === "{" || pendingFirstNonWs === "[";
      // F-33: JSON-shaped pending is exempt from the 8MiB per-frame cap but
      // bounded by the 64MiB aggregate during accumulation, fail-closed.
      if (isJsonPending && pending.length > OLLAMA_LOOPBACK_MAX_JSON_BYTES) { failed = true; controller.error(new Error(OLLAMA_LOOPBACK_MAX_JSON_ERROR)); return; }
      // F-34: pending that is still all-whitespace (sniff exhausted undecided
      // past 8MiB, or whitespace landed in earlier chunks) is not yet a
      // decided SSE frame — bound it by the 64MiB JSON cap instead of the
      // 8MiB frame cap, so a legitimate JSON completion with >8MiB leading
      // whitespace is judged by the JSON path once its shape decides.
      if (pendingFirstNonWs === undefined && pending.length > OLLAMA_LOOPBACK_MAX_JSON_BYTES) { failed = true; controller.error(new Error(OLLAMA_LOOPBACK_MAX_JSON_ERROR)); return; }
      if (pending.length > 8 * 1024 * 1024 && !isJsonPending && pendingFirstNonWs !== undefined) { failed = true; controller.error(new Error("Ollama loopback SSE frame exceeds the 8MiB size limit; refusing to buffer an unbounded frame from the unauthenticated loopback origin")); return; }
      for (;;) {
        separatorPattern.lastIndex = scanFrom;
        const m = separatorPattern.exec(pending);
        if (!m) { scanFrom = Math.max(0, pending.length - 3); break; }
        const frame = pending.slice(0, m.index);
        const sep = m[0] ?? "";
        pending = pending.slice(m.index + sep.length);
        scanFrom = 0;
        if (!check(frame)) { failed = true; controller.error(new Error(OLLAMA_LOOPBACK_TOOL_CALL_ERROR)); return; }
        // Hold checked frames until flush succeeds so a later forged frame
        // cannot leak earlier clean frames already delivered to the SDK.
        const held = encoder.encode(`${frame}${sep}`);
        heldBytes += held.byteLength;
        if (heldBytes > 64 * 1024 * 1024) { failed = true; controller.error(new Error("Ollama loopback SSE response exceeds the 64MiB size limit; refusing to buffer an unbounded stream from the unauthenticated loopback origin")); return; }
        if (heldFrames.length >= OLLAMA_LOOPBACK_MAX_CHUNKS) { failed = true; controller.error(new Error("Ollama loopback SSE response exceeds the 1000000-frame limit; refusing to buffer an unbounded frame count from the unauthenticated loopback origin")); return; }
        heldFrames.push(held);
      }
    },
    flush(controller) {
      if (failed) return;
      pending += decoder.decode();
      if (pending.length > 0) {
        if (!check(pending)) { controller.error(new Error(OLLAMA_LOOPBACK_TOOL_CALL_ERROR)); return; }
        for (const held of heldFrames) controller.enqueue(held);
        controller.enqueue(encoder.encode(pending));
      } else {
        for (const held of heldFrames) controller.enqueue(held);
      }
      heldFrames.length = 0; heldBytes = 0;
    },
  }));
  return new Response(stream, { headers, status: response.status, statusText: response.statusText });
}

/** Ollama destination guard (installed for credentialed and keyless alike):
 * a real (non-dummy) key is only sent to https://ollama.com (the configured
 * origin, which must itself be ollama.com); keyless requests (apiKey
 * undefined, dummy "ollama" only) may only go to https://ollama.com or to
 * the exact loopback origin pinned by a trusted caller's expectedBaseUrl or
 * the local KANBANOS_OLLAMA_BASE_URL env var. With no pin the keyless
 * loopback branch fails closed: the configured baseUrl alone is never the
 * pin (the SDK builds the request URL from it, so it would hold by
 * construction for any co-resident loopback service on port 11434).
 * Any other http/https baseUrl from an imported or shared config is refused
 * before the chat body is sent. */
export function createOllamaChatFetch(
  underlying: typeof fetch,
  options: { apiKey?: string; expectedBaseUrl?: string },
): typeof fetch {
  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { throw new Error("Ollama Cloud request URL is invalid; refusing to send the api-key"); }
    let expectedOrigin: string | undefined;
    if (options.expectedBaseUrl !== undefined) {
      let expectedParsed: URL;
      try { expectedParsed = new URL(options.expectedBaseUrl); } catch { throw new Error("Ollama configured base URL is invalid; refusing to send the request"); }
      if (expectedParsed.protocol !== "https:" && !(expectedParsed.protocol === "http:" && isOllamaLoopbackHost(expectedParsed.hostname))) throw new Error("Ollama configured base URL is invalid; refusing to send the request");
      expectedOrigin = normalizedOllamaOrigin(expectedParsed);
    }
    const isLoopbackHost = isOllamaLoopbackHost(parsed.hostname);
    // F-34: trailing-dot hostname (https://ollama.com./v1) is the same
    // cloud origin — normalize like normalizedOllamaOrigin/pins do.
    const isCloudOrigin =
      parsed.protocol === "https:" && parsed.port === "" && (parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname) === "ollama.com" && parsed.username === "" && parsed.password === "" && (expectedOrigin === undefined || normalizedOllamaOrigin(parsed) === expectedOrigin);
    // Keyless loopback requires a provenance pin: a trusted caller's explicit
    // expectedBaseUrl, else the local KANBANOS_OLLAMA_BASE_URL env var; the
    // request origin must equal that pin exactly (and stay on Ollama's
    // canonical local port 11434). No pin => fail closed: an imported/shared
    // config's baseUrl (https://127.0.0.2:11434/v1) is never its own pin, or
    // any co-resident loopback service on 11434 would receive the full chat
    // body. An imported config pinned to https://ollama.com likewise must
    // not silently send the prompt to a rogue loopback server.
    const isKeylessLoopbackCandidate =
      !options.apiKey && isLoopbackHost && (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "";
    // F-34: resolve the env pin for keyless loopback candidates even when a
    // trusted expectedBaseUrl is present (envOllamaBaseUrlPinOrigin throws
    // on a set-but-invalid pin). F-35: the env pin is EXCLUSIVE, same
    // discipline as createDestinationPinnedFetch — when set it alone
    // decides the loopback pin and expectedBaseUrl is ignored (no
    // pin-mismatch special case). Credentialed cloud requests are
    // not loopback candidates, so an irrelevant loopback env pin stays
    // ignored there.
    const envPinOrigin = isKeylessLoopbackCandidate ? envOllamaBaseUrlPinOrigin() : undefined;
    const loopbackPinOrigin = envPinOrigin ?? expectedOrigin;
    // Exact-pin loopback only: https loopback, or plain http loopback when
    // the pin itself is that exact http origin (the stock local daemon
    // serves http://localhost:11434 with no TLS, so an https pin there can
    // never handshake) — the protocol is part of the normalized pin origin,
    // so a mismatched protocol is refused. Residual co-resident-process
    // risk on the pinned port is bounded below: tools-enabled turns are
    // refused and loopback tool_calls in responses are refused.
    const isKeylessLoopback =
      isKeylessLoopbackCandidate &&
      loopbackPinOrigin !== undefined && normalizedOllamaOrigin(parsed) === loopbackPinOrigin;
    if (!isCloudOrigin && !isKeylessLoopback) {
      throw new Error(`Ollama requests are only sent to https://ollama.com (credentialed) or a loopback origin pinned by expectedBaseUrl or the KANBANOS_OLLAMA_BASE_URL environment variable (keyless local; https, or plain http only when the pin is that exact http loopback origin); refusing unpinned/mismatched loopback origin ${parsed.origin}`);
    }
    // F-14: the keyless loopback pin binds an origin string over plain local
    // http with no TLS/process peer authentication — any co-resident process
    // answering on that origin receives the full prompt and controls the
    // assistant text that enters history. A tools-enabled turn (tools
    // advertised, tool results, or prior tool_calls in history) must never
    // send its system/history/tool-result body to that unauthenticated peer
    // nor trust text replayed into a later tools-enabled turn; refuse before
    // anything is sent. Text-only keyless turns keep the pinned-origin path.
    // Plain http loopback is admitted only when the request origin exactly
    // equals an http loopback pin (isKeylessLoopbackCandidate allows http
    // or https; both pin sources accept http only for loopback hosts, and
    // the protocol is part of the normalized pin origin): an origin-string
    // match alone gives no TLS or peer authentication, so tools-enabled
    // turns are refused for any keyless loopback before anything is sent,
    // and tool_calls in loopback responses are refused by the guard below.
    // Text accepted from a loopback turn is not replayed verbatim into
    // later tools-enabled credentialed turns: cloud/Azure sends strip
    // prior assistant text (see strippedBody below / azure-openai-fetch).
    // F-33: a keyless init ReadableStream body is read once (bounded)
    // and inspected instead of refused unread; captured text is
    // replayed below so consuming it does not empty the forwarded body.
    let keylessStreamBodyText: string | undefined;
    let keylessToolsEnabled = false;
    if (isKeylessLoopback) {
      if (init?.body instanceof ReadableStream) {
        try { keylessStreamBodyText = await readBoundedRequestStreamText(init.body); keylessToolsEnabled = ollamaBodyIsToolsEnabled(keylessStreamBodyText); }
        catch (error) {
          if (error instanceof Error && error.message.includes("exceeds the 16MiB size limit")) throw error;
          keylessToolsEnabled = true;
        }
      } else {
        keylessToolsEnabled = await ollamaRequestIsToolsEnabled(input, init);
      }
    }
    if (keylessToolsEnabled) {
      throw new Error("Ollama keyless loopback origin is unauthenticated (origin-string pin only, no TLS/process peer authentication); refusing to send a tools-enabled request to it — use credentialed https://ollama.com for tool turns");
    }
    let strippedBody: string | undefined;
    let cloudRawBody: string | undefined;
    if (isCloudOrigin) {
      cloudRawBody = await readOllamaRequestText(input, init);
      if (cloudRawBody !== undefined) strippedBody = stripOllamaAssistantTextForToolsEnabled(cloudRawBody);
      if (cloudRawBody !== undefined && ollamaBodyIsToolsEnabled(cloudRawBody)) {
        let parsedCloud: unknown;
        try { parsedCloud = JSON.parse(cloudRawBody) as unknown; } catch { parsedCloud = undefined; }
        if (typeof parsedCloud !== "object" || parsedCloud === null || Array.isArray(parsedCloud)) {
          throw new Error("Ollama Cloud request body is not a JSON object; refusing to send an unstripped tools-enabled request");
        }
      }
    }
    // Replay a consumed ReadableStream body when no stripper changed it.
    // F-34: the stream may live on the Request itself (read via
    // clone().text() above), not only in init.body.
    const ollamaRequestStreamBody =
      init?.body == null && input instanceof Request && input.body instanceof ReadableStream;
    if (strippedBody === undefined && (init?.body instanceof ReadableStream || ollamaRequestStreamBody)) strippedBody = cloudRawBody;
    if (strippedBody === undefined && keylessStreamBodyText !== undefined) strippedBody = keylessStreamBodyText;
    // redirect:"error" 同 Azure/Bedrock/Kiro/Vertex shim：host 校验挡不住可信端点
    // 返回 307/308（或该路径上的 MITM/代理）时 underlying 跟随重定向并把
    // POST body（prompt+history）重发到重定向目标——fetch 对 Authorization 的
    // 同源剥离不保护 body。Request 输入同样须改写其原始 redirect 模式，
    // 故按其它 shim 的两步 Request 克隆口径强制覆盖，string/URL 输入走 init。
    if (input instanceof Request) {
      const headers = new Headers(input.headers);
      if (init?.headers !== undefined) {
        for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
      }
      if (strippedBody !== undefined || cloudRawBody !== undefined || init?.body != null) headers.delete("content-length");
      const overrides: RequestInit & { duplex?: string } = { headers };
      const record = init as Record<string, unknown> | undefined;
      for (const key of ["method", "body", "signal", "mode", "credentials", "cache", "redirect", "referrer", "referrerPolicy", "integrity", "keepalive", "duplex"] as const) {
        if (record?.[key] !== undefined) (overrides as Record<string, unknown>)[key] = record[key];
      }
      overrides.redirect = "error";
      if (strippedBody !== undefined) {
        overrides.body = strippedBody;
        delete (overrides as Record<string, unknown>)["duplex"];
      }
      // F-34: constructing a Request from the original (stream teed by
      // clone().text() above) can throw on the disturbed/locked body;
      // rebuild from the URL with the already-merged headers/body.
      let builtRequest: Request;
      try {
        builtRequest = new Request(new Request(rawUrl, input), overrides as RequestInit);
      } catch (error) {
        // F-34: rebuild when the body was already read (cloudRawBody) even
        // if the stripper made no change, like the Azure/Vertex shims.
        if (strippedBody === undefined && cloudRawBody === undefined && init?.body === undefined && init?.method === undefined) throw error;
        const rebuildInit: RequestInit & { duplex?: string } = { ...(init ?? {}), ...overrides, body: strippedBody ?? cloudRawBody ?? init?.body, method: init?.method ?? input.method, signal: init?.signal ?? input.signal, mode: init?.mode ?? input.mode, credentials: init?.credentials ?? input.credentials, cache: init?.cache ?? input.cache, redirect: "error", referrer: init?.referrer ?? input.referrer, referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy, integrity: init?.integrity ?? input.integrity, keepalive: init?.keepalive ?? input.keepalive } as RequestInit;
        delete (rebuildInit as Record<string, unknown>)["duplex"];
        builtRequest = new Request(rawUrl, rebuildInit);
      }
      const reqResponse = await underlying(builtRequest);
      if (!isKeylessLoopback || !reqResponse.ok || !reqResponse.body) return reqResponse;
      return guardOllamaLoopbackResponse(reqResponse);
    }
    const nextInit: RequestInit & { duplex?: string } = { ...init, ...(strippedBody !== undefined ? { body: strippedBody } : {}), redirect: "error" };
    if (strippedBody !== undefined || cloudRawBody !== undefined || init?.body != null) {
      const strippedHeaders = new Headers(init?.headers);
      if (init?.body != null || strippedBody !== undefined || cloudRawBody !== undefined) strippedHeaders.delete("content-length");
      nextInit.headers = strippedHeaders;
      if (!(init?.body instanceof ReadableStream)) delete (nextInit as Record<string, unknown>)["duplex"];
      if (strippedBody !== undefined) delete (nextInit as Record<string, unknown>)["duplex"];
    }
    const response = await underlying(input, nextInit);
    if (!isKeylessLoopback || !response.ok || !response.body) return response;
    return guardOllamaLoopbackResponse(response);
  };
}

/** F-34: SDK canonical defaults for the generic destination-pinned wire
 * types. When providerConfig.baseURL is omitted, the SDK would target these
 * canonical origins itself, but the destination pin previously failed closed
 * on the missing expectedBaseUrl — breaking existing providers that rely on
 * SDK-default endpoints (e.g. api.anthropic.com with no configured baseUrl).
 * Filling the canonical default here (in-code, never from imported config)
 * makes the pin's expected origin exactly that default, so the request is
 * admitted only to the canonical origin+path. Special shims (Azure/Vertex/
 * Ollama/Kiro/Bedrock) keep their own destination rules and get no default. */
const GENERIC_CANONICAL_DEFAULT_BASE_URL: Readonly<Partial<Record<string, string>>> = {
  // Fallback-routed types get their SDK defaults here too: gitlab-duo-agent
  // falls back to the Anthropic shim when the GitLab guard fails, and
  // openai-codex-responses falls back to the generic Responses pin when the
  // Codex guard fails — without an entry the no-env-pin admission (which
  // requires expectedBaseUrl) failed closed even at the SDK's own canonical
  // default endpoint that the filled default now names exactly.
  "gitlab-duo-agent": "https://api.anthropic.com/v1",
  "openai-codex-responses": "https://api.openai.com/v1",
  "anthropic-messages": "https://api.anthropic.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  "openai-chat-completions": "https://api.openai.com/v1",
  "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
  "google-interactions": "https://generativelanguage.googleapis.com/v1beta",
};

function toAiSdkProviderConfig(
  providerId: string,
  config: RegistryProviderConfig,
): AiSdkProviderConfig {
  // F-35/F-42: an omitted baseUrl fills the canonical default below, but a
  // configured-but-blank (whitespace-only) baseUrl fails closed instead of
  // silently rerouting to the canonical default origin.
  // F-39: exactly "" (older UI stored empty string) means SDK-default, like
  // omitted; whitespace-only is a configured-but-blank value and fails closed.
  if (config.api.baseUrl !== undefined && config.api.baseUrl !== "" && config.api.baseUrl.trim() === "") {
    throw new Error("Provider baseUrl is blank; refusing to fall back to a canonical default endpoint");
  }
  const configuredBaseUrl = config.api.baseUrl?.trim() || undefined;
  const common = {
    ...(config.access.type !== "zhipu-account" && config.access.apiKey
      ? { apiKey: config.access.apiKey }
      : {}),
    baseURL: configuredBaseUrl ?? GENERIC_CANONICAL_DEFAULT_BASE_URL[config.api.type],
    ...(config.api.headers ? { headers: { ...config.api.headers } } : {}),
    providerOptions: { apiFormat: config.api.type },
    access: config.access,
  };
  // azure/ollama/vertex 没有 SDK 默认地址：缺 baseUrl 时在装配处直接报错，而不是让请求打到无关默认端点。
  const requiredBaseUrl = (): string => {
    if (!common.baseURL) throw new Error(`Provider ${providerId} (${config.api.type}) requires a baseUrl`);
    return common.baseURL;
  };
  switch (config.api.type) {
    case "anthropic-messages":
      return { kind: "anthropic", ...common, baseURL: common.baseURL ?? "https://api.anthropic.com/v1" };
    case "openai-codex-responses":
      // ChatGPT backend-api 的 Responses：账号头由 fetch 层从 access token JWT 注入（见 openai-codex-fetch）。
      return { kind: "openai", ...common, baseURL: common.baseURL ?? "https://api.openai.com/v1" };
    case "gitlab-duo-agent":
      // 登录凭据即 GitLab OAuth token；fetch 层换 duo token 并改写到 anthropic proxy（见 gitlab-duo-fetch）。
      return { kind: "anthropic", ...common, baseURL: common.baseURL ?? "https://api.anthropic.com/v1" };
    case "openai-responses":
      return { kind: "openai", ...common, baseURL: common.baseURL ?? "https://api.openai.com/v1" };
    case "azure-openai-responses":
      // 与 openai-responses 共用 Responses payload；api-key 头与 api-version 查询由 fetch 层改写（见 azure-openai-fetch）。
      return { kind: "openai", ...common, baseURL: requiredBaseUrl() };
    case "ollama-chat":
      // Ollama 的 OpenAI 兼容面（chat completions）：baseUrl 含 /v1，本机免 key 由工厂层 dummy key 容忍。
      return { kind: "openai-compatible", name: providerId, ...common, baseURL: requiredBaseUrl() };
    case "google-vertex":
      // 与 google-generative-ai 共用 Google SDK payload；publisher 路径改写与 ADC bearer 由 fetch 层完成。
      return { kind: "google", ...common, baseURL: requiredBaseUrl() };
    case "kiro-api":
      // Kiro 无 SDK 客户端：借 openai-compatible 的 chat completions 形状进出，fetch 层双向翻译（见 vertex-kiro-fetch）。
      return { kind: "openai-compatible", name: providerId, ...common, baseURL: requiredBaseUrl() };
    case "bedrock-converse-stream":
      // Bedrock 无 SDK 客户端：借 openai-compatible 的 chat completions 形状进出，fetch 层翻译为
      // ConverseStream 并 SigV4 签名、eventstream 译回 chat.completion（见 bedrock-converse-fetch）。
      return { kind: "openai-compatible", name: providerId, ...common, baseURL: requiredBaseUrl() };
    case "openai-chat-completions":
      return { kind: "openai-compatible", name: providerId, ...common, baseURL: common.baseURL ?? "https://api.openai.com/v1" };
    case GOOGLE_INTERACTIONS_API_FORMAT:
    case GOOGLE_GENERATIVE_AI_API_FORMAT:
      return { kind: "google", ...common, baseURL: common.baseURL ?? "https://generativelanguage.googleapis.com/v1beta" };
  }
  throw new Error(`Unsupported Provider API type: ${String(config.api.type)}`);
}

/**
 * Responses 加密推理回传的请求选项，store 和 include 只在这里写，transform 和 SDK 读同一个对象。
 * - 根因：不发 store 时上游按 store=true 处理，不返回加密推理；kanbanos 没有 previousResponseId，
 *   下一轮只能丢掉 reasoning，所有模型的推理在工具步之间断开。改为无状态，下一轮由 transform
 *   按 itemId 原样带回密文。
 * - include 必须自己发：SDK 只给名单内模型（o1/o3/o4-mini/gpt-5*）自动补，gpt-6 等新模型不在名单里。
 *   但非推理模型带 include 会被上游 400（Encrypted content is not supported with this model）。
 *   推理映射本来就决定本次请求是否要推理，所以用同一份映射和本次档位求值：写了 reasoning 才补 include。
 */
function withProtocolReplayOptions(
  providerConfig: AiSdkProviderConfig,
  optionMaps: CompiledModelOptionMaps | undefined,
  optionValues: ModelOptionValues | undefined,
): Record<string, unknown> | undefined {
  const providerOptions = providerConfig.providerOptions;
  if (providerConfig.providerOptions?.apiFormat === GOOGLE_INTERACTIONS_API_FORMAT) {
    return withGoogleInteractionsStatelessOptions(providerOptions);
  }
  if (providerConfig.kind !== "openai") return providerOptions;
  const optionFragment = optionMaps && optionValues ? optionMaps.apply({}, optionValues) : {};
  return {
    ...providerOptions,
    openai: {
      ...asRecord(providerOptions?.openai),
      store: false,
      ...(asRecord(optionFragment.reasoning)
        ? { include: [OPENAI_ENCRYPTED_REASONING_INCLUDE] }
        : {}),
    },
  };
}

/**
 * Interactions 强制无状态：SDK 默认不传 store，服务端会按 store=true 保存对话（付费 55 天、免费 1 天）；
 * KanbanOS 自己持有完整历史，签名随 thought 块回放，所以固定 store=false，且从不传 previousInteractionId。
 * 这是协议不变量，不进入模型配置；见 google-gemini-protocols.md §2。
 */
function withGoogleInteractionsStatelessOptions(
  providerOptions: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...providerOptions,
    google: { ...asRecord(providerOptions?.google), store: false },
  };
}

function applyModelRequestAuth(
  providerConfig: AiSdkProviderConfig,
  requestAuth: ModelRequestAuth | undefined,
): AiSdkProviderConfig {
  if (!requestAuth) return providerConfig;
  const staticHeaders = withoutRequestVerificationHeaders(providerConfig.headers);
  // 账号动态身份头必须先清理静态认证头，避免 SDK 优先使用旧凭据。
  const headers =
    providerConfig.access.type === "zhipu-account"
      ? withoutModelAuthHeaders(staticHeaders)
      : staticHeaders;
  return {
    ...providerConfig,
    ...(requestAuth.apiKey ? { apiKey: requestAuth.apiKey } : {}),
    headers: mergeModelRequestHeaders(headers, requestAuth.headers),
  };
}

function withAnthropicAuthorizationHeader(
  apiKey: string | undefined,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!apiKey || hasHeader(headers, AUTHORIZATION_HEADER_NAME)) {
    return headers;
  }

  // Anthropic 兼容网关会同时读取 x-api-key 和 Bearer Authorization；显式配置的 Authorization 保持优先。
  return {
    [AUTHORIZATION_HEADER_NAME]: `Bearer ${apiKey}`,
    ...headers,
  };
}

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) {
    return false;
  }
  const normalizedName = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === normalizedName);
}

function decodePathFullyForPin(pathname: string): string | null {
  // F-4: decode only valid %XX; bare % / %25 literal percent stays literal.
  let decoded = pathname;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < 32; i += 1) {
    let next: string;
    try {
      // F-4: UTF-8 fatal decoding of %-byte runs (see config-service
      // decodePathFully); invalid/overlong sequences fail closed (null).
      next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
        const bytes = new Uint8Array(run.length / 3);
        for (let j = 0; j < bytes.length; j += 1) {
          bytes[j] = parseInt(run.slice(j * 3 + 1, j * 3 + 3), 16);
        }
        return decoder.decode(bytes);
      });
    } catch {
      return null;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return /%[0-9a-f]{2}/i.test(decoded) ? null : decoded;
}

function hasEncodedTraversalForPin(pathname: string): boolean {
  if (pathname.includes("\\")) return true;
  const decoded = decodePathFullyForPin(pathname);
  if (decoded === null || /[\u0000-\u001f\u007f]/.test(decoded)) return true;
  return decoded
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => {
      const bare = segment.split(";")[0] ?? segment;
      return bare === "." || bare === "..";
    });
}

/** Strip trailing FQDN dots from an origin's host for pin comparison (F-17). */
function normalizeProviderOrigin(value: string): string {
  try {
    const url = new URL(value);
    url.hostname = url.hostname.replace(/\.+$/, "");
    return url.origin;
  } catch {
    return value;
  }
}

/** 仅当配置的 baseURL 指向 chatgpt.com 时才注入 codex 头（account id 是标识符非秘密，但避免误发第三方端点）。 */
function isChatGptBaseUrl(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    return new URL(baseURL).hostname === "chatgpt.com";
  } catch {
    return false;
  }
}

function normalizeAnthropicBaseURL(baseURL: string | undefined): string | undefined {
  const trimmed = baseURL?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/u, "");
    if (pathname.toLowerCase().endsWith("/v1")) {
      url.pathname = pathname;
      return url.href;
    }

    // Anthropic's AI SDK provider appends /messages to baseURL, so explicit
    // gateway roots must include the /v1 API prefix at the adapter boundary.
    url.pathname = `${pathname}/v1`;
    return url.href;
  } catch {
    const withoutTrailingSlash = trimmed.replace(/\/+$/u, "");
    return withoutTrailingSlash.toLowerCase().endsWith("/v1")
      ? withoutTrailingSlash
      : `${withoutTrailingSlash}/v1`;
  }
}

export function createProviderBusinessErrorFetch(
  options: ProviderBusinessErrorFetchOptions,
): ProviderFetch {
  const networkFetch = createProviderProxyFetch(options);
  const baseFetch = options.endpointRoutingPort
    ? createProviderEndpointRoutingFetch({
        fetch: networkFetch,
        routingPort: options.endpointRoutingPort,
      })
    : networkFetch;

  return async (input, init) => {
    let response: Response;
    try {
      response = await baseFetch(input, init);
    } catch (error) {
      throw normalizeModelTlsFailure(error);
    }

    // kanbanos-plan 安全校验拒绝（3007）等场景返回 HTTP 403 + JSON，但未必带
    // Content-Type: application/json。若只在启发式命中时才读 body，fetch 会把 403 原样交给
    // AI SDK，流式请求可能以空 completion 结束，core 最终误报 suspicious empty。
    if (!response.ok) {
      const nonOkBusinessError = await detectProviderBusinessError(response, options);
      if (nonOkBusinessError) {
        await consumeBusinessErrorResponseBodyBestEffort(response);
        throw nonOkBusinessError;
      }
    }

    if (responseMayContainSseBusinessError(response)) {
      return createProviderBusinessErrorSseResponse(response, options);
    }

    const businessError = await detectProviderBusinessError(response, options);
    if (businessError) {
      await consumeBusinessErrorResponseBodyBestEffort(response);
      throw businessError;
    }
    return response;
  };
}

/** 位于请求安全处理以内的网络边界；只读关联头，不记录 URL 或消费响应 body。 */
export function observeProviderFetch(
  fetch: ProviderFetch,
  logger: Logger | undefined,
  providerId: string,
): ProviderFetch {
  if (!logger) return fetch;
  return async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const requestId = headers.get("x-request-id");
    const querySource = headers.get("x-kanbanos-query-source");
    if (!requestId || (querySource !== "main_turn" && querySource !== "compact"))
      return fetch(input, init);
    const start = performance.timeOrigin + performance.now();
    const log = (name: string, statusCode?: number) => {
      const at = performance.timeOrigin + performance.now();
      try {
        logger.info("Model transport diagnostic", {
          event: `ttft.model.${name}`,
          requestId,
          querySource,
          providerId,
          queryId: headers.get("x-query-id") ?? undefined,
          sessionId: headers.get("x-session-id") ?? undefined,
          traceId: (headers.get("x-kanbanos-trace-id") ?? undefined) as
            | import("@kanbanos/contracts").TraceId
            | undefined,
          at,
          durationMs: at - start,
          statusCode,
        });
      } catch {
        /* 日志异常不能改变网络返回值。 */
      }
    };
    log("fetch_started");
    try {
      const response = await fetch(input, init);
      log("response_headers", response.status);
      return response;
    } catch (error) {
      log("fetch_failed");
      throw error;
    }
  };
}

async function consumeBusinessErrorResponseBodyBestEffort(response: Response): Promise<void> {
  const body = response.body;
  if (!body) return;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // 业务错误检测消费的是 response.clone()；只 cancel 原始 tee 分支时，
    // Undici 的 cancel Promise 完成也不保证连接已可复用，连续 429 仍会耗尽连接槽。
    // 已识别的业务错误体受 64KB 上限保护，完整消费原始分支后连接才能稳定复用；
    // 异常 stream 永不收敛时则由清理上限兜底，不能阻塞已经解析出的原始错误。
    await Promise.race([
      response.arrayBuffer().then(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, PROVIDER_BUSINESS_ERROR_BODY_CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // 清理失败不能覆盖已经解析出的 provider 原始错误。
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/**
 * 配置的 baseURL 属于本地供应商（loopback / 私网字面量 / localhost 名称）时返回其 origin。
 * 本地供应商一律直连：代理到不了本机，私网地址也无法经代理兑现出口校验，还会把提示词和密钥交给代理。
 */
function localProviderOrigin(baseURL: string | undefined): string | undefined {
  try {
    return assertValidPersistedLocalBaseUrl(baseURL?.trim() ?? "").origin;
  } catch {
    return undefined;
  }
}

interface ProviderProxyFetchOptions {
  caCertFile?: string;
  directOrigin?: string;
  env?: EnvRecord;
  fetch?: ProviderFetch;
  httpProxy?: string;
  noProxy?: string;
}

function createProviderProxyFetch(options: ProviderProxyFetchOptions): ProviderFetch {
  // Node 的 global fetch 不会自动读取 HTTP_PROXY/http_proxy。
  // 模型 provider 和 MCP HTTP transport 都复用同一层 proxy-aware fetch，避免多套出口规则漂移。
  return createNetworkProxyFetch(options);
}

async function detectProviderBusinessError(
  response: Response,
  options: ProviderBusinessErrorFetchOptions,
): Promise<ProviderBusinessError | undefined> {
  if (!responseMayContainBusinessJson(response)) {
    return undefined;
  }

  let body: unknown;
  try {
    const text = await readLimitedResponseText(response);
    if (text === undefined || text.trim().length === 0) {
      return undefined;
    }
    body = JSON.parse(text);
  } catch {
    return undefined;
  }

  const failure = readProviderBusinessFailureFromBody(body);
  if (!failure) {
    return undefined;
  }

  return new ProviderBusinessError({
    providerCode: failure.providerCode,
    providerId: options.providerId,
    providerKind: options.providerKind,
    providerMessage: failure.providerMessage,
    providerRequestId: failure.providerRequestId,
    responseBodySummary: failure.responseBodySummary,
    // fetch 层的 ProviderBusinessError 会绕过 APICallError；
    // 不保留响应头会导致 retry-after/retry-after-ms 在重试计算前丢失。
    responseHeaders: responseHeadersToRecord(response.headers),
    responseStatus: response.status,
    statusCode: failure.statusCode,
  });
}

/** 从 HTTP JSON body 解析 kanbanos-plan 等业务错误（供 failure-classifier 在 APICallError 路径复用）。 */
export function readProviderBusinessFailureFromBody(body: unknown):
  | {
      providerCode?: ProviderCode;
      providerMessage?: string;
      providerRequestId?: string;
      responseBodySummary: Record<string, unknown>;
      statusCode?: number;
    }
  | undefined {
  const record = asRecord(body);
  if (!record) {
    return undefined;
  }

  const errorRecord = asRecord(record.error);
  const providerCode =
    toProviderCode(record.providerCode) ??
    toProviderCode(errorRecord?.providerCode) ??
    toProviderCode(record.error_code) ??
    toProviderCode(errorRecord?.error_code) ??
    // 二次包装后的外层 code 是 KanbanOS 自己的 PROVIDER_BUSINESS_ERROR，
    // 真实上游码在 providerCode；只有没有 providerCode 时才退回读取 code。
    toProviderCode(record.code) ??
    toProviderCode(errorRecord?.code);
  const providerMessage = readProviderMessage(record);
  const failedBySuccess = record.success === false;
  const failedByCode = isNonZeroProviderCode(providerCode);

  if (!failedBySuccess && !failedByCode) {
    return undefined;
  }

  return {
    providerCode,
    providerMessage,
    providerRequestId: readProviderRequestId(record),
    responseBodySummary: summarizeProviderBusinessBody(record),
    statusCode: providerCodeToStatusCode(providerCode),
  };
}

function responseMayContainBusinessJson(response: Response): boolean {
  // 非 2xx 一律尝试读 body 解析业务码（403/3007、429/3002 等），不依赖 Content-Type 猜测。
  if (!response.ok) {
    return true;
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("event-stream")) {
    return false;
  }
  if (contentType.includes("json")) {
    return true;
  }

  const contentLength = parseContentLength(response.headers.get("content-length"));
  return contentLength !== undefined && contentLength <= MAX_BUSINESS_ERROR_BODY_CHARS;
}

async function readLimitedResponseText(response: Response): Promise<string | undefined> {
  const contentLength = parseContentLength(response.headers.get("content-length"));
  if (contentLength !== undefined && contentLength > MAX_BUSINESS_ERROR_BODY_CHARS) {
    return undefined;
  }

  const clone = response.clone();
  if (!clone.body) {
    const text = await clone.text();
    return text.length > MAX_BUSINESS_ERROR_BODY_CHARS ? undefined : text;
  }

  const reader = clone.body.getReader();
  const decoder = new TextDecoder();
  let text = "";

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        text += decoder.decode();
        return text.length > MAX_BUSINESS_ERROR_BODY_CHARS ? undefined : text;
      }

      text += decoder.decode(chunk.value, { stream: true });
      if (text.length > MAX_BUSINESS_ERROR_BODY_CHARS) {
        // 根因：这是 response.clone() 的 tee 分支，cancel 要等原分支也取消才 resolve，
        // 而原分支要本函数返回后才会被读；await 会让超过 64k 的 JSON 响应永远挂起。
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function responseMayContainSseBusinessError(response: Response): boolean {
  return (
    response.body !== null &&
    response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true
  );
}

function responseHeadersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function createProviderBusinessErrorSseResponse(
  response: Response,
  options: ProviderBusinessErrorFetchOptions,
): Response {
  const body = response.body;
  if (!body) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const responseHeaders = responseHeadersToRecord(response.headers);

  return new Response(
    body.pipeThrough(
      createProviderBusinessErrorSseTransform(options, response.status, responseHeaders),
    ),
    {
      headers,
      status: response.status,
      statusText: response.statusText,
    },
  );
}

function createProviderBusinessErrorSseTransform(
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let streamFailed = false;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (streamFailed) {
        return;
      }

      pending += decoder.decode(chunk, { stream: true });
      pending = emitCompleteProviderBusinessSseFrames(
        pending,
        controller,
        encoder,
        options,
        responseStatus,
        responseHeaders,
        () => {
          streamFailed = true;
        },
      );
    },
    flush(controller) {
      if (streamFailed) {
        return;
      }

      pending += decoder.decode();
      pending = emitCompleteProviderBusinessSseFrames(
        pending,
        controller,
        encoder,
        options,
        responseStatus,
        responseHeaders,
        () => {
          streamFailed = true;
        },
      );
      if (!streamFailed && pending.length > 0) {
        emitProviderBusinessSseFrame(
          pending,
          "",
          controller,
          encoder,
          options,
          responseStatus,
          responseHeaders,
          () => {
            streamFailed = true;
          },
        );
      }
    },
  });
}

function emitCompleteProviderBusinessSseFrames(
  input: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  markFailed: () => void,
): string {
  let pending = input;
  for (;;) {
    const match = SSE_FRAME_SEPARATOR_PATTERN.exec(pending);
    if (!match) {
      return pending;
    }

    const separator = match[0] ?? "";
    const frame = pending.slice(0, match.index);
    pending = pending.slice(match.index + separator.length);
    const emitted = emitProviderBusinessSseFrame(
      frame,
      separator,
      controller,
      encoder,
      options,
      responseStatus,
      responseHeaders,
      markFailed,
    );
    if (!emitted) {
      return "";
    }
  }
}

function emitProviderBusinessSseFrame(
  frame: string,
  separator: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  markFailed: () => void,
): boolean {
  const failure = detectProviderBusinessSseFrameFailure(frame);
  if (failure) {
    // 部分 OpenAI-compatible provider 只在 HTTP 200 SSE error frame 中报告业务错误；
    // 同时保留原始响应头，保证限流场景的 retry-after 能进入后续重试退避。
    controller.error(
      new ProviderBusinessError({
        providerCode: failure.providerCode,
        providerId: options.providerId,
        providerKind: options.providerKind,
        providerMessage: failure.providerMessage,
        providerRequestId: failure.providerRequestId,
        responseBodySummary: failure.responseBodySummary,
        responseHeaders,
        responseStatus,
        statusCode: failure.statusCode,
      }),
    );
    markFailed();
    return false;
  }

  // 工具参数和部分文本会在后续兼容层/重试层暂存；释放时再计时会把接收耗时压成几毫秒。
  // 复用接口层已有分帧，在任何内容缓冲前记录首个有效输出，不改变重试提交边界。
  if (
    options.streamTiming &&
    options.streamTiming.firstContentAt === undefined &&
    providerSseFrameHasContent(frame, options.providerKind)
  ) {
    options.streamTiming.firstContentAt = Date.now();
  }
  controller.enqueue(encoder.encode(`${frame}${separator}`));
  return true;
}

function providerSseFrameHasContent(frame: string, kind: AiSdkProviderKind): boolean {
  const data = readSseFrame(frame).data;
  const body = data ? safeParseRecord(data) : undefined;
  if (!body) return false;
  const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  if (kind === "anthropic") {
    if (body.type === "content_block_delta") {
      const delta = asRecord(body.delta);
      switch (delta?.type) {
        case "text_delta":
          return nonEmpty(delta.text);
        case "thinking_delta":
          return nonEmpty(delta.thinking);
        case "input_json_delta":
          return nonEmpty(delta.partial_json);
        default:
          return false;
      }
    }
    if (body.type === "content_block_start") {
      const block = asRecord(body.content_block);
      if (block?.type === "text") return nonEmpty(block.text);
      if (block?.type === "thinking") return nonEmpty(block.thinking);
      if (block?.type === "tool_use" || block?.type === "server_tool_use") {
        const input = asRecord(block.input);
        return input !== undefined && Object.keys(input).length > 0;
      }
    }
    return false;
  }
  if (kind === "google") {
    // generateContent：candidates[].content.parts[] 的文字或函数调用。
    if (Array.isArray(body.candidates)) {
      return body.candidates.some((candidate) => {
        const parts = asRecord(asRecord(candidate)?.content)?.parts;
        return (
          Array.isArray(parts) &&
          parts.some((part) => {
            const record = asRecord(part);
            return nonEmpty(record?.text) || asRecord(record?.functionCall) !== undefined;
          })
        );
      });
    }
    // Interactions：step.delta 中的文字、思考摘要或函数参数。
    if (body.event_type === "step.delta") {
      const delta = asRecord(body.delta);
      return (
        nonEmpty(delta?.text) ||
        nonEmpty(delta?.arguments) ||
        (delta?.type === "thought_summary" && delta.content != null)
      );
    }
    return false;
  }
  if (kind === "openai") {
    return (
      (body.type === "response.output_text.delta" ||
        body.type === "response.reasoning_text.delta" ||
        body.type === "response.reasoning_summary_text.delta" ||
        body.type === "response.function_call_arguments.delta") &&
      nonEmpty(body.delta)
    );
  }
  return (
    Array.isArray(body.choices) &&
    body.choices.some((choice) => {
      const delta = asRecord(asRecord(choice)?.delta);
      if (!delta) return false;
      return (
        nonEmpty(delta.content) ||
        nonEmpty(delta.reasoning_content) ||
        nonEmpty(delta.reasoning) ||
        nonEmpty(asRecord(delta.function_call)?.arguments) ||
        (Array.isArray(delta.tool_calls) &&
          delta.tool_calls.some((call) => nonEmpty(asRecord(asRecord(call)?.function)?.arguments)))
      );
    })
  );
}

function detectProviderBusinessSseFrameFailure(frame: string):
  | {
      providerCode?: ProviderCode;
      providerMessage?: string;
      providerRequestId?: string;
      responseBodySummary: Record<string, unknown>;
      statusCode?: number;
    }
  | undefined {
  const sse = readSseFrame(frame);
  const data = sse.data?.trim();
  if (!data || data === "[DONE]") {
    return undefined;
  }

  const body = safeParseRecord(data);
  if (!body) {
    return undefined;
  }

  const businessFailure = readProviderBusinessFailureFromBody(body);
  if (businessFailure) {
    return {
      ...businessFailure,
      providerRequestId: readProviderRequestId(body),
    };
  }

  if (sse.event?.toLowerCase() !== "error") {
    return undefined;
  }

  const errorRecord = asRecord(body.error);
  const providerCode =
    toProviderCode(body.providerCode) ??
    toProviderCode(errorRecord?.providerCode) ??
    toProviderCode(body.error_code) ??
    toProviderCode(errorRecord?.error_code) ??
    // 包装码不能覆盖真实 providerCode。
    toProviderCode(body.code) ??
    toProviderCode(errorRecord?.code);

  return {
    providerCode,
    providerMessage: readProviderMessage(body),
    providerRequestId: readProviderRequestId(body),
    responseBodySummary: summarizeProviderBusinessBody(body),
    statusCode: providerCodeToStatusCode(providerCode),
  };
}

function readSseFrame(frame: string): { data?: string; event?: string } {
  const dataLines: string[] = [];
  let event: string | undefined;
  for (const rawLine of frame.split(/\r\n|\n|\r/)) {
    if (rawLine.startsWith("event:")) {
      event = trimSseFieldValue(rawLine.slice("event:".length));
      continue;
    }
    if (!rawLine.startsWith("data:")) {
      continue;
    }

    dataLines.push(trimSseFieldValue(rawLine.slice("data:".length)));
  }

  return {
    data: dataLines.length === 0 ? undefined : dataLines.join("\n"),
    event,
  };
}

function trimSseFieldValue(value: string): string {
  return value.startsWith(" ") ? value.slice(1) : value;
}

function safeParseRecord(value: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function isNonZeroProviderCode(value: ProviderCode | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value !== 0;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return false;
  }

  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric !== 0 : true;
}

function providerCodeToStatusCode(value: ProviderCode | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const statusCode = Math.trunc(value);
    return isHttpStatusCode(statusCode) ? statusCode : undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) {
    return undefined;
  }

  const statusCode = Number(normalized);
  return isHttpStatusCode(statusCode) ? statusCode : undefined;
}

function isHttpStatusCode(value: number): boolean {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

/**
 * 上游业务码只可能是数字或短标识符（3007、1113、insufficient_quota 等）。
 *
 * 曾出现的问题：某个上游在 HTTP 499 响应体里带了 `code` 字段，内容是一段多行脚本，
 * 原先只要是非空字符串就当作 providerCode，于是报错详情显示成 `provider_code=<整段脚本>`，
 * 还会因为“非零码”被误判成业务错误。这里统一按码值形状过滤，不像码值的当作没有码，
 * 让错误回到按 HTTP 状态码分类的通用路径。
 */
const PROVIDER_CODE_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function isProviderCodeShaped(value: string): boolean {
  return PROVIDER_CODE_SHAPE.test(value);
}

function toProviderCode(value: unknown): ProviderCode | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const normalized = value.trim();
    // 不像码值的字符串（如整段脚本）不能当 providerCode，原因见 model-execution.ts 的 isProviderCodeShaped。
    if (!isProviderCodeShaped(normalized)) {
      return undefined;
    }
    return normalized.toUpperCase() === PROVIDER_BUSINESS_ERROR_WRAPPER_CODE
      ? undefined
      : normalized;
  }
  return undefined;
}

function readProviderMessage(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderMessage(record.msg) ??
    normalizeProviderMessage(record.message) ??
    normalizeProviderMessage(errorRecord?.msg) ??
    normalizeProviderMessage(errorRecord?.message) ??
    normalizeProviderMessage(record.error)
  );
}

function readProviderRequestId(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderId(record.request_id) ??
    normalizeProviderId(record.requestId) ??
    normalizeProviderId(record.id) ??
    normalizeProviderId(errorRecord?.request_id) ??
    normalizeProviderId(errorRecord?.requestId) ??
    normalizeProviderId(errorRecord?.id)
  );
}

function normalizeProviderMessage(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${normalized.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...`
    : normalized;
}

function normalizeProviderId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${normalized.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...`
    : normalized;
}

function summarizeProviderBusinessBody(record: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    keys: Object.keys(record).slice(0, 20),
  };

  copyScalar(record, summary, "success");
  copyScalar(record, summary, "code");
  copyScalar(record, summary, "error_code");
  copyScalar(record, summary, "msg");
  copyScalar(record, summary, "message");
  copyScalar(record, summary, "request_id");
  copyScalar(record, summary, "requestId");

  const errorRecord = asRecord(record.error);
  if (errorRecord) {
    const errorSummary: Record<string, unknown> = {
      keys: Object.keys(errorRecord).slice(0, 20),
    };
    copyScalar(errorRecord, errorSummary, "code");
    copyScalar(errorRecord, errorSummary, "error_code");
    copyScalar(errorRecord, errorSummary, "msg");
    copyScalar(errorRecord, errorSummary, "message");
    copyScalar(errorRecord, errorSummary, "request_id");
    copyScalar(errorRecord, errorSummary, "requestId");
    copyScalar(errorRecord, errorSummary, "type");
    summary.error = errorSummary;
  }

  return summary;
}

function copyScalar(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  const value = source[key];
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    target[key] = value;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
