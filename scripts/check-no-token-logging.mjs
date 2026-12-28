#!/usr/bin/env node
/**
 * Credential-handling modules must never log or interpolate secrets (specs/provider-onboarding.md:
 * credentials never appear in results, events, logs or error text). This gate parses the source of
 * those modules and fails when it finds
 *   1. a logging call whose arguments carry a secret-named value or `.reveal()`: any
 *      .log/.debug/.info/.warn/.error/.trace/.dir method, a bare warn/info/debug/error/log function or
 *      a stdout/stderr write. In `strict` modules every call on a recognisable logger is a finding;
 *   2. a template literal, string concatenation or `+=` that puts a secret-named value into a string.
 *      Building an authorization header value (`Bearer ${token}`, nothing else in the string) is
 *      allowed unless the string goes into an error or a log.
 * `Secret` values redact themselves; code must hand them around, never print them.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = "apps/kanbanos-cli/packages";

/**
 * Sources that handle credentials (repo-relative files or directories; `match` filters file names).
 * New provider login hooks, wire shims and token forms belong here. Every entry must match a file.
 */
export const CREDENTIAL_MODULES = [
  { path: "packages/auth/src", strict: true },

  { path: `${CLI}/bootstrap/src/provider-login-port.ts` },
  { path: `${CLI}/bootstrap/src/muse-bridge-port.ts` },
  { path: `${CLI}/bootstrap/src/auth-login.ts` },
  { path: `${CLI}/bootstrap/src/plugin-secrets.ts` },
  { path: `${CLI}/bootstrap/src/kanbanos-protocol`, match: /^(provider-login|steering-auth)/ },
  { path: `${CLI}/adapters/src/auth` },
  { path: `${CLI}/adapters/src/model` },
  { path: `${CLI}/adapters/src/mcp`, match: /^(oauth|official-auth)/ },
  { path: `${CLI}/adapters/src/config/plugin-secrets.adapter.ts` },
  { path: `${CLI}/cli/src`, match: /^(login-command|tui-auth)/ },
  { path: `${CLI}/cli/src/command-center/login-flow.ts` },

  { path: "packages/connectors/src", match: /^(substrate-|phoenix-|peer-credentials)/ },
  { path: "packages/shared/src/substrate-mcp-entry.ts" },
  { path: "packages/shared/src/credential-security" },
  { path: "packages/shared/src", match: /^project-access-token/ },

  {
    path: "packages/desktop/src/main",
    match: /^(substrate|chrome(Cookie|Credential|LocalStorage))/,
  },
  { path: "packages/desktop/src/main/web-remote-relay" },
  { path: "packages/desktop/src/host", match: /^(substrate|swarm)/ },

  { path: "packages/services/src/credential" },
  { path: "packages/services/src/oauth" },
  { path: "packages/services/src/official-mcp" },
  { path: "packages/services/src/model-provider" },
  { path: "packages/services/src/providers/zaiBusinessTokenResolver.ts" },
  { path: "packages/services/src/bigmodel/teamPlanApiKey.ts" },
  { path: "packages/services/src/bots" },
  { path: "packages/provider-node/src" },
  { path: "packages/server/src/remote/sshAuth.ts" },
  { path: "packages/server/src/http.ts" },
  { path: "packages/desktop/src/main/desktopOAuthDeepLink.ts" },
  { path: "packages/duet-connector/src" },

  { path: "packages/web/src/auth" },
  { path: "packages/ui/src/login" },
  { path: "packages/ui/src/board" },
  { path: "packages/ui/src/settings/model-provider-section" },
  {
    path: "packages/ui/src/settings",
    match:
      /^(McpServerForm|MuseAiBridgeSection|PluginConfigControls|SourceServerManagementPanel)\./,
  },
  { path: "packages/ui/src/remote-connection" },
  {
    path: "packages/ui/src/hooks",
    match: /^use(Credentials|TokenRefresh|RemoteConnectionForm|SubstrateSession)\./,
  },
  { path: "packages/ui/src/lib/providerApiKeyPersistence.ts" },
];

const BOTS = "packages/services/src/bots";
const allow = (path, codes) => codes.map((code) => ({ path, code }));
/**
 * Audited interpolations that match the secret-name rule but are not leaks: the value is either not a
 * credential or goes only where its protocol requires. `code` is the source text of the whole flagged
 * expression, so the same value inside any other string is still reported. Never applies to logging
 * calls; an entry that stops matching fails the gate.
 */
