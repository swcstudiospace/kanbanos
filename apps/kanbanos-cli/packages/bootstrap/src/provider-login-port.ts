// providerLogin 协议端口的实现：生成的登录规则 + @kanbanos/auth 的 ProviderLoginEngine +
// 共享凭据库（凭据只写凭据库，不进结果、日志或错误信息）。
// 规格：specs/provider-onboarding.md。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createMcpTransportFetch,
  type NetworkEgressEnvPolicy,
  createNodeHttpClientAdapter,
  createSharedKanbanOSCredentialStore,
  type SharedKanbanOSCredentialStore,
  resolveProxyUrlForRequest,
} from "@kanbanos/adapters";
import {
  ProviderLoginEngine,
  SNOWFLAKE_PLACEHOLDER_ORIGIN,
  type OAuthCredential,
  type ProviderCredentialEntryFlow,
  type ProviderLoginFlow,
  type ProviderRefreshClient,
  type ProviderSnowflakeOAuthFlow,
} from "@kanbanos/auth";
import { KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV } from "@kanbanos/provider-node";
import {
  ApiKeyAccessConfig,
  assertValidPersistedLocalBaseUrl,
  fetchProviderUrl,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderConfigService,
} from "@kanbanos/provider";
import {
  classifyProviderLoginRule,
  declarativeProviderLoginFlow,
  providerLoginRulesFileSchema,
  type KanbanOSProviderLoginBeginParams,
  type KanbanOSProviderLoginBeginResult,
  type KanbanOSProviderLoginCancelParams,
  type KanbanOSProviderLoginPollParams,
  type KanbanOSProviderLoginPollResult,
  type KanbanOSProviderValidateParams,
  type KanbanOSProviderValidateResult,
  type ProviderLoginFlowMapping,
  type ProviderLoginRuleEntry,
  type KanbanOSProviderLoginCatalogResult,
  type ProviderLoginRulesFile,
} from "@kanbanos/shared";
import {
  ProtocolRequestError,
  type KanbanOSProtocolProviderLoginPort,
} from "./kanbanos-protocol/server-types.js";

export const KANBANOS_PROVIDER_LOGIN_RULES_FILE_ENV = "KANBANOS_PROVIDER_LOGIN_RULES_FILE";
const LOGIN_RULES_FILE_NAME = "omp-provider-login.generated.json";
const CREDENTIAL_KEY_PREFIX = "provider";

/** 登录完成后的凭据落盘回调；token 值只到这里，不进结果文本或日志。 */
export type ProviderLoginCredentialSink = (
  providerId: string,
  credential: OAuthCredential,
  refreshClient?: ProviderRefreshClient,
) => Promise<void>;

/**
 * 登录规则文件路径：显式 env 优先；否则取内置 Provider 配置的同目录兄弟文件
 * （config/provider/omp-provider-login.generated.json 与 kanbanos-builtin.json 同目录发布）。
 */
