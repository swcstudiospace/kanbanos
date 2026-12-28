import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  KNOWN_AWS_REGIONS,
  classifyProviderLoginRule,
  collectLoginRuleHooks,
  declarativeProviderLoginFlow,
  providerLoginRulesFileSchema,
  type ProviderLoginRuleEntry,
} from "../src/providerLoginRules.js";

const rulesFile = providerLoginRulesFileSchema.parse(
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../../config/provider/omp-provider-login.generated.json", import.meta.url),
      ),
      "utf8",
    ),
  ),
);
const byId = new Map(rulesFile.providers.map((entry) => [entry.id, entry] as const));

describe("provider login rules (generated)", () => {
  it("covers every login-required provider in the coverage ledger exactly once", () => {
    const coverage = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL("../../../config/provider/omp-provider-coverage.generated.json", import.meta.url),
        ),
        "utf8",
      ),
    ) as {
      providers: { id: string; disposition: string; loginKind?: string; reason?: string }[];
    };
    // 规则文件覆盖 login-required、decided-out 的供应商，以及带声明式 loginKind 的供应商。
    const loginRequired = coverage.providers
      .filter(
        (entry) =>
          entry.disposition === "login-required" ||
          entry.loginKind !== undefined ||
          entry.reason === "decided-out",
      )
      .map((entry) => entry.id);
    expect(rulesFile.providers.map((entry) => entry.id)).toEqual([...loginRequired].sort());
    expect(new Set(rulesFile.providers.map((entry) => entry.id)).size).toBe(
      rulesFile.providers.length,
    );
  });

  it("classifies declarative device/oauth rules, hook-dependent flows and keyless providers", () => {
    const classify = (id: string) => {
      const entry = byId.get(id);
      if (entry === undefined) throw new Error(`missing generated login rule for ${id}`);
      return classifyProviderLoginRule(entry);
    };
    expect(classify("gitlab-duo-agent")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("muse-code")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("xai-oauth")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("kilo")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("mistral")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("snowflake")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("google-ai-ultra")).toEqual({
      flow: "hook",
      hooks: ["google-ai-ultra"],
    });
    expect(classify("devin")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("openai-codex")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("github-copilot")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("cursor")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("cloudflare-ai-gateway")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("cloudflare-workers-ai")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("bedrock-mantle")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("gitlab-duo")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("antigravity-cli")).toEqual({ flow: "hook", hooks: ["antigravity-cli"] });
    // amazon-bedrock 移出 hook（aws-bedrock 凭据录入登录原生执行），同 bedrock-mantle 口径。
    expect(classify("amazon-bedrock")).toEqual({ flow: "declarative", hooks: [] });
    // azure 经原生 credential-entry 登录产出 {apiKey, tenantHost} 登录绑定凭据。
    expect(classify("azure")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("kiro")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("web")).toEqual({ flow: "keyless", hooks: [] });
    // bedrock-mantle 移出 keyless（凭据录入登录），见上方 declarative 断言。
  });

  it("KNOWN_AWS_REGIONS contains mx-central-1 but not the non-region mex-central-1", () => {
    expect(KNOWN_AWS_REGIONS.has("mx-central-1")).toBe(true);
    expect(KNOWN_AWS_REGIONS.has("mex-central-1")).toBe(false);
  });

  it("collectLoginRuleHooks ignores empty strings and non-object endpoint blocks", () => {
    expect(collectLoginRuleHooks(null)).toEqual([]);
    expect(collectLoginRuleHooks({ hook: "  ", token: "not-an-object" })).toEqual([]);
    expect(
      collectLoginRuleHooks({
        hook: "custom",
        afterExchange: "after",
        token: { url: { hook: "token-url" } },
        device: { hook: "device" },
      }),
    ).toEqual(["after", "custom", "device", "token-url"]);
  });
});