export const ALLOWED_INTERPOLATIONS = [
  // Telegram's Bot API authenticates through the request path.
  ...allow(`${BOTS}/providers/telegramProvider.ts`, [
    "`https://api.telegram.org/bot${token}/getMe`",
    "`https://api.telegram.org/bot${token}/deleteMyCommands`",
    "`https://api.telegram.org/bot${token}/setMyCommands`",
    "`https://api.telegram.org/bot${token}/sendMessage`",
    "`https://api.telegram.org/bot${token}/sendChatAction`",
    "`https://api.telegram.org/bot${token}/answerCallbackQuery`",
    "`https://api.telegram.org/bot${token}/editMessageReplyMarkup`",
    "`https://api.telegram.org/bot${token}/getFile`",
    "`https://api.telegram.org/file/bot${token}/${filePath}`",
  ]),
  ...allow(`${BOTS}/telegramChannelRuntime.ts`, [
    "`https://api.telegram.org/bot${token}/deleteWebhook`",
    "`https://api.telegram.org/bot${token}/getUpdates`",
  ]),
  // `token` below is a per-question nonce for chat replies or a Feishu rich-text node.
  ...allow(`${BOTS}/providers/telegramProvider.ts`, [
    "`zc:e:${selection.token}:${index + 1}`",
    "`/elicitation ${token} ${value}`",
  ]),
  ...allow(`${BOTS}/providers/feishuProvider.ts`, [
    "`/elicitation ${selection.token} ${optionId}`",
    "`/elicitation ${token} ${suffix}`",
    '`@${readString(token, "user_name") || id}`',
  ]),
  ...allow(`${BOTS}/providers/webhookProvider.ts`, [
    "`/elicitation ${selection.token} ${optionId}`",
  ]),
  ...allow(`${BOTS}/botsService.ts`, [
    "`${BOT_ELICITATION_SKIP_OPTION_ID}:${getPendingElicitationSelectionToken(pending)}`",
  ]),
  // SigV4 key derivation and canonical headers, hashed and never emitted.
  ...allow(`${CLI}/adapters/src/model/bedrock-converse-fetch.ts`, [
    "`AWS4${secretAccessKey}`",
    "`x-amz-security-token:${credentials.sessionToken}\\n`",
  ]),
  // The web access token goes back to the browser that presented it, as its HttpOnly cookie.
  ...allow("packages/server/src/http.ts", [
    "`${kanbanosLiteTokenCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`",
  ]),
  // Handshake over a private pipe (fd 3) to the child that needs the secret.
  ...allow("packages/connectors/src/substrate-supervision.ts", ["`${secret}\\n`"]),
];

const SOURCE_FILE = /\.(?:ts|tsx|mjs|js)$/;
const LOG_METHODS = new Set(["log", "debug", "info", "warn", "error", "trace", "dir"]);
const LOG_OBJECT = /^(?:console|log|logger|\w+(?:Log|Logger))$/;
const LOG_FUNCTION =
  /^(?:log|debug|info|warn|error|trace|onLog|writeLog|logLine|logWarn(?:ing)?|logError|logInfo|logDebug)$/;
const SECRET_NAME =
  /(?:(?:token|api[_-]?keys?|secrets?|secret_?access_?key|passwords?|passwd|passphrase|bearer|authorization|authorization_?code|code_?verifier|cookies?|credentials?|private_?key|jwts?)(?:_?(?:header|value|string))?|headers)$/i;
// Response headers reach logs through a diagnostic allowlist (apiJson.ts) and carry no request auth.
const RESPONSE_HEADERS = /response_?headers$/i;
// A bare or auth-qualified plural is a token set; `inputTokens`, `maxTokens` ... are usage counts.
const TOKEN_SET = /^(?:tokens|tokenSet)$|(?:oauth|auth|access|refresh|session|bot|api)_?tokens$/i;
// `hasToken`, `isSecret` ... are flags about a secret, not the secret.
const FLAG_NAME = /^(?:has|is|needs|requires|supports|with|without|should|can)(?=[A-Z_])/;
// Reading one of these from a secret wrapper (`apiKey.value`) yields the secret itself.
const WRAPPED_VALUE = /^(?:value|raw|plaintext)$/;
// Calls whose result no longer carries the secret they receive. Summarizers are named one by one:
// others (`summarizeScalar`) return strings unchanged.
const SCRUBBING_CALL =
  /^(?:Boolean|(?:redact|mask|sanitize|hash|fingerprint|digest)\w*|summarize(?:RequestVerification|OutboundModel|OfficialMcpIdentity)Headers|sha\d+\w*|(?:has|is)[A-Z]\w*)$/;
