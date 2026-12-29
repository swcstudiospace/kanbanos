// oh-my-pi 登录规则（config/provider/omp-provider-login.generated.json）的类型与分类。
// 生成文件由 scripts/gen-provider-catalog.mjs 产出，覆盖 omp-provider-coverage.generated.json 里
// disposition 为 login-required 的每个 live provider：原始 auth.login 规则、凭据来源 hook 与 keyless 标记。
// 登录引擎（provider/loginBegin 等）按这里分类的结果决定能否完全声明式执行、还需要哪些 oh-my-pi hook。
import { z } from "zod";

export const providerLoginAuthKindSchema = z.enum([
  "api-key",
  "oauth-code",
  "device-code",
  "cloud-credential",
  "custom",
  "local",
  "none",
]);
export type ProviderLoginAuthKind = z.infer<typeof providerLoginAuthKindSchema>;

export const providerLoginRuleEntrySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    authKind: providerLoginAuthKindSchema,
    /** oh-my-pi auth.login 规则原文（JSON）；没有 login 规则时为 null。 */
    login: z.record(z.string(), z.unknown()).nullable(),
    /** oh-my-pi `env.hook` 名（云凭据来源，如 aws-bedrock）。 */
    envHook: z.string().min(1).optional(),
    /** `allowsMissingApiKey`：没有密钥也能用（本地模型、网页搜索）。 */
    allowsMissingApiKey: z.boolean().optional(),
    /** 覆盖该供应商的 Built-in 模板 id（登录完成后用它们创建 Personal Provider）。 */
    templateIds: z.array(z.string().min(1)).min(1).optional(),
    /** 裁定不支持（decided-out）的原因；目录据此标为不可用并拒绝登录。 */
    unsupportedReason: z.string().min(1).optional(),
  })
  .strict();
export type ProviderLoginRuleEntry = z.infer<typeof providerLoginRuleEntrySchema>;

export const providerLoginRulesFileSchema = z
  .object({
    $comment: z.string(),
    source: z
      .object({
        name: z.string(),
        commit: z.string(),
        catalogVersion: z.string(),
        rulesJsonSha256: z.string(),
      })
      .strict(),
    providers: z.array(providerLoginRuleEntrySchema),
  })
  .strict();
export type ProviderLoginRulesFile = z.infer<typeof providerLoginRulesFileSchema>;

/** 登录流程当前可执行的程度：声明式 / 依赖 oh-my-pi hook / 无需凭据。 */
export type ProviderLoginFlow = "declarative" | "hook" | "keyless";

