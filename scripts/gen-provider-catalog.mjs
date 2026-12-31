#!/usr/bin/env node
/* eslint-disable max-lines -- provider catalog 生成器需集中维护 catalog 解析、模板映射与模型规则生成的一致口径，拆分后易漂移。 */
/**
 * Provider catalog generator (Tier A: API-key providers on wire APIs KanbanOS already speaks).
 *
 * Input  (MIT, data only):  <omp-dir>/catalog/src/models.json        compact model catalog
 *                           <omp-dir>/catalog/src/compat/rules.json  compiled auth / provider rules
 *                           <omp-dir>/LICENSE, <omp-dir>/catalog/package.json
 * Output (all committed):   config/provider/omp-catalog.generated.json  generated fragment (omp-* templates)
 *                           config/provider/omp-catalog.report.md       what was generated / covered / skipped
 *                           config/provider/omp-provider-coverage.generated.json
 *                                                                       every examined provider: authKind + disposition
 *                           THIRD_PARTY/oh-my-pi/NOTICE.md              MIT notice + upstream commit
 *                           config/provider/kanbanos-builtin.json       omp-* entries merged in (revision bumped)
 *                           config/provider/kanbanos-builtin.test.json  same merge for the test twin
 *
 * Merge rule: every template / template-model rule whose templateId starts with "omp-" is owned by this
 * script. A run drops all of them from the Built-in files and appends the freshly generated ones, so the
 * run is idempotent and never touches hand-written entries. The revision is bumped only when the merged
 * content actually changed.
 *
 * `--check` never writes: it exits 1 when committed output is stale. Without the oh-my-pi reference
 * checkout it can only verify that the Built-in files contain the committed fragment; pass
 * `--require-source` to make a missing checkout a failure (CI jobs that have the reference).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const repositoryRoot = resolve(import.meta.dirname, "..");

const UPSTREAM = Object.freeze({
  name: "oh-my-pi",
  repository: "https://github.com/can1357/oh-my-pi",
  commit: "16d329db66903ffacaf09dbe5855d89d45025f6b",
  license: "MIT",
  // Content pins for the two catalog inputs at UPSTREAM.commit. The checkout in
  // .reference/ carries no .git metadata, so the commit label is verified
  // through the exact bytes it must contain; when a real git checkout is used,
  // its HEAD is verified against the commit as well (see loadSource).
  modelsJsonSha256: "a9e332d2b157bc3e25c288cec84ed859bc5054d64d0ffb58e5c106be4d46b90f",
  rulesJsonSha256: "76d8c767fa572bbfacccfaec0cf37c44f2587cbe910f373fbce50fcc2f3c9b8e",
  licenseSha256: "6ff52a8ec408181e0f769effbdb493cac6df0dcb0841bccdde6ccc04d8d01f6a",
  catalogVersion: "19.6.1",
});
const DEFAULT_OMP_DIR = ".reference/oh-my-pi";
const TEMPLATE_PREFIX = "omp-";
/** 引导页本地端点子表单按这个固定 id 找模板（UI 与 ProviderConfigService 同名常量），不能带 omp- 前缀。 */
const LOCAL_TEMPLATE_ID = "local";
/** 占位的 loopback 端点（Ollama 默认端口）；用户在子表单里填自己的端点。 */
const LOCAL_PLACEHOLDER_BASE_URL = "http://127.0.0.1:11434/v1";
/** Built-in 里由本脚本拥有（每次整体替换）的模板。 */
function isGeneratorOwned(templateId) {
  return templateId.startsWith(TEMPLATE_PREFIX) || templateId === LOCAL_TEMPLATE_ID;
}
/** Model-id substrings that mark non-chat modalities in the upstream catalog. */
const NON_CHAT_ID_MARKERS = Object.freeze([
  "embedding",
  "rerank",
  "transcribe",
  "-tts",
  "tts-",
  "-video",
  "video-",
  "whisper",
  "seedance",
  "dreamina",
  "omnihuman",
  "flux",
  "wan2",
  "happywan",
  "aura-",
  "act_two",
  "-ocr",
  "music",
  "sora-",
  "veo-",
  "runway/",
  "stable-diffusion",
  "-speech",
  "speech-",
  "-image",
  "klingai/",
  "-asr",
  "asr-",
  "-stt",
  "stt-",
  "voicemail",
]);

const OUTPUT_PATHS = Object.freeze({
  fragment: "config/provider/omp-catalog.generated.json",
  report: "config/provider/omp-catalog.report.md",
  coverage: "config/provider/omp-provider-coverage.generated.json",
  loginRules: "config/provider/omp-provider-login.generated.json",
  notice: "THIRD_PARTY/oh-my-pi/NOTICE.md",
});
const MERGE_TARGETS = Object.freeze([
  "config/provider/kanbanos-builtin.json",
  "config/provider/kanbanos-builtin.test.json",
]);
/** Previously committed on-disk catalog used as the emission-order oracle (see reorderStably). */

/** oh-my-pi wire API -> KanbanOS ProviderApiType. Everything else is not executable by KanbanOS today. */
const API_TYPE_BY_OMP_API = new Map([
  ["openai-completions", "openai-chat-completions"],
  ["openai-responses", "openai-responses"],
  ["anthropic-messages", "anthropic-messages"],
  ["google-generative-ai", "google-generative-ai"],
  ["openai-codex-responses", "openai-codex-responses"],
  // SPE-53329 U2e-1: Azure Responses 与 Ollama 兼容面已在适配器接线（specs/provider-onboarding.md）。
  ["azure-openai-responses", "azure-openai-responses"],
  ["ollama-chat", "ollama-chat"],
  // SPE-53329 slice 2: Vertex（ADC bearer）与 Kiro（bearer + event-stream 翻译）已在适配器接线。
  ["google-vertex", "google-vertex"],
  ["kiro-api", "kiro-api"],
  // SPE-53329 slice 3: Bedrock ConverseStream（SigV4）已在适配器接线；凭据录入为 IAM access key（见下）。
  ["bedrock-converse-stream", "bedrock-converse-stream"],
]);
const API_TYPE_META = Object.freeze({
  "openai-chat-completions": { suffix: "chat", label: "Chat Completions" },
  "openai-responses": { suffix: "responses", label: "Responses" },
  "anthropic-messages": { suffix: "messages", label: "Anthropic Messages" },
  "google-generative-ai": { suffix: "gemini", label: "Gemini API" },
  "openai-codex-responses": { suffix: "codex", label: "OpenAI Codex Responses" },
  "azure-openai-responses": { suffix: "azure", label: "Azure OpenAI Responses" },
  "ollama-chat": { suffix: "ollama", label: "Ollama Chat" },
  "google-vertex": { suffix: "vertex", label: "Google Vertex AI" },
  "kiro-api": { suffix: "kiro", label: "Kiro" },
  "bedrock-converse-stream": { suffix: "bedrock", label: "Bedrock Converse" },
});
/** Azure catalog 行不带可用的公开 endpoint（resource 名是运营者环境配置，见 omp resolveAzureConfig）；
 * 模板用占位 host，用户在个人配置里把 your-resource 换成自己的 Azure resource 名后才可校验/调用。 */
const AZURE_PLACEHOLDER_BASE_URL = "https://your-resource.openai.azure.com/openai/v1";
/** Vertex catalog endpoint 带 {location} 模板（GOOGLE_VERTEX_BASE_URL），normalizeBaseUrl 后为 null；
 * 模板用全球端点占位，project/location 由用户登录时录入凭据（或本机 env）给出；x-kanbanos-vertex-* headers 不被当作目的地。 */
const VERTEX_PLACEHOLDER_BASE_URL = "https://aiplatform.googleapis.com";
/** Kiro runtime endpoint 按 region 分 host（runtime.{region}.kiro.dev）；无 region 的模板用 us-east-1 占位，凭据里的 region 决定实际 host。 */
const KIRO_PLACEHOLDER_BASE_URL = "https://runtime.us-east-1.kiro.dev";

/**
 * oh-my-pi provider id -> KanbanOS templates that already serve it. Ids missing from the current
 * Built-in file are ignored, so a stale entry here can never hide a provider.
 */
const COVERED_BY_EXISTING = new Map([
  ["openai", ["openai"]],
  ["anthropic", ["anthropic"]],
  ["xai", ["xai"]],
  ["google", ["google"]],
  ["deepseek", ["deepseek"]],
  ["stepfun", ["stepfun"]],
  ["moonshot", ["moonshot-kimi"]],
  ["openrouter", ["openrouter"]],
  ["siliconflow-cn", ["siliconflow-cn"]],
  [
    "opencode-go",
    ["opencode-go-responses", "opencode-go-messages", "opencode-go-chat", "opencode-go-google"],
  ],
  [
    "opencode-zen",
    ["opencode-zen-responses", "opencode-zen-messages", "opencode-zen-chat", "opencode-zen-google"],
  ],
  ["zai", ["zai-standard-api"]],
  ["zai-coding-plan", ["zai-api"]],
  ["zhipu-coding-plan", ["bigmodel-api"]],
  ["minimax-code", ["minimax"]],
  ["minimax-code-cn", ["minimax-m-plan-cn"]],
  ["kimi-code", ["kimi-code-cn"]],
  ["kimi-code-global", ["kimi-code-intl"]],
  ["xiaomi", ["xiaomi-mimo"]],
  ["alibaba-coding-plan", ["qwen-coding-plan-cn"]],
  ["alibaba-token-plan", ["qwen-token-plan-team-cn"]],
]);

/**
 * Providers that reuse a first-party client id, impersonate a vendor CLI or bridge to an agent runtime.
 * Owner ruling (2026-12-20, import-all): providers whose login KanbanOS implements natively in the auth
 * engine reuse the upstream client id (gitlab-duo, muse-code, xai-oauth, openai-codex,
 * github-copilot, cursor, devin) and are therefore NOT listed here; `classifyAuthBlocker` also checks the declarative
 * native-login bypass before this set. google-ai-ultra stays listed: its OAuth client is approved for
 * oh-my-pi only and its license forbids reuse.
 */
const TIER_D_PROVIDER_IDS = new Set([
  "anthropic-long-lived",
  "openai-codex-device",
  "google-ai-ultra",
  "devin-cli",
  "devin-windsurf",
  "antigravity-cli",
  "factory-droid",
  "qwen-portal",
  "apple",
]);

/** Owner rulings: these providers stay out of the catalog. Their login rules are still generated. */
const DECIDED_OUT = new Map([
  ["antigravity-cli", "first-party client"],
  ["google-ai-ultra", "first-party client"],
  ["cursor", "protobuf agent wire"],
  ["devin", "protobuf agent wire"],
  ["github-copilot", "models need custom headers"],
  ["cloudflare-workers-ai", "workers-ai chat models are not wired"],
  ["gitlab-duo-agent", "Duo Workflow protocol is not implemented"],
  ["web", "search-only provider, no chat models"],
]);

/** 凭据录入（表单直填，无 OAuth 跳转）的登录：按 env hook 或 provider id 识别。 */
const CREDENTIAL_ENTRY_ENV_HOOKS = new Set([
  "aws-bedrock",
  "aws-bedrock-mantle",
  "google-vertex-adc",
]);
const CREDENTIAL_ENTRY_PROVIDER_IDS = new Set(["azure", "kiro"]);