const AUTH_SCHEME = /^(?:Bearer|Basic|Token|Bot) $/;
const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);

const isSecretName = (name) =>
  (SECRET_NAME.test(name) || TOKEN_SET.test(name)) &&
  !FLAG_NAME.test(name) &&
  !RESPONSE_HEADERS.test(name);

function nameOf(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPrivateIdentifier(node)) return node.text.slice(1);
  if (ts.isPropertyAccessExpression(node)) return nameOf(node.name);
  return "";
}

/** Whether evaluating `node` can yield secret material. `handled` expressions were judged already. */
function carriesSecret(node, handled) {
  const carries = (child) => carriesSecret(child, handled);
  if (handled?.has(node)) return false;
  if (ts.isIdentifier(node)) return isSecretName(node.text);
  if (ts.isPropertyAccessExpression(node)) {
    const name = nameOf(node.name);
    return isSecretName(name) || (WRAPPED_VALUE.test(name) && carries(node.expression));
  }
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return ts.isStringLiteralLike(key) ? isSecretName(key.text) : carries(node.expression);
  }
  if (ts.isCallExpression(node)) {
    const name = nameOf(node.expression);
    if (name === "reveal") return true;
    if (SCRUBBING_CALL.test(name)) return false;
    // `headers.get("x-query-id")` reads one named header: its name says whether that is a secret.
    const [key] = node.arguments;
    const readsHeader =
      name === "get" &&
      ts.isPropertyAccessExpression(node.expression) &&
      /headers$/i.test(nameOf(node.expression.expression));
    if (readsHeader && key && ts.isStringLiteralLike(key)) return isSecretName(key.text);
    if (isSecretName(name) || node.arguments.some(carries)) return true;
    // `apiKey.slice(0, 8)` still leaks part of the key.
    return ts.isPropertyAccessExpression(node.expression) && carries(node.expression.expression);
  }
  if (ts.isTypeOfExpression(node) || ts.isPrefixUnaryExpression(node)) return false;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return false;
  if (ts.isConditionalExpression(node)) return carries(node.whenTrue) || carries(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (COMPARISONS.has(operator)) return false;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return carries(node.right);
  }
  if (ts.isPropertyAssignment(node)) return carries(node.initializer);
  if (ts.isShorthandPropertyAssignment(node)) return isSecretName(node.name.text);
  return ts.forEachChild(node, (child) => carries(child) || undefined) === true;
}

/** Whether any name along the receiver chain (`this.#logger`, `getLogger()`, `logger.child({})`) is a logger. */
function isLoggerReceiver(node) {
  if (ts.isCallExpression(node) || ts.isNonNullExpression(node))
    return isLoggerReceiver(node.expression);
  if (LOG_OBJECT.test(nameOf(node))) return true;
  return ts.isPropertyAccessExpression(node) && isLoggerReceiver(node.expression);
}

/** "logger" for a call that certainly logs, "maybe" for one that may (`options.warn`), else "". */
function logCallKind({ expression }) {
  if (ts.isIdentifier(expression)) return LOG_FUNCTION.test(expression.text) ? "logger" : "";
  if (!ts.isPropertyAccessExpression(expression)) return "";
  const method = nameOf(expression.name);
  const receiver = expression.expression;
  if (method === "write") return /^std(?:out|err)$/.test(nameOf(receiver)) ? "logger" : "";
  if (nameOf(receiver) === "Math") return "";
  if (LOG_METHODS.has(method)) return isLoggerReceiver(receiver) ? "logger" : "maybe";
  return LOG_FUNCTION.test(method) ? "logger" : "";
}

/** Whether the string ends up in an error or a log rather than in a header. */
function isReported(node) {
  for (let current = node.parent; current && !ts.isBlock(current); current = current.parent) {
    if (ts.isThrowStatement(current)) return true;
    if (ts.isNewExpression(current) && nameOf(current.expression).endsWith("Error")) return true;
    if (
      ts.isCallExpression(current) &&
      (logCallKind(current) || nameOf(current.expression).endsWith("Error"))
    )
      return true;
  }
  return false;
}