export interface ProviderLoginRuleClassification {
  readonly flow: ProviderLoginFlow;
  /** 该流程依赖的 oh-my-pi hook 名（去重、排序）；`keyless` 时为空。 */
  readonly hooks: readonly string[];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * 只清理本地缓存、不改变凭据也不参与流程的 oh-my-pi hook。它们可以安全忽略：
 * 例如 `gitlab-duo-clear-cache` 只在 token 交换后清一次内存里的 direct-access 缓存。
 * 与 scripts/gen-provider-catalog.mjs 的 INERT_LOGIN_HOOKS 保持同一份名单。
 */
export const PROVIDER_LOGIN_INERT_HOOKS: ReadonlySet<string> = new Set(["gitlab-duo-clear-cache"]);

/**
 * 由 KanbanOS 登录引擎原生执行的 afterExchange hook：它们决定流程能否声明式运行，
 * 引擎在 token 交换后自己完成同样的后置步骤。与 scripts/gen-provider-catalog.mjs 的
 * NATIVE_AFTER_EXCHANGE_HOOKS 保持同一份名单。
 * - `muse-code-key`：用 Meta OAuth access token POST https://api.meta.ai/muse-code/key 换 Model API key。
 * - `openai-codex-profile`：校验 Codex access token 的 JWT 账号身份并提取 ChatGPT account id。
 * - `devin-identity`：Devin 身份补全（protobuf GetUserStatus 未移植；不可用时同上游回落未识别凭据）。
 */
export const PROVIDER_LOGIN_NATIVE_AFTER_EXCHANGE_HOOKS: ReadonlySet<string> = new Set([
  "muse-code-key",
  "openai-codex-profile",
  "devin-identity",
]);

/**
 * 由 KanbanOS 登录引擎原生解析的 token 端点 hook（`login.token.url.hook`）。与
 * scripts/gen-provider-catalog.mjs 的 NATIVE_TOKEN_ENDPOINT_HOOKS 保持同一份名单。
 * - `xai-token-endpoint`：GET https://auth.x.ai/.well-known/openid-configuration 读 token_endpoint，
 *   并校验 HTTPS 且主机为 x.ai / *.x.ai（同 oh-my-pi validateXAIEndpoint）。
 */
export const PROVIDER_LOGIN_NATIVE_TOKEN_ENDPOINT_HOOKS: ReadonlySet<string> = new Set([
  "xai-token-endpoint",
]);

/**
 * 由 KanbanOS 登录引擎原生实现的 custom login hook（`login.kind === "custom"`）。与
 * scripts/gen-provider-catalog.mjs 的 NATIVE_CUSTOM_LOGIN_HOOKS 保持同一份名单。
 * - `kilo`：Kilo 设备授权流（POST /api/device-auth/codes 拿 user code，GET 同路径轮询），
 *   模板 loginKind 记为 device-code。
 * - `mistral-vibe-sign-in`：Mistral Vibe 浏览器登录（PKCE 建签、轮询、交换普通 API key），
 *   模板 loginKind 记为 device-code。
 * - `github-copilot`：标准 GitHub 设备码流（github.com，Copilot token 换取/启用模型为尽力而为、跳过；企业域名不在本切片内）。
 * - `cursor`：Cursor 深控登录（PKCE+uuid 链接后轮询 auth/poll 拿 token 对），模板 loginKind 记为 device-code。
 * - `cloudflare-ai-gateway`：凭据录入（token+accountId+gatewayId 表单直填），模板 loginKind 记为 device-code。
 * - `snowflake`：Snowflake 账号 OAuth（回调端口 54551，账号标识在 begin 时以 fields.account 传入），
 *   模板 loginKind 记为 oauth-code，credential.endpoint 记账号 URL 供端点替换。
 */
export const PROVIDER_LOGIN_NATIVE_CUSTOM_HOOKS: ReadonlySet<string> = new Set([
  "kilo",
  "mistral-vibe-sign-in",
  "snowflake",
  "github-copilot",
  "cursor",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
]);

/** F-34: single source of truth for known AWS regions, shared by auth login validation and the Bedrock runtime decoder so the two lists cannot drift. */
export const KNOWN_AWS_REGIONS: ReadonlySet<string> = new Set([
  "af-south-1",
  "ap-east-1",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-south-1",
  "ap-south-2",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-4",
  "ap-southeast-5",
  "ca-central-1",
  "ca-west-1",
  "cn-north-1",
  "cn-northwest-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "il-central-1",
  "me-central-1",
  "me-south-1",
  "mx-central-1",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-gov-east-1",
  "us-gov-west-1",
  "us-west-1",
  "us-west-2",
]);

/** 从一条 auth.login 规则里收集它引用的所有 hook 名（custom login、afterExchange、端点 url hook、authorizeUrl hook）。 */
export function collectLoginRuleHooks(login: Readonly<Record<string, unknown>> | null): string[] {
  if (login === null) return [];
  const hooks = new Set<string>();
  const add = (value: unknown) => {
    const hook = asString(value);
    if (hook !== undefined && !PROVIDER_LOGIN_INERT_HOOKS.has(hook)) hooks.add(hook);
  };
  add(login.hook);
  add(login.afterExchange);
  // 修复依据：`headersHook`（如 kimi-fingerprint）在请求时附加规则无法表达的请求头，属于需要移植的 hook。
  // 旧版漏掉它，kimi-code 被误判为声明式流程。
  add(login.headersHook);
  for (const endpoint of ["authorizeUrl", "device", "token"]) {
    const block = login[endpoint];
    if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
    const record = block as Record<string, unknown>;
    add(record.hook);
    const url = record.url;
    if (typeof url === "object" && url !== null && !Array.isArray(url)) {
      add((url as Record<string, unknown>).hook);
    }
  }
  return [...hooks].sort();
}

/** 声明式流程仍必须移植的 hook：去掉引擎原生执行的 afterExchange hook 与 token 端点 hook。 */
function requiredLoginRuleHooks(login: Readonly<Record<string, unknown>>): string[] {
  const excluded = new Set<string>();
  const afterExchange = asString(login.afterExchange);
  if (
    afterExchange !== undefined &&
    PROVIDER_LOGIN_NATIVE_AFTER_EXCHANGE_HOOKS.has(afterExchange)
  ) {
    excluded.add(afterExchange);
  }
  const tokenEndpointHook = asString(nestedRecord(login, "token", "url")?.hook);
  if (
    tokenEndpointHook !== undefined &&
    PROVIDER_LOGIN_NATIVE_TOKEN_ENDPOINT_HOOKS.has(tokenEndpointHook)
  ) {
    excluded.add(tokenEndpointHook);
  }
  const hooks = collectLoginRuleHooks(login);
  return excluded.size === 0 ? hooks : hooks.filter((hook) => !excluded.has(hook));
}

/**
 * 把一个 login-required provider 的规则分成三类：
 * - `declarative`：device-code / oauth-code，且规则里没有任何 hook 引用，可直接由登录引擎声明式执行；
 * - `keyless`：login.kind === "none" 或 allowsMissingApiKey，不需要任何凭据；
 * - `hook`：其余情况（custom login、afterExchange/url hook、云凭据 env hook）。`hooks` 列出需要移植的 hook 名。
 */
export function classifyProviderLoginRule(
  entry: Pick<ProviderLoginRuleEntry, "login" | "envHook" | "allowsMissingApiKey"> & {
    readonly id?: string;
  },
): ProviderLoginRuleClassification {
  const login = entry.login ?? {};
  const kind = asString(login.kind);
  // Bedrock Mantle: bearer token + region 的凭据录入由原生 credential-entry 流执行（非 keyless）。
  if (asString(entry.envHook) === "aws-bedrock-mantle") {
    return { flow: "declarative", hooks: [] };
  }
  // Google Vertex ADC（同 oh-my-pi registry/hooks/env.ts 的 google-vertex-adc）：本机 ADC 文件路径的
  // 凭据录入由原生 credential-entry 流执行（auth 层校验文件类型、只存路径引用），非 keyless。
  if (asString(entry.envHook) === "google-vertex-adc") {
    return { flow: "declarative", hooks: [] };
  }
  // Amazon Bedrock（omp env hook `aws-bedrock`）：IAM access key + region 的凭据录入由原生
  // credential-entry 流执行（auth 层序列化进凭据库），非 keyless。
  if (asString(entry.envHook) === "aws-bedrock") {
    return { flow: "declarative", hooks: [] };
  }
  // Azure OpenAI：apiKey + tenantHost 的凭据录入由原生 credential-entry 流执行，
  // 序列化 {apiKey, tenantHost} 登录绑定凭据供 azure shim 的 tenant pin 使用。
  // Kiro：上游是五选一的 custom hook；KanbanOS 只做凭据录入（ksk_ key 或 token + profileArn）。
  if (entry.id === "azure" || entry.id === "kiro") {
    return { flow: "declarative", hooks: [] };
  }
  if (kind === "none" || entry.allowsMissingApiKey === true) {
    return { flow: "keyless", hooks: [] };
  }
  if (kind === "device-code" || kind === "oauth-code") {
    const hooks = requiredLoginRuleHooks(login);
    return hooks.length === 0 ? { flow: "declarative", hooks: [] } : { flow: "hook", hooks };
  }
  if (kind === "custom") {
    const hook = asString(login.hook);
    if (hook !== undefined && PROVIDER_LOGIN_NATIVE_CUSTOM_HOOKS.has(hook)) {
      return { flow: "declarative", hooks: [] };
    }
  }
  const hooks = new Set(collectLoginRuleHooks(entry.login));
  const envHook = asString(entry.envHook);
  if (envHook !== undefined) hooks.add(envHook);
  return { flow: "hook", hooks: [...hooks].sort() };
}

/** Auth package's ProviderLoginFlow, structurally (shared cannot import @kanbanos/auth). */
export interface DeclarativeDeviceCodeFlowConfig {
  readonly kind: "device-code";
  readonly providerId: string;
  readonly clientId: string;
  readonly deviceAuthorizationEndpoint: string;
  /** 规则里的 token 端点；由 `tokenEndpointHook` 解析时缺省。 */
  readonly tokenEndpoint?: string;
  /** 引擎原生解析 token 端点的 hook（`xai-token-endpoint`）。 */
  readonly tokenEndpointHook?: "xai-token-endpoint";
  readonly scopes: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly afterExchange?: "muse-code-key" | "github-copilot-token";
}

export interface DeclarativeOAuthCodeFlowConfig {
  readonly kind: "oauth-code";
  readonly providerId: string;
  readonly clientId?: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly scopes: readonly string[];
  readonly redirectUri?: string;
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  readonly callbackPort?: number;
  readonly callbackPath?: string;
  readonly callbackHost?: "localhost" | "127.0.0.1";
  readonly fallbackPort?: number;
  readonly portFallback?: boolean;
  readonly afterExchange?: "openai-codex-profile" | "devin-identity";
  readonly authorizationStyle?: "callback-url";
  readonly tokenRequestBody?: "json-code-verifier";
  readonly tokenResponse?: "devin-cli-token" | "api-key";
}

/** 原生凭据录入流（Cloudflare AI Gateway：表单直填 token/accountId/gatewayId）。 */
export interface DeclarativeCredentialEntryFlowConfig {
  readonly kind: "credential-entry";
  readonly providerId: string;
}

/** 原生 custom 设备授权流（Kilo：POST /api/device-auth/codes + GET 轮询）。 */
export interface DeclarativeKiloDeviceAuthFlowConfig {
  readonly kind: "kilo-device-auth";
  readonly providerId: string;
}

/** 原生 custom 深控登录流（Cursor：PKCE+uuid 链接 + auth/poll 轮询）。 */
export interface DeclarativeCursorLoginFlowConfig {
  readonly kind: "cursor-login";
  readonly providerId: string;
}

/** 原生 custom 浏览器登录流（Mistral Vibe：PKCE 建签、轮询、交换 API key）。 */
export interface DeclarativeMistralSignInFlowConfig {
  readonly kind: "mistral-sign-in";
  readonly providerId: string;
}

/** 原生 custom 账号 OAuth 流（Snowflake：账号标识在 begin 的 fields.account 传入，端口侧组装）。 */
export interface DeclarativeSnowflakeOAuthFlowConfig {
  readonly kind: "snowflake-oauth";
  readonly providerId: string;
}

export type DeclarativeProviderLoginFlowConfig =
  | DeclarativeDeviceCodeFlowConfig
  | DeclarativeOAuthCodeFlowConfig
  | DeclarativeKiloDeviceAuthFlowConfig
  | DeclarativeMistralSignInFlowConfig
  | DeclarativeSnowflakeOAuthFlowConfig
  | DeclarativeCursorLoginFlowConfig
  | DeclarativeCredentialEntryFlowConfig;

export type ProviderLoginFlowMapping =
  | { readonly ok: true; readonly flow: DeclarativeProviderLoginFlowConfig }
  | {
      readonly ok: false;
      readonly reason: "hook" | "keyless" | "missing-field";
      readonly hooks: readonly string[];
      /** Missing rule fields for `missing-field` (sorted, e.g. "clientId", "tokenEndpoint"). */
      readonly missing: readonly string[];
    };

function nestedRecord(
  value: unknown,
  ...keys: readonly string[]
): Record<string, unknown> | undefined {
  let current: unknown = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "object" && current !== null && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : undefined;
}

/**
 * Expands the `{base}` and `{auth}` placeholders of a rule endpoint from the rule's own `baseUrl` and
 * `authUrl` values (the environment overrides are not read here). An endpoint that still holds a
 * placeholder after expansion is treated as missing, so the flow is refused instead of posting to a
 * literal `{base}/...` URL.
 * 修复依据：stencil 的 authorizeUrl/token 使用 `{auth}` 占位，旧映射原样保留，导致请求字面量 URL。
 */
function expandRuleEndpoint(
  login: Readonly<Record<string, unknown>>,
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  let url = raw;
  if (url.includes("{base}")) {
    const base = ruleString(nestedRecord(login, "baseUrl")?.value);
    if (base === undefined) return undefined;
    url = url.replaceAll("{base}", base);
  }
  if (url.includes("{auth}")) {
    const auth = ruleString(nestedRecord(login, "authUrl")?.value);
    if (auth === undefined) return undefined;
    url = url.replaceAll("{auth}", auth);
  }
  return /[{}]/.test(url) ? undefined : url;
}

function ruleString(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    const value = asString(candidate);
    if (value !== undefined) return value;
  }
  return undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "string") out[key] = raw;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * Maps one generated login rule to the declarative flow config the auth login engine runs, or
 * explains why it cannot (hook-dependent, keyless, or missing rule fields). Only device-code and
 * oauth-code rules without hook references map; every other provider is refused with the hooks it
 * needs (see classifyProviderLoginRule).
 */