export function resolveProviderLoginRulesPath(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const explicit = env[KANBANOS_PROVIDER_LOGIN_RULES_FILE_ENV]?.trim();
  if (explicit) return explicit;
  const builtin = env[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  if (!builtin) return undefined;
  return join(dirname(builtin), LOGIN_RULES_FILE_NAME);
}

/** 读取并校验登录规则文件；缺失或损坏返回 undefined（登录端口缺席，协议按未配置拒绝）。 */
export async function loadProviderLoginRules(
  filePath: string,
): Promise<ProviderLoginRulesFile | undefined> {
  if (!existsSync(filePath)) return undefined;
  try {
    return providerLoginRulesFileSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * 本地字段完整性校验：空值字段进入 missingFields；没有任何字段时把通用必填字段 apiKey 视为缺失。
 * 供应商侧的结论（rejected/network/unsupported）由 probeProviderCredentials 给出。
 */
export function validateProviderFields(
  params: KanbanOSProviderValidateParams,
): KanbanOSProviderValidateResult {
  const keys = Object.keys(params.fields);
  if (keys.length === 0) return { status: "partial", missingFields: ["apiKey"] };
  const missing = keys.filter((key) => (params.fields[key] ?? "").trim().length === 0).sort();
  if (missing.length > 0) return { status: "partial", missingFields: missing };
  return { status: "configured" };
}

/** validate 探测的目标端点。 */
export interface ProviderProbeTarget {
  readonly apiFormat: string;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type ProviderProbeTargetResolver = (
  providerId: string,
) => Promise<ProviderProbeTarget | undefined>;

const PROBE_TIMEOUT_MS = 10_000;

/** 目录供应商的探测端点取自 Built-in 模板。 */
export function createTemplateProbeTargetResolver(
  configService: Pick<ProviderConfigService, "read">,
): ProviderProbeTargetResolver {
  return async (providerId) => {
    const templates = (await configService.read()).kanbanosBuiltinProviderTemplates;
    const api = (templates.get(providerId) ?? templates.get(`omp-${providerId}`))?.config.api;
    if (!api?.type || !api.baseUrl) return undefined;
    return {
      apiFormat: api.type,
      baseUrl: api.baseUrl,
      ...(api.headers ? { headers: api.headers } : {}),
    };
  };
}

/** 按协议拼出带鉴权的只读探测请求；没有可用探测路由时返回 undefined。 */
function probeRequest(
  target: ProviderProbeTarget,
  apiKey: string,
): { url: string; base: URL; headers: Record<string, string> } | undefined {
  const baseUrl = target.baseUrl.trim().replace(/\/+$/, "");
  // 占位端点（<account>/{region}/snowflake 占位主机）只有登录后才可知。
  if (/[<>{}]/.test(baseUrl) || baseUrl.startsWith(SNOWFLAKE_PLACEHOLDER_ORIGIN)) return undefined;
  if (!URL.canParse(baseUrl)) return undefined;
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") return undefined;
  if (base.username || base.password || base.search || base.hash) return undefined;
  // GitLab Duo proxy 只认换取来的 duo token，直接拿 PAT 探测会误判 rejected。
  if (base.hostname === "cloud.gitlab.com") return undefined;
  const headers: Record<string, string> = { ...target.headers, accept: "application/json" };
  switch (target.apiFormat) {
    case "openai-chat-completions":
    case "openai-responses":
      headers.authorization = `Bearer ${apiKey}`;
      // OpenRouter 的 /models 不鉴权，任何 key 都会 200。
      return {
        url: `${baseUrl}/${base.hostname === "openrouter.ai" ? "key" : "models"}`,
        base,
        headers,
      };
    case "anthropic-messages":
      headers.authorization = `Bearer ${apiKey}`;
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      // 根因：内置 openrouter 模板走 anthropic-messages，而其 /models 不鉴权，任何 key 都会 200。
      return {
        url: `${baseUrl}${baseUrl.endsWith("/v1") ? "" : "/v1"}/${base.hostname === "openrouter.ai" ? "key" : "models"}`,
        base,
        headers,
      };
    case "google-generative-ai":
    case "google-interactions":
      headers["x-goog-api-key"] = apiKey;
      return { url: `${baseUrl}/models`, base, headers };
    default:
      return undefined;
  }
}

function isLocalBaseUrl(url: URL): boolean {
  try {
    assertValidPersistedLocalBaseUrl(url.href);
    return true;
  } catch {
    return false;
  }
}

/**
 * 向供应商发一次鉴权探测。本机端点走 provider 的 local 策略（与 runtime 一致）；代理生效且目标是
 * Built-in 模板固定的 https origin 时经代理发送；其余走公网 SSRF egress（DNS 校验并钉住）。
 * 均不跟随重定向。错误对象与响应体不外带，避免带出凭据。
 * 代理与 CA 取配置的 network 设置（缺省回落到 env），与登录 / 刷新一致。
 */
export async function probeProviderCredentials(
  params: KanbanOSProviderValidateParams,
  resolveTarget?: ProviderProbeTargetResolver,
  env: Readonly<Record<string, string | undefined>> = {},
  network?: NetworkEgressEnvPolicy,
): Promise<KanbanOSProviderValidateResult> {
  const unsupported = { status: "invalid", reason: "unsupported" } as const;
  const custom = params.providerId === "custom";
  const local = validateProviderFields(params);
  if (local.status !== "configured") return local;
  const apiKey = params.fields.apiKey?.trim();
  const baseUrl = params.fields.baseUrl?.trim();
  const apiFormat = params.fields.apiFormat?.trim();
  if (custom) {
    const missingFields = [
      ...(apiFormat ? [] : ["apiFormat"]),
      ...(apiKey ? [] : ["apiKey"]),
      ...(baseUrl ? [] : ["baseUrl"]),
    ];
    if (missingFields.length > 0) return { status: "partial", missingFields };
  }
  const resolved = custom
    ? { apiFormat: apiFormat!, baseUrl: baseUrl! }
    : await resolveTarget?.(params.providerId);
  if (resolved === undefined || !apiKey) return unsupported;
  const request = probeRequest(
    baseUrl ? { ...resolved, baseUrl } : resolved,
    apiKey,
  );
  if (request === undefined) return unsupported;
  // 根因：公网 egress 在配置代理时一律 egress_blocked，代理用户的探测永远跑不起来。
  // 仅当代理确实生效且目标 origin 由发布模板固定（非用户输入）时，按 runtime 的网络设置经代理发送；
  // 直连与用户给出的端点仍走公网 egress（DNS 校验并钉住）。
  const proxiedTemplateOrigin =
    !custom &&
    request.base.protocol === "https:" &&
    URL.canParse(resolved.baseUrl) &&
    new URL(resolved.baseUrl).origin === request.base.origin &&
    resolveProxyUrlForRequest(request.url, {
      env,
      httpProxy: network?.httpProxy,
      noProxy: network?.noProxy,
    }) !== undefined;

  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  let status: number;
  try {
    if (isLocalBaseUrl(request.base)) {
      const response = await fetchProviderUrl(
        "local",
        request.url,
        { method: "GET", headers: request.headers, redirect: "manual", signal },
        {
          configuredOrigin: request.base.origin,
          configuredBasePath: request.base.pathname.replace(/\/+$/, ""),
        },
      );
      status = response.status;
      await response.body?.cancel();
    } else {
      // 根因：此前只把 env 交给探测，配置文件里的代理 / CA 不生效，能登录的用户校验 key 却直连失败。
      const response = await createNodeHttpClientAdapter({
        env: { ...env },
        proxyUrl: network?.httpProxy,
        noProxy: network?.noProxy,
        caCertFile: network?.caCertFile,
      }).request({
        url: request.url,
        method: "GET",
        headers: request.headers,
        ...(proxiedTemplateOrigin ? {} : { egressPolicy: "public" as const }),
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      status = response.status;
    }
  } catch (error) {
    // 策略拒绝（私网目标、代理下无法校验、路径越界）不是网络故障：如实报告无法探测。
    const code = (error as { code?: unknown }).code;
    const blocked =
      code === "egress_blocked" ||
      (code === undefined &&
        !signal.aborted &&
        error instanceof Error &&
        error.constructor === Error &&
        error.cause === undefined);
    return blocked ? unsupported : { status: "invalid", reason: "network" };
  }
  // 429 说明鉴权已通过、只是限流。Google 对无效 key 回 400。
  if ((status >= 200 && status < 300) || status === 429) return { status: "configured" };
  if (status === 401 || status === 403 || (status === 400 && "x-goog-api-key" in request.headers)) {
    return { status: "invalid", reason: "rejected" };
  }
  return status >= 500 ? { status: "invalid", reason: "network" } : unsupported;
}

/** 共享凭据库写入：access/refresh token、过期时间与 scopes 按 provider 命名空间保存。 */
export function createSharedCredentialSink(
  store: Pick<SharedKanbanOSCredentialStore, "updateMany">,
): ProviderLoginCredentialSink {
  return async (providerId, credential, refreshClient) => {
    const prefix = `${CREDENTIAL_KEY_PREFIX}:${providerId}`;
    await store.updateMany({
      [`${prefix}:access_token`]: credential.accessToken.reveal(),
      // 登录签发的原始 token（刷新不改写）：runtime 用它区分登录建的 provider 与用户手填的 key。
      [`${prefix}:login_access_token`]: credential.accessToken.reveal(),
      [`${prefix}:client_id`]: refreshClient?.clientId ?? null,
      [`${prefix}:token_endpoint`]: refreshClient?.tokenEndpoint ?? null,
      [`${prefix}:refresh_token`]: credential.refreshToken?.reveal() ?? null,
      [`${prefix}:expires_at`]: String(credential.expiresAt),
      [`${prefix}:token_type`]: credential.tokenType,
      // 设备码登录常常没有 scope；凭据库拒绝空串，曾让整次落盘失败。
      [`${prefix}:scopes`]: credential.scopes.join(" ") || null,
      [`${prefix}:endpoint`]: credential.endpoint ?? null,
      [`${prefix}:account_id`]: credential.accountId ?? null,
    });
  };
}

function unsupportedLoginMessage(
  providerId: string,
  mapping: Extract<ProviderLoginFlowMapping, { ok: false }>,
): string {
  switch (mapping.reason) {
    case "hook":
      return `Provider ${providerId} login needs hooks: ${mapping.hooks.join(", ")}`;
    case "keyless":
      return `Provider ${providerId} needs no credentials`;
    case "missing-field":
      return `Provider ${providerId} login rule is missing fields: ${mapping.missing.join(", ")}`;
  }
}

/**
 * 记录某个登录供应商建过哪些 Personal Provider（templateId -> providerId；`@baseUrl` 为写入的端点，
 * `@keyHash` 为写入的 API key 的 SHA-256）。
 */
export interface LoginProviderOrigins {
  load(loginProviderId: string): Promise<Readonly<Record<string, string>>>;
  save(loginProviderId: string, origins: Readonly<Record<string, string>>): Promise<void>;
}

/** 损坏的来源记录按无记录处理：下次登录新建并覆写，而不是永久阻塞登录落盘。 */
function parseOrigins(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/** 来源记录与登录凭据放在同一个共享凭据库命名空间。 */
export function createSharedLoginProviderOrigins(
  store: Pick<SharedKanbanOSCredentialStore, "loadMany" | "updateMany">,
): LoginProviderOrigins {
  const keyFor = (loginProviderId: string) =>
    `${CREDENTIAL_KEY_PREFIX}:${loginProviderId}:personal_providers`;
  return {
    async load(loginProviderId) {
      const key = keyFor(loginProviderId);
      const raw = (await store.loadMany([key]))[key];
      return raw ? parseOrigins(raw) : {};
    },
    async save(loginProviderId, origins) {
      await store.updateMany({ [keyFor(loginProviderId)]: JSON.stringify(origins) });
    },
  };
}

/**
 * 模板 baseUrl 的登录端点替换：Snowflake 占位主机前缀替换为账号 URL;AI Gateway 的
 * <account>/<gateway> 路径 token 按 credential.endpoint 的 JSON 元数据替换。无变化回 undefined。
 */
function substituteEndpointTokens(
  templateBaseUrl: string,
  endpoint: string | undefined,
  templateApiType?: string,
): string | undefined {
  const tokenKeys = [
    ["<account>", "accountId"],
    ["<gateway>", "gatewayId"],
    ["{region}", "region"],
  ] as const;
  const presentTokens = tokenKeys.filter(([token]) => templateBaseUrl.includes(token));
  if (endpoint === undefined) {
    if (presentTokens.length > 0) {
      throw new Error("Login endpoint metadata is missing; sign in again");
    }
    // F-40: an Azure placeholder template needs endpoint tenantHost
    // metadata; fail with the login-metadata error instead of silently
    // keeping the placeholder (or reaching JSON.parse(undefined)).
    const hostForUndefined = (() => { try { return new URL(templateBaseUrl).hostname; } catch { return ""; } })();
    if (templateApiType === "azure-openai-responses" && (hostForUndefined === "your-resource" || hostForUndefined.startsWith("your-resource."))) {
      throw new Error("Login endpoint metadata is missing; sign in again");
    }
    return undefined;
  }
  if (templateBaseUrl.startsWith(SNOWFLAKE_PLACEHOLDER_ORIGIN)) {
    return endpoint + templateBaseUrl.slice(SNOWFLAKE_PLACEHOLDER_ORIGIN.length);
  }
  // F-41: only a placeholder HOST triggers substitution — the substring in a
  // path/query of an already-real tenant URL must not fail materialization.
  const templateHost = (() => { try { return new URL(templateBaseUrl).hostname; } catch { return ""; } })();
  if (templateApiType === "azure-openai-responses" && (templateHost === "your-resource" || templateHost.startsWith("your-resource."))) {
    // Azure 模板占位 tenant：登录绑定的 tenantHost（endpoint 元数据）替换整个占位 host 段，
    // 使物化出的 Personal Provider 指向操作者自己的 tenant 而非 your-resource；
    // 只换首标签会保留模板的 .openai.azure.com 后缀，与 *.azure.cn/*.cognitiveservices.* pin 不符。
    let tenantHost: unknown;
    try {
      const parsed: unknown = JSON.parse(endpoint);
      tenantHost =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)["tenantHost"]
          : undefined;
    } catch {
      throw new Error("Login endpoint metadata is invalid; sign in again");
    }
    if (typeof tenantHost !== "string" || tenantHost.trim() === "") {
      throw new Error("Login endpoint metadata is invalid; sign in again");
    }
    // Bare Azure hostname only (same shape as the auth login layer): no
    // scheme, '/', '@', '?', '#', or port may be injected into baseUrl.
    const trimmedHost = tenantHost.trim().toLowerCase();
    const bareTenantHost = trimmedHost.endsWith(".") ? trimmedHost.slice(0, -1) : trimmedHost;
    if (
      !/^[a-z0-9][a-z0-9-]*\.(?:openai|cognitiveservices)\.azure\.(?:com|cn)$/.test(bareTenantHost) ||
      bareTenantHost.startsWith("your-resource.")
    ) {
      throw new Error("Login endpoint metadata is invalid; sign in again");
    }
    // Replacer function: a string replacement would expand `$` sequences
    // ($&, $', $$, ...) in a caller-controlled host as substitution patterns.
    const substituted = templateBaseUrl.replace(/your-resource\.[^/]+/, () => bareTenantHost);
    if (substituted === templateBaseUrl) {
      // "your-resource" without a dotted host suffix (e.g. https://your-resource/openai/v1):
      // the regex is a no-op and would silently keep the placeholder host.
      throw new Error("Login endpoint metadata is invalid; sign in again");
    }
    return substituted;
  }
  if (presentTokens.length === 0) return undefined;
  let metadata: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(endpoint);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("endpoint metadata is not an object");
    }
    metadata = parsed as Record<string, unknown>;
  } catch {
    // 端点元数据损坏时显式失败（宁可登录报错也不能用字面 token URL 建 provider）。
    throw new Error("Login endpoint metadata is invalid; sign in again");
  }
  let substituted = templateBaseUrl;
  for (const [token, key] of presentTokens) {
    const value = metadata[key];
    if (typeof value !== "string" || value === "") {
      throw new Error("Login endpoint metadata is invalid; sign in again");
    }
    substituted = substituted.replaceAll(token, encodeURIComponent(value));
  }
  return substituted;
}

function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

/**
 * 登录完成后用 Built-in 模板物化 Personal Provider（access.apiKey = 登录得到的 token），让 runtime
 * 能直接使用该供应商。同一登录建过且仍在的 Personal Provider 原地更新；用户自建的不动。
 * 返回写入的 providerId 列表；没有匹配模板时为空。
 */
export async function materializeLoginProvider(
  configService: Pick<
    ProviderConfigService,
    "read" | "createPersonalProvider" | "savePersonalProviderOverlay" | "deletePersonalProvider"
  >,
  input: {
    readonly providerId: string;
    readonly providerName: string;
    readonly accessToken: string;
    /** 登录规则里的 Built-in 模板 id 列表（例如 muse-code -> omp-meta）。 */
    readonly templateIds?: readonly string[];
    /** 登录凭据的端点元数据（例如 Snowflake 账号 URL）；模板 baseUrl 以占位主机开头时替换为它。 */
    readonly endpoint?: string;
    /** 缺省时不做复用，总是新建。 */
    readonly origins?: LoginProviderOrigins;
  },
): Promise<readonly string[]> {
  const snapshot = await configService.read();
  const templates = snapshot.kanbanosBuiltinProviderTemplates;
  const prefix = `omp-${input.providerId}-`;
  // 优先用登录规则给出的模板 id；否则退回命名约定:providerId 本身、omp-<providerId>,
  // 或多 wire API 分组时的 omp-<providerId>-<suffix>。每个匹配模板都创建一个 Personal Provider。
  const preferred = [
    ...new Set([...(input.templateIds ?? []), input.providerId, `omp-${input.providerId}`]),
  ];
  const found = preferred.filter((candidate) => templates.get(candidate) !== undefined);
  const templateIds =
    found.length > 0
      ? found
      : [...templates.keys()].filter((candidate) => candidate.startsWith(prefix)).sort();
  let origins = (await input.origins?.load(input.providerId)) ?? {};
  const providerIds: string[] = [];
  for (const templateId of templateIds) {
    const template = templates.get(templateId);
    // 根因：模板端点在 template.config.api；此前读 template.api 恒为 undefined，端点替换从不生效。
    const templateApi = template?.config.api;
    // null 表示模板未给端点，与缺席一样不做替换。
    const substitutedBaseUrl =
      templateApi?.baseUrl == null
        ? undefined
        : substituteEndpointTokens(templateApi.baseUrl, input.endpoint, templateApi.type ?? undefined);
    const apiOverride =
      substitutedBaseUrl === undefined
        ? undefined
        : new ProviderApiConfig({ type: templateApi!.type, baseUrl: substitutedBaseUrl });
    const loginConfig = new ProviderConfig({
      access: new ApiKeyAccessConfig({ apiKey: input.accessToken }),
      ...(apiOverride === undefined ? {} : { api: apiOverride }),
    });
    // 重新登录曾每次新建 provider，旧的（仍被会话选中）继续持有过期 key。
    const recorded = origins[templateId];
    const existing =
      recorded === undefined ? undefined : snapshot.personalProviders.get(recorded);
    // 根因：删除后用同一模板重建会复用同一个 providerId，只比 id/templateId 会把用户手填的 key
    // 覆盖成登录 token。仅当现有 key 仍是登录写入的那枚才原地更新；等于本次 token 覆盖
    // “overlay 成功但记录写失败”后的重试。
    const existingKey =
      existing?.access instanceof ApiKeyAccessConfig
        ? (existing.access.apiKey ?? undefined)
        : undefined;
    if (
      recorded !== undefined &&
      existing !== undefined &&
      snapshot.personalProviders.getRule(recorded)?.templateId === templateId &&
      existingKey !== undefined &&
      (existingKey === input.accessToken ||
        hashApiKey(existingKey) === origins[`${templateId}@keyHash`])
    ) {
      // 根因（PR #125 F-24）：重新登录会覆盖用户手改过的端点。只有端点仍是登录上次写入的值才更新。
      const currentBaseUrl = existing.api?.baseUrl ?? undefined;
      const userEdited =
        currentBaseUrl !== undefined && currentBaseUrl !== origins[`${templateId}@baseUrl`];
      await configService.savePersonalProviderOverlay(
        recorded,
        existing.overlay(
          userEdited ? new ProviderConfig({ access: loginConfig.access }) : loginConfig,
        ),
      );
      origins = {
        ...origins,
        [`${templateId}@keyHash`]: hashApiKey(input.accessToken),
        ...(userEdited || substitutedBaseUrl === undefined
          ? {}
          : { [`${templateId}@baseUrl`]: substitutedBaseUrl }),
      };
      await input.origins?.save(input.providerId, origins);
      providerIds.push(recorded);
      continue;
    }
    const created = await configService.createPersonalProvider({
      templateId,
      providerName: input.providerName,
      initialConfig: loginConfig,
    });
    origins = {
      ...origins,
      [templateId]: created.providerId,
      [`${templateId}@keyHash`]: hashApiKey(input.accessToken),
      ...(substitutedBaseUrl === undefined
        ? {}
        : { [`${templateId}@baseUrl`]: substitutedBaseUrl }),
    };
    try {
      await input.origins?.save(input.providerId, origins);
    } catch (error) {
      // 根因（PR #125 F-22）：记录写失败会留下孤儿 provider，下次登录再建一个；撤销本次创建。
      await configService.deletePersonalProvider(created.providerId);
      throw error;
    }
    providerIds.push(created.providerId);
  }
  return providerIds;
}

export type ProviderLoginMaterializer = (
  entry: ProviderLoginRuleEntry,
  accessToken: string,
  endpoint?: string,
) => Promise<void>;

export interface CreateProviderLoginPortOptions {
  readonly rules: ProviderLoginRulesFile;
  readonly onCredential: ProviderLoginCredentialSink;
  /** 可选的 Personal Provider 物化（登录完成后让 runtime 能用该供应商）。 */
  readonly materialize?: ProviderLoginMaterializer;
  /** 未注入 fetchFn 时，默认出口使用的代理/CA 设置。 */
  readonly network?: NetworkEgressEnvPolicy;
  readonly fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
  /** validate 探测的目录供应商端点；缺省时目录供应商报 unsupported。 */
  readonly probeTarget?: ProviderProbeTargetResolver;
  /** 公网探测读取代理 / CA 设置的环境。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Buffer;
}

/** Snowflake 登录需要账号标识(begin 的 fields.account);缺失时在协议层拒绝,不建会话。 */
function snowflakeFlow(
  providerId: string,
  account: string | undefined,
): ProviderSnowflakeOAuthFlow {
  const trimmed = account?.trim() ?? "";
  if (trimmed === "") {
    throw new ProtocolRequestError(-32602, "Snowflake account is required");
  }
  return { kind: "snowflake-oauth", providerId, account: trimmed };
}

/** 凭据录入登录需要 token/accountId/gatewayId 三字段(begin 的 fields);缺失在协议层拒绝,不建会话。 */
/** 凭据录入 provider 的必填字段（与 auth 层 CREDENTIAL_ENTRY_SPECS 对齐）。 */
const CREDENTIAL_ENTRY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "cloudflare-ai-gateway": ["token", "accountId", "gatewayId"],
  "cloudflare-workers-ai": ["token", "accountId"],
  "bedrock-mantle": ["token", "region"],
  "google-vertex": ["adcPath"],
  // kiro: profileArn 可选（下方透传）。
  kiro: ["token"],
  // amazon-bedrock: sessionToken 可选（auth 层透传），必填三项在此声明；region 走下方 idPattern 校验。
  "amazon-bedrock": ["accessKeyId", "secretAccessKey", "region", "accountId"],
  "azure": ["apiKey", "tenantHost"],
};

/** 凭据录入的可选字段；credentialEntryFlow 仅对声明它的 provider 透传。 */
const CREDENTIAL_ENTRY_OPTIONAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "amazon-bedrock": ["sessionToken"],
  kiro: ["profileArn"],
};

function isUnderRoot(filePath: string, root: string): boolean {
  const rel = relative(root, filePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel))
  );
}

/** F-33: bootstrap-boundary validation for google-vertex credential-entry
 * fields, mirroring the auth layer (validateGoogleVertexAdcPath) and the
 * runtime shim — so this port never forwards a bare/relative or
 * non-contained ADC reference, or a project/location the runtime regexes
 * would only reject at fetch time, to materializeLoginProvider. Format +
 * realpath containment under home/tmp only (cwd is not trusted); the auth
 * layer still does the full file parse/fingerprint at begin/poll. Never
 * echoes the entered path. */
export async function validateGoogleVertexCredentialEntry(fields: {
  readonly adcPath: string;
  readonly project?: string;
  readonly location?: string;
}): Promise<void> {
  // F-41: preserve raw path discipline — padded paths are rejected, not trimmed.
  if (fields.adcPath !== fields.adcPath.trim()) {
    throw new ProtocolRequestError(-32602, "Google Vertex ADC path is invalid");
  }
  const adcPath = fields.adcPath;
  const project = fields.project?.trim() ?? "";
  const location = fields.location?.trim() ?? "";
  if (project.length > 0 && (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:[.:][A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(project) || project.includes(".."))) {
    throw new ProtocolRequestError(-32602, "Google Vertex project is invalid");
  }
  if (location.length > 0 && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(location)) {
    throw new ProtocolRequestError(-32602, "Google Vertex location is invalid");
  }
  const pathLike =
    !/[\u0000-\u001f\u007f]/.test(adcPath) &&
    (adcPath.startsWith("/") || adcPath.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(adcPath) || /^~[\\/]/.test(adcPath));
  if (!pathLike) {
    throw new ProtocolRequestError(-32602, "Google Vertex ADC credentials file is invalid");
  }
  const expanded = adcPath === "~" ? homedir() : /^~[\\/]/.test(adcPath) ? join(homedir(), adcPath.slice(2)) : adcPath;
  let real: string;
  try {
    real = await realpath(resolve(expanded));
  } catch {
    throw new ProtocolRequestError(-32602, "Google Vertex ADC credentials file is invalid");
  }
  const roots = await Promise.all(
    [homedir(), tmpdir()].map(async (root) => {
      try { return await realpath(root); } catch { return resolve(root); }
    }),
  );
  if (!roots.some((root) => isUnderRoot(real, root))) {
    throw new ProtocolRequestError(-32602, "Google Vertex ADC credentials file is invalid");
  }
  const st = await stat(real).catch(() => undefined);
  if (st === undefined || !st.isFile()) {
    throw new ProtocolRequestError(-32602, "Google Vertex ADC credentials file is invalid");
  }
}

async function credentialEntryFlow(
  providerId: string,
  fields: Readonly<Record<string, string>> | undefined,
): Promise<ProviderCredentialEntryFlow> {
  const required = CREDENTIAL_ENTRY_FIELDS[providerId] ?? ["token", "accountId", "gatewayId"];
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of required) {
    const rawValue = fields?.[name] ?? "";
    const value = rawValue.trim();
    if (value === "") missing.push(name);
    else values[name] = (providerId === "amazon-bedrock" && (name === "accessKeyId" || name === "secretAccessKey" || name === "region" || name === "accountId")) || (providerId === "azure" && (name === "apiKey" || name === "tenantHost")) || (providerId === "google-vertex" && name === "adcPath") || providerId === "kiro" ? rawValue : value;
  }
  // 可选字段透传仅限声明它的 provider（amazon-bedrock sessionToken）；其余 provider 即使
  // 调用方带了 stray sessionToken 也不得进入 values（auth 层按各 provider spec 拒绝/忽略）。
  if (providerId === "amazon-bedrock") {
    // Preserve raw sessionToken (like access keys above): auth layer rejects
    // leading/trailing whitespace instead of this layer trimming it away.
    const rawSessionToken = fields?.["sessionToken"] ?? "";
    if (rawSessionToken.length > 0) values["sessionToken"] = rawSessionToken;
  }
  if (providerId === "kiro") {
    const rawProfileArn = fields?.["profileArn"] ?? "";
    if (rawProfileArn.length > 0) values["profileArn"] = rawProfileArn;
  }
  // google-vertex 可选目的地绑定：project/location 透传到 auth 层写入 materialized 凭据。
  if (providerId === "google-vertex") {
    for (const name of ["project", "location"] as const) {
      const value = fields?.[name]?.trim() ?? "";
      if (value.length > 0) values[name] = value;
    }
  }
  if (missing.length > 0) {
    throw new ProtocolRequestError(-32602, `${providerId} requires fields: ${missing.join(", ")}`);
  }
  if (providerId === "google-vertex" && values["adcPath"] !== undefined) {
    await validateGoogleVertexCredentialEntry({
      adcPath: values["adcPath"],
      ...(values["project"] !== undefined ? { project: values["project"] } : {}),
      ...(values["location"] !== undefined ? { location: values["location"] } : {}),
    });
  }
  const idPattern = /^[A-Za-z0-9_-]+$/;
  for (const name of ["accountId", "gatewayId", "region"]) {
    // F-35: amazon-bedrock region/accountId have provider-specific auth
    // validation (known region / 12-digit account, raw-whitespace checks);
    // skip this Cloudflare-shaped pattern so failures name the real field.
    if (providerId === "amazon-bedrock") continue;
    if (values[name] !== undefined && !idPattern.test(values[name].trim())) {
      throw new ProtocolRequestError(
        -32602,
        // Stable pre-existing contract for Cloudflare providers; per-field
        // wording only for non-Cloudflare id fields (e.g. bedrock-mantle region).
        providerId.startsWith("cloudflare-")
          ? "Cloudflare account id and gateway id may only contain letters, digits, '-' and '_'"
          : `${name} may only contain letters, digits, '-' and '_'`,
      );
    }
  }
  return { kind: "credential-entry", providerId, fields: values };
}

/**
 * 协议端口：provider/loginBegin|loginPoll|loginCancel|validate。
 * 只接受声明式规则（device-code / oauth-code）；依赖 oh-my-pi hook 的 provider 拒绝并说明需要哪些 hook。
 */
export function createProviderLoginPort(
  options: CreateProviderLoginPortOptions,
): KanbanOSProtocolProviderLoginPort {
  const entryById = new Map(options.rules.providers.map((entry) => [entry.id, entry] as const));
  const providerByLoginId = new Map<string, ProviderLoginRuleEntry>();
  const persisting = new Set<string>();
  const engine = new ProviderLoginEngine({
    // 根因：默认值曾是裸全局 fetch，不认代理与自定义 CA，代理用户登录/刷新必然失败。
    // 默认经 Adapter 网络边界发送。
    fetch: options.fetchFn ?? createMcpTransportFetch({ env: { ...options.env }, network: options.network }),
    now: options.now ?? (() => Date.now()),
    ...(options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes }),
  });

  return {
    async catalog(): Promise<KanbanOSProviderLoginCatalogResult> {
      return {
        // keyless(local/web)不是登录供应商,不进登录目录(表单里没有可登录项,避免误导)。
        // 按分类过滤而非 authKind：bedrock-mantle 同为 local authKind 但有凭据录入登录,必须可见。
        providers: options.rules.providers
          .filter((entry) => classifyProviderLoginRule(entry).flow !== "keyless")
          .map((entry) => {
            const mapping = declarativeProviderLoginFlow(entry);
            // 修复依据：没有 templateIds 的规则登录成功后 materialize 找不到模板，用户登录完却没有任何
            // Provider；目录必须如实标为不可用。
            return mapping.ok &&
              entry.templateIds !== undefined &&
              entry.unsupportedReason === undefined
              ? {
                  id: entry.id,
                  name: entry.name,
                  authKind: entry.authKind,
                  supported: true,
                  ...(mapping.flow.kind === "snowflake-oauth"
                    ? { requiredFields: ["account"] }
                    : mapping.flow.kind === "credential-entry"
                      ? {
                          // 修复：协议字段是可变 string[]，复制只读表项。
                          requiredFields: [
                            ...(CREDENTIAL_ENTRY_FIELDS[entry.id] ?? [
                              "token",
                              "accountId",
                              "gatewayId",
                            ]),
                          ],
                          ...(CREDENTIAL_ENTRY_OPTIONAL_FIELDS[entry.id] === undefined
                            ? {}
                            : { optionalFields: [...CREDENTIAL_ENTRY_OPTIONAL_FIELDS[entry.id]!] }),
                        }
                      : {}),
                }
              : {
                  id: entry.id,
                  name: entry.name,
                  authKind: entry.authKind,
                  supported: false,
                  reason:
                    entry.unsupportedReason ??
                    (mapping.ok
                      ? `Provider ${entry.id} has no built-in template; signing in would not add a provider`
                      : unsupportedLoginMessage(entry.id, mapping)),
                };
          }),
      };
    },

    async begin(
      params: KanbanOSProviderLoginBeginParams,
    ): Promise<KanbanOSProviderLoginBeginResult> {
      const entry = entryById.get(params.providerId);
      if (entry === undefined) {
        throw new ProtocolRequestError(-32602, `Unknown provider: ${params.providerId}`);
      }
      if (entry.authKind !== params.authKind) {
        throw new ProtocolRequestError(
          -32602,
          `Provider ${params.providerId} does not use auth kind ${params.authKind}`,
        );
      }
      // 根因：声明式规则本身能走通登录，但裁定不支持的供应商没有模板，直接调用会登录成功却没有任何 Provider。
      if (entry.unsupportedReason !== undefined) {
        throw new ProtocolRequestError(-32023, entry.unsupportedReason);
      }
      const mapping = declarativeProviderLoginFlow(entry);
      if (!mapping.ok) {
        throw new ProtocolRequestError(-32023, unsupportedLoginMessage(params.providerId, mapping));
      }
      const flow: ProviderLoginFlow =
        mapping.flow.kind === "snowflake-oauth"
          ? snowflakeFlow(mapping.flow.providerId, params.fields?.account)
          : mapping.flow.kind === "credential-entry"
            ? await credentialEntryFlow(mapping.flow.providerId, params.fields)
            : mapping.flow;
      const started = await engine.begin(flow);
      providerByLoginId.set(started.loginId, entry);
      return started;
    },

    async poll(params: KanbanOSProviderLoginPollParams): Promise<KanbanOSProviderLoginPollResult> {
      const result = await engine.poll({
        loginId: params.loginId,
        ...(params.callbackUrl === undefined ? {} : { callbackUrl: params.callbackUrl }),
      });
      if (result.status === "complete") {
        const entry = providerByLoginId.get(params.loginId);
        if (entry !== undefined && result.credential !== undefined) {
          if (persisting.has(params.loginId)) return { status: "pending" };
          persisting.add(params.loginId);
          try {
            await options.onCredential(entry.id, result.credential, result.refreshClient);
            // 原生后置步骤(如 muse-code-key)会换取供应商 API key;优先用它物化 Personal Provider。
            const providerApiKey =
              result.apiKey?.reveal() ?? result.credential.accessToken.reveal();
            await options.materialize?.(entry, providerApiKey, result.credential.endpoint);
            // 落盘与物化都成功才删映射：失败时下一次 poll 从引擎的终态结果重试，
            // 此前先删映射会让重试报 complete 却什么都没保存。
            providerByLoginId.delete(params.loginId);
          } finally {
            persisting.delete(params.loginId);
          }
        }
      } else if (result.status !== "pending" && result.status !== "slow_down") {
        providerByLoginId.delete(params.loginId);
      }
      return {
        status: result.status,
        ...(result.intervalSeconds === undefined
          ? {}
          : { intervalSeconds: result.intervalSeconds }),
      };
    },

    async cancel(params: KanbanOSProviderLoginCancelParams): Promise<void> {
      // 只有真正取消了存活会话才删映射；在途 poll 胜出时仍要能落盘。
      if (await engine.cancel(params.loginId)) providerByLoginId.delete(params.loginId);
    },

    async validate(
      params: KanbanOSProviderValidateParams,
    ): Promise<KanbanOSProviderValidateResult> {
      // 根因：字段录入类登录（Snowflake/Bedrock/Vertex/Kiro/Azure 等）没有探测路由，UI 在登录前调
      // validate 会一律得到“无法验证”而挡住登录；这里只做字段检查，格式校验仍由 begin 完成。
      const entry = entryById.get(params.providerId);
      const mapping = entry === undefined ? undefined : declarativeProviderLoginFlow(entry);
      if (
        mapping?.ok &&
        (mapping.flow.kind === "credential-entry" || mapping.flow.kind === "snowflake-oauth")
      ) {
        return validateProviderFields(params);
      }
      return probeProviderCredentials(params, options.probeTarget, options.env, options.network);
    },
  };
}