const REASON_TITLES = Object.freeze({
  "decided-out": "Decided out by owner ruling",
  "first-party-client":
    "Agent bridge or first-party client impersonation (Tier D, excluded by policy)",
  "oauth-login": "OAuth authorization-code login (Tier C, needs a new access type)",
  "device-login": "Device-code login (Tier C, needs a new access type)",
  "custom-login": "Custom or hook-based login (Tier C)",
  keyless: "Keyless, local or optional-key endpoints (needs an optional-key access type)",
  "credential-hook": "Credentials resolved by a cloud hook (Tier B: bedrock, vertex, azure style)",
  "structured-credential": "Structured multi-field credential (Tier B)",
  "no-credential-source": "No credential source declared",
  disabled: "Disabled upstream",
  "no-auth-policy": "No auth policy in the upstream rules",
  "no-models": "No bundled chat models (search or utility credentials, discovery-only providers)",
  "no-eligible-models": "No model on a supported wire API with a usable public endpoint",
});
const REASON_ORDER = Object.freeze(Object.keys(REASON_TITLES));

const DEFAULT_MAX_OUTPUT_TOKENS = 128000;
const JSON_PRINT_WIDTH = 100;

const HELP = `Usage: node scripts/gen-provider-catalog.mjs [options]

Generates config/provider/omp-catalog.generated.json, omp-catalog.report.md,
omp-provider-coverage.generated.json (the per-provider import ledger),
THIRD_PARTY/oh-my-pi/NOTICE.md and merges the omp-* templates into
config/provider/kanbanos-builtin(.test).json.

Options:
  --check            Do not write; exit 1 if committed output is stale
  --omp-dir <path>   oh-my-pi checkout (default: ${DEFAULT_OMP_DIR})
  --require-source   With --check: fail when the oh-my-pi checkout is missing
  --require-complete With --check: also fail while any login-required provider is not yet imported
                     or any enabled template model does not resolve to a complete model config
  -h, --help         Show this help
`;

// ---------------------------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------------------------

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function positiveInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : undefined;
}

/** Plain-JSON round trip: drops undefined values so generated data compares equal to parsed files. */
function toPlainJson(value) {
  return JSON.parse(JSON.stringify(value));
}

async function readTextIfExists(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeText(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

function normalizeMarkdown(text) {
  // Formatters re-wrap tables and pad separators; compare content, not layout.
  return text.replace(/\r\n/g, "\n").replace(/-{3,}/g, "---").replace(/\s+/g, " ").trim();
}

/**
 * Prettier-like JSON: objects always expanded, primitive arrays inline when they fit.
 * Layout is cosmetic: the repository formatter (`pnpm fmt`) is authoritative and --check compares data.
 */
function formatJson(value, indent = "", lead = 0) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const next = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((entry) => entry === null || typeof entry !== "object")) {
      const inline = `[${value.map((entry) => JSON.stringify(entry)).join(", ")}]`;
      if (lead + inline.length + 1 <= JSON_PRINT_WIDTH) return inline;
    }
    const items = value.map((entry) => `${next}${formatJson(entry, next, next.length)}`);
    return `[\n${items.join(",\n")}\n${indent}]`;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return "{}";
  const members = keys.map((key) => {
    const prefix = `${next}${JSON.stringify(key)}: `;
    return `${prefix}${formatJson(value[key], next, prefix.length)}`;
  });
  return `{\n${members.join(",\n")}\n${indent}}`;
}

function formatJsonFile(value) {
  return `${formatJson(value)}\n`;
}

// ---------------------------------------------------------------------------------------------
// oh-my-pi compact catalog decoding (mirrors catalog/src/model-catalog-format.ts, version 1)
// ---------------------------------------------------------------------------------------------

