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
    expect(lines(bad, { strict: false })).toEqual([1, 2, 3, 4, 5, 6, 9]);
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
    ])
      expect(scanned).toContain(file);
  });
});
