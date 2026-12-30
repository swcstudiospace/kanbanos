import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  declarativeProviderLoginFlow,
  providerLoginRulesFileSchema,
  type ProviderLoginRuleEntry,
} from "@kanbanos/shared";
import type { OAuthCredential } from "@kanbanos/auth";
import { ApiKeyAccessConfig, ProviderConfig } from "@kanbanos/provider";
import {
  createProviderLoginPort,
  createSharedCredentialSink,
  createSharedLoginProviderOrigins,
  materializeLoginProvider,
  resolveProviderLoginRulesPath,
  validateGoogleVertexCredentialEntry,
  validateProviderFields,
} from "../src/provider-login-port.js";
import {
  beginProviderLogin,
  cancelProviderLogin,
  pollProviderLogin,
  validateProviderCredentials,
} from "../src/kanbanos-protocol/provider-login.js";
import type { KanbanOSProtocolAgentServerContext } from "../src/kanbanos-protocol/server-types.js";

const rules = providerLoginRulesFileSchema.parse({
  $comment: "test fixtures",
  source: { name: "oh-my-pi", commit: "test", catalogVersion: "0.0.0", rulesJsonSha256: "0" },
  providers: [
    {
      id: "demo-oauth",
      name: "Demo OAuth",
      authKind: "oauth-code",
      login: {
        kind: "oauth-code",
        clientId: { value: "cid" },
        authorizeUrl: { value: "https://idp.test/authorize" },
        token: { url: { value: "https://idp.test/token" } },
        scopes: ["api"],
        authorizeParams: { prompt: "select_account" },
        callback: { redirectUri: { value: "vscode://demo/cb" } },
      },
      templateIds: ["omp-demo-oauth"],
    },
    {
      id: "demo-hook",
      name: "Demo Hook",
      authKind: "custom",
      login: { kind: "custom", hook: "demo-hook" },
    },
  ],
});

const snowflakeRules = providerLoginRulesFileSchema.parse({
  $comment: "test fixtures",
  source: { name: "oh-my-pi", commit: "test", catalogVersion: "0.0.0", rulesJsonSha256: "0" },
  providers: [
    {
      id: "snowflake",
      name: "Snowflake Cortex",
      authKind: "custom",
      login: { kind: "custom", hook: "snowflake" },
      templateIds: ["omp-snowflake-messages"],
    },
    {
      id: "local",
      name: "Local models",
      authKind: "local",
      login: { kind: "none" },
    },
  ],
});

const tokenReply = {
  access_token: "at-1",
  refresh_token: "rt-1",
  token_type: "Bearer",
  expires_in: 3600,
  scope: "api",
};

