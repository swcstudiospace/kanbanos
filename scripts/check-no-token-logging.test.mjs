import { describe, expect, it } from "vitest";
import { CREDENTIAL_MODULES, moduleFiles, scanSource } from "./check-no-token-logging.mjs";

const lines = (source, options) => scanSource(source.join("\n"), options).map((f) => f.line);

describe("check-no-token-logging", () => {
  it("flags logging calls and interpolated secrets but not redacted handling", () => {
    const bad = [
      "console.log(credential)",
      "logger.warn('refresh failed', { token })",
      "throw new Error(`bad key ${apiKey}`)",
    ];
    expect(lines(bad)).toEqual([1, 2, 3]);
    const ok = [
      "// console.log(secret) is forbidden",
      "const key = new Secret(value);",
      "throw new AuthError('invalid_credential', 'rejected');",
    ];
    expect(lines(ok)).toEqual([]);
  });

  it("flags secrets reaching a log or a string outside strict modules", () => {
    const bad = [
      "logger.warn('save failed', { key: form.trackerToken })",
      "this.options.logger?.info(credential.reveal())",
      "process.stderr.write(apiKey.slice(0, 8))",
      "log(`Bearer ${accessToken}`)",
      "const message = 'rejected key: ' + userApiKey;",
      "deps.logger.debug('request', {",
      "  headers: { authorization },",
      "});",
      "new Error(`Bearer ${token} was rejected`)",
    ];
    // Line 4 is both a logged secret and a header value that ends up in a log.
    expect(lines(bad, { strict: false })).toEqual([1, 2, 3, 4, 4, 5, 6, 9]);
  });

  it("accepts ordinary logging, header values and facts about a secret", () => {
    const ok = [
      "logger.warn('[login] save failed', { error: String(cause), tracker })",
      "logger.info('usage', { inputTokens, maxTokens, hasToken, tokenPath })",
      "log.debug(`expires ${credential.expiresAt}`, { authorized: token !== undefined })",
      "logger.info(redactSecret(apiKey), apiKey.length, apiKey ? 'set' : 'unset')",
      "headers.authorization = `Bearer ${accessToken}`;",
      "headers.set('authorization', 'Bearer ' + apiKey);",
      "Math.log(tokens)",
    ];
    expect(lines(ok, { strict: false })).toEqual([]);
  });

  it("finds injected, private and derived loggers", () => {
    const bad = [
      "warn(token)",
      "options.warn('attach failed', { token })",
      "this.#logger.warn(apiKey)",
      "getLogger().warn(token)",
      "logger.child({}).info(apiKey)",
      "console.dir(credential)",
      "deps.sink?.error(credential.reveal())",
    ];
    expect(lines(bad, { strict: false })).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(lines(["this.#logger.warn('x')", "warn('y')", "getLogger().info('z')"])).toEqual([
      1, 2, 3,
    ]);
    expect(lines(["controller.error(cause)", "deferred.info('ready')"])).toEqual([]);
  });

  it("covers common secret names and wrapped values", () => {
    const bad = [
      "logger.info({ cookies })",
      "logger.info({ tokens })",
      "logger.info({ headers })",
      "logger.info(secretAccessKey)",
      "logger.info(codeVerifier)",
      "logger.info(authorizationHeader)",
      "logger.info(apiKeyValue)",
      "logger.info(token.value)",
      "logger.info(headers.get('x-api-key'))",
      "throw new Error(`bad key ${apiKey.value}`)",
    ];
    expect(lines(bad, { strict: false })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const ok = [
      "logger.info({ responseHeaders, traceId: headers.get('x-trace-id') })",
      "logger.info(summarizeOutboundModelHeaders(headers), { inputTokens, maxTokens })",
    ];
    expect(lines(ok, { strict: false })).toEqual([]);
  });

  it("rejects header values that end up in errors, and inspects +=", () => {
    const bad = [
      "throw new Error(`Token ${apiKey}`)",
      "reject(new AuthError('Bearer ' + token))",
      "throw `Bearer ${token}`",
      "message += accessToken",
    ];
    expect(lines(bad, { strict: false })).toEqual([1, 2, 3, 4]);
    expect(lines(["total += inputTokens", "message += token.length"])).toEqual([]);
  });

  it("allows only the whole audited expression, without hiding other leaks", () => {
    const allowed = ["`https://x/bot${token}/send`", "`${selection.token}`"];
    const used = new Set();
    const source = [
      "fetch(`https://x/bot${token}/send`)",
      "new Error(`POST https://x/bot${token}/send failed`)",
      "const a = `${selection.token} ${botToken}`",
      "const b = 'bad key ' + apiKey + `${selection.token}`",
      "const c = 'id ' + `${selection.token}`",
      "const d = [`${apiKey}`, `${password}`]",
      "logger.info(`${selection.token}`)",
    ];
    expect(lines(source, { strict: false, allowed, used })).toEqual([2, 3, 4, 6, 6, 7, 7]);
    expect(
      lines(
        [
          "throw new Error('getMe failed: ' + `https://x/bot${token}/send`)",
          "throw new Error(`https://x/bot${token}/send`)",
        ],
        { strict: false, allowed },
      ),
    ).toEqual([1, 2]);
    expect([...used].sort()).toEqual([...allowed].sort());
  });

  it("flags jwt and plural names, unnamed summarizers and non-header lookups", () => {
    const source = [
      "logger.info(jwt)",
      "logger.info({ currentJwt, secrets, apiKeys, passwords })",
      "logger.info(summarizeScalar(apiKey))",
      "logger.info(credentials.get('openai'))",
      "logger.info(response.headers.get('x-request-id'))",
      "logger.info(summarizeOutboundModelHeaders(headers))",
    ];
    expect(lines(source, { strict: false })).toEqual([1, 2, 3, 4]);
  });

  it("covers the credential modules outside packages/auth", () => {
    for (const entry of CREDENTIAL_MODULES) expect(moduleFiles(entry), entry.path).not.toEqual([]);
    const scanned = CREDENTIAL_MODULES.flatMap(moduleFiles).join("\n");
    for (const file of [
      "bootstrap/src/provider-login-port.ts",
      "bootstrap/src/muse-bridge-port.ts",
      "adapters/src/model/login-token-refresh.ts",
      "connectors/src/substrate-session.ts",
      "connectors/src/phoenix-supervisor.ts",
      "desktop/src/main/substrateAttachCommands.ts",
      "desktop/src/host/swarmSupervisionBridge.ts",
      "ui/src/login/ProviderOnboardingForm.tsx",
      "ui/src/board/TrackerTokenForm.tsx",
      "desktop/src/main/desktopOAuthDeepLink.ts",
      "services/src/providers/zaiBusinessTokenResolver.ts",
      "services/src/bigmodel/teamPlanApiKey.ts",
      "services/src/model-provider/bigmodelStartPlanKanbanOSJwt.ts",
      "services/src/model-provider/legacyPersonalProviderConfigImporter.ts",
      "server/src/http.ts",
    ])
      expect(scanned).toContain(file);
  });
});
