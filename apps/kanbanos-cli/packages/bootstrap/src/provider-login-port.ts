// providerLogin 协议端口的实现：生成的登录规则 + @kanbanos/auth 的 ProviderLoginEngine +
// 共享凭据库（凭据只写凭据库，不进结果、日志或错误信息）。
// 规格：specs/provider-onboarding.md。
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  type ProviderRefreshClient,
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
  refreshClient?: ProviderRefreshClient,
  /** Materialized provider key when a post-exchange step minted one (differs from the OAuth token). */
  providerApiKey?: string,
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
  return async (providerId, credential, refreshClient, providerApiKey) => {
    const prefix = `${CREDENTIAL_KEY_PREFIX}:${providerId}`;
    await store.updateMany({
      [`${prefix}:access_token`]: credential.accessToken.reveal(),
      // 登录签发的原始 token（刷新不改写）：runtime 用它区分登录建的 provider 与用户手填的 key。
      // 标记的是物化到 Personal Provider 的 key：后置步骤换发 key 时它与 OAuth token 不同，
      // runtime 拿配置静态 key 与此标记比对，标记写 OAuth token 则永不匹配、刷新永不接管。
      [`${prefix}:login_access_token`]: providerApiKey ?? credential.accessToken.reveal(),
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

/** 记录某个登录供应商建过哪些 Personal Provider（templateId -> providerId）。 */
export interface LoginProviderOrigins {
  load(loginProviderId: string): Promise<Readonly<Record<string, string>>>;
  save(loginProviderId: string, origins: Readonly<Record<string, string>>): Promise<void>;
}

/** save 失败时未落盘的 origins 按 origins 对象暂存：下一 poll 重试先合并它，避免重复建 provider。 */
const pendingLoginProviderOrigins = new WeakMap<
  LoginProviderOrigins,
  Map<string, Record<string, string>>
>();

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
      if (!raw) return {};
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
    return undefined;
  }
  if (templateBaseUrl.startsWith(SNOWFLAKE_PLACEHOLDER_ORIGIN)) {
    return endpoint + templateBaseUrl.slice(SNOWFLAKE_PLACEHOLDER_ORIGIN.length);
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

/**
 * 登录完成后用 Built-in 模板物化 Personal Provider（access.apiKey = 登录得到的 token），让 runtime
 * 能直接使用该供应商。同一登录建过且仍在的 Personal Provider 原地更新；用户自建的不动。
 * 返回写入的 providerId 列表；没有匹配模板时为空。
 */
/** In-process queue per login provider: concurrent materializations must not both create. */
const materializeChains = new Map<string, Promise<void>>();

export async function materializeLoginProvider(
  configService: Pick<
    ProviderConfigService,
    "read" | "createPersonalProvider" | "savePersonalProviderOverlay"
  >,
  input: Parameters<typeof materializeLoginProviderLocked>[1],
): Promise<readonly string[]> {
  const key = input.providerId;
  const previous = materializeChains.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  materializeChains.set(key, tail);
  await previous;
  try {
    return await materializeLoginProviderLocked(configService, input);
  } finally {
    release();
    if (materializeChains.get(key) === tail) materializeChains.delete(key);
  }
}

async function materializeLoginProviderLocked(
  configService: Pick<
    ProviderConfigService,
    "read" | "createPersonalProvider" | "savePersonalProviderOverlay"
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
  let origins = { ...((await input.origins?.load(input.providerId)) ?? {}) };
  const pendingForProvider = input.origins
    ? pendingLoginProviderOrigins.get(input.origins)?.get(input.providerId)
    : undefined;
  if (pendingForProvider !== undefined) origins = { ...origins, ...pendingForProvider };
  const saveOrigins = async (next: Readonly<Record<string, string>>): Promise<void> => {
    if (input.origins === undefined) return;
    try {
      // Reload and merge so a snapshot taken at start cannot clobber origins another
      // process recorded for other templates in the meantime.
      const latest = await input.origins.load(input.providerId).catch(() => ({}));
      await input.origins.save(input.providerId, { ...latest, ...next });
    } catch (error) {
      let byProvider = pendingLoginProviderOrigins.get(input.origins);
      if (byProvider === undefined) {
        byProvider = new Map();
        pendingLoginProviderOrigins.set(input.origins, byProvider);
      }
      byProvider.set(input.providerId, { ...next });
      throw error;
    }
    pendingLoginProviderOrigins.get(input.origins)?.delete(input.providerId);
  };
  const providerIds: string[] = [];
  for (const templateId of templateIds) {
    const template = templates.get(templateId);
    const templateBaseUrl = template?.api?.baseUrl;
    const substitutedBaseUrl =
      templateBaseUrl === undefined
        ? undefined
        : substituteEndpointTokens(templateBaseUrl, input.endpoint);
    const apiOverride =
      substitutedBaseUrl === undefined
        ? undefined
        : new ProviderApiConfig({ type: template!.api!.type, baseUrl: substitutedBaseUrl });
    const loginConfig = new ProviderConfig({
      access: new ApiKeyAccessConfig({ apiKey: input.accessToken }),
      ...(apiOverride === undefined ? {} : { api: apiOverride }),
    });
    // 重新登录曾每次新建 provider，旧的（仍被会话选中）继续持有过期 key。
    const recorded = origins[templateId];
    const existing =
      recorded === undefined ? undefined : snapshot.personalProviders.get(recorded);
    if (
      recorded !== undefined &&
      existing !== undefined &&
      snapshot.personalProviders.getRule(recorded)?.templateId === templateId
    ) {
      await configService.savePersonalProviderOverlay(recorded, existing.overlay(loginConfig));
      if (pendingForProvider !== undefined) await saveOrigins(origins);
      providerIds.push(recorded);
      continue;
    }
    // 记录的来源 provider 已被用户删除：丢弃过期来源行，随后新建并写回新来源。
    if (recorded !== undefined && existing === undefined) {
      origins = Object.fromEntries(
        Object.entries(origins).filter(([id]) => id !== templateId),
      );
    }
    // origins.save 曾失败时上一轮已建的 provider 无来源记录：按模板 + 登录 token 找回它原地更新，
    // 不再新建一个并把旧的孤儿留在过期 key 上。仅当本进程有 pending 记忆时才认领，
    // 免得把用户手建、key 恰为同一 token 的 provider 误判为登录所建。
    const personalProviders = snapshot.personalProviders;
    const candidateIds: readonly string[] =
      typeof personalProviders.keys === "function"
        ? personalProviders.keys()
        : typeof personalProviders.entries === "function"
          ? personalProviders.entries().map(([id]) => id)
          : [];
    const orphanId = candidateIds.find(
      (id) =>
        snapshot.personalProviders.getRule(id)?.templateId === templateId &&
        (snapshot.personalProviders.get(id)?.access as { apiKey?: string } | undefined)
          ?.apiKey === input.accessToken,
    );
    const orphan = orphanId === undefined ? undefined : snapshot.personalProviders.get(orphanId);
    if (pendingForProvider !== undefined && orphanId !== undefined && orphan !== undefined) {
      await configService.savePersonalProviderOverlay(orphanId, orphan.overlay(loginConfig));
      origins = { ...origins, [templateId]: orphanId };
      await saveOrigins(origins);
      providerIds.push(orphanId);
      continue;
    }
    const created = await configService.createPersonalProvider({
      templateId,
      providerName: input.providerName,
      initialConfig: loginConfig,
    });
    providerIds.push(created.providerId);
    origins = { ...origins, [templateId]: created.providerId };
    await saveOrigins(origins);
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
};

function credentialEntryFlow(
  providerId: string,
  fields: Readonly<Record<string, string>> | undefined,
): ProviderCredentialEntryFlow {
  const required = CREDENTIAL_ENTRY_FIELDS[providerId] ?? ["token", "accountId", "gatewayId"];
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of required) {
    const value = fields?.[name]?.trim() ?? "";
    if (value === "") missing.push(name);
    else values[name] = value;
  }
  if (missing.length > 0) {
    throw new ProtocolRequestError(-32602, `${providerId} requires fields: ${missing.join(", ")}`);
  }
  const idPattern = /^[A-Za-z0-9_-]+$/;
  for (const name of ["accountId", "gatewayId", "region"]) {
    if (values[name] !== undefined && !idPattern.test(values[name])) {
      throw new ProtocolRequestError(
        -32602,
        "Cloudflare account id and gateway id may only contain letters, digits, '-' and '_'",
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
            return mapping.ok
              ? {
                  id: entry.id,
                  name: entry.name,
                  authKind: entry.authKind,
                  supported: true,
                  ...(mapping.flow.kind === "snowflake-oauth"
                    ? { requiredFields: ["account"] }
                    : mapping.flow.kind === "credential-entry"
                      ? {
                          requiredFields: CREDENTIAL_ENTRY_FIELDS[entry.id] ?? [
                            "token",
                            "accountId",
                            "gatewayId",
                          ],
                        }
                      : {}),
                }
              : {
                  id: entry.id,
                  name: entry.name,
                  authKind: entry.authKind,
                  supported: false,
                  reason: unsupportedLoginMessage(entry.id, mapping),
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
            ? credentialEntryFlow(mapping.flow.providerId, params.fields)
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
            await options.onCredential(
              entry.id,
              result.credential,
              result.refreshClient,
              result.apiKey?.reveal(),
            );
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

const loginProviderOriginsByEnv = new Map<string, LoginProviderOrigins>();

/**
 * 按 env 组装 Personal Provider 来源记录（共享凭据库）。同一 env 返回同一实例：
 * pending 重试记忆按 origins 对象 WeakMap 暂存，若每次 run 都新建对象，跨请求重试即失效。
 */
export function createLoginProviderOriginsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): LoginProviderOrigins {
  const cacheKey = JSON.stringify(Object.keys(env).sort().map((key) => [key, env[key] ?? ""]));
  let origins = loginProviderOriginsByEnv.get(cacheKey);
  if (origins === undefined) {
    origins = createSharedLoginProviderOrigins(
      createSharedKanbanOSCredentialStore({ env: { ...env } }),
    );
    loginProviderOriginsByEnv.set(cacheKey, origins);
  }
  return origins;
}