function tokenFetch(): (input: string, init?: RequestInit) => Promise<Response> {
  return async (input) => {
    if (input !== "https://idp.test/token") throw new Error(`unexpected url ${input}`);
    return new Response(JSON.stringify(tokenReply), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("provider login port", () => {
  it("resolves the rules file from the env var or the builtin config sibling", () => {
    expect(
      resolveProviderLoginRulesPath({ KANBANOS_PROVIDER_LOGIN_RULES_FILE: "/x/rules.json" }),
    ).toBe("/x/rules.json");
    expect(
      resolveProviderLoginRulesPath({
        KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE: "/cfg/provider/kanbanos-builtin.json",
      }),
    ).toBe("/cfg/provider/omp-provider-login.generated.json");
    expect(resolveProviderLoginRulesPath({})).toBeUndefined();
  });

  it("F-33: validates google-vertex adcPath/project/location at the bootstrap boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-bootstrap-adc-"));
    const adcPath = join(dir, "adc.json");
    writeFileSync(adcPath, "{}", "utf8");
    await expect(validateGoogleVertexCredentialEntry({ adcPath, project: "my-project", location: "us-central1" })).resolves.toBeUndefined();
    for (const bad of ["adc.json", "./adc.json", "../adc.json", "sub/adc.json"]) {
      await expect(validateGoogleVertexCredentialEntry({ adcPath: bad })).rejects.toMatchObject({ code: -32602 });
    }
    await expect(validateGoogleVertexCredentialEntry({ adcPath, project: "bad_project" })).rejects.toMatchObject({ code: -32602 });
    for (const project of ["proj.", "proj-", "proj.:x", "proj:x-", "proj..x"]) {
      await expect(validateGoogleVertexCredentialEntry({ adcPath, project })).rejects.toMatchObject({ code: -32602 });
    }
    await expect(validateGoogleVertexCredentialEntry({ adcPath, location: "bad/location" })).rejects.toMatchObject({ code: -32602 });
    await expect(validateGoogleVertexCredentialEntry({ adcPath: "/nonexistent-outside/adc.json" })).rejects.toMatchObject({ code: -32602 });
  });

  it("validates fields locally as complete, partial or empty", () => {
    expect(validateProviderFields({ providerId: "p", fields: {} })).toEqual({
      status: "partial",
      missingFields: ["apiKey"],
    });
    expect(
      validateProviderFields({ providerId: "p", fields: { apiKey: " ", baseUrl: "x" } }),
    ).toEqual({
      status: "partial",
      missingFields: ["apiKey"],
    });
    expect(validateProviderFields({ providerId: "p", fields: { apiKey: "sk-1" } })).toEqual({
      status: "configured",
    });
  });

  it("lists every login-required provider with its auth kind and support status", async () => {
    const port = createProviderLoginPort({ rules, onCredential: async () => undefined });
    await expect(port.catalog()).resolves.toEqual({
      providers: [
        { id: "demo-oauth", name: "Demo OAuth", authKind: "oauth-code", supported: true },
        {
          id: "demo-hook",
          name: "Demo Hook",
          authKind: "custom",
          supported: false,
          reason: "Provider demo-hook login needs hooks: demo-hook",
        },
      ],
    });
  });

  it("does not offer a sign-in that would add no provider", async () => {
    const port = createProviderLoginPort({
      rules: {
        ...rules,
        providers: rules.providers.map(({ templateIds: _templateIds, ...entry }) => entry),
      },
      onCredential: async () => undefined,
    });
    const { providers } = await port.catalog();
    expect(providers.find((entry) => entry.id === "demo-oauth")).toMatchObject({
      supported: false,
      reason: expect.stringContaining("no built-in template"),
    });
  });

  it("signs in to kiro with a ksk_ key or a token plus profileArn", async () => {
    const materialized: string[] = [];
    const port = createProviderLoginPort({
      rules: {
        ...rules,
        providers: [
          {
            id: "kiro",
            name: "Kiro",
            authKind: "custom",
            login: { kind: "custom", hook: "kiro-login" },
            templateIds: ["omp-kiro"],
          },
        ],
      },
      onCredential: async () => undefined,
      materialize: async (_entry, apiKey) => {
        materialized.push(apiKey);
      },
    });
    await expect(port.catalog()).resolves.toMatchObject({
      providers: [{ id: "kiro", supported: true, requiredFields: ["token"] }],
    });
    const profileArn = "arn:aws:codewhisperer:us-east-1:123456789012:profile/p";
    for (const fields of [{ token: "ksk_abc" }, { token: "sso-tok", profileArn }]) {
      const begin = await port.begin({ providerId: "kiro", authKind: "custom", fields });
      await expect(port.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "complete" });
    }
    expect(materialized[0]).toBe("ksk_abc");
    expect(JSON.parse(materialized[1] ?? "")).toEqual({ token: "sso-tok", profileArn });
  });

  it("rejects unknown providers, auth-kind mismatches and hook-dependent providers", async () => {
    const port = createProviderLoginPort({ rules, onCredential: async () => undefined });
    await expect(port.begin({ providerId: "nope", authKind: "api-key" })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      port.begin({ providerId: "demo-oauth", authKind: "device-code" }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(port.begin({ providerId: "demo-hook", authKind: "custom" })).rejects.toMatchObject(
      {
        code: -32023,
        message: expect.stringContaining("demo-hook"),
      },
    );
  });

  it("runs a manual-paste oauth-code login and hands the credential to the sink only", async () => {
    const saved: { providerId: string; credential: OAuthCredential }[] = [];
    const port = createProviderLoginPort({
      rules,
      fetchFn: tokenFetch(),
      onCredential: async (providerId, credential) => {
        saved.push({ providerId, credential });
      },
    });
    const begin = await port.begin({ providerId: "demo-oauth", authKind: "oauth-code" });
    const state = new URL(begin.verificationUri).searchParams.get("state");
    expect(state).not.toBeNull();
    const done = await port.poll({
      loginId: begin.loginId,
      callbackUrl: `vscode://demo/cb?code=code-1&state=${state}`,
    });
    expect(done).toEqual({ status: "complete" });
    expect("credential" in done).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.providerId).toBe("demo-oauth");
    expect(saved[0]?.credential.accessToken.reveal()).toBe("at-1");
    // Repeated poll stays idempotent and does not deliver the credential twice.
    await expect(port.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "complete" });
    expect(saved).toHaveLength(1);
    await port.cancel({ loginId: begin.loginId });
    await expect(port.poll({ loginId: begin.loginId })).resolves.toEqual({ status: "complete" });
  });

  it("materializes a personal provider from the built-in template with the login token", async () => {
    const created: { templateId?: string }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          ["openrouter", { templateId: "openrouter", config: {} }],
          ["omp-gitlab-duo-messages", { templateId: "omp-gitlab-duo-messages", config: {} }],
          ["omp-gitlab-duo-chat", { templateId: "omp-gitlab-duo-chat", config: {} }],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => {
        created.push(input);
        return { providerId: `${input.templateId ?? "p"}-personal` };
      },
    };
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "openrouter",
        providerName: "OpenRouter",
        accessToken: "or-token",
      }),
    ).resolves.toEqual(["openrouter-personal"]);
    expect(created).toHaveLength(1);
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "gitlab-duo",
        providerName: "GitLab Duo Non-Agentic",
        accessToken: "gl-token",
      }),
    ).resolves.toEqual(["omp-gitlab-duo-chat-personal", "omp-gitlab-duo-messages-personal"]);
    expect(created).toHaveLength(3);
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "gitlab-duo-agent",
        providerName: "GitLab Duo Agent",
        accessToken: "gl-token",
      }),
    ).resolves.toEqual([]);
    expect(created).toHaveLength(3);
  });

  it("rewrites the placeholder baseUrl from the credential endpoint when materializing (snowflake)", async () => {
    const created: { templateId?: string; initialConfig?: { api?: { baseUrl?: string } } }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          [
            "omp-snowflake-messages",
            {
              templateId: "omp-snowflake-messages",
              config: {
                api: {
                  type: "anthropic-messages",
                  baseUrl: "https://snowflake-account.invalid/api/v2/cortex",
                },
              },
            },
          ],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => {
        created.push(input);
        return { providerId: "omp-snowflake-messages-personal" };
      },
    };
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "snowflake",
        providerName: "Snowflake Cortex",
        accessToken: "sf-tok",
        templateIds: ["omp-snowflake-messages"],
        endpoint: "https://myorg-myaccount.snowflakecomputing.com",
      }),
    ).resolves.toEqual(["omp-snowflake-messages-personal"]);
    expect(created).toHaveLength(1);
    expect(created[0]?.initialConfig?.api?.baseUrl).toBe(
      "https://myorg-myaccount.snowflakecomputing.com/api/v2/cortex",
    );
  });

  it("requires the snowflake account field at begin and marks it in the catalog", async () => {
    const port = createProviderLoginPort({
      rules: snowflakeRules,
      fetchFn: tokenFetch(),
      onCredential: async () => undefined,
    });
    await expect(port.catalog()).resolves.toEqual({
      providers: [
        {
          id: "snowflake",
          name: "Snowflake Cortex",
          authKind: "custom",
          supported: true,
          requiredFields: ["account"],
        },
      ],
    });
    await expect(port.begin({ providerId: "snowflake", authKind: "custom" })).rejects.toMatchObject(
      {
        code: -32602,
        message: expect.stringContaining("Snowflake account is required"),
      },
    );
    const started = await port.begin({
      providerId: "snowflake",
      authKind: "custom",
      fields: { account: "myorg-myaccount" },
    });
    expect(started.verificationUri).toContain(
      "https://myorg-myaccount.snowflakecomputing.com/oauth/authorize",
    );
    await port.cancel({ loginId: started.loginId });
  });

  it("substitutes <account>/<gateway> tokens from the endpoint metadata when materializing (cloudflare-ai-gateway)", async () => {
    const created: { templateId?: string; initialConfig?: { api?: { baseUrl?: string } } }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          [
            "omp-cloudflare-ai-gateway-messages",
            {
              templateId: "omp-cloudflare-ai-gateway-messages",
              config: {
                api: {
                  type: "anthropic-messages",
                  baseUrl: "https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic",
                },
              },
            },
          ],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => {
        created.push(input);
        return { providerId: "omp-cloudflare-ai-gateway-messages-personal" };
      },
    };
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "cloudflare-ai-gateway",
        providerName: "Cloudflare AI Gateway",
        accessToken: "cf-tok",
        templateIds: ["omp-cloudflare-ai-gateway-messages"],
        endpoint: JSON.stringify({ accountId: "acct-1", gatewayId: "gw-1" }),
      }),
    ).resolves.toEqual(["omp-cloudflare-ai-gateway-messages-personal"]);
    expect(created[0]?.initialConfig?.api?.baseUrl).toBe(
      "https://gateway.ai.cloudflare.com/v1/acct-1/gw-1/anthropic",
    );
  });

  it("substitutes the {region} host token from endpoint metadata when materializing (bedrock-mantle)", async () => {
    const created: { templateId?: string; initialConfig?: { api?: { baseUrl?: string } } }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          [
            "omp-bedrock-mantle",
            {
              templateId: "omp-bedrock-mantle",
              config: {
                api: {
                  type: "openai-responses",
                  baseUrl: "https://bedrock-mantle.{region}.api.aws/openai/v1",
                },
              },
            },
          ],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => {
        created.push(input);
        return { providerId: "omp-bedrock-mantle-personal" };
      },
    };
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "bedrock-mantle",
        providerName: "Amazon Bedrock Mantle",
        accessToken: "mk-tok",
        templateIds: ["omp-bedrock-mantle"],
        endpoint: JSON.stringify({ region: "eu-west-1" }),
      }),
    ).resolves.toEqual(["omp-bedrock-mantle-personal"]);
    expect(created[0]?.initialConfig?.api?.baseUrl).toBe(
      "https://bedrock-mantle.eu-west-1.api.aws/openai/v1",
    );
  });

  it("substitutes the full tenant host for the your-resource placeholder when materializing (azure)", async () => {
    const created: { templateId?: string; initialConfig?: { api?: { baseUrl?: string } } }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          [
            "omp-azure",
            {
              templateId: "omp-azure",
              config: {
                api: {
                  type: "azure-openai-responses",
                  baseUrl: "https://your-resource.openai.azure.com/openai/v1",
                },
              },
            },
          ],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => {
        created.push(input);
        return { providerId: "omp-azure-personal" };
      },
    };
    // *.azure.cn / *.cognitiveservices.azure.* tenants: the whole placeholder host
    // segment must be replaced, not just its first label, so the materialized
    // hostname equals the login-pinned tenantHost the azure shim enforces.
    for (const tenantHost of ["myres.openai.azure.cn", "myres.cognitiveservices.azure.com"]) {
      created.length = 0;
      await expect(
        materializeLoginProvider(configService as never, {
          providerId: "azure",
          providerName: "Azure OpenAI",
          accessToken: "az-tok",
          templateIds: ["omp-azure"],
          endpoint: JSON.stringify({ tenantHost }),
        }),
      ).resolves.toEqual(["omp-azure-personal"]);
      expect(created[0]?.initialConfig?.api?.baseUrl).toBe(`https://${tenantHost}/openai/v1`);
    }
  });

  it("refuses non-bare Azure tenantHost values at materialization instead of injecting path/host parts", async () => {
    const created: { templateId?: string }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          ["omp-azure", { templateId: "omp-azure", config: { api: { type: "azure-openai-responses", baseUrl: "https://your-resource.openai.azure.com/openai/v1" } } }],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => { created.push(input); return { providerId: "omp-azure-personal" }; },
    };
    for (const tenantHost of [
      "myres.openai.azure.com/attacker",
      "https://myres.openai.azure.com",
      "myres.openai.azure.com:443",
      "myres.openai.azure.com?x=1",
      "myres.openai.azure.com#x",
      "user@myres.openai.azure.com",
      "evil.com",
      "your-resource.openai.azure.com",
      "a.b.openai.azure.com",
      // '$' sequences would be expanded by String.replace substitution patterns.
      "$&foo.openai.azure.com",
      "$$foo.openai.azure.com",
      "$'foo.openai.azure.com",
    ]) {
      await expect(materializeLoginProvider(configService as never, {
        providerId: "azure", providerName: "Azure OpenAI", accessToken: "az-tok", templateIds: ["omp-azure"],
        endpoint: JSON.stringify({ tenantHost }),
      })).rejects.toThrow(/Login endpoint metadata is invalid/);
    }
    expect(created).toEqual([]);
  });

  it("refuses bare your-resource Azure template host at materialization instead of keeping placeholder", async () => {
    const created: { templateId?: string }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          ["omp-azure", { templateId: "omp-azure", config: { api: { type: "azure-openai-responses", baseUrl: "https://your-resource/openai/v1" } } }],
        ]),
      }),
      createPersonalProvider: async (input: { templateId?: string }) => { created.push(input); return { providerId: "omp-azure-personal" }; },
    };
    await expect(materializeLoginProvider(configService as never, {
      providerId: "azure", providerName: "Azure OpenAI", accessToken: "az-tok", templateIds: ["omp-azure"],
      endpoint: JSON.stringify({ tenantHost: "myres.openai.azure.com" }),
    })).rejects.toThrow(/Login endpoint metadata is invalid/);
    expect(created).toEqual([]);
  });

  it("writes provider credentials into the shared credential store namespace", async () => {
    const changes: Record<string, string | null>[] = [];
    const sink = createSharedCredentialSink({
      updateMany: async (entries) => {
        changes.push({ ...entries });
        return true;
      },
    });
    const credential: OAuthCredential = {
      kind: "oauth",
      accessToken: { reveal: () => "at-2" } as unknown as OAuthCredential["accessToken"],
      refreshToken: { reveal: () => "rt-2" } as unknown as OAuthCredential["refreshToken"],
      expiresAt: 1234,
      scopes: ["api", "read"],
      tokenType: "Bearer",
    };
    await sink("demo-oauth", credential, { clientId: "cid", tokenEndpoint: "https://idp.test/token" });
    expect(changes[0]).toEqual({
      "provider:demo-oauth:access_token": "at-2",
      "provider:demo-oauth:login_access_token": "at-2",
      "provider:demo-oauth:client_id": "cid",
      "provider:demo-oauth:token_endpoint": "https://idp.test/token",
      "provider:demo-oauth:refresh_token": "rt-2",
      "provider:demo-oauth:expires_at": "1234",
      "provider:demo-oauth:token_type": "Bearer",
      "provider:demo-oauth:scopes": "api read",
      "provider:demo-oauth:endpoint": null,
      "provider:demo-oauth:account_id": null,
    });
  });
});

