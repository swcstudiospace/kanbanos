#!/usr/bin/env node
/**
 * Credential-handling modules must never log or interpolate secrets (specs/provider-onboarding.md:
 * credentials never appear in results, events, logs or error text). This gate parses the source of
 * those modules and fails when it finds
 *   1. a console.*, logger-style or stdout/stderr write call. In `strict` modules every such call is a
 *      finding; elsewhere only calls whose arguments carry a secret-named value or `.reveal()`;
 *   2. a template literal or string concatenation that interpolates a secret-named value. Building an
 *      authorization header value (`Bearer ${token}`, nothing else in the string) is allowed.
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
  { path: "packages/services/src/model-provider", match: /^account(Provider|ProjectToken)/ },
  { path: "packages/services/src/bots" },
  { path: "packages/provider-node/src" },
  { path: "packages/server/src/remote/sshAuth.ts" },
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
/**
 * Audited interpolations that match the secret-name rule but are not leaks: the value is either not a
 * credential or goes only where its protocol requires. `code` is a fragment of the flagged expression.
 * Never applies to logging calls; an entry that stops matching fails the gate.
 */
export const ALLOWED_INTERPOLATIONS = [
  // Telegram's Bot API authenticates through the request path.
  { path: `${BOTS}/providers/telegramProvider.ts`, code: "https://api.telegram.org/bot${token}/" },
  { path: `${BOTS}/telegramChannelRuntime.ts`, code: "https://api.telegram.org/bot${token}/" },
  {
    path: `${BOTS}/providers/telegramProvider.ts`,
    code: "https://api.telegram.org/file/bot${token}/",
  },
  // `token` below is a per-question nonce for chat replies or a Feishu rich-text node.
  { path: `${BOTS}/providers/telegramProvider.ts`, code: "selection.token" },
  { path: `${BOTS}/providers/telegramProvider.ts`, code: "/elicitation ${token} ${value}" },
  { path: `${BOTS}/providers/feishuProvider.ts`, code: "selection.token" },
  { path: `${BOTS}/providers/feishuProvider.ts`, code: "/elicitation ${token} ${suffix}" },
  { path: `${BOTS}/providers/feishuProvider.ts`, code: 'readString(token, "user_name")' },
  { path: `${BOTS}/providers/webhookProvider.ts`, code: "selection.token" },
  { path: `${BOTS}/botsService.ts`, code: "getPendingElicitationSelectionToken(pending)" },
  // SigV4 canonical headers, hashed and never emitted.
  {
    path: `${CLI}/adapters/src/model/bedrock-converse-fetch.ts`,
    code: "x-amz-security-token:${credentials.sessionToken}",
  },
  // Handshake over a private pipe (fd 3) to the child that needs the secret.
  { path: "packages/connectors/src/substrate-supervision.ts", code: "`${secret}\\n`" },
];

const SOURCE_FILE = /\.(?:ts|tsx|mjs|js)$/;
const LOG_METHODS = new Set(["log", "debug", "info", "warn", "error", "trace"]);
const LOG_OBJECT = /^(?:console|log|logger|\w+(?:Log|Logger))$/;
const LOG_FUNCTION = /^(?:log|onLog|writeLog|logLine|logWarn(?:ing)?|logError|logInfo|logDebug)$/;
// Plural "tokens" is deliberately absent: it names model usage counts.
const SECRET_NAME =
  /(?:token|api_?key|secret|password|passwd|passphrase|bearer|authorization|cookie|credential|credentials|private_?key)$/i;
// `hasToken`, `isSecret` ... are flags about a secret, not the secret.
const FLAG_NAME = /^(?:has|is|needs|requires|supports|with|without|should|can)(?=[A-Z_])/;
// Calls whose result no longer carries the secret they receive.
const SCRUBBING_CALL =
  /^(?:Boolean|(?:redact|mask|sanitize|hash|fingerprint|digest)\w*|sha\d+\w*|(?:has|is)[A-Z]\w*)$/;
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

const isSecretName = (name) => SECRET_NAME.test(name) && !FLAG_NAME.test(name);

function nameOf(node) {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return "";
}

