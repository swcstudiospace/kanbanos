// providerLogin 协议端口的实现：生成的登录规则 + @kanbanos/auth 的 ProviderLoginEngine +
// 共享凭据库（凭据只写凭据库，不进结果、日志或错误信息）。
// 规格：specs/provider-onboarding.md。
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createSharedKanbanOSCredentialStore,
  type SharedKanbanOSCredentialStore,
} from "@kanbanos/adapters";
import {
  ProviderLoginEngine,
  SNOWFLAKE_PLACEHOLDER_ORIGIN,
  type OAuthCredential,
  type ProviderCredentialEntryFlow,
  type ProviderLoginFlow,
  type ProviderSnowflakeOAuthFlow,
} from "@kanbanos/auth";
import { KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV } from "@kanbanos/provider-node";
import {
  ApiKeyAccessConfig,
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
 * 供应商侧的拒绝（rejected/network）由各登录流程与后续 validate 探测负责。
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

/** 共享凭据库写入：access/refresh token、过期时间与 scopes 按 provider 命名空间保存。 */
export function createSharedCredentialSink(
  store: Pick<SharedKanbanOSCredentialStore, "updateMany">,
): ProviderLoginCredentialSink {
  return async (providerId, credential) => {
    const prefix = `${CREDENTIAL_KEY_PREFIX}:${providerId}`;
    await store.updateMany({
      [`${prefix}:access_token`]: credential.accessToken.reveal(),
      [`${prefix}:refresh_token`]: credential.refreshToken?.reveal() ?? null,
      [`${prefix}:expires_at`]: String(credential.expiresAt),
      [`${prefix}:token_type`]: credential.tokenType,
      [`${prefix}:scopes`]: credential.scopes.join(" "),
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
 * 登录完成后用 Built-in 模板创建 Personal Provider（access.apiKey = 登录得到的 token），
 * 让 runtime 能直接使用该供应商；模板不存在时返回 undefined（例如尚无模板的 login-required 供应商）。
 */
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

export async function materializeLoginProvider(
  configService: Pick<ProviderConfigService, "read" | "createPersonalProvider">,
  input: {
    readonly providerId: string;
    readonly providerName: string;
    readonly accessToken: string;
    /** 登录规则里的 Built-in 模板 id 列表（例如 muse-code -> omp-meta）。 */
    readonly templateIds?: readonly string[];
    /** 登录凭据的端点元数据（例如 Snowflake 账号 URL）；模板 baseUrl 以占位主机开头时替换为它。 */
    readonly endpoint?: string;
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
  const createdProviderIds: string[] = [];
  for (const templateId of templateIds) {
    const template = templates.get(templateId);
    // 修复：ProviderTemplate 的 api 挂在 template.config 下；读 template.api 恒为 undefined，
    // 导致端点占位（Snowflake/region/Azure tenant）从不替换。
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
    const created = await configService.createPersonalProvider({
      templateId,
      providerName: input.providerName,
      initialConfig: new ProviderConfig({
        access: new ApiKeyAccessConfig({ apiKey: input.accessToken }),
        ...(apiOverride === undefined ? {} : { api: apiOverride }),
      }),
    });
    createdProviderIds.push(created.providerId);
  }
  return createdProviderIds;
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
  readonly fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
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
  const engine = new ProviderLoginEngine({
    fetch: options.fetchFn ?? ((input, init) => fetch(input, init)),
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
            return mapping.ok && entry.templateIds !== undefined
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
                        }
                      : {}),
                }
              : {
                  id: entry.id,
                  name: entry.name,
                  authKind: entry.authKind,
                  supported: false,
                  reason: mapping.ok
                    ? `Provider ${entry.id} has no built-in template; signing in would not add a provider`
                    : unsupportedLoginMessage(entry.id, mapping),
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
        providerByLoginId.delete(params.loginId);
        if (entry !== undefined && result.credential !== undefined) {
          await options.onCredential(entry.id, result.credential);
          // 原生后置步骤(如 muse-code-key)会换取供应商 API key;优先用它物化 Personal Provider。
          const providerApiKey = result.apiKey?.reveal() ?? result.credential.accessToken.reveal();
          await options.materialize?.(entry, providerApiKey, result.credential.endpoint);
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
      providerByLoginId.delete(params.loginId);
      await engine.cancel(params.loginId);
    },

    async validate(
      params: KanbanOSProviderValidateParams,
    ): Promise<KanbanOSProviderValidateResult> {
      return validateProviderFields(params);
    },
  };
}

/** 按 env 组装端口：找不到登录规则时返回 undefined（入口据此不挂载端口）。 */
export async function createProviderLoginPortFromEnv(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly materialize?: ProviderLoginMaterializer;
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
  });
}