describe("provider login persistence", () => {
  it("retries persistence on the next poll after a failed credential write", async () => {
    let attempts = 0;
    const saved: string[] = [];
    const port = createProviderLoginPort({
      rules,
      fetchFn: tokenFetch(),
      onCredential: async (providerId) => {
        attempts += 1;
        if (attempts === 1) throw new Error("store locked");
        saved.push(providerId);
      },
    });
    const started = await port.begin({ providerId: "demo-oauth", authKind: "oauth-code" });
    const state = new URL(started.verificationUri).searchParams.get("state")!;
    const poll = {
      loginId: started.loginId,
      callbackUrl: `vscode://demo/cb?code=c-1&state=${state}`,
    };
    await expect(port.poll(poll)).rejects.toThrow("store locked");
    await expect(port.poll({ loginId: started.loginId })).resolves.toEqual({ status: "complete" });
    expect(saved).toEqual(["demo-oauth"]);
  });

  it("updates the provider an earlier login created instead of adding another", async () => {
    const personal = new Map<string, ProviderConfig>();
    const created: string[] = [];
    const templateId = "omp-demo";
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([[templateId, { config: {} }]]),
        personalProviders: {
          get: (id: string) => personal.get(id),
          getRule: (id: string) => (personal.has(id) ? { templateId } : undefined),
        },
      }),
      createPersonalProvider: async (input: { initialConfig: ProviderConfig }) => {
        const providerId = `${templateId}-${created.push(templateId)}`;
        personal.set(providerId, input.initialConfig);
        return { providerId };
      },
      savePersonalProviderOverlay: async (id: string, config: ProviderConfig) => {
        personal.set(id, config);
      },
    };
    const entries: Record<string, string | null> = {};
    const origins = createSharedLoginProviderOrigins({
      loadMany: async (keys) =>
        Object.fromEntries(keys.map((key) => [key, entries[key] ?? null])),
      updateMany: async (changes) => {
        Object.assign(entries, changes);
        return true;
      },
    });
    const login = (accessToken: string) =>
      materializeLoginProvider(configService as never, {
        providerId: "demo",
        providerName: "Demo",
        accessToken,
        origins,
      });
    await login("first");
    await expect(login("second")).resolves.toEqual(["omp-demo-1"]);
    expect(created).toHaveLength(1);
    expect(personal.get("omp-demo-1")?.access).toMatchObject({ apiKey: "second" });

    // 用户删除后用同一模板重建（providerId 复用）并手填 key：再次登录不得覆盖它。
    personal.set(
      "omp-demo-1",
      new ProviderConfig({ access: new ApiKeyAccessConfig({ apiKey: "typed-by-user" }) }),
    );
    await expect(login("third")).resolves.toEqual(["omp-demo-2"]);
    expect(personal.get("omp-demo-1")?.access).toMatchObject({ apiKey: "typed-by-user" });
    await expect(login("fourth")).resolves.toEqual(["omp-demo-2"]);
    expect(personal.get("omp-demo-2")?.access).toMatchObject({ apiKey: "fourth" });
  });
});

