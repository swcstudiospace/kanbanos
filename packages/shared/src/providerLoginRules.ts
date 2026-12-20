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

/** 从一条 auth.login 规则里收集它引用的所有 hook 名（custom login、afterExchange、端点 url hook、authorizeUrl hook）。 */
export function collectLoginRuleHooks(login: Readonly<Record<string, unknown>> | null): string[] {
  if (login === null) return [];
  const hooks = new Set<string>();
  const add = (value: unknown) => {
    const hook = asString(value);
    if (hook !== undefined) hooks.add(hook);
  };
  add(login.hook);
  add(login.afterExchange);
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

/**
 * 把一个 login-required provider 的规则分成三类：
 * - `declarative`：device-code / oauth-code，且规则里没有任何 hook 引用，可直接由登录引擎声明式执行；
 * - `keyless`：login.kind === "none" 或 allowsMissingApiKey，不需要任何凭据；
 * - `hook`：其余情况（custom login、afterExchange/url hook、云凭据 env hook）。`hooks` 列出需要移植的 hook 名。
 */
export function classifyProviderLoginRule(
  entry: Pick<ProviderLoginRuleEntry, "login" | "envHook" | "allowsMissingApiKey">,
): ProviderLoginRuleClassification {
  const login = entry.login ?? {};
  const kind = asString(login.kind);
  if (kind === "none" || entry.allowsMissingApiKey === true) {
    return { flow: "keyless", hooks: [] };
  }
  if (kind === "device-code" || kind === "oauth-code") {
    const hooks = collectLoginRuleHooks(login);
    return hooks.length === 0 ? { flow: "declarative", hooks: [] } : { flow: "hook", hooks };
  }
  const hooks = new Set(collectLoginRuleHooks(entry.login));
  const envHook = asString(entry.envHook);
  if (envHook !== undefined) hooks.add(envHook);
  return { flow: "hook", hooks: [...hooks].sort() };
}