const isConcatenation = (node) =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
const concatenated = (node) =>
  isConcatenation(node) ? [...concatenated(node.left), ...concatenated(node.right)] : [node];
const isHeaderScheme = (node, text) => AUTH_SCHEME.test(text) && !isReported(node);

function interpolatesSecret(node, handled) {
  const carries = (child) => carriesSecret(child, handled);
  if (ts.isTemplateExpression(node)) {
    const [first] = node.templateSpans;
    const headerValue =
      node.templateSpans.length === 1 &&
      first.literal.text === "" &&
      isHeaderScheme(node, node.head.text);
    return !headerValue && node.templateSpans.some((span) => carries(span.expression));
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
    return carries(node.right);
  if (!isConcatenation(node) || isConcatenation(node.parent)) return false;
  const parts = concatenated(node);
  if (!parts.some((part) => ts.isStringLiteralLike(part) || ts.isTemplateExpression(part)))
    return false;
  if (parts.length === 2 && ts.isStringLiteralLike(parts[0]) && isHeaderScheme(node, parts[0].text))
    return false;
  return parts.some(carries);
}

const INTERPOLATED = "secret-named value interpolated into a string";

/**
 * `allowed` holds whole-expression source texts that may interpolate a secret-named value; the ones
 * found are added to `used`.
 */
export function scanSource(
  text,
  { strict = true, fileName = "source.tsx", allowed = [], used = new Set() } = {},
) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  // Allowed or reported interpolations: an enclosing string is judged on its other parts only.
  const handled = new Set();
  const add = (node, reason) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    findings.push({ line, reason });
  };
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const kind = logCallKind(node);
      if (strict && kind === "logger") add(node, "logging call in a credential module");
      else if (kind && node.arguments.some((argument) => carriesSecret(argument)))
        add(node, "secret-named value passed to a logging call");
    }
    ts.forEachChild(node, visit);
    if (!interpolatesSecret(node, handled)) return;
    handled.add(node);
    const code = node.getText(source);
    // An audited expression stays allowed only where its value does not reach an error or a log.
    if (allowed.includes(code) && !isReported(node)) used.add(code);
    else add(node, INTERPOLATED);
  };
  visit(source);
  return findings.sort((a, b) => a.line - b.line);
}

function* walk(path) {
  if (!statSync(path).isDirectory()) {
    yield path;
    return;
  }
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry === "test" || entry === "__tests__") continue;
    const child = join(path, entry);
    if (statSync(child).isDirectory() || SOURCE_FILE.test(entry)) yield* walk(child);
  }
}

/** Source files of one scope entry; test files are excluded. */
export function moduleFiles({ path, match }) {
  const absolute = join(root, path);
  if (!existsSync(absolute)) return [];
  return [...walk(absolute)].filter(
    (file) => !/\.test\./.test(file) && (!match || match.test(basename(file))),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = [];
  const scanned = new Set();
  const used = new Set();
  for (const entry of CREDENTIAL_MODULES) {
    const files = moduleFiles(entry);
    if (files.length === 0) problems.push(`${entry.path}: scope entry matches no source file`);
    for (const file of files) {
      if (scanned.has(file)) continue;
      scanned.add(file);
      const path = relative(root, file);
      const found = new Set();
      const findings = scanSource(readFileSync(file, "utf8"), {
        strict: entry.strict ?? false,
        fileName: file,
        allowed: ALLOWED_INTERPOLATIONS.filter((a) => a.path === path).map((a) => a.code),
        used: found,
      });
      for (const code of found) used.add(`${path}\n${code}`);
      for (const finding of findings) problems.push(`${path}:${finding.line}: ${finding.reason}`);
    }
  }
  for (const entry of ALLOWED_INTERPOLATIONS) {
    if (!used.has(`${entry.path}\n${entry.code}`))
      problems.push(`${entry.path}: stale allowed interpolation ${entry.code}`);
  }
  if (problems.length > 0) {
    console.error(`check-no-token-logging: ${problems.length} finding(s)\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log(`check-no-token-logging: ok (${scanned.size} files)`);
}