describe("shared login provider origins", () => {
  it("treats a corrupt record as empty", async () => {
    for (const raw of ["{not json", "[1]", "null"]) {
      const origins = createSharedLoginProviderOrigins({
        loadMany: async (keys) => Object.fromEntries(keys.map((key) => [key, raw])),
        updateMany: async () => true,
      });
      await expect(origins.load("demo")).resolves.toEqual({});
    }
  });
});

describe("provider login protocol handlers", () => {
  const contextWith = (port?: ReturnType<typeof createProviderLoginPort>) =>
    ({ providerLogin: port }) as unknown as KanbanOSProtocolAgentServerContext;

  it("rejects with -32023 when no provider login port is configured", async () => {
    await expect(
      beginProviderLogin(contextWith(), { providerId: "demo-oauth", authKind: "oauth-code" }),
    ).rejects.toMatchObject({ code: -32023 });
  });

  it("validates params before reaching the port and returns the typed results", async () => {
    const port = createProviderLoginPort({ rules, onCredential: async () => undefined });
    const context = contextWith(port);
    await expect(beginProviderLogin(context, { providerId: "demo-oauth" })).rejects.toMatchObject({
      code: -32602,
    });
    const begin = await beginProviderLogin(context, {
      providerId: "demo-oauth",
      authKind: "oauth-code",
    });
    expect(new URL(begin.verificationUri).searchParams.get("client_id")).toBe("cid");
    await expect(pollProviderLogin(context, { loginId: begin.loginId })).resolves.toEqual({
      status: "pending",
    });
    await expect(cancelProviderLogin(context, { loginId: begin.loginId })).resolves.toEqual({});
    await expect(
      validateProviderCredentials(context, {
        providerId: "demo-oauth",
        fields: { apiKey: "sk-1" },
      }),
    ).resolves.toEqual({ status: "invalid", reason: "unsupported" });
  });
});