function openCatalog(data) {
  if (
    !isRecord(data) ||
    data.version !== 1 ||
    !Array.isArray(data.keys) ||
    !Array.isArray(data.nodes) ||
    !Array.isArray(data.booleanShapes) ||
    !Array.isArray(data.providers)
  ) {
    throw new Error("Unsupported oh-my-pi models.json layout (expected compact catalog version 1)");
  }
  return { data, cache: new Map() };
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function decodeValue(catalog, value) {
  // References are one-element arrays; everything else is a JSON scalar. [-1] is an explicit undefined.
  if (!Array.isArray(value)) return value;
  const id = value[0];
  if (id === -1) return undefined;
  if (catalog.cache.has(id)) return catalog.cache.get(id);
  const node = catalog.data.nodes[id];
  if (!Array.isArray(node)) throw new Error(`Invalid catalog node reference: ${String(id)}`);
  let result;
  if (node[0] === 1) {
    result = node[1].map((entry) => decodeValue(catalog, entry));
  } else {
    result = {};
    decodeObjectInto(catalog, result, node);
  }
  catalog.cache.set(id, result);
  return result;
}

function decodeObjectInto(catalog, target, node) {
  const properties = node[1];
  for (let index = 0; index < properties.length; index += 2) {
    setOwn(
      target,
      catalog.data.keys[properties[index]],
      decodeValue(catalog, properties[index + 1]),
    );
  }
  const shape = catalog.data.booleanShapes[node[2]] ?? [];
  const masks = node[3] ?? [];
  for (let index = 0; index < shape.length; index += 1) {
    const word = masks[index >>> 5] ?? 0;
    setOwn(target, catalog.data.keys[shape[index]], ((word >>> (index % 32)) & 1) !== 0);
  }
}

/** Materializes one provider's model rows. Compat deltas are intentionally ignored. */
function decodeProviderModels(catalog, providerRow) {
  const encodedConstants = providerRow[1];
  const rows = providerRow[2];
  const constants = decodeValue(catalog, encodedConstants);
  const models = [];
  for (const row of rows) {
    const id = row[0];
    const encoded = row[1];
    if (!Array.isArray(encoded) || typeof encoded[0] !== "number" || encoded[0] < 0) {
      throw new Error(`Invalid compact model row: ${String(id)}`);
    }
    const node = catalog.data.nodes[encoded[0]];
    if (!Array.isArray(node) || node[0] !== 0) {
      throw new Error(`Invalid compact model row: ${String(id)}`);
    }
    const model = { id, ...(isRecord(constants) ? constants : {}) };
    decodeObjectInto(catalog, model, node);
    models.push(model);
  }
  return models;
}

// ---------------------------------------------------------------------------------------------
// source loading
// ---------------------------------------------------------------------------------------------

/** Returns null when the checkout is absent; throws when it is present but incomplete. */
async function loadSource(ompDir) {
  const root = resolve(repositoryRoot, ompDir);
  const files = {
    models: resolve(root, "catalog/src/models.json"),
    rules: resolve(root, "catalog/src/compat/rules.json"),
    license: resolve(root, "LICENSE"),
    packageJson: resolve(root, "catalog/package.json"),
  };
  const entries = await Promise.all(
    Object.entries(files).map(async ([key, path]) => [key, path, await readTextIfExists(path)]),
  );
  const missing = entries.filter(([, , text]) => text === null).map(([, path]) => path);
  if (missing.length === entries.length) return null;
  if (missing.length > 0) {
    throw new Error(`Incomplete oh-my-pi checkout at ${root}; missing: ${missing.join(", ")}`);
  }
  const text = Object.fromEntries(entries.map(([key, , content]) => [key, content]));
  const rules = JSON.parse(text.rules);
  if (!isRecord(rules) || !isRecord(rules.auth) || !Array.isArray(rules.auth.providers)) {
    throw new Error("Unsupported oh-my-pi rules.json layout (expected auth.providers[])");
  }
  const digests = { models: sha256(text.models), rules: sha256(text.rules) };
  // Provenance: the report, the fragment and THIRD_PARTY/NOTICE.md all label this
  // source with UPSTREAM.commit and UPSTREAM.license, so verify both before any
  // output is produced — the pinned content digests in every environment, the
  // LICENSE text, and the git HEAD when the checkout carries .git metadata.
  if (digests.models !== UPSTREAM.modelsJsonSha256 || digests.rules !== UPSTREAM.rulesJsonSha256) {
    throw new Error(
      `oh-my-pi checkout at ${root} does not match pinned upstream commit ${UPSTREAM.commit} ` +
        `(models.json sha256 ${digests.models}, rules.json sha256 ${digests.rules})`,
    );
  }
  const licenseText = text.license.replace(/\r\n/g, "\n").trimEnd();
  if (!licenseText.includes("MIT License") || sha256(licenseText) !== UPSTREAM.licenseSha256) {
    throw new Error(`oh-my-pi LICENSE at ${root} does not match the pinned MIT License text`);
  }
  const catalogVersion = String(JSON.parse(text.packageJson).version ?? "unknown");
  if (catalogVersion !== UPSTREAM.catalogVersion) {
    throw new Error(
      `oh-my-pi catalog version ${catalogVersion} does not match pinned ${UPSTREAM.catalogVersion}`,
    );
  }
  const gitHead = await readGitHead(root);
  if (gitHead !== null && gitHead !== UPSTREAM.commit) {
    throw new Error(
      `oh-my-pi checkout at ${root} is at commit ${gitHead}, expected ${UPSTREAM.commit}`,
    );
  }
  return {
    root,
    catalogVersion,
    models: JSON.parse(text.models),
    rules,
    license: licenseText,
    digests,
  };
}

/** HEAD commit of a git checkout, or null when it carries no usable .git metadata. */
async function readGitHead(root) {
  // Only trust rev-parse when the checkout has its own .git: without one, git
  // walks up and reports the KanbanOS repository's HEAD instead.
  const hasOwnGit = await stat(resolve(root, ".git")).then(
    () => true,
    () => false,
  );
  if (!hasOwnGit) return null;
  try {
    const { stdout } = await new Promise((resolvePromise, rejectPromise) => {
      execFile("git", ["-C", root, "rev-parse", "HEAD"], (error, out) =>
        error ? rejectPromise(error) : resolvePromise({ stdout: out }),
      );
    });
    const head = stdout.trim();
    return /^[0-9a-f]{40}$/.test(head) ? head : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// provider analysis
// ---------------------------------------------------------------------------------------------

function isLocalHostname(hostname) {
  // A trailing dot is a fully-qualified spelling of the same host
  // ("localhost.", "127.0.0.1."): strip it before any comparison.
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) return true;
  if (host === "0.0.0.0") return true;
  if (host.includes(":")) {
    // IPv6 literal (URL hostnames arrive bracket-stripped in practice, but be
    // liberal): loopback, unspecified, link-local fe80::/10 and unique-local
    // fc00::/7 are never public endpoints. Ranges are compared numerically —
    // hextets are not fixed-width strings.
    const v6 = host.replace(/^\[|\]$/g, "");
    if (v6 === "::1" || v6 === "0:0:0:0:0:0:0:1" || v6 === "::") return true;
    // IPv4-mapped forms (::ffff:127.0.0.1, ::ffff:7f00:1) inherit the IPv4 verdict.
    const mapped = /^::ffff:(.+)$/.exec(v6);
    if (mapped) {
      const tail = mapped[1];
      if (tail.includes(".")) return isLocalHostname(tail);
      const hexParts = tail.split(":");
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isLocalHostname(
            `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
          );
        }
      }
      return true;
    }
    const firstHextet = parseInt(v6.split(":")[0] ?? "", 16);
    if (Number.isFinite(firstHextet)) {
      if (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) return true;
      if (firstHextet >= 0xfc00 && firstHextet <= 0xfdff) return true;
    }
    return false;
  }
  // A single-label hostname resolves inside the local network by definition.
  // (Checked after the IPv6 branch: canonical IPv6 literals contain no dots.)
  if (!host.includes(".")) return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!octets) return false;
  const first = Number(octets[1]);
  const second = Number(octets[2]);
  return (
    first === 10 ||
    first === 127 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 169 && second === 254) ||
    // CGNAT shared address space, benchmarking, documentation ranges, reserved.
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 198 && (second === 18 || second === 19)) ||
    /^192\.0\.2\./.test(host) ||
    /^198\.51\.100\./.test(host) ||
    /^203\.0\.113\./.test(host) ||
    first >= 240
  );
}

/** Public https endpoint without credentials, query or placeholders; null otherwise. */
// Credential-carried path tokens (Cloudflare AI Gateway): substituted at login materialization
// from credential metadata, so the template keeps the literal tokens. Sentinels are swapped back
// after URL parsing so the canonical form retains the tokens for grouping and template output.
// Sentinel collision with a literal upstream segment of the same name would corrupt that
// segment on restore; the ckt* names are chosen to not occur in real catalog URLs.
const BASE_URL_PLACEHOLDER_TOKENS = [
  ["<account>", "cktaccountplaceholder"],
  ["<gateway>", "cktgatewayplaceholder"],
  ["{region}", "cktregionplaceholder"],
];

function normalizeBaseUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  let candidate = trimmed;
  for (const [token, sentinel] of BASE_URL_PLACEHOLDER_TOKENS) {
    candidate = candidate.split(token).join(sentinel);
  }
  if (candidate.length === 0 || /[{}<>$\s]/.test(candidate)) return null;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (isLocalHostname(url.hostname)) return null;
  // Canonical form: URL has already lowercased scheme/host and dropped the
  // default port; additionally drop a trailing dot on the host so differently
  // spelled spellings of one endpoint share one form (path case is preserved —
  // paths are case-sensitive).
  if (url.hostname.endsWith(".")) {
    url.hostname = url.hostname.slice(0, -1);
  }
  let href = url.href.replace(/\/+$/, "");
  for (const [token, sentinel] of BASE_URL_PLACEHOLDER_TOKENS) {
    href = href.split(sentinel).join(token);
  }
  return href;
}

function normalizeManageUrl(value) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    // Same policy as normalizeBaseUrl: a management URL shipped in the catalog
    // must be a public https URL without embedded credentials, query or
    // fragment — never a local/private address.
    if (url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    if (isLocalHostname(url.hostname)) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function endpointKey(apiType, baseUrl) {
  // The base URL is canonical (lowercase host, no trailing dot, no default port);
  // only the scheme/host part is case-folded here — the path keeps its case.
  // Anthropic spellings are NOT folded: existing templates keep the upstream
  // spelling verbatim (e.g. https://api.anthropic.com/v1) because the consuming
  // runtimes append only /messages, so ".../v1" and the bare root are genuinely
  // different endpoints.
  const key = baseUrl
    .replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]+)/i, (origin) => origin.toLowerCase())
    .replace(/\/+$/, "");
  return `${apiType}\n${key}`;
}

function envVarsOf(auth, providerRule) {
  if (auth && isRecord(auth.env) && Array.isArray(auth.env.vars)) return [...auth.env.vars];
  if (providerRule && Array.isArray(providerRule.envVars)) return [...providerRule.envVars];
  return [];
}

function createRowSkips() {
  return {
    nonChat: 0,
    wireModelId: 0,
    customHeaders: 0,
    nativeAuth: 0,
    badEndpoint: 0,
    duplicateEndpoint: 0,
    unsupportedApi: new Map(),
  };
}

function describeRowSkips(skips) {
  const parts = [];
  if (skips.nonChat > 0) parts.push(`${skips.nonChat} non-chat runner kind`);
  if (skips.wireModelId > 0) parts.push(`${skips.wireModelId} wire-id alias`);
  if (skips.customHeaders > 0) parts.push(`${skips.customHeaders} need custom headers`);
  if (skips.nativeAuth > 0) parts.push(`${skips.nativeAuth} need native cloud auth`);
  if (skips.badEndpoint > 0) parts.push(`${skips.badEndpoint} without a public https endpoint`);
  if (skips.duplicateEndpoint > 0) {
    parts.push(`${skips.duplicateEndpoint} on an endpoint an existing template already serves`);
  }
  for (const [api, count] of [...skips.unsupportedApi].sort((a, b) => compareStrings(a[0], b[0]))) {
    parts.push(`${count} on unsupported API \`${api}\``);
  }
  return parts.join(", ");
}

/**
 * Login 规则里引用的 hook 名（口径与 packages/shared/src/providerLoginRules.ts 的
 * collectLoginRuleHooks 一致）：custom login hook、afterExchange、端点 url hook。
 */
/** 只清理本地缓存、不改变凭据也不参与流程的 oh-my-pi hook(与 shared PROVIDER_LOGIN_INERT_HOOKS 同一份名单)。 */
const INERT_LOGIN_HOOKS = new Set(["gitlab-duo-clear-cache"]);
/** KanbanOS 登录引擎原生执行的 afterExchange hook(与 shared PROVIDER_LOGIN_NATIVE_AFTER_EXCHANGE_HOOKS 同一份名单)。 */
const NATIVE_AFTER_EXCHANGE_HOOKS = new Set([
  "muse-code-key",
  "openai-codex-profile",
  "devin-identity",
]);
/** KanbanOS 登录引擎原生解析的 token 端点 hook(与 shared PROVIDER_LOGIN_NATIVE_TOKEN_ENDPOINT_HOOKS 同一份名单)。 */
const NATIVE_TOKEN_ENDPOINT_HOOKS = new Set(["xai-token-endpoint"]);
/** KanbanOS 登录引擎原生实现的 custom login hook(与 shared PROVIDER_LOGIN_NATIVE_CUSTOM_HOOKS 同一份名单)。 */
const NATIVE_CUSTOM_LOGIN_HOOKS = new Set([
  "kilo",
  "mistral-vibe-sign-in",
  "snowflake",
  "github-copilot",
  "cursor",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
]);
function loginRuleHooks(login) {
  if (!isRecord(login)) return [];
  const hooks = new Set();
  const add = (value) => {
    const hook = typeof value === "string" && value.trim() ? value.trim() : undefined;
    if (hook !== undefined && !INERT_LOGIN_HOOKS.has(hook)) hooks.add(hook);
  };
  if (typeof login.hook === "string" && NATIVE_CUSTOM_LOGIN_HOOKS.has(login.hook.trim())) {
    // 引擎原生实现这个 custom login(例如 kilo 设备授权流)。
  } else {
    add(login.hook);
  }
  if (
    typeof login.afterExchange === "string" &&
    NATIVE_AFTER_EXCHANGE_HOOKS.has(login.afterExchange.trim())
  ) {
    // 引擎原生执行这个后置步骤(例如 muse-code-key 换 Model API key)。
  } else {
    add(login.afterExchange);
  }
  for (const endpoint of ["authorizeUrl", "device", "token"]) {
    const block = login[endpoint];
    if (!isRecord(block)) continue;
    add(block.hook);
    if (!isRecord(block.url)) continue;
    if (
      endpoint === "token" &&
      typeof block.url.hook === "string" &&
      NATIVE_TOKEN_ENDPOINT_HOOKS.has(block.url.hook.trim())
    ) {
      // 引擎原生解析 token 端点(例如 xai-token-endpoint 走 OIDC discovery)。
      continue;
    }
    add(block.url.hook);
  }
  return [...hooks].sort();
}

/**
 * 声明式登录（oauth-code / device-code 且不引用任何 hook）：KanbanOS 的登录引擎可以直接执行，
 * 因此生成带 loginKind 的模板，而不是按 login-required 跳过。
 */
function declarativeLoginKind(auth) {
  const login = isRecord(auth?.login) ? auth.login : undefined;
  if (
    CREDENTIAL_ENTRY_PROVIDER_IDS.has(auth?.id) ||
    (!login && isRecord(auth?.env) && CREDENTIAL_ENTRY_ENV_HOOKS.has(auth.env.hook))
  ) {
    return "credential-entry";
  }
  if (!login) return undefined;
  // 原生 custom login(如 kilo 设备授权流)按 device-code 记 loginKind：用户码 + 验证 URL + 轮询。
  if (login.kind === "custom") {
    const hook = typeof login.hook === "string" ? login.hook.trim() : "";
    if (NATIVE_CUSTOM_LOGIN_HOOKS.has(hook) && loginRuleHooks(login).length === 0) {
      // snowflake 是账号 OAuth(回调+粘贴),其余原生 custom(kilo/mistral)是设备/轮询形。
      return hook === "snowflake" ? "oauth-code" : "device-code";
    }
    return undefined;
  }
  if (login.kind !== "oauth-code" && login.kind !== "device-code") return undefined;
  return loginRuleHooks(login).length === 0 ? login.kind : undefined;
}

function classifyAuthBlocker(providerId, auth, providerRule) {
  if (!auth) return { reason: "no-auth-policy", detail: "" };
  if (auth.disabled !== undefined) return { reason: "disabled", detail: String(auth.disabled) };
  const login = isRecord(auth.login) ? auth.login : undefined;
  // 声明式登录（无 hook）由 KanbanOS 登录引擎直接执行：生成带 loginKind 的模板（规格 provider-onboarding）。
  if (declarativeLoginKind(auth) !== undefined) return null;
  // Owner ruling 2026-12-19: import every live provider. A Tier-D provider that authenticates with a pasted
  // API key (login kind api-key, e.g. qwen-portal) is an ordinary API-key provider; only first-party client
  // impersonation / CLI bridge logins stay excluded by policy.
  if (TIER_D_PROVIDER_IDS.has(providerId) && login?.kind !== "api-key") {
    return { reason: "first-party-client", detail: login ? `login: ${login.kind}` : "" };
  }
  if (login && login.kind !== "api-key") {
    if (login.kind === "oauth-code") return { reason: "oauth-login", detail: "" };
    if (login.kind === "device-code") return { reason: "device-login", detail: "" };
    if (login.kind === "none") return { reason: "keyless", detail: "login: none" };
    return { reason: "custom-login", detail: `login: ${String(login.kind)}` };
  }
  if (auth.allowsMissingApiKey === true) return { reason: "keyless", detail: "key optional" };
  if (isRecord(auth.env) && typeof auth.env.hook === "string") {
    return { reason: "credential-hook", detail: `hook: ${auth.env.hook}` };
  }
  if (auth.apiKeyFormat === "structured") return { reason: "structured-credential", detail: "" };
  if (auth.deviceBound === true) return { reason: "custom-login", detail: "device-bound" };
  if (!login && envVarsOf(auth, providerRule).length === 0) {
    return { reason: "no-credential-source", detail: "" };
  }
  return null;
}

function buildModelConfig(model) {
  const contextWindow = positiveInt(model.contextWindow);
  const input = Array.isArray(model.input) ? model.input : ["text"];
  const properties = {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    inputFormat: {
      supportsText: true,
      supportsImage: input.includes("image"),
      supportsAudio: input.includes("audio"),
    },
    ...(model.supportsTools === false ? { supportsToolCall: false } : {}),
  };
  // Output cannot exceed the context window: use it as the cap when the catalog
  // has no explicit limit, and clamp an explicit limit that exceeds it.
  let maxOutput = positiveInt(model.maxTokens);
  if (
    maxOutput === undefined &&
    contextWindow !== undefined &&
    contextWindow < DEFAULT_MAX_OUTPUT_TOKENS
  ) {
    maxOutput = contextWindow;
  }
  if (maxOutput !== undefined && contextWindow !== undefined && maxOutput > contextWindow) {
    maxOutput = contextWindow;
  }
  const optionSpecs = {
    ...(maxOutput === undefined ? {} : { maxOutputTokens: { max: maxOutput } }),
    // Non-reasoning models must not receive thinking parameters: pin the only level to "disabled"
    // with an empty option map. Reasoning models inherit the API-type maps of the Built-in rules.
    ...(model.reasoning === true ? {} : { reasoningLevel: { values: ["disabled"], map: "{}" } }),
  };
  return {
    properties,
    ...(Object.keys(optionSpecs).length > 0 ? { optionSpecs } : {}),
  };
}

function orderModelIds(models, defaultModel) {
  const ids = models.map((model) => model.id).sort(compareStrings);
  if (typeof defaultModel === "string" && ids.includes(defaultModel)) {
    return [defaultModel, ...ids.filter((id) => id !== defaultModel)];
  }
  return ids;
}

function sanitizeTemplateId(raw) {
  return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
}

/** `local` 上游只有语音 seed 模型，引导页需要的是一个用户自填端点与模型的空模板。 */
function localProvider(name) {
  const apiType = "openai-chat-completions";
  const baseUrl = LOCAL_PLACEHOLDER_BASE_URL;
  return {
    summary: {
      providerId: LOCAL_TEMPLATE_ID,
      name,
      status: "generated",
      envVars: [],
      templates: [{ templateId: LOCAL_TEMPLATE_ID, name, apiType, baseUrl, modelCount: 0 }],
      rowSkips: "",
    },
    templateRules: [
      {
        templateId: LOCAL_TEMPLATE_ID,
        templateNameMap: { "zh-CN": "本地模型服务", "en-US": "Local model server" },
        config: {
          access: { type: "api-key" },
          api: { type: apiType, baseUrl },
          builtinModelIds: [],
        },
      },
    ],
    templateModelRules: [],
  };
}

/** Kiro 的模型清单按账号动态下发，上游不打包；只导入规则里声明的 defaultModel（`auto`）。 */
function kiroSeedModels(providerRule) {
  const id = providerRule?.defaultModel;
  if (typeof id !== "string" || id === "") return [];
  return [
    { id, api: "kiro-api", kind: "chat", baseUrl: KIRO_PLACEHOLDER_BASE_URL, input: ["text"] },
  ];
}

/**
 * Discovery-default providers (Wave 4 slice W4-1): api-key providers whose
 * models exist upstream only via live discovery (dynamicModelsAuthoritative
 * with no bundled rows in the pinned models.json), so the catalog import used
 * to skip them as no-models. Each row below cites the pinned-source evidence
 * for its endpoint: the provider login validation URL in the pinned
 * rules.json (auth.providers[].login.validate.url), which is the provider
 * OpenAI-compatible /v1/models endpoint; the template baseUrl is that
 * endpoint's /v1 root. The seed roster is the single defaultModel the
 * pinned rules declare; users add further models via personal configs, and
 * live-discovery parity is future work.
 */
const DISCOVERY_DEFAULT_PROVIDERS = new Map([
  // validate: https://api.siliconflow.com/v1/models
  ["siliconflow", { api: "openai-completions", baseUrl: "https://api.siliconflow.com/v1" }],
  // validate: https://hyper.charm.land/v1/credits (same /v1 root as the chat API)
  ["charm-hyper", { api: "openai-completions", baseUrl: "https://hyper.charm.land/v1" }],
  // validate: https://api.singularityapi.dev/v1/models
  [
    "singularityapi-dev",
    { api: "openai-completions", baseUrl: "https://api.singularityapi.dev/v1" },
  ],
  // validate: https://api.singularityapi.tech/v1/models
  [
    "singularityapi-tech",
    { api: "openai-completions", baseUrl: "https://api.singularityapi.tech/v1" },
  ],
]);

function discoveryDefaultSeedModels(providerId, providerRule) {
  const entry = DISCOVERY_DEFAULT_PROVIDERS.get(providerId);
  if (entry === undefined) return [];
  const id = providerRule?.defaultModel;
  if (typeof id !== "string" || id === "") return [];
  return [{ id, api: entry.api, kind: "chat", baseUrl: entry.baseUrl, input: ["text"] }];
}

/**
 * Local engines (Wave 4 slice W4-2): api-key providers in the pinned catalog
 * whose models exist upstream only via live discovery against a self-hosted
 * endpoint (no bundled rows in the pinned models.json), so the catalog import
 * used to skip them as no-models. Their endpoints are the user's own local
 * servers, so — following the `local` template precedent — the template
 * carries the engine's pinned-source default local base URL with an EMPTY
 * builtin roster: the models a local engine serves are whatever the user has
 * loaded, the pinned defaultModel names a hosted alias for the gateway
 * engines rather than a model the endpoint bundles, and live-discovery parity
 * is future work. Each row cites the pinned-source evidence for its endpoint.
 */
const LOCAL_ENGINE_PROVIDERS = new Map([
  // Pinned provider-models: normalizeOllamaBaseUrl defaults the base URL to
  // http://127.0.0.1:11434 and the OpenAI surface appends /v1 — the same
  // placeholder the `local` template already uses (LOCAL_PLACEHOLDER_BASE_URL).
  ["ollama", { baseUrl: "http://127.0.0.1:11434/v1" }],
  // Pinned provider-models/openai-compat.ts: LM_STUDIO_BASE_URL default is
  // "http://127.0.0.1:1234/v1".
  ["lm-studio", { baseUrl: "http://127.0.0.1:1234/v1" }],
  // Pinned auth login instructions: "(default base URL: http://127.0.0.1:8000/v1)".
  ["vllm", { baseUrl: "http://127.0.0.1:8000/v1" }],
  // Pinned auth login instructions: "default base URLs: http://127.0.0.1:8080,
  // then http://127.0.0.1:9931" — the template takes the first, spelled with
  // the OpenAI-compatible /v1 root the other local engine templates use.
  ["llama.cpp", { baseUrl: "http://127.0.0.1:8080/v1" }],
  // Pinned auth login instructions: "Run LiteLLM proxy (default
  // http://localhost:4000/v1; set LITELLM_BASE_URL to customize it)".
  ["litellm", { baseUrl: "http://localhost:4000/v1" }],
  // Pinned auth login instructions: "Run a Bifrost gateway (default
  // http://localhost:8080/v1; set BIFROST_BASE_URL to customize it)".
  ["bifrost", { baseUrl: "http://localhost:8080/v1" }],
]);

function localEngineProvider(providerId, name, auth, providerRule) {
  const apiType = "openai-chat-completions";
  const baseUrl = LOCAL_ENGINE_PROVIDERS.get(providerId).baseUrl;
  const templateId = sanitizeTemplateId(`${TEMPLATE_PREFIX}${providerId}`);
  const manageUrl =
    isRecord(auth?.login) && auth.login.kind === "api-key"
      ? normalizeManageUrl(auth.login.authUrl)
      : undefined;
  return {
    summary: {
      providerId,
      name,
      status: "generated",
      envVars: envVarsOf(auth, providerRule),
      templates: [{ templateId, name, apiType, baseUrl, modelCount: 0 }],
      rowSkips: "",
    },
    templateRules: [
      {
        templateId,
        templateNameMap: { "zh-CN": name, "en-US": name },
        config: {
          access: {
            type: "api-key",
            ...(manageUrl === undefined ? {} : { apiKeyManagementUrl: manageUrl }),
          },
          api: { type: apiType, baseUrl },
          builtinModelIds: [],
        },
      },
    ],
    templateModelRules: [],
  };
}

function analyzeProvider({
  providerId,
  auth,
  providerRule,
  models,
  existingTemplateIds,
  existingEndpoints,
  generatedEndpoints,
  usedTemplateIds,
}) {
  const name = typeof auth?.name === "string" && auth.name.trim() ? auth.name.trim() : providerId;
  const skipped = (reason, detail = "") => ({
    summary: { providerId, name, status: "skipped", reason, detail },
    templateRules: [],
    templateModelRules: [],
  });

  const coveredIds = (COVERED_BY_EXISTING.get(providerId) ?? []).filter((id) =>
    existingTemplateIds.has(id),
  );
  if (coveredIds.length > 0) {
    return {
      summary: { providerId, name, status: "covered", templates: coveredIds },
      templateRules: [],
      templateModelRules: [],
    };
  }
  if (DECIDED_OUT.has(providerId)) return skipped("decided-out", DECIDED_OUT.get(providerId));
  if (providerId === LOCAL_TEMPLATE_ID) return localProvider(name);
  if (models.length === 0 && LOCAL_ENGINE_PROVIDERS.has(providerId)) {
    // A hand-written or earlier template already carrying this id wins; the
    // provider then falls through to the ordinary no-models skip rather than
    // emitting a duplicate template id.
    const engineTemplateId = sanitizeTemplateId(`${TEMPLATE_PREFIX}${providerId}`);
    if (!usedTemplateIds.has(engineTemplateId) && !existingTemplateIds.has(engineTemplateId)) {
      usedTemplateIds.add(engineTemplateId);
      return localEngineProvider(providerId, name, auth, providerRule);
    }
  }
  const roster =
    models.length === 0
      ? providerId === "kiro"
        ? kiroSeedModels(providerRule)
        : discoveryDefaultSeedModels(providerId, providerRule)
      : models;
  if (roster.length === 0) return skipped("no-models");
  const blocker = classifyAuthBlocker(providerId, auth, providerRule);
  if (blocker) return skipped(blocker.reason, blocker.detail);
  const declarativeKind = declarativeLoginKind(auth);

  const skips = createRowSkips();
  const groups = new Map();
  const duplicateOf = new Set();
  const nativeAuthApis = Array.isArray(auth.nativeAuthApis) ? auth.nativeAuthApis : [];
  for (const model of roster) {
    if (model.kind !== undefined && model.kind !== "chat") {
      skips.nonChat += 1;
      continue;
    }
    if (NON_CHAT_ID_MARKERS.some((marker) => model.id.toLowerCase().includes(marker))) {
      // Modality is spelled in the model id for the gateway catalogs: embedding,
      // rerank, transcription, TTS, video and media-generation families are not
      // chat models even when the row publishes a context window (the upstream
      // rules apply the same idea in their per-provider exclude lists). Markers
      // are chosen against the pinned catalog: every match is a media model —
      // deliberately NOT bare "audio"/"image"/"kling", which also match chat
      // models (gpt-4o-audio-preview, inkling).
      skips.nonChat += 1;
      continue;
    }
    if (
      model.kind === undefined &&
      (!isRecord(model.identity) || model.identity.class === "unknown") &&
      positiveInt(model.contextWindow) === undefined &&
      positiveInt(model.maxTokens) === undefined
    ) {
      // Rows in this catalog carry no kind. Media-generation rows (video, voice,
      // image) are identifiable by the absence of every chat signal: the upstream
      // identity classifier leaves them "unknown" and they publish neither a
      // context window nor an output limit. Importing them as chat models would
      // list e.g. wan2.2 video and aura-2 voice models as chat builtinModelIds.
      skips.nonChat += 1;
      continue;
    }
    if (typeof model.requestModelId === "string" && model.requestModelId !== model.id) {
      skips.wireModelId += 1;
      continue;
    }
    if (isRecord(model.headers) && Object.keys(model.headers).length > 0) {
      skips.customHeaders += 1;
      continue;
    }
    const api = typeof model.api === "string" ? model.api : "(none)";
    const apiType = API_TYPE_BY_OMP_API.get(api);
    if (apiType === undefined) {
      skips.unsupportedApi.set(api, (skips.unsupportedApi.get(api) ?? 0) + 1);
      continue;
    }
    // bedrock-mantle 例外：凭据录入的 bearer token 走通用 openai-responses 客户端即可（oh-my-pi 同样有 bearer 分支）。
    // amazon-bedrock 例外：凭据录入的 IAM access key 走 SigV4 ConverseStream fetch shim（见 bedrock-converse-fetch）。
    if (
      nativeAuthApis.includes(api) &&
      providerId !== "bedrock-mantle" &&
      providerId !== "amazon-bedrock"
    ) {
      skips.nativeAuth += 1;
      continue;
    }
    let baseUrl = normalizeBaseUrl(model.baseUrl);
    // ollama-chat 的 catalog endpoint 是裸 origin（如 https://ollama.com）；KanbanOS 的
    // openai-compatible wire 在 baseUrl 后拼 /chat/completions，模板 baseUrl 必须带 /v1。
    if (baseUrl !== null && apiType === "ollama-chat" && new URL(baseUrl).pathname === "/") {
      baseUrl = `${baseUrl}/v1`;
    }
    if (baseUrl === null && apiType === "azure-openai-responses") {
      baseUrl = AZURE_PLACEHOLDER_BASE_URL;
    }
    if (baseUrl === null && apiType === "google-vertex") {
      baseUrl = VERTEX_PLACEHOLDER_BASE_URL;
    }
    if (baseUrl === null && apiType === "kiro-api") {
      baseUrl = KIRO_PLACEHOLDER_BASE_URL;
    }
    if (baseUrl === null) {
      skips.badEndpoint += 1;
      continue;
    }
    const existing =
      existingEndpoints.get(endpointKey(apiType, baseUrl)) ??
      generatedEndpoints.get(endpointKey(apiType, baseUrl));
    if (existing !== undefined) {
      skips.duplicateEndpoint += 1;
      duplicateOf.add(existing);
      continue;
    }
    // Group by the canonical endpoint key (canonical origin, trailing-slash
    // trimmed; path spelling — including a trailing /v1 — is significant),
    // matching the duplicate detection above: rows that spell the same endpoint
    // differently only in origin casing, default port or host dot collapse into
    // one template group.
    const key = endpointKey(apiType, baseUrl);
    let group = groups.get(key);
    if (!group) {
      group = { apiType, baseUrl, models: [] };
      groups.set(key, group);
    }
    group.models.push(model);
  }

  if (groups.size === 0) {
    if (duplicateOf.size > 0) {
      return {
        summary: {
          providerId,
          name,
          status: "covered",
          templates: [...duplicateOf].sort(compareStrings),
        },
        templateRules: [],
        templateModelRules: [],
      };
    }
    if (declarativeKind !== undefined) {
      // 声明式登录供应商没有可执行模型时仍是 login-required（登录已实现、模型层未接入），不是排除。
      return skipped(
        declarativeKind === "oauth-code" ? "oauth-login" : "device-login",
        describeRowSkips(skips),
      );
    }
    return skipped("no-eligible-models", describeRowSkips(skips));
  }

  const manageUrl =
    isRecord(auth.login) && auth.login.kind === "api-key"
      ? normalizeManageUrl(auth.login.authUrl)
      : undefined;
  const orderedGroups = [...groups.values()].sort(
    (a, b) => compareStrings(a.apiType, b.apiType) || compareStrings(a.baseUrl, b.baseUrl),
  );
  const templateRules = [];
  const templateModelRules = [];
  const templates = [];
  for (const group of orderedGroups) {
    const meta = API_TYPE_META[group.apiType];
    const single = orderedGroups.length === 1;
    let templateId = sanitizeTemplateId(
      single ? `${TEMPLATE_PREFIX}${providerId}` : `${TEMPLATE_PREFIX}${providerId}-${meta.suffix}`,
    );
    for (
      let attempt = 2;
      usedTemplateIds.has(templateId) || existingTemplateIds.has(templateId);
      attempt += 1
    ) {
      templateId = sanitizeTemplateId(`${TEMPLATE_PREFIX}${providerId}-${meta.suffix}-${attempt}`);
    }
    usedTemplateIds.add(templateId);
    const sameApiCount = orderedGroups.filter((other) => other.apiType === group.apiType).length;
    const label = sameApiCount > 1 ? `${meta.label}, ${new URL(group.baseUrl).host}` : meta.label;
    const displayName = single ? name : `${name} (${label})`;
    templateRules.push({
      templateId,
      templateNameMap: { "zh-CN": displayName, "en-US": displayName },
      config: {
        access: {
          type: "api-key",
          ...(manageUrl === undefined ? {} : { apiKeyManagementUrl: manageUrl }),
        },
        api: { type: group.apiType, baseUrl: group.baseUrl },
        builtinModelIds: orderModelIds(group.models, providerRule?.defaultModel),
        ...(declarativeKind === undefined ? {} : { loginKind: declarativeKind }),
      },
    });
    for (const model of [...group.models].sort((a, b) => compareStrings(a.id, b.id))) {
      templateModelRules.push({ templateId, modelId: model.id, config: buildModelConfig(model) });
    }
    templates.push({
      templateId,
      name: displayName,
      apiType: group.apiType,
      baseUrl: group.baseUrl,
      modelCount: group.models.length,
    });
  }
  return {
    summary: {
      providerId,
      name,
      status: "generated",
      envVars: envVarsOf(auth, providerRule),
      templates,
      rowSkips: describeRowSkips(skips),
    },
    templateRules,
    templateModelRules,
  };
}

function collectExistingTemplates(base) {
  const existingTemplateIds = new Set();
  const existingEndpoints = new Map();
  for (const rule of base.config.providerConfigRules.templateRules) {
    if (isGeneratorOwned(rule.templateId)) continue;
    existingTemplateIds.add(rule.templateId);
    const api = rule.config?.api;
    if (isRecord(api) && typeof api.type === "string" && typeof api.baseUrl === "string") {
      // Canonicalise existing baseUrls exactly like generated ones (default port
      // dropped, trailing host dot stripped): a hand-written template spelled
      // https://host.:443/v1 must dedupe against the generated https://host/v1.
      const canonical = normalizeBaseUrl(api.baseUrl) ?? api.baseUrl;
      const key = endpointKey(api.type, canonical);
      if (!existingEndpoints.has(key)) existingEndpoints.set(key, rule.templateId);
    }
  }
  return { existingTemplateIds, existingEndpoints };
}

/**
 * Stable emission order for the generated arrays: entries already present in the previously
 * committed catalog keep their relative order, so a newly imported provider appends its
 * entries instead of shifting every following block (inserting omp-amazon-bedrock's model
 * rules alphabetically turned a pure append into a whole-file substitution diff). Entries
 * the oracle does not know keep the generator's deterministic order and go last.
 */
function reorderStably(entries, previousKeys, keyOf) {
  if (previousKeys.length === 0) return entries;
  const rankByKey = new Map();
  for (const [index, key] of previousKeys.entries()) {
    if (!rankByKey.has(key)) rankByKey.set(key, index);
  }
  const newRank = previousKeys.length;
  return entries
    .map((entry, index) => ({ entry, index, rank: rankByKey.get(keyOf(entry)) ?? newRank }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ entry }) => entry);
}

function fragmentOrderOf(fragment) {
  const templateRuleKeys = [];
  const templateModelRuleKeys = [];
  if (!isRecord(fragment)) return { templateRuleKeys, templateModelRuleKeys };
  for (const rule of Array.isArray(fragment.templateRules) ? fragment.templateRules : []) {
    if (isRecord(rule) && typeof rule.templateId === "string") {
      templateRuleKeys.push(rule.templateId);
    }
  }
  for (const rule of Array.isArray(fragment.templateModelRules)
    ? fragment.templateModelRules
    : []) {
    if (isRecord(rule) && typeof rule.templateId === "string" && typeof rule.modelId === "string") {
      templateModelRuleKeys.push(`${rule.templateId}/${rule.modelId}`);
    }
  }
  return { templateRuleKeys, templateModelRuleKeys };
}

/**
 * Emission order oracle derived from the source-of-truth Built-in release
 * (baseRelease, loaded by loadTargets) rather than whatever generated
 * fragment happens to be on disk: a fresh/shallow checkout without the
 * fragment would otherwise fall back to generator order and make
 * --check non-reproducible depending on checkout state.
 */
function loadPreviousFragmentOrder(baseRelease) {
  const config = isRecord(baseRelease) && isRecord(baseRelease.config) ? baseRelease.config : {};
  const providerConfigRules = isRecord(config.providerConfigRules)
    ? config.providerConfigRules
    : {};
  const modelConfigRules = isRecord(config.modelConfigRules) ? config.modelConfigRules : {};
  // Canonical location in the full Built-in release is
  // config.modelConfigRules.templateModelRules (builtinModelConfigRulesSchema,
  // and the location mergeRelease writes). Fall back to
  // config.providerConfigRules.templateModelRules when the canonical list is
  // absent/empty so the previous model-rule order is never silently empty
  // (which would make reorderStably fall back to generator order and --check
  // depend on generator ordering rather than the committed catalog).
  // F-40: rules present in BOTH locations with differing order is an
  // ambiguous oracle — fail instead of silently switching source, so
  // --check stays reproducible across the layout migration.
  const canonicalRules = Array.isArray(modelConfigRules.templateModelRules)
    ? modelConfigRules.templateModelRules
    : [];
  const legacyRules = Array.isArray(providerConfigRules.templateModelRules)
    ? providerConfigRules.templateModelRules
    : [];
  if (
    canonicalRules.length > 0 &&
    legacyRules.length > 0 &&
    !isDeepStrictEqual(
      fragmentOrderOf({ templateModelRules: canonicalRules }),
      fragmentOrderOf({ templateModelRules: legacyRules }),
    )
  ) {
    throw new Error(
      "templateModelRules present in both modelConfigRules and providerConfigRules with differing order; refusing ambiguous previous-order oracle",
    );
  }
  // F-34: legacy-only layout is ambiguous (canonical list empty/absent while
  // providerConfigRules carries the rules) — fail instead of silently
  // switching the oracle source, so --check never depends on which location
  // happened to be populated.
  if (legacyRules.length > 0 && canonicalRules.length === 0) {
    throw new Error(
      "templateModelRules present only in providerConfigRules (canonical modelConfigRules.templateModelRules absent/empty); refusing ambiguous previous-order oracle",
    );
  }
  const templateModelRules = canonicalRules;
  return fragmentOrderOf({
    templateRules: providerConfigRules.templateRules,
    templateModelRules,
  });
}

function generate(source, baseRelease, previousOrder = null) {
  const catalog = openCatalog(source.models);
  const authById = new Map(source.rules.auth.providers.map((auth) => [auth.id, auth]));
  const providerRules = isRecord(source.rules.providers) ? source.rules.providers : {};
  const providerRows = new Map(catalog.data.providers.map((row) => [row[0], row]));
  const providerIds = [...new Set([...providerRows.keys(), ...authById.keys()])].sort(
    compareStrings,
  );
  const { existingTemplateIds, existingEndpoints } = collectExistingTemplates(baseRelease);
  const usedTemplateIds = new Set();
  // Endpoints generated earlier in THIS run: duplicate detection must cover them
  // too, or two providers sharing an endpoint each get a template for it.
  const generatedEndpoints = new Map();

  const results = [];
  const templateRules = [];
  const templateModelRules = [];
  for (const providerId of providerIds) {
    const row = providerRows.get(providerId);
    const analysis = analyzeProvider({
      providerId,
      auth: authById.get(providerId),
      providerRule: providerRules[providerId],
      models: row ? decodeProviderModels(catalog, row) : [],
      existingTemplateIds,
      existingEndpoints,
      generatedEndpoints,
      usedTemplateIds,
    });
    results.push(analysis.summary);
    for (const rule of analysis.templateRules) {
      const api = rule.config?.api;
      if (isRecord(api) && typeof api.type === "string" && typeof api.baseUrl === "string") {
        const key = endpointKey(api.type, api.baseUrl);
        if (!generatedEndpoints.has(key)) generatedEndpoints.set(key, rule.templateId);
      }
    }
    templateRules.push(...analysis.templateRules);
    templateModelRules.push(...analysis.templateModelRules);
  }

  const orderedTemplateRules = reorderStably(
    templateRules,
    previousOrder?.templateRuleKeys ?? [],
    (rule) => rule.templateId,
  );
  // Group model rules by their template's rank in orderedTemplateRules (not
  // an independent previous-order rank): a newly added template's model rules
  // stay contiguous with / adjacent to its template rule's block instead of
  // being appended at the end of a separately reordered array.
  const templateRankById = new Map(
    orderedTemplateRules.map((rule, index) => [rule.templateId, index]),
  );
  const previousModelRankByKey = new Map(
    (previousOrder?.templateModelRuleKeys ?? []).map((key, index) => [key, index]),
  );
  const modelRankOf = (rule) =>
    previousModelRankByKey.get(`${rule.templateId}/${rule.modelId}`) ?? Number.MAX_SAFE_INTEGER;
  const orderedTemplateModelRules = templateModelRules
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const byTemplate =
        (templateRankById.get(a.entry.templateId) ?? Number.MAX_SAFE_INTEGER) -
        (templateRankById.get(b.entry.templateId) ?? Number.MAX_SAFE_INTEGER);
      if (byTemplate !== 0) return byTemplate;
      return modelRankOf(a.entry) - modelRankOf(b.entry) || a.index - b.index;
    })
    .map(({ entry }) => entry);
  const fragment = toPlainJson({
    $comment:
      "Generated by scripts/gen-provider-catalog.mjs from oh-my-pi (MIT). Do not edit by hand; see THIRD_PARTY/oh-my-pi/NOTICE.md.",
    source: {
      name: UPSTREAM.name,
      repository: UPSTREAM.repository,
      commit: UPSTREAM.commit,
      license: UPSTREAM.license,
      catalogPackage: "@oh-my-pi/pi-catalog",
      catalogVersion: source.catalogVersion,
      modelsJsonSha256: source.digests.models,
      rulesJsonSha256: source.digests.rules,
    },
    templateRules: orderedTemplateRules,
    templateModelRules: orderedTemplateModelRules,
  });
  const coverage = buildCoverage(source, results, authById);
  // providerId -> 覆盖它的 Built-in 模板 id(已生成模板或已有模板),随登录规则发布给 Personal Provider 物化。
  const templateIdsByProviderId = new Map();
  for (const result of results) {
    if (result.status === "generated") {
      templateIdsByProviderId.set(
        result.providerId,
        result.templates.map((template) => template.templateId).sort(),
      );
    } else if (result.status === "covered" && Array.isArray(result.templates)) {
      templateIdsByProviderId.set(result.providerId, [...result.templates].sort());
    }
  }
  const loginRules = buildLoginRules(source, coverage, authById, templateIdsByProviderId);
  coverage.endpointTypes = buildEndpointTypeLedger(source, templateIdsByProviderId);
  return {
    fragment,
    results,
    coverage,
    loginRules,
    report: renderReport(source, results, fragment, loginRules, coverage.endpointTypes),
    notice: renderNotice(source),
  };
}