/** 按 env 组装端口：找不到登录规则时返回 undefined（入口据此不挂载端口）。 */
export async function createProviderLoginPortFromEnv(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly materialize?: ProviderLoginMaterializer;
  readonly probeTarget?: ProviderProbeTargetResolver;
  readonly network?: NetworkEgressEnvPolicy;
}): Promise<KanbanOSProtocolProviderLoginPort | undefined> {
  const rulesPath = resolveProviderLoginRulesPath(options.env);
  if (rulesPath === undefined) return undefined;
  const rules = await loadProviderLoginRules(rulesPath);
  if (rules === undefined) return undefined;
  const store = createSharedKanbanOSCredentialStore({ env: { ...options.env } });
  return createProviderLoginPort({
    rules,
    onCredential: createSharedCredentialSink(store),
    ...(options.materialize === undefined ? {} : { materialize: options.materialize }),
    ...(options.probeTarget === undefined ? {} : { probeTarget: options.probeTarget }),
    env: options.env,
    ...(options.network === undefined ? {} : { network: options.network }),
  });
}

/** 按 env 组装 Personal Provider 来源记录（共享凭据库）。 */
export function createLoginProviderOriginsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): LoginProviderOrigins {
  return createSharedLoginProviderOrigins(createSharedKanbanOSCredentialStore({ env: { ...env } }));
}