// 修复依据（first version, 2026-12-21）：登录成功后只有命中 Built-in 模板才会创建 Personal Provider；
// 没有模板的可登录供应商会在登录完成后静默地不产生任何可用 provider。这里对真实生成文件和 Built-in 配置
// 做核对，把现存缺口显式列出：新增模板后必须从名单里删除对应 id，名单才会收缩。
const generatedRules = providerLoginRulesFileSchema.parse(
  JSON.parse(
    readFileSync(
      new URL("../../../../../config/provider/omp-provider-login.generated.json", import.meta.url),
      "utf8",
    ),
  ),
);

describe("provider login template coverage (generated rules vs built-in templates)", () => {
  const builtinTemplateIds = new Set(
    (
      JSON.parse(
        readFileSync(
          new URL("../../../../../config/provider/kanbanos-builtin.json", import.meta.url),
          "utf8",
        ),
      ).config.providerConfigRules.templateRules as { templateId: string }[]
    ).map((template) => template.templateId),
  );
  it("offers only sign-ins whose rule templates exist in the built-in config", async () => {
    const port = createProviderLoginPort({
      rules: generatedRules,
      onCredential: async () => undefined,
    });
    const offered = (await port.catalog()).providers.filter((entry) => entry.supported);
    const templateless = offered
      .filter((entry) => {
        const rule = generatedRules.providers.find((candidate) => candidate.id === entry.id);
        return !rule?.templateIds?.some((id) => builtinTemplateIds.has(id));
      })
      .map((entry) => entry.id);
    expect(offered.length).toBeGreaterThan(0);
    expect(templateless).toEqual([]);
  });

  it("shows GitLab Duo Agent as not supported and refuses to start its sign-in", async () => {
    const port = createProviderLoginPort({
      rules: generatedRules,
      onCredential: async () => undefined,
    });
    const reason = "Duo Workflow protocol is not implemented";
    const entry = (await port.catalog()).providers.find((item) => item.id === "gitlab-duo-agent");
    expect(entry).toMatchObject({ supported: false, reason });
    await expect(
      port.begin({ providerId: "gitlab-duo-agent", authKind: "oauth-code" }),
    ).rejects.toThrow(reason);
  });
});