/** Whether evaluating `node` can yield secret material. */
function carriesSecret(node) {
  if (ts.isIdentifier(node)) return isSecretName(node.text);
  if (ts.isPropertyAccessExpression(node)) return isSecretName(node.name.text);
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return ts.isStringLiteralLike(key) ? isSecretName(key.text) : carriesSecret(node.expression);
  }
  if (ts.isCallExpression(node)) {
    const name = nameOf(node.expression);
    if (name === "reveal") return true;
    if (SCRUBBING_CALL.test(name)) return false;
    if (isSecretName(name) || node.arguments.some(carriesSecret)) return true;
    // `apiKey.slice(0, 8)` still leaks part of the key.
    return (
      ts.isPropertyAccessExpression(node.expression) && carriesSecret(node.expression.expression)
    );
  }
  if (ts.isTypeOfExpression(node) || ts.isPrefixUnaryExpression(node)) return false;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return false;
  if (ts.isConditionalExpression(node))
    return carriesSecret(node.whenTrue) || carriesSecret(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (COMPARISONS.has(operator)) return false;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return carriesSecret(node.right);
  }
  if (ts.isPropertyAssignment(node)) return carriesSecret(node.initializer);
  if (ts.isShorthandPropertyAssignment(node)) return isSecretName(node.name.text);
  return ts.forEachChild(node, (child) => carriesSecret(child) || undefined) === true;
}

function isLogCall({ expression }) {
  if (ts.isIdentifier(expression)) return LOG_FUNCTION.test(expression.text);
  if (!ts.isPropertyAccessExpression(expression)) return false;
  const method = expression.name.text;
  const object = nameOf(expression.expression);
  if (method === "write") return object === "stdout" || object === "stderr";
  if (LOG_METHODS.has(method) && LOG_OBJECT.test(object)) return true;
  return LOG_FUNCTION.test(method) && object !== "Math";
}

const isConcatenation = (node) =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
const concatenated = (node) =>
  isConcatenation(node) ? [...concatenated(node.left), ...concatenated(node.right)] : [node];

function interpolatesSecret(node) {
  if (ts.isTemplateExpression(node)) {
    const [first] = node.templateSpans;
    const headerValue =
      node.templateSpans.length === 1 &&
      AUTH_SCHEME.test(node.head.text) &&
      first.literal.text === "";
    return !headerValue && node.templateSpans.some((span) => carriesSecret(span.expression));
  }
  if (!isConcatenation(node) || isConcatenation(node.parent)) return false;
  const parts = concatenated(node);
  if (!parts.some((part) => ts.isStringLiteralLike(part) || ts.isTemplateExpression(part)))
    return false;
  if (parts.length === 2 && ts.isStringLiteralLike(parts[0]) && AUTH_SCHEME.test(parts[0].text))
    return false;
  return parts.some(carriesSecret);
}

const INTERPOLATED = "secret-named value interpolated into a string";

export function scanSource(text, { strict = true, fileName = "source.tsx" } = {}) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const findings = [];
  const add = (node, reason) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    if (!findings.some((f) => f.line === line && f.reason === reason))
      findings.push({ line, reason, code: node.getText(source) });
  };
  const visit = (node) => {
    if (ts.isCallExpression(node) && isLogCall(node)) {
      if (strict) add(node, "logging call in a credential module");
      else if (node.arguments.some(carriesSecret))
        add(node, "secret-named value passed to a logging call");
    }
    const before = findings.length;
    ts.forEachChild(node, visit);
    // A concatenation around an already reported template is the same leak.
    const reportedInside = findings.slice(before).some((f) => f.reason === INTERPOLATED);
    if (!reportedInside && interpolatesSecret(node)) add(node, INTERPOLATED);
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
      const options = { strict: entry.strict ?? false, fileName: file };
      for (const finding of scanSource(readFileSync(file, "utf8"), options)) {
        const allowed =
          finding.reason === INTERPOLATED &&
          ALLOWED_INTERPOLATIONS.find((a) => a.path === path && finding.code.includes(a.code));
        if (allowed) used.add(allowed);
        else problems.push(`${path}:${finding.line}: ${finding.reason}`);
      }
    }
  }
  for (const entry of ALLOWED_INTERPOLATIONS) {
    if (!used.has(entry)) problems.push(`${entry.path}: stale allowed interpolation ${entry.code}`);
  }
  if (problems.length > 0) {
    console.error(`check-no-token-logging: ${problems.length} finding(s)\n${problems.join("\n")}`);
    process.exit(1);
  }
  console.log(`check-no-token-logging: ok (${scanned.size} files)`);
}