// ---------------------------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------------------------

/** Dispositions that count as "not yet imported": the owner ruling is to import every live provider. */
const COVERAGE_DISPOSITIONS = Object.freeze(["generated", "covered", "login-required", "excluded"]);
const COVERAGE_AUTH_KINDS = Object.freeze([
  "api-key",
  "oauth-code",
  "device-code",
  "cloud-credential",
  "custom",
  "local",
  "none",
]);
/** Skip reasons that are a property of the provider, not of a missing KanbanOS login implementation. */
const EXCLUDED_REASONS = new Set([
  "disabled",
  "no-models",
  "no-eligible-models",
  "no-credential-source",
  "no-auth-policy",
  "decided-out",
]);

/**
 * The endpoint-type layer (Wave 4 slice W4-2): the pinned rules classify
 * self-hosted endpoint types (rules.endpointTypes) and carry detection rules
 * for recognising them (rules.endpointTypeDetection), but only some are also
 * catalog providers. This ledger examines every endpoint type so none is
 * invisible: a type that is a generated/covered provider is served by that
 * provider's template(s); a detection-only type has no standalone provider
 * entry upstream — no auth rule, no model rows, no bundled endpoint — so
 * endpoints of that type are served by the generic `local` template, the
 * KanbanOS surface for user-supplied local endpoints. Aliases from
 * rules.endpointTypeAliases are recorded on their target type.
 */