// W4 (kanbanos-tools-wiring): the muse template is a hand-written built-in
// entry (the catalog generator owns only omp-* ids). Before it shipped,
// museBridge/connect's materializeLoginProvider call for providerId "muse"
// matched no template and created zero personal providers, so
// settings.model.available stayed empty. These tests pin the template's
// presence/shape and the materialisation the connect hook drives.
describe("muse provider template (W4)", () => {
  // Read the shipped template so deleting/corrupting it in
  // config/provider/kanbanos-builtin.json fails here (same layout-relative
  // pattern as the generated-rules read below).
  const shipped = JSON.parse(
    readFileSync(new URL("../../../../../config/provider/kanbanos-builtin.json", import.meta.url), "utf8"),
  ) as { config: { providerConfigRules: { templateRules: { templateId: string; config: { access: { type: string }; api: { type: string; baseUrl: string }; builtinModelIds: string[] } }[] } } };
  const museTemplate = shipped.config.providerConfigRules.templateRules.find((t) => t.templateId === "muse");

  it("ships a hand-written muse template on the muse-bridge api with the selectable bridge tiers", () => {
    expect(museTemplate).toBeDefined();
    expect(museTemplate?.config.access.type).toBe("api-key");
    expect(museTemplate?.config.api.type).toBe("muse-bridge");
    // No personal/tailnet host is baked in: the placeholder is non-routable
    // and the real endpoint must come from the persisted credential/env.
    expect(museTemplate?.config.api.baseUrl).toBe("https://muse-bridge.invalid");
    expect(museTemplate?.config.api.baseUrl).not.toContain(".ts.net");
    // wonder is escalation-only on the bridge roster and is not selectable.
    expect(museTemplate?.config.builtinModelIds).toEqual(["ember", "haiku", "spark"]);
  });

  it("materialises exactly one personal provider carrying the bridge token", async () => {
    const created: { templateId?: string; initialConfig?: ProviderConfig }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([["muse", museTemplate]]),
        personalProviders: new Map(),
      }),
      createPersonalProvider: async (input: {
        templateId?: string;
        initialConfig?: ProviderConfig;
      }) => {
        created.push(input);
        return { providerId: "muse-personal" };
      },
    };
    await expect(
      materializeLoginProvider(configService as never, {
        providerId: "muse",
        providerName: "Muse AI",
        accessToken: "bridge-token",
      }),
    ).resolves.toEqual(["muse-personal"]);
    expect(created).toHaveLength(1);
    expect(created[0]?.templateId).toBe("muse");
    expect(created[0]?.initialConfig?.access).toMatchObject({ apiKey: "bridge-token" });
  });
});

