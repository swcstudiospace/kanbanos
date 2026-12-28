export interface ProviderEnvPin {
  readonly name: string;
  /** 取值说明的文案 id。 */
  readonly hintId: string;
}

const pin = (name: string, hint: string): ProviderEnvPin => ({
  name,
  hintId: `login.envPins.hint.${hint}`,
});

const BEDROCK = [
  pin("KANBANOS_BEDROCK_REGION", "bedrockRegion"),
  pin("KANBANOS_BEDROCK_ACCOUNT_ID", "bedrockAccountId"),
];
const VERTEX = [
  pin("KANBANOS_VERTEX_PROJECT", "vertexProject"),
  pin("KANBANOS_VERTEX_LOCATION", "vertexLocation"),
];
const AZURE = [pin("KANBANOS_AZURE_TENANT_HOST", "azureTenantHost")];
const KIRO = [pin("KANBANOS_KIRO_REGION", "kiroRegion")];
const CLOUDFLARE_CHAT = pin("KANBANOS_OPENAI_COMPATIBLE_BASE_URL", "cloudflareChat");
const CLOUDFLARE_MESSAGES = pin("KANBANOS_ANTHROPIC_BASE_URL", "cloudflareMessages");

/**
 * 键是登录供应商 id 或 Built-in 模板 id。值必须与 adapters 读取的环境变量一致
 * （见 specs/provider-onboarding.md "Environment pins notice"）：这些 pin 缺失时请求一律失败关闭。
 */
const PROVIDER_ENV_PINS: ReadonlyMap<string, readonly ProviderEnvPin[]> = new Map([
  ["amazon-bedrock", BEDROCK],
  ["omp-amazon-bedrock", BEDROCK],
  ["google-vertex", VERTEX],
  ["omp-google-vertex", VERTEX],
  ["azure", AZURE],
  ["omp-azure", AZURE],
  ["kiro", KIRO],
  ["omp-kiro", KIRO],
  ["cloudflare-ai-gateway", [CLOUDFLARE_CHAT, CLOUDFLARE_MESSAGES]],
  ["omp-cloudflare-ai-gateway-chat", [CLOUDFLARE_CHAT]],
  ["omp-cloudflare-ai-gateway-messages", [CLOUDFLARE_MESSAGES]],
  ["omp-vercel-ai-gateway", [pin("KANBANOS_ANTHROPIC_BASE_URL", "vercel")]],
]);

export function providerEnvPins(
  providerId: string | null | undefined,
): readonly ProviderEnvPin[] | undefined {
  return providerId ? PROVIDER_ENV_PINS.get(providerId) : undefined;
}