function buildEndpointTypeLedger(source, templateIdsByProviderId) {
  const types = isRecord(source.rules.endpointTypes) ? source.rules.endpointTypes : {};
  const detection = isRecord(source.rules.endpointTypeDetection)
    ? source.rules.endpointTypeDetection
    : {};
  const aliases = isRecord(source.rules.endpointTypeAliases)
    ? source.rules.endpointTypeAliases
    : {};
  const aliasesByTarget = new Map();
  for (const [alias, target] of Object.entries(aliases)) {
    if (typeof target !== "string") continue;
    const list = aliasesByTarget.get(target) ?? [];
    list.push(alias);
    aliasesByTarget.set(target, list);
  }
  return Object.keys(types)
    .sort(compareStrings)
    .map((id) => {
      const servedBy = templateIdsByProviderId.get(id);
      const isProviderServed = servedBy !== undefined && servedBy.length > 0;
      return {
        id,
        classification: typeof types[id] === "string" ? types[id] : "unknown",
        ...(aliasesByTarget.has(id)
          ? { aliases: aliasesByTarget.get(id).sort(compareStrings) }
          : {}),
        detectionRules: Array.isArray(detection[id]) ? detection[id].length : 0,
        servedBy: isProviderServed ? [...servedBy] : [LOCAL_TEMPLATE_ID],
        detail: isProviderServed
          ? "endpoint type of a catalog provider; served by its generated template(s)"
          : "no standalone provider entry in the pinned catalog (endpoint-type classification and detection rules only); endpoints of this type are served by the generic `local` template",
      };
    });
}