describe("declarativeProviderLoginFlow", () => {
  const entry = (id: string): ProviderLoginRuleEntry => {
    const found = byId.get(id);
    if (found === undefined) throw new Error(`missing generated login rule for ${id}`);
    return found;
  };

  it("maps the one declarative oauth-code rule to the engine flow config", () => {
    expect(declarativeProviderLoginFlow(entry("gitlab-duo-agent"))).toEqual({
      ok: true,
      flow: {
        kind: "oauth-code",
        providerId: "gitlab-duo-agent",
        clientId: "36f2a70cddeb5a0889d4fd8295c241b7e9848e89cf9e599d0eed2d8e5350fbf5",
        authorizationEndpoint: "https://gitlab.com/oauth/authorize",
        tokenEndpoint: "https://gitlab.com/oauth/token",
        scopes: ["api"],
        redirectUri: "vscode://gitlab.gitlab-workflow/authentication",
        // 规则原样透传；非回环 redirectUri 时引擎不建监听，端口回退不生效。
        portFallback: true,
      },
    });
  });

  it("maps the muse-code device rule with its headers and native after-exchange step", () => {
    expect(declarativeProviderLoginFlow(entry("muse-code"))).toEqual({
      ok: true,
      flow: {
        kind: "device-code",
        providerId: "muse-code",
        clientId: "1031625952748946",
        deviceAuthorizationEndpoint: "https://auth.meta.com/oidc/device/authorization/",
        tokenEndpoint: "https://auth.meta.com/oidc/device/token/",
        scopes: [],
        headers: { Accept: "application/json", "x-api-version": "1.0.0" },
        afterExchange: "muse-code-key",
      },
    });
  });

  it("maps the xai-oauth device rule with the native token-endpoint hook", () => {
    expect(declarativeProviderLoginFlow(entry("xai-oauth"))).toEqual({
      ok: true,
      flow: {
        kind: "device-code",
        providerId: "xai-oauth",
        clientId: "b1a00492-073a-47ea-816f-4c329264a828",
        deviceAuthorizationEndpoint: "https://auth.x.ai/oauth2/device/code",
        tokenEndpointHook: "xai-token-endpoint",
        scopes: ["openid", "profile", "email", "offline_access", "grok-cli:access", "api:access"],
        headers: { Accept: "application/json" },
      },
    });
  });

  it("maps the snowflake native custom oauth rule", () => {
    expect(declarativeProviderLoginFlow(entry("snowflake"))).toEqual({
      ok: true,
      flow: { kind: "snowflake-oauth", providerId: "snowflake" },
    });
  });

  it("maps the mistral native custom sign-in rule", () => {
    expect(declarativeProviderLoginFlow(entry("mistral"))).toEqual({
      ok: true,
      flow: { kind: "mistral-sign-in", providerId: "mistral" },
    });
  });

  it("maps the kilo native custom device-auth rule", () => {
    expect(declarativeProviderLoginFlow(entry("kilo"))).toEqual({
      ok: true,
      flow: { kind: "kilo-device-auth", providerId: "kilo" },
    });
  });

  it("maps the openai-codex oauth rule with the native profile after-exchange", () => {
    expect(declarativeProviderLoginFlow(entry("openai-codex"))).toEqual({
      ok: true,
      flow: {
        kind: "oauth-code",
        providerId: "openai-codex",
        clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
        authorizationEndpoint: "https://auth.openai.com/oauth/authorize",
        tokenEndpoint: "https://auth.openai.com/oauth/token",
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "api.connectors.read",
          "api.connectors.invoke",
        ],
        redirectUri: "http://localhost:1455/auth/callback",
        fallbackPort: 1457,
        extraAuthorizeParams: {
          id_token_add_organizations: "true",
          codex_cli_simplified_flow: "true",
          originator: "omp",
        },
        afterExchange: "openai-codex-profile",
      },
    });
  });

  it("maps the bedrock-mantle env-hook rule to the credential-entry flow", () => {
    expect(declarativeProviderLoginFlow(entry("bedrock-mantle"))).toEqual({
      ok: true,
      flow: { kind: "credential-entry", providerId: "bedrock-mantle" },
    });
  });

  it("maps the amazon-bedrock env-hook rule to the credential-entry flow", () => {
    expect(declarativeProviderLoginFlow(entry("amazon-bedrock"))).toEqual({
      ok: true,
      flow: { kind: "credential-entry", providerId: "amazon-bedrock" },
    });
  });

  it("maps the azure rule to the credential-entry flow", () => {
    expect(declarativeProviderLoginFlow(entry("azure"))).toEqual({
      ok: true,
      flow: { kind: "credential-entry", providerId: "azure" },
    });
  });

  it("maps the cloudflare-workers-ai native custom rule to the credential-entry flow", () => {
    expect(declarativeProviderLoginFlow(entry("cloudflare-workers-ai"))).toEqual({
      ok: true,
      flow: { kind: "credential-entry", providerId: "cloudflare-workers-ai" },
    });
  });

  it("maps the cloudflare-ai-gateway native custom rule to the credential-entry flow", () => {
    expect(declarativeProviderLoginFlow(entry("cloudflare-ai-gateway"))).toEqual({
      ok: true,
      flow: { kind: "credential-entry", providerId: "cloudflare-ai-gateway" },
    });
  });

  it("maps the devin oauth rule to the JSON code-verifier exchange without client_id", () => {
    expect(declarativeProviderLoginFlow(entry("devin"))).toEqual({
      ok: true,
      flow: {
        kind: "oauth-code",
        providerId: "devin",
        authorizationEndpoint: "https://app.devin.ai/auth/cli/continue",
        tokenEndpoint: "https://api.devin.ai/auth/cli/token",
        scopes: [],
        extraAuthorizeParams: { prompt: "select_account" },
        callbackPort: 59653,
        callbackHost: "127.0.0.1",
        portFallback: true,
        callbackPath: "/callback",
        afterExchange: "devin-identity",
        tokenRequestBody: "json-code-verifier",
        tokenResponse: "devin-cli-token",
      },
    });
  });

  it("maps the cursor native custom rule to the cursor-login flow", () => {
    expect(declarativeProviderLoginFlow(entry("cursor"))).toEqual({
      ok: true,
      flow: { kind: "cursor-login", providerId: "cursor" },
    });
  });

  it("maps the github-copilot native custom rule to the standard GitHub device flow", () => {
    expect(declarativeProviderLoginFlow(entry("github-copilot"))).toEqual({
      ok: true,
      flow: {
        kind: "device-code",
        providerId: "github-copilot",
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
    });
  });

  it("refuses hook-dependent and keyless rules with their classification", () => {
    expect(declarativeProviderLoginFlow(entry("antigravity-cli"))).toEqual({
      ok: false,
      reason: "hook",
      hooks: ["antigravity-cli"],
      missing: [],
    });
    expect(declarativeProviderLoginFlow(entry("web"))).toEqual({
      ok: false,
      reason: "keyless",
      hooks: [],
      missing: [],
    });
  });

  it("reports missing declarative fields and maps a complete device-code rule", () => {
    const partial: ProviderLoginRuleEntry = {
      id: "partial-oauth",
      name: "Partial OAuth",
      authKind: "oauth-code",
      login: {
        kind: "oauth-code",
        clientId: { value: "cid" },
        authorizeUrl: { value: "https://idp.test/authorize" },
      },
    };
    expect(declarativeProviderLoginFlow(partial)).toEqual({
      ok: false,
      reason: "missing-field",
      hooks: [],
      missing: ["tokenEndpoint"],
    });
    const device: ProviderLoginRuleEntry = {
      id: "device-ok",
      name: "Device OK",
      authKind: "device-code",
      login: {
        kind: "device-code",
        clientId: { value: "cid" },
        device: { url: { value: "https://idp.test/device" } },
        token: { url: { value: "https://idp.test/token" } },
        scopes: ["read", "write"],
      },
    };
    expect(declarativeProviderLoginFlow(device)).toEqual({
      ok: true,
      flow: {
        kind: "device-code",
        providerId: "device-ok",
        clientId: "cid",
        deviceAuthorizationEndpoint: "https://idp.test/device",
        tokenEndpoint: "https://idp.test/token",
        scopes: ["read", "write"],
      },
    });
  });

  it("treats an env-only clientId as a missing field", () => {
    const envOnly: ProviderLoginRuleEntry = {
      id: "env-client",
      name: "Env Client",
      authKind: "oauth-code",
      login: {
        kind: "oauth-code",
        clientId: { env: ["IDP_CLIENT_ID"] },
        authorizeUrl: { value: "https://idp.test/authorize" },
        token: { url: { value: "https://idp.test/token" } },
        authorizeParams: { prompt: "select_account" },
      },
    };
    expect(declarativeProviderLoginFlow(envOnly)).toEqual({
      ok: false,
      reason: "missing-field",
      hooks: [],
      missing: ["clientId"],
    });
  });

  // 修复依据：kimi-code 的 device/token 端点含 `{base}` 占位，且规则带 `headersHook: kimi-fingerprint`。
  // 旧分类漏掉 headersHook，把它当作声明式流程，端点还留着字面 `{base}`，登录会请求无效 URL。
  // 现在 headersHook 归为 hook 依赖，流程明确拒绝；占位在可解析时展开，不可解析时视为缺字段。
  it("refuses kimi-code as hook-dependent through its headersHook", () => {
    for (const id of ["kimi-code", "kimi-code-global"]) {
      expect(classifyProviderLoginRule(entry(id))).toEqual({
        flow: "hook",
        hooks: ["kimi-fingerprint"],
      });
      expect(declarativeProviderLoginFlow(entry(id))).toEqual({
        ok: false,
        reason: "hook",
        hooks: ["kimi-fingerprint"],
        missing: [],
      });
    }
  });

  it("expands the {auth} placeholder of the stencil oauth rule from authUrl", () => {
    expect(declarativeProviderLoginFlow(entry("stencil"))).toEqual({
      ok: true,
      flow: {
        kind: "oauth-code",
        providerId: "stencil",
        clientId: "omp",
        authorizationEndpoint: "https://auth.stencil.so/oauth/authorize",
        tokenEndpoint: "https://auth.stencil.so/oauth/token",
        callbackPort: 54547,
        callbackHost: "127.0.0.1",
        portFallback: true,
        callbackPath: "/callback",
        scopes: ["openid", "profile", "email", "offline_access"],
      },
    });
  });

  it("refuses a rule whose placeholder cannot be expanded instead of posting to it", () => {
    const unresolved: ProviderLoginRuleEntry = {
      id: "placeholder-device",
      name: "Placeholder Device",
      authKind: "device-code",
      login: {
        kind: "device-code",
        clientId: { value: "cid" },
        device: { url: { value: "{base}/api/device" } },
        token: { url: { value: "https://idp.test/token" } },
        scopes: [],
      },
    };
    expect(declarativeProviderLoginFlow(unresolved)).toEqual({
      ok: false,
      reason: "missing-field",
      hooks: [],
      missing: ["deviceAuthorizationEndpoint"],
    });
  });
});