describe("provider/validate probe", () => {
  const port = createProviderLoginPort({ rules, onCredential: async () => undefined });
  const validate = (baseUrl: string) =>
    port.validate({
      providerId: "custom",
      fields: { apiKey: "sk-1", baseUrl, apiFormat: "openai-chat-completions" },
    });

  it("maps 2xx to configured, 401 to rejected and a refused connection to network", async () => {
    const server = createServer((req, res) => {
      res.statusCode =
        req.url === "/v1/models" && req.headers.authorization === "Bearer sk-1" ? 200 : 401;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await expect(validate(baseUrl)).resolves.toEqual({ status: "configured" });
      await expect(
        port.validate({
          providerId: "custom",
          fields: { apiKey: "wrong", baseUrl, apiFormat: "openai-chat-completions" },
        }),
      ).resolves.toEqual({ status: "invalid", reason: "rejected" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    await expect(validate(baseUrl)).resolves.toEqual({ status: "invalid", reason: "network" });
  });

  it("does not probe field-entry sign-ins, which have no probe route", async () => {
    const login = createProviderLoginPort({
      rules: generatedRules,
      onCredential: async () => undefined,
    });
    await expect(
      login.validate({ providerId: "snowflake", fields: { account: "acme-xy12345" } }),
    ).resolves.toEqual({ status: "configured" });
    await expect(
      login.validate({ providerId: "snowflake", fields: {} }),
    ).resolves.toMatchObject({ status: "partial" });
  });

  it("sends a built-in template probe through the configured proxy, never a custom one", async () => {
    const tunnels: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (req, socket) => {
      tunnels.push(req.url ?? "");
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxied = createProviderLoginPort({
      rules,
      onCredential: async () => undefined,
      probeTarget: async () => ({
        apiFormat: "openai-chat-completions",
        baseUrl: "https://api.template.invalid/v1",
      }),
      env: {
        KANBANOS_HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      },
    });
    try {
      await expect(
        proxied.validate({ providerId: "demo", fields: { apiKey: "sk-1" } }),
      ).resolves.toEqual({ status: "invalid", reason: "network" });
      await expect(
        proxied.validate({
          providerId: "custom",
          fields: {
            apiKey: "sk-1",
            baseUrl: "https://api.custom.invalid/v1",
            apiFormat: "openai-chat-completions",
          },
        }),
      ).resolves.toEqual({ status: "invalid", reason: "unsupported" });
      expect(tunnels).toEqual(["api.template.invalid:443"]);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });

  it("reports unsupported without a probe route and never dials a private address", async () => {
    await expect(validate("http://169.254.169.254/v1")).resolves.toEqual({
      status: "invalid",
      reason: "unsupported",
    });
    await expect(
      port.validate({ providerId: "nobody", fields: { apiKey: "sk-1" } }),
    ).resolves.toEqual({ status: "invalid", reason: "unsupported" });
  });
});

describe("generated rule redirect URIs", () => {
  it("sends the registered localhost host for gitlab-duo", async () => {
    const generated = providerLoginRulesFileSchema.parse(
      JSON.parse(
        readFileSync(
          new URL(
            "../../../../../config/provider/omp-provider-login.generated.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    const port = createProviderLoginPort({ rules: generated, onCredential: async () => undefined });
    const started = await port.begin({ providerId: "gitlab-duo", authKind: "oauth-code" });
    const redirect = new URL(new URL(started.verificationUri).searchParams.get("redirect_uri")!);
    await port.cancel({ loginId: started.loginId });
    expect(redirect.hostname).toBe("localhost");
    expect(redirect.pathname).toBe("/callback");
  });
});

describe("openrouter sign-in", () => {
  it("runs begin, loopback callback, key exchange and materialises the provider", async () => {
    const generated = providerLoginRulesFileSchema.parse(
      JSON.parse(
        readFileSync(
          new URL(
            "../../../../../config/provider/omp-provider-login.generated.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    const exchanges: { url: string; body: unknown }[] = [];
    const stored: Record<string, string | null> = {};
    const created: { templateId?: string; initialConfig?: ProviderConfig }[] = [];
    const configService = {
      read: async () => ({
        kanbanosBuiltinProviderTemplates: new Map([
          ["openrouter", { templateId: "openrouter", config: {} }],
        ]),
        personalProviders: new Map(),
      }),
      createPersonalProvider: async (input: {
        templateId?: string;
        initialConfig?: ProviderConfig;
      }) => {
        created.push(input);
        return { providerId: "openrouter-personal" };
      },
    };
    const port = createProviderLoginPort({
      rules: generated,
      fetchFn: async (url, init) => {
        exchanges.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ key: "sk-or-v1-test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      onCredential: createSharedCredentialSink({
        updateMany: async (entries) => {
          Object.assign(stored, entries);
        },
      }),
      materialize: async (entry, apiKey) => {
        await materializeLoginProvider(configService as never, {
          providerId: entry.id,
          providerName: entry.name,
          accessToken: apiKey,
          templateIds: entry.templateIds,
        });
      },
    });
    const started = await port.begin({ providerId: "openrouter", authKind: "oauth-code" });
    const authorize = new URL(started.verificationUri);
    expect(authorize.origin + authorize.pathname).toBe("https://openrouter.ai/auth");
    expect([...authorize.searchParams.keys()].sort()).toEqual([
      "callback_url",
      "code_challenge",
      "code_challenge_method",
      "state",
    ]);
    const callback = new URL(authorize.searchParams.get("callback_url")!);
    expect(callback.hostname).toBe("localhost");
    // 接收器只绑定 127.0.0.1；直接连它，避免 localhost 解析到 ::1。
    callback.hostname = "127.0.0.1";
    expect(callback.searchParams.get("state")).toBe(authorize.searchParams.get("state"));
    callback.searchParams.set("code", "or-code");
    expect((await fetch(callback)).status).toBe(200);
    await expect
      .poll(async () => (await port.poll({ loginId: started.loginId })).status)
      .toBe("complete");

    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]?.url).toBe("https://openrouter.ai/api/v1/auth/keys");
    const body = exchanges[0]?.body as Record<string, string>;
    expect(body).toEqual({
      code: "or-code",
      code_verifier: expect.any(String),
      code_challenge_method: "S256",
    });
    expect(createHash("sha256").update(body.code_verifier!).digest("base64url")).toBe(
      authorize.searchParams.get("code_challenge"),
    );
    expect(stored["provider:openrouter:access_token"]).toBe("sk-or-v1-test");
    expect(stored["provider:openrouter:refresh_token"]).toBeNull();
    expect(created).toHaveLength(1);
    expect(created[0]?.templateId).toBe("openrouter");
    expect(created[0]?.initialConfig?.access).toMatchObject({ apiKey: "sk-or-v1-test" });

    // 拒绝授权：回跳只带 callback_url 里的 state，登录立即结束而不是等超时。
    const denied = await port.begin({ providerId: "openrouter", authKind: "oauth-code" });
    const refusal = new URL(
      new URL(denied.verificationUri).searchParams.get("callback_url")!,
    );
    refusal.hostname = "127.0.0.1";
    await fetch(refusal);
    await expect
      .poll(() =>
        port.poll({ loginId: denied.loginId }).then(
          (result) => result.status,
          (error: Error) => error.message,
        ),
      )
      .not.toBe("pending");
    expect(exchanges).toHaveLength(1);
  });
});

describe("provider validate network settings", () => {
  it("probes a template origin through the configured network proxy", async () => {
    const connects: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (request, socket) => {
      connects.push(request.url ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = createProviderLoginPort({
        rules,
        onCredential: async () => {},
        env: {},
        network: { httpProxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` },
        probeTarget: async () => ({
          apiFormat: "openai-chat-completions",
          baseUrl: "https://probe.test/v1",
        }),
      });
      await expect(
        port.validate({ providerId: "catalog-only", fields: { apiKey: "sk-1" } }),
      ).resolves.toEqual({ status: "invalid", reason: "network" });
      expect(connects).toEqual(["probe.test:443"]);
    } finally {
      proxy.close();
    }
  });
});