/** Auth kind the onboarding sub-form needs. Mirrors the order in classifyAuthBlocker. */
function authKindOf(auth) {
  if (!isRecord(auth)) return "none";
  const login = isRecord(auth.login) ? auth.login : undefined;
  if (login && login.kind !== "api-key") {
    if (login.kind === "oauth-code") return "oauth-code";
    if (login.kind === "device-code") return "device-code";
    if (login.kind === "none") return "none";
    return "custom";
  }
  if (auth.allowsMissingApiKey === true) return "local";
  if (isRecord(auth.env) && typeof auth.env.hook === "string") return "cloud-credential";
  if (auth.apiKeyFormat === "structured") return "cloud-credential";
  if (auth.deviceBound === true) return "custom";
  return "api-key";
}

/**
 * The import ledger: one entry per examined provider. `generated` and `covered` are present in the Built-in
 * catalog; `excluded` has a recorded reason; `login-required` is a live provider whose login KanbanOS does not
 * implement yet, so it is neither present nor excluded and `--check --require-complete` fails while any remain.
 */
function buildCoverage(source, results, authById) {
  const providers = results
    .map((result) => {
      const auth = authById.get(result.providerId);
      const authKind = authKindOf(auth);
      const loginKind = declarativeLoginKind(auth);
      const loginKindField = loginKind === undefined ? {} : { loginKind };
      if (result.status === "generated" || result.status === "covered") {
        return {
          id: result.providerId,
          name: result.name,
          disposition: result.status,
          authKind,
          ...loginKindField,
        };
      }
      return {
        id: result.providerId,
        name: result.name,
        disposition: EXCLUDED_REASONS.has(result.reason) ? "excluded" : "login-required",
        authKind,
        reason: result.reason,
        ...(result.detail ? { detail: result.detail } : {}),
        ...loginKindField,
      };
    })
    .sort((a, b) => compareStrings(a.id, b.id));
  return toPlainJson({
    $comment:
      "Generated by scripts/gen-provider-catalog.mjs from oh-my-pi (MIT). Do not edit by hand. Import ledger: every examined provider with its auth kind and whether it is present, excluded (with a reason) or still login-required; plus the endpoint-type ledger (endpointTypes): every endpoint type in the pinned rules and the template surface that serves it.",
    source: {
      name: UPSTREAM.name,
      commit: UPSTREAM.commit,
      catalogVersion: source.catalogVersion,
    },
    providers,
  });
}

/**
 * Declarative login rules for every provider the coverage ledger marks login-required, decided-out or with a
 * loginKind: the oh-my-pi
 * auth rule's `login` block (endpoints, client id, scopes, response field names, hook names) plus the
 * credential-source hook and the keyless flag. KanbanOS reads this generated file instead of the
 * reference checkout; the login engine turns these rules into provider/login* flows.
 */
function buildLoginRules(source, coverage, authById, templateIdsByProviderId = new Map()) {
  const providers = coverage.providers
    // login-required 的规则等待实现；已生成模板的声明式登录供应商（loginKind）的规则仍供登录引擎使用；
    // decided-out 只是不进目录，登录规则保留。
    .filter(
      (entry) =>
        entry.disposition === "login-required" ||
        entry.loginKind !== undefined ||
        entry.reason === "decided-out",
    )
    .map((entry) => {
      const auth = authById.get(entry.id);
      const login = isRecord(auth?.login) ? auth.login : null;
      const envHook =
        isRecord(auth?.env) && typeof auth.env.hook === "string" ? auth.env.hook : undefined;
      const templateIds = templateIdsByProviderId.get(entry.id);
      return {
        id: entry.id,
        name: entry.name,
        authKind: entry.authKind,
        login,
        ...(entry.reason === "decided-out" ? { unsupportedReason: entry.detail } : {}),
        ...(envHook === undefined ? {} : { envHook }),
        ...(auth?.allowsMissingApiKey === true ? { allowsMissingApiKey: true } : {}),
        ...(templateIds === undefined || templateIds.length === 0 ? {} : { templateIds }),
      };
    })
    .sort((a, b) => compareStrings(a.id, b.id));
  return toPlainJson({
    $comment:
      "Generated by scripts/gen-provider-catalog.mjs from oh-my-pi (MIT). Do not edit by hand. Declarative login rules for the login-required providers in omp-provider-coverage.generated.json.",
    source: {
      name: UPSTREAM.name,
      commit: UPSTREAM.commit,
      catalogVersion: source.catalogVersion,
      rulesJsonSha256: source.digests.rules,
    },
    providers,
  });
}