export function declarativeProviderLoginFlow(
  entry: ProviderLoginRuleEntry,
): ProviderLoginFlowMapping {
  const classification = classifyProviderLoginRule(entry);
  if (classification.flow === "keyless") {
    return { ok: false, reason: "keyless", hooks: [], missing: [] };
  }
  if (asString(entry.envHook) === "aws-bedrock-mantle") {
    return { ok: true, flow: { kind: "credential-entry", providerId: entry.id } };
  }
  if (asString(entry.envHook) === "google-vertex-adc") {
    return { ok: true, flow: { kind: "credential-entry", providerId: entry.id } };
  }
  if (asString(entry.envHook) === "aws-bedrock") {
    return { ok: true, flow: { kind: "credential-entry", providerId: entry.id } };
  }
  if (entry.id === "azure" || entry.id === "kiro") {
    return { ok: true, flow: { kind: "credential-entry", providerId: entry.id } };
  }
  if (classification.flow !== "declarative" || entry.login === null) {
    return { ok: false, reason: "hook", hooks: classification.hooks, missing: [] };
  }
  const login = entry.login;
  const kind = asString(login.kind);
  if (kind === "custom") {
    const hook = asString(login.hook);
    if (hook === "cloudflare-ai-gateway" || hook === "cloudflare-workers-ai") {
      return { ok: true, flow: { kind: "credential-entry", providerId: entry.id } };
    }
    if (hook === "cursor") {
      return { ok: true, flow: { kind: "cursor-login", providerId: entry.id } };
    }
    if (hook === "github-copilot") {
      // 标准 GitHub 设备码流(oh-my-pi github-copilot.ts):github.com + OpenCode OAuth app;copilot token 的
      // 尽力探测/模型启用与按请求换取不在登录内(oh-my-pi 现版本直接用 GitHub token 作 Bearer)。
      return {
        ok: true,
        flow: {
          kind: "device-code",
          providerId: entry.id,
          clientId: "Ov23li8tweQw6odWQebz",
          deviceAuthorizationEndpoint: "https://github.com/login/device/code",
          tokenEndpoint: "https://github.com/login/oauth/access_token",
          scopes: ["read:user"],
          headers: {
            Accept: "application/json",
            "User-Agent": "copilot-developer-action/0.0.1",
          },
          afterExchange: "github-copilot-token",
        },
      };
    }
    if (hook === "snowflake") {
      return { ok: true, flow: { kind: "snowflake-oauth", providerId: entry.id } };
    }
    if (hook === "mistral-vibe-sign-in") {
      return { ok: true, flow: { kind: "mistral-sign-in", providerId: entry.id } };
    }
    if (hook !== undefined && PROVIDER_LOGIN_NATIVE_CUSTOM_HOOKS.has(hook)) {
      return { ok: true, flow: { kind: "kilo-device-auth", providerId: entry.id } };
    }
    return { ok: false, reason: "hook", hooks: hook === undefined ? [] : [hook], missing: [] };
  }
  const clientId = ruleString(nestedRecord(login, "clientId")?.value, login.clientId);
  const rawTokenEndpointHook = asString(nestedRecord(login, "token", "url")?.hook);
  const tokenEndpointHook =
    rawTokenEndpointHook !== undefined &&
    PROVIDER_LOGIN_NATIVE_TOKEN_ENDPOINT_HOOKS.has(rawTokenEndpointHook)
      ? "xai-token-endpoint"
      : undefined;
  const tokenEndpoint = expandRuleEndpoint(
    login,
    ruleString(nestedRecord(login, "token", "url")?.value),
  );
  const scopes = stringList(login.scopes);
  const missing: string[] = [];
  if (clientId === undefined) missing.push("clientId");
  if (tokenEndpoint === undefined && tokenEndpointHook === undefined) missing.push("tokenEndpoint");

  if (kind === "device-code") {
    const deviceAuthorizationEndpoint = expandRuleEndpoint(
      login,
      ruleString(nestedRecord(login, "device", "url")?.value),
    );
    if (deviceAuthorizationEndpoint === undefined) missing.push("deviceAuthorizationEndpoint");
    if (
      missing.length > 0 ||
      clientId === undefined ||
      deviceAuthorizationEndpoint === undefined ||
      (tokenEndpoint === undefined && tokenEndpointHook === undefined)
    ) {
      return { ok: false, reason: "missing-field", hooks: [], missing: missing.sort() };
    }
    const headerRecord = {
      ...(stringRecord(nestedRecord(login, "device")?.headers) ?? {}),
      ...(stringRecord(nestedRecord(login, "token")?.headers) ?? {}),
    };
    const headers = Object.keys(headerRecord).length === 0 ? undefined : headerRecord;
    const afterExchange = asString(login.afterExchange);
    const nativeAfterExchange =
      afterExchange !== undefined && PROVIDER_LOGIN_NATIVE_AFTER_EXCHANGE_HOOKS.has(afterExchange)
        ? "muse-code-key"
        : undefined;
    return {
      ok: true,
      flow: {
        kind: "device-code",
        providerId: entry.id,
        clientId,
        deviceAuthorizationEndpoint,
        ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
        ...(tokenEndpointHook === undefined ? {} : { tokenEndpointHook }),
        scopes,
        ...(headers === undefined ? {} : { headers }),
        ...(nativeAfterExchange === undefined ? {} : { afterExchange: nativeAfterExchange }),
      },
    };
  }
  if (kind === "oauth-code") {
    const authorizationEndpoint = expandRuleEndpoint(
      login,
      ruleString(nestedRecord(login, "authorizeUrl")?.value),
    );
    if (authorizationEndpoint === undefined) missing.push("authorizationEndpoint");
    // standard=false 的两种形状：JSON {code, code_verifier[, code_challenge_method]} 交换，无 client_id。
    // Devin 响应是 {token}；OpenRouter 响应是 {key}（长期 API key）。
    const tokenRecord = nestedRecord(login, "token");
    const tokenParamsRecord = nestedRecord(tokenRecord, "params");
    const isJsonCodeVerifier =
      tokenRecord !== undefined &&
      tokenRecord["body"] === "json" &&
      tokenRecord["standard"] === false &&
      tokenParamsRecord !== undefined &&
      tokenParamsRecord["code"] === "{code}" &&
      tokenParamsRecord["code_verifier"] === "{code_verifier}";
    const effectiveMissing = isJsonCodeVerifier
      ? missing.filter((field) => field !== "clientId")
      : missing;
    if (
      effectiveMissing.length > 0 ||
      (!isJsonCodeVerifier && clientId === undefined) ||
      tokenEndpoint === undefined ||
      authorizationEndpoint === undefined
    ) {
      return { ok: false, reason: "missing-field", hooks: [], missing: effectiveMissing.sort() };
    }
    // 根因：OpenRouter 的响应是 {key}，此前与 Devin 共用解析器（读 {token}），登录必然失败。
    const isApiKeyExchange =
      isJsonCodeVerifier && nestedRecord(login, "credential", "access")?.["path"] === "key";
    const redirectUri = ruleString(nestedRecord(login, "callback", "redirectUri")?.value);
    const authorizeParams = stringRecord(login.authorizeParams);
    // 根因：OpenRouter 用 callback_url 代替 redirect_uri；规则里的 {redirect_uri}/{code_challenge}
    // 占位由引擎按本次会话生成，不能当静态参数原样发出。
    const callbackUrlStyle = authorizeParams?.["callback_url"] === "{redirect_uri}";
    const extraAuthorizeParams = callbackUrlStyle ? undefined : authorizeParams;
    const callbackPort = nestedRecord(login, "callback")?.["port"];
    const callbackPath = asString(nestedRecord(login, "callback")?.["path"]);
    // 根因：hostname 曾被丢弃，redirect_uri 恒为 127.0.0.1，与 GitLab 注册的 localhost 不一致被拒。
    const hostname = nestedRecord(login, "callback")?.["hostname"];
    const callbackHost =
      hostname === "localhost" || hostname === "127.0.0.1" ? hostname : undefined;
    const fallbackPort = nestedRecord(login, "callback")?.["fallbackPort"];
    const portFallback = nestedRecord(login, "callback")?.["portFallback"] === true;
    const afterExchangeValue = asString(login.afterExchange);
    const nativeAfterExchange =
      afterExchangeValue === "openai-codex-profile" || afterExchangeValue === "devin-identity"
        ? afterExchangeValue
        : undefined;
    return {
      ok: true,
      flow: {
        kind: "oauth-code",
        providerId: entry.id,
        ...(clientId === undefined ? {} : { clientId }),
        authorizationEndpoint,
        tokenEndpoint,
        scopes,
        ...(redirectUri === undefined ? {} : { redirectUri }),
        ...(extraAuthorizeParams === undefined ? {} : { extraAuthorizeParams }),
        ...(redirectUri === undefined && typeof callbackPort === "number" ? { callbackPort } : {}),
        ...(redirectUri === undefined && callbackPath !== undefined ? { callbackPath } : {}),
        ...(redirectUri === undefined && callbackHost !== undefined ? { callbackHost } : {}),
        ...(typeof fallbackPort === "number" ? { fallbackPort } : {}),
        ...(portFallback ? { portFallback } : {}),
        ...(nativeAfterExchange === undefined ? {} : { afterExchange: nativeAfterExchange }),
        ...(callbackUrlStyle ? { authorizationStyle: "callback-url" as const } : {}),
        ...(isJsonCodeVerifier
          ? {
              tokenRequestBody: "json-code-verifier" as const,
              tokenResponse: isApiKeyExchange ? ("api-key" as const) : ("devin-cli-token" as const),
            }
          : {}),
      },
    };
  }
  // classifyProviderLoginRule only reports declarative for device/oauth rules; keep the refusal honest.
  return { ok: false, reason: "missing-field", hooks: [], missing: ["kind"] };
}