/** Problems that make a coverage ledger unusable, independent of the upstream checkout. */
function coverageProblems(coverage, requireComplete) {
  const problems = [];
  const providers = Array.isArray(coverage?.providers) ? coverage.providers : null;
  if (providers === null) return [`${OUTPUT_PATHS.coverage} has no providers array`];
  const seen = new Set();
  let previousId = "";
  for (const entry of providers) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "") {
      problems.push(`${OUTPUT_PATHS.coverage} has an entry without an id`);
      continue;
    }
    if (seen.has(entry.id))
      problems.push(`${OUTPUT_PATHS.coverage}: duplicate provider ${entry.id}`);
    seen.add(entry.id);
    if (compareStrings(previousId, entry.id) > 0) {
      problems.push(`${OUTPUT_PATHS.coverage}: ${entry.id} is out of order`);
    }
    previousId = entry.id;
    if (!COVERAGE_DISPOSITIONS.includes(entry.disposition)) {
      problems.push(
        `${OUTPUT_PATHS.coverage}: ${entry.id} has unknown disposition ${String(entry.disposition)}`,
      );
    }
    if (!COVERAGE_AUTH_KINDS.includes(entry.authKind)) {
      problems.push(
        `${OUTPUT_PATHS.coverage}: ${entry.id} has unknown authKind ${String(entry.authKind)}`,
      );
    }
    if (
      entry.disposition === "excluded" &&
      !(typeof entry.reason === "string" && entry.reason !== "")
    ) {
      problems.push(`${OUTPUT_PATHS.coverage}: excluded provider ${entry.id} has no reason`);
    }
    if (
      entry.loginKind !== undefined &&
      entry.loginKind !== "device-code" &&
      entry.loginKind !== "oauth-code" &&
      entry.loginKind !== "credential-entry"
    ) {
      problems.push(
        `${OUTPUT_PATHS.coverage}: ${entry.id} has unknown loginKind ${String(entry.loginKind)}`,
      );
    }
    if (entry.disposition === "login-required" && entry.authKind === "none") {
      problems.push(
        `${OUTPUT_PATHS.coverage}: ${entry.id} is login-required but has no login kind`,
      );
    }
  }
  if (requireComplete) {
    const pending = providers.filter((entry) => entry?.disposition === "login-required");
    if (pending.length > 0) {
      problems.push(
        `${pending.length} live providers are not imported yet (login-required): ${pending.map((entry) => entry.id).join(", ")}`,
      );
    }
  }
  return problems;
}

function renderReport(source, results, fragment, loginRules, endpointTypes = []) {
  const generated = results.filter((result) => result.status === "generated");
  const covered = results.filter((result) => result.status === "covered");
  const skipped = results.filter((result) => result.status === "skipped");
  const lines = [
    "# oh-my-pi provider catalog import report",
    "",
    "Generated by `scripts/gen-provider-catalog.mjs`. Do not edit by hand.",
    "",
    `- Source: ${UPSTREAM.name} at \`${UPSTREAM.commit}\` (\`@oh-my-pi/pi-catalog\` ${source.catalogVersion}, ${UPSTREAM.license})`,
    `- Providers examined: ${results.length}`,
    `- Generated: ${generated.length} providers, ${fragment.templateRules.length} templates, ${fragment.templateModelRules.length} model rules`,
    `- Already covered by existing KanbanOS templates: ${covered.length}`,
    `- Skipped: ${skipped.length}`,
    "",
    "Scope is Tier A only: providers that authenticate with a pasted API key and serve a wire API KanbanOS already speaks (`openai-chat-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`). Cloud-credential providers (Tier B), login-flow providers (Tier C) and agent bridges or first-party client impersonation (Tier D) are listed below and are never generated.",
    "",
    "The API key environment variable names are upstream facts shown for reference; KanbanOS stores the key per provider and does not read these variables from templates.",
    "",
    "## Generated providers",
    "",
  ];
  if (generated.length === 0) lines.push("None.", "");
  for (const result of generated) {
    lines.push(`### ${result.name} (\`${result.providerId}\`)`, "");
    if (result.envVars.length > 0) {
      lines.push(`- API key env: ${result.envVars.map((name) => `\`${name}\``).join(", ")}`);
    }
    for (const template of result.templates) {
      lines.push(
        `- \`${template.templateId}\`: \`${template.apiType}\` at \`${template.baseUrl}\`, ${template.modelCount} models`,
      );
    }
    if (result.rowSkips) lines.push(`- Rows skipped: ${result.rowSkips}`);
    if (result.loginKind) lines.push(`- Sign-in flow: \`${result.loginKind}\``);
    lines.push("");
  }
  lines.push("## Already covered", "");
  if (covered.length === 0) lines.push("None.", "");
  else {
    for (const result of covered) {
      lines.push(
        `- \`${result.providerId}\` (${result.name}): ${result.templates.map((id) => `\`${id}\``).join(", ")}`,
      );
    }
    lines.push("");
  }
  lines.push("## Login rules", "");
  if (loginRules.providers.length === 0) lines.push("None.", "");
  else {
    lines.push(
      "Providers with generated login rules (`config/provider/omp-provider-login.generated.json`): sign-in flows and decided-out providers.",
      "",
    );
    for (const entry of loginRules.providers) {
      const loginKind =
        isRecord(entry.login) && typeof entry.login.kind === "string"
          ? entry.login.kind
          : entry.allowsMissingApiKey === true
            ? "keyless"
            : entry.envHook !== undefined
              ? `hook: ${entry.envHook}`
              : "none";
      lines.push(`- \`${entry.id}\` (${entry.name}): ${entry.authKind} — ${loginKind}`);
    }
    lines.push("");
  }
  lines.push("## Endpoint types", "");
  if (endpointTypes.length === 0) lines.push("None.", "");
  else {
    lines.push(
      "Endpoint types classified in the pinned rules (`endpointTypes` + `endpointTypeDetection`). A type that is also a catalog provider is served by that provider's template(s); a detection-only type has no standalone provider entry upstream and is served by the generic `local` template.",
      "",
    );
    for (const entry of endpointTypes) {
      const aliases =
        Array.isArray(entry.aliases) && entry.aliases.length > 0
          ? `; aliases: ${entry.aliases.map((alias) => `\`${alias}\``).join(", ")}`
          : "";
      lines.push(
        `- \`${entry.id}\` (${entry.classification}, ${entry.detectionRules} detection rules${aliases}): served by ${entry.servedBy.map((id) => `\`${id}\``).join(", ")}`,
      );
    }
    lines.push("");
  }
  lines.push("## Skipped providers", "");
  for (const reason of REASON_ORDER) {
    const group = skipped.filter((result) => result.reason === reason);
    if (group.length === 0) continue;
    lines.push(`### ${REASON_TITLES[reason]} (${group.length})`, "");
    for (const result of group) {
      const detail = result.detail ? `: ${result.detail}` : "";
      lines.push(`- \`${result.providerId}\` (${result.name})${detail}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderNotice(source) {
  const lines = [
    "# Third-party notice: oh-my-pi provider catalog",
    "",
    "The generated provider catalog is derived from data published by oh-my-pi:",
    "`config/provider/omp-catalog.generated.json`, `config/provider/omp-catalog.report.md`, and the `omp-*` provider templates and model rules merged into `config/provider/kanbanos-builtin.json` and `config/provider/kanbanos-builtin.test.json`.",
    "",
    `- Project: ${UPSTREAM.name}, ${UPSTREAM.repository}`,
    `- Upstream commit: \`${UPSTREAM.commit}\``,
    `- Package: \`@oh-my-pi/pi-catalog\` ${source.catalogVersion}, files \`catalog/src/models.json\` and \`catalog/src/compat/rules.json\``,
    `- License: ${UPSTREAM.license}`,
    "",
    "## Modifications",
    "",
    "Only data is used; no oh-my-pi source code is copied or executed. Provider identifiers, display names, endpoints, model identifiers, context windows, output limits, input modalities and reasoning flags are converted by `scripts/gen-provider-catalog.mjs` into KanbanOS Built-in provider configuration. Providers that need OAuth or device logins, cloud credentials, agent bridges or first-party client identities are not imported.",
    "",
    "## Not included",
    "",
    "The upstream Google AI Ultra sign-in uses an OAuth client approved for oh-my-pi only; neither that client nor any vendor CLI impersonation logic is used. Per the owner ruling (2026-12-20, import-all), providers whose login KanbanOS implements natively in its auth engine reuse the upstream OAuth client id exactly as oh-my-pi does (devin authorizes without a client_id); all other first-party client identifiers are excluded (Tier D above). Copilot, Cursor, Devin and GitLab Duo Agent are decided out: their login rules are generated but no sign-in is offered (copilot needs custom headers; cursor-agent and devin-agent are protobuf wires; GitLab Duo Agent needs the Duo Workflow protocol, which is not implemented). Cloudflare AI Gateway login is supported end to end: its templates keep literal <account>/<gateway> path tokens that are substituted from the login credential at materialization. Cloudflare Workers AI is decided out (its workers-ai-systemone model wire is not implemented). Bedrock Mantle login (bearer token + region credential entry) is supported end to end: its templates keep a literal {region} host token substituted from the login credential at materialization.",
    "",
    "## License text",
    "",
    "```text",
    source.license,
    "```",
  ];
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// merge into Built-in release files
// ---------------------------------------------------------------------------------------------

function mergeRelease(base, fragment) {
  const providerRules = base.config.providerConfigRules;
  const modelRules = base.config.modelConfigRules;
  const keptTemplates = providerRules.templateRules.filter(
    (rule) => !isGeneratorOwned(rule.templateId),
  );
  const keptModelRules = modelRules.templateModelRules.filter(
    (rule) => !isGeneratorOwned(rule.templateId),
  );
  const keptIds = new Set(keptTemplates.map((rule) => rule.templateId));
  for (const rule of fragment.templateRules) {
    if (keptIds.has(rule.templateId)) {
      throw new Error(
        `Generated templateId collides with a hand-written template: ${rule.templateId}`,
      );
    }
  }
  return {
    ...base,
    config: {
      ...base.config,
      providerConfigRules: {
        ...providerRules,
        templateRules: [...keptTemplates, ...fragment.templateRules],
      },
      modelConfigRules: {
        ...modelRules,
        templateModelRules: [...keptModelRules, ...fragment.templateModelRules],
      },
    },
  };
}

let releaseDecoderPromise;

/** Same full Release validation the build and the runtime use (see scripts/builtin-provider-config.mjs). */
async function validateRelease(release, label) {
  releaseDecoderPromise ??= (async () => {
    const { tsImport } = await import("tsx/esm/api");
    const module = await tsImport(
      pathToFileURL(
        resolve(repositoryRoot, "packages/provider-node/src/kanbanos-builtin-release.ts"),
      ).href,
      import.meta.url,
    );
    return module.decodeKanbanOSBuiltinRelease;
  })();
  const decode = await releaseDecoderPromise;
  try {
    decode(release);
  } catch (error) {
    throw new Error(`Merged Built-in release failed validation: ${label}`, { cause: error });
  }
}

/**
 * 模板模型缺任一必填项（例如某个 API 类型没有 maxOutputTokens.map 规则）时，登录后该供应商没有可用模型。
 * 用产品自身的 decoder / resolver 逐个验证，避免另写一套完整性口径。
 */
async function templateModelProblems(release, label) {
  const { tsImport } = await import("tsx/esm/api");
  const load = (path) =>
    tsImport(pathToFileURL(resolve(repositoryRoot, path)).href, import.meta.url);
  const [{ decodeKanbanOSBuiltinRelease }, { createRegistryModelConfig }] = await Promise.all([
    load("packages/provider-node/src/kanbanos-builtin-release.ts"),
    load("packages/provider/src/resolver.ts"),
  ]);
  const { providerTemplates, modelConfigRules } = decodeKanbanOSBuiltinRelease(release).config;
  const problems = [];
  for (const [templateId, { config }] of providerTemplates.entries()) {
    const failed = new Map();
    for (const modelId of config.builtinModelIds ?? []) {
      const model = modelConfigRules.resolve({
        providerId: templateId,
        templateId,
        modelId,
        apiType: config.api?.type,
        baseUrl: config.api?.baseUrl,
      });
      if (model.enabled !== true) continue;
      const result = createRegistryModelConfig(model);
      if (result.ok) continue;
      const reason = result.issues.map((issue) => issue.path.join(".")).join(", ");
      failed.set(reason, [...(failed.get(reason) ?? []), modelId]);
    }
    for (const [reason, modelIds] of failed) {
      problems.push(
        `${label}: ${templateId}: ${modelIds.length} model(s) incomplete (${reason}), e.g. ${modelIds[0]}`,
      );
    }
  }
  return problems;
}

async function loadTargets() {
  return Promise.all(
    MERGE_TARGETS.map(async (relativePath) => {
      const path = resolve(repositoryRoot, relativePath);
      const text = await readTextIfExists(path);
      if (text === null) throw new Error(`Missing Built-in provider config: ${relativePath}`);
      return { relativePath, path, json: JSON.parse(text) };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// entry points
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    check: false,
    requireSource: false,
    requireComplete: false,
    help: false,
    ompDir: DEFAULT_OMP_DIR,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") options.check = true;
    else if (arg === "--require-source") options.requireSource = true;
    else if (arg === "--require-complete") options.requireComplete = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--omp-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--omp-dir requires a path");
      options.ompDir = value;
      index += 1;
    } else if (arg.startsWith("--omp-dir=")) options.ompDir = arg.slice("--omp-dir=".length);
    else throw new Error(`Unknown argument: ${arg}\n\n${HELP}`);
  }
  return options;
}

function summarize(generated) {
  const providers = generated.results;
  const count = (status) => providers.filter((result) => result.status === status).length;
  return `oh-my-pi catalog: ${providers.length} providers examined, ${count("generated")} generated (${generated.fragment.templateRules.length} templates, ${generated.fragment.templateModelRules.length} model rules), ${count("covered")} already covered, ${count("skipped")} skipped, ${generated.coverage.providers.filter((entry) => entry.disposition === "login-required").length} login-required (not yet imported)`;
}

async function runWrite(options) {
  const targets = await loadTargets();
  const source = await loadSource(options.ompDir);
  if (!source) {
    throw new Error(
      `oh-my-pi reference checkout not found at ${resolve(repositoryRoot, options.ompDir)}; run \`pnpm fetch:provider-reference\` or pass --omp-dir <path>`,
    );
  }
  // Coverage is decided against the production file; the test twin receives the same fragment.
  const previousOrder = loadPreviousFragmentOrder(targets[0].json);
  const generated = generate(source, targets[0].json, previousOrder);

  // Validate every merged release before writing anything.
  const merges = [];
  for (const target of targets) {
    const candidate = toPlainJson(mergeRelease(target.json, generated.fragment));
    if (isDeepStrictEqual(candidate, target.json)) {
      merges.push({ target, candidate: null });
      continue;
    }
    candidate.revision = target.json.revision + 1;
    await validateRelease(candidate, target.relativePath);
    merges.push({ target, candidate });
  }

  const log = [];
  const fragmentPath = resolve(repositoryRoot, OUTPUT_PATHS.fragment);
  const committedFragmentText = await readTextIfExists(fragmentPath);
  const fragmentUnchanged =
    committedFragmentText !== null &&
    isDeepStrictEqual(JSON.parse(committedFragmentText), generated.fragment);
  if (!fragmentUnchanged) await writeText(fragmentPath, formatJsonFile(generated.fragment));
  log.push(`${OUTPUT_PATHS.fragment}: ${fragmentUnchanged ? "unchanged" : "written"}`);

  const coveragePath = resolve(repositoryRoot, OUTPUT_PATHS.coverage);
  const committedCoverageText = await readTextIfExists(coveragePath);
  const coverageUnchanged =
    committedCoverageText !== null &&
    isDeepStrictEqual(JSON.parse(committedCoverageText), generated.coverage);
  if (!coverageUnchanged) await writeText(coveragePath, formatJsonFile(generated.coverage));
  log.push(`${OUTPUT_PATHS.coverage}: ${coverageUnchanged ? "unchanged" : "written"}`);

  const loginRulesPath = resolve(repositoryRoot, OUTPUT_PATHS.loginRules);
  const committedLoginRulesText = await readTextIfExists(loginRulesPath);
  const loginRulesUnchanged =
    committedLoginRulesText !== null &&
    isDeepStrictEqual(JSON.parse(committedLoginRulesText), generated.loginRules);
  if (!loginRulesUnchanged) await writeText(loginRulesPath, formatJsonFile(generated.loginRules));
  log.push(`${OUTPUT_PATHS.loginRules}: ${loginRulesUnchanged ? "unchanged" : "written"}`);

  for (const [key, content] of [
    [OUTPUT_PATHS.report, generated.report],
    [OUTPUT_PATHS.notice, generated.notice],
  ]) {
    const path = resolve(repositoryRoot, key);
    const current = await readTextIfExists(path);
    const unchanged = current !== null && normalizeMarkdown(current) === normalizeMarkdown(content);
    if (!unchanged) await writeText(path, content);
    log.push(`${key}: ${unchanged ? "unchanged" : "written"}`);
  }

  for (const { target, candidate } of merges) {
    if (candidate === null) {
      log.push(`${target.relativePath}: unchanged (revision ${target.json.revision})`);
      continue;
    }
    await writeText(target.path, formatJsonFile(candidate));
    log.push(
      `${target.relativePath}: merged (revision ${target.json.revision} -> ${candidate.revision})`,
    );
  }

  process.stdout.write(`${summarize(generated)}\n${log.map((line) => `  ${line}`).join("\n")}\n`);
  process.stdout.write("Run `pnpm fmt` to apply the repository formatter to the written files.\n");
}

async function runCheck(options) {
  const targets = await loadTargets();
  const source = await loadSource(options.ompDir);
  if (!source && options.requireSource) {
    throw new Error(
      `oh-my-pi reference checkout not found at ${resolve(repositoryRoot, options.ompDir)} (--require-source); run \`pnpm fetch:provider-reference\``,
    );
  }
  const problems = [];
  const previousOrder = source ? loadPreviousFragmentOrder(targets[0].json) : null;
  const generated = source ? generate(source, targets[0].json, previousOrder) : null;

  const committedFragmentText = await readTextIfExists(
    resolve(repositoryRoot, OUTPUT_PATHS.fragment),
  );
  const committedFragment =
    committedFragmentText === null ? null : JSON.parse(committedFragmentText);
  if (committedFragment === null) problems.push(`${OUTPUT_PATHS.fragment} is missing`);
  const committedCoverageText = await readTextIfExists(
    resolve(repositoryRoot, OUTPUT_PATHS.coverage),
  );
  const committedCoverage =
    committedCoverageText === null ? null : JSON.parse(committedCoverageText);
  if (committedCoverage === null) problems.push(`${OUTPUT_PATHS.coverage} is missing`);
  else problems.push(...coverageProblems(committedCoverage, options.requireComplete));
  if (generated) {
    if (committedFragment !== null && !isDeepStrictEqual(committedFragment, generated.fragment)) {
      problems.push(`${OUTPUT_PATHS.fragment} is stale relative to the oh-my-pi catalog`);
    }
    if (committedCoverage !== null && !isDeepStrictEqual(committedCoverage, generated.coverage)) {
      problems.push(`${OUTPUT_PATHS.coverage} is stale relative to the oh-my-pi catalog`);
    }
    const committedLoginRulesText = await readTextIfExists(
      resolve(repositoryRoot, OUTPUT_PATHS.loginRules),
    );
    const committedLoginRules =
      committedLoginRulesText === null ? null : JSON.parse(committedLoginRulesText);
    if (committedLoginRules === null) problems.push(`${OUTPUT_PATHS.loginRules} is missing`);
    else if (!isDeepStrictEqual(committedLoginRules, generated.loginRules)) {
      problems.push(`${OUTPUT_PATHS.loginRules} is stale relative to the oh-my-pi catalog`);
    }
    for (const [key, content] of [
      [OUTPUT_PATHS.report, generated.report],
      [OUTPUT_PATHS.notice, generated.notice],
    ]) {
      const current = await readTextIfExists(resolve(repositoryRoot, key));
      if (current === null) problems.push(`${key} is missing`);
      else if (normalizeMarkdown(current) !== normalizeMarkdown(content)) {
        problems.push(`${key} is stale`);
      }
    }
  } else {
    process.stdout.write(
      "oh-my-pi checkout not found: skipped source freshness, verifying committed merge only\n",
    );
  }

  const fragment = generated ? generated.fragment : committedFragment;
  if (fragment !== null) {
    for (const target of targets) {
      const candidate = toPlainJson(mergeRelease(target.json, fragment));
      if (!isDeepStrictEqual(candidate, target.json)) {
        problems.push(`${target.relativePath} does not contain the current omp-* catalog entries`);
      }
    }
  }

  if (options.requireComplete) {
    for (const target of targets) {
      problems.push(...(await templateModelProblems(target.json, target.relativePath)));
    }
  }

  if (problems.length > 0) {
    process.stderr.write(
      `Provider catalog is stale:\n${problems.map((problem) => `  - ${problem}`).join("\n")}\nRun: node scripts/gen-provider-catalog.mjs\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `Provider catalog is up to date${generated ? ` (${summarize(generated)})` : ""}\n`,
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.check) await runCheck(options);
  else await runWrite(options);
}

main().catch((error) => {
  const cause =
    error instanceof Error && error.cause instanceof Error
      ? `\n  cause: ${error.cause.message}`
      : "";
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}${cause}\n`);
  process.exitCode = 1;
});
