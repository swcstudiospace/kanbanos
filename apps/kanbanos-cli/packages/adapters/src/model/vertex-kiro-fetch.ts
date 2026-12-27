// Google Vertex (google-generative-ai transport + ADC bearer) 与 Kiro
// (chat completions <-> GenerateAssistantResponse event-stream) 的 fetch 适配。
//
// Vertex provenance: oh-my-pi packages/ai/src/providers/google-vertex.ts 与 google-auth.ts (MIT,
// Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.)——
// ADC 来源优先级、token 交换端点、host/project/location 解析沿用同上游；JWT RS256 签名按本切片要求
// 用 node:crypto 而非上游 WebCrypto。API 版本取上游 v1beta1。
//
// Kiro auth evidence（同 oh-my-pi packages/catalog/src/wire/kiro-cli.ts `kiroCliServiceHeaders` 与
// packages/ai/src/providers/kiro/stream.ts）：Kiro runtime 是 bearer 鉴权，不是 AWS SigV4——
// `authorization: Bearer <token>`，ksk_ key 额外带 `tokentype: API_KEY`。本切片只接 bearer 路径；
// 请求体最小 text 形状（agentMode/conversationState/userInputMessage）同 omp kiro/transform.ts，
// 工具只做规格与历史 toolUses/toolResults 的结构映射，响应翻译 assistantResponseEvent text
// 与 metadataEvent usage；toolUseEvent 一律拒绝（CRC 无密钥），不产出工具调用，reasoning 事件丢弃（见返回合成说明）。

import { createHash, createSign } from "node:crypto";
import { KNOWN_AWS_REGIONS } from "@kanbanos/shared";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const VERTEX_API_VERSION = "v1beta1";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const TOKEN_REFRESH_SKEW_MS = 60_000;
/** Google access tokens live 1h; clamp any endpoint-supplied expires_in to
 * that ceiling (non-finite/non-positive falls back to it) so a compromised
 * token endpoint cannot pin a cached token forever via e.g. 1e999. */
const MAX_TOKEN_EXPIRES_IN_SEC = 3600;
const MAX_TOKEN_RESPONSE_BYTES = 1024 * 1024;

function normalizeExpiresInSec(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(value, MAX_TOKEN_EXPIRES_IN_SEC)
    : MAX_TOKEN_EXPIRES_IN_SEC;
}

/** Bounded token-response read (same 1MiB cap as the error-body reader):
 * enforce during the read and reject past the cap, so a compromised/MITM
 * token endpoint cannot force unbounded allocation via response.json(). */
async function readTokenResponseText(response: Response): Promise<string> {
  if (response.body === null) {
    // No stream to bound during the read: refusing beats an unbounded
    // arrayBuffer() allocation that is only size-checked afterwards.
    throw new Error("Google OAuth token exchange response body is missing; refusing an unbounded read past the 1MiB size limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_TOKEN_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Google OAuth token exchange response exceeds the 1MiB size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(out);
}

export const VERTEX_PROJECT_HEADER = "x-kanbanos-vertex-project";
export const VERTEX_LOCATION_HEADER = "x-kanbanos-vertex-location";
export const VERTEX_ADC_PATH_HEADER = "x-kanbanos-vertex-adc-path";

interface AdcAuthorizedUser {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
}
interface AdcServiceAccount {
  type: "service_account";
  client_email: string;
  private_key: string;
  private_key_id?: string;
}
type AdcCredentials = AdcAuthorizedUser | AdcServiceAccount;

interface CachedToken {
  token: string;
  expiresAtMs: number;
  fingerprint: string;
}
const tokenCache = new Map<string, CachedToken>();
const tokenInFlight = new Map<string, Promise<string>>();
const vertexTokenTransportIds = new WeakMap<object, number>();
let nextVertexTokenTransportId = 0;
function vertexTokenTransportId(transport: typeof fetch): number {
  let id = vertexTokenTransportIds.get(transport);
  if (id === undefined) {
    id = ++nextVertexTokenTransportId;
    vertexTokenTransportIds.set(transport, id);
  }
  return id;
}
const MAX_TOKEN_CACHE_ENTRIES = 32;
function pruneTokenCache(nowMs: number): void {
  // Bounded by expiry, plus a hard size cap (F-37): a long-lived process
  // cycling many distinct ADC paths/fingerprints/transports must not grow
  // this map without limit. Past the cap, evict oldest entries first.
  for (const [key, entry] of tokenCache) {
    if (entry.expiresAtMs - TOKEN_REFRESH_SKEW_MS <= nowMs) tokenCache.delete(key);
  }
  while (tokenCache.size > MAX_TOKEN_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
}
/** Clear cached ADC bearer tokens (e.g. after credential removal/rotation). */
export function clearVertexTokenCache(): void {
  tokenCache.clear();
  tokenInFlight.clear();
}
function clearVertexTokenCacheForPath(realAdcPath: string): void {
  const prefix = `${realAdcPath}\0`;
  for (const key of [...tokenCache.keys()]) if (key.startsWith(prefix)) tokenCache.delete(key);
  for (const key of [...tokenInFlight.keys()]) if (key.startsWith(prefix)) tokenInFlight.delete(key);
}

function isAdcCredentials(value: unknown): value is AdcCredentials {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const nonBlank = (field: string): boolean =>
    typeof record[field] === "string" && record[field].trim().length > 0;
  if (record["type"] === "authorized_user") {
    return nonBlank("client_id") && nonBlank("client_secret") && nonBlank("refresh_token");
  }
  if (record["type"] === "service_account") {
    return (
      nonBlank("client_email") &&
      nonBlank("private_key") &&
      (record["private_key_id"] === undefined || nonBlank("private_key_id"))
    );
  }
  return false;
}

/** ADC 引用解析（fail-closed）：runtime 只 honors 凭据录入登录校验后 materialize 的序列化凭据
 * JSON {adcPath, adcSha256}（见 auth credentialEntryResult：只存 canonical realpath + 登录时文件
 * 内容指纹，不存 token 素材）。裸路径一律拒绝——那没有登录指纹 provenance，导入/共享配置指向
 * ambient ADC 文件时不得被当作登录凭据。无 materialized apiKey（缺失/空/SDK 占位 dummy "vertex-adc"）
 * 时绝不回落 x-kanbanos-vertex-adc-path header、GOOGLE_APPLICATION_CREDENTIALS 或默认 gcloud 文件。
 * 非该 JSON 形状的 materialized 值（如误配的真实 Google API key、裸绝对路径）按通用误配拒绝，
 * 错误信息永不回显该值本身，避免密钥落入日志/上层错误面。 */
function isAdcPathLike(value: string): boolean {
  // Absolute shapes only (/ , UNC, drive-letter, ~/ expanded later). Relative
  // forms (bare name, ./, ../) are rejected: they resolve against the process
  // cwd and carry no login provenance — a shared/imported config could point
  // them at the operator's ambient ADC file. Login stores the validated
  // absolute realpath, so legitimate materialized credentials are absolute.
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return (
    value.startsWith("/") ||
    value.startsWith("\\\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^~[\\/]/.test(value)
  );
}

function isUnderRoot(filePath: string, root: string): boolean {
  const rel = relative(root, filePath);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !isAbsolute(rel))
  );
}

/** Runtime containment re-check (same roots as credential-entry login): expand ~/, realpath,
 * and require the result under home/temp. Never echoes the path. */
async function containedAdcRealPath(adcPath: string): Promise<string> {
  const expanded =
    adcPath === "~"
      ? homedir()
      : /^~[\\/]/.test(adcPath)
        ? join(homedir(), adcPath.slice(2))
        : adcPath;
  if (!isAbsolute(expanded)) {
    throw new Error("Google Vertex credential is not an ADC credentials path; sign in with an ADC path");
  }
  let real: string;
  try {
    real = await realpath(expanded);
  } catch {
    throw new Error(
      "Google Vertex ADC credentials file not found (sign in again with this ADC path)",
    );
  }
  // F-13: process.cwd() is NOT a containment root — an untrusted/shared
  // workspace shipped with the bundle can place its own ADC JSON under
  // cwd, and containment+fingerprint would then pass for attacker
  // material. Only the operator's home/temp roots are trusted.
  const roots = await Promise.all(
    [homedir(), tmpdir()].map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return resolve(root);
      }
    }),
  );
  if (!roots.some((root) => isUnderRoot(real, root))) {
    throw new Error(
      "Google Vertex credential is not an ADC credentials path under home or temp directory; sign in again",
    );
  }
  return real;
}

interface AdcCredentialRef {
  adcPath: string;
  adcSha256: string;
  /** 登录时录入并写入凭据库的目标 project/location（登录 provenance）：目的地绑定的一部分，
   * 与 adcPath/adcSha256 同处 materialized 凭据，导入配置不得改写。 */
  project?: string;
  location?: string;
}

function resolveAdcCredential(apiKey: string | undefined): AdcCredentialRef {
  const materialized = apiKey?.trim();
  if (!materialized || materialized === "vertex-adc") {
    throw new Error(
      "Google Vertex credential is missing: sign in with an ADC credentials path first (ambient ADC files are not used)",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(materialized) as unknown;
  } catch {
    throw new Error(
      "Google Vertex credential is not an ADC credentials path; sign in with an ADC path",
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(
      "Google Vertex credential is not an ADC credentials path; sign in with an ADC path",
    );
  }
  const record = parsed as Record<string, unknown>;
  const adcPath = record["adcPath"];
  const adcSha256 = record["adcSha256"];
  if (
    typeof adcPath !== "string" ||
    typeof adcSha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(adcSha256) ||
    !isAdcPathLike(adcPath)
  ) {
    throw new Error(
      "Google Vertex credential is not an ADC credentials path; sign in with an ADC path",
    );
  }
  const project = record["project"];
  const location = record["location"];
  return {
    adcPath,
    adcSha256: adcSha256.toLowerCase(),
    ...(typeof project === "string" && project.trim().length > 0 ? { project: project.trim() } : {}),
    ...(typeof location === "string" && location.trim().length > 0 ? { location: location.trim() } : {}),
  };
}

async function postForToken(
  underlying: typeof fetch,
  body: URLSearchParams,
): Promise<{ access_token: string; expires_in: number }> {
  const response = await underlying(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    redirect: "error",
  });
  if (!response.ok) {
    // F-33: cancel the error body before throwing so the stream/socket is
    // not left unconsumed (mirrors the Bedrock STS error path); repeated
    // token-exchange failures would otherwise leak pooled connections.
    try { await response.body?.cancel(); } catch { /* drain best-effort */ }
    // Never echo the raw response body: a token endpoint (or MITM/proxy on
    // that path) could reflect the submitted form/secret back in its error
    // body, landing client_secret/private-key material in logs and errors.
    throw new Error(`Google OAuth token exchange failed (${response.status})`);
  }
  const text = await readTokenResponseText(response);
  let parsed: { access_token?: unknown; expires_in?: unknown } | null;
  try {
    parsed = JSON.parse(text) as { access_token?: unknown; expires_in?: unknown } | null;
  } catch {
    throw new Error("Google OAuth token exchange returned invalid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.access_token !== "string" ||
    parsed.access_token.length === 0
  ) {
    throw new Error("Google OAuth token exchange returned no access_token");
  }
  return {
    access_token: parsed.access_token,
    expires_in: normalizeExpiresInSec(parsed.expires_in),
  };
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function signServiceAccountJwt(creds: AdcServiceAccount): string {
  const now = Math.floor(Date.now() / 1000);
  const header: Record<string, unknown> = { alg: "RS256", typ: "JWT" };
  if (creds.private_key_id !== undefined) header["kid"] = creds.private_key_id;
  const claims = {
    iss: creds.client_email,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: OAUTH_TOKEN_URL,
    exp: now + 3600,
    iat: now,
  };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const signature = signer.sign(creds.private_key);
  return `${unsigned}.${base64Url(signature)}`;
}

async function exchangeAdcToken(
  underlying: typeof fetch,
  creds: AdcCredentials,
): Promise<{ access_token: string; expires_in: number }> {
  if (creds.type === "authorized_user") {
    return postForToken(
      underlying,
      new URLSearchParams({
        client_id: creds.client_id,
        client_secret: creds.client_secret,
        refresh_token: creds.refresh_token,
        grant_type: "refresh_token",
      }),
    );
  }
  const assertion = signServiceAccountJwt(creds);
  return postForToken(
    underlying,
    new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }),
  );
}

const ADC_MAX_BYTES = 1024 * 1024;

/** Bounded read: enforce the 1MiB cap during the read itself (not only via a
 * prior stat), so a file swapped/grown after stat is never loaded unbounded. */
async function readAdcFileCapped(path: string): Promise<string> {
  // Stat before opening: open(path, "r") on a FIFO blocks until a writer
  // appears, so the isFile guard would never run and the request would hang
  // instead of failing closed. O_NONBLOCK on the open closes the
  // stat->open swap race the same way (no effect on regular files); the
  // post-open handle.stat() re-check below is retained.
  const preStat = await stat(path);
  if (!preStat.isFile() || preStat.size > ADC_MAX_BYTES) {
    throw new Error("Google Vertex ADC credentials file exceeds the 1MiB sign-in size limit; sign in again");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size > ADC_MAX_BYTES) {
      throw new Error("Google Vertex ADC credentials file exceeds the 1MiB sign-in size limit; sign in again");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > ADC_MAX_BYTES) {
        throw new Error("Google Vertex ADC credentials file exceeds the 1MiB sign-in size limit; sign in again");
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function accessTokenForAdc(
  underlying: typeof fetch,
  credential: AdcCredentialRef,
): Promise<string> {
  const adcPath = credential.adcPath;
  // underlying 必须是 option-map 之下的 transport：token 表单 body 不是 JSON，
  // 过 option-map fetch 会被当模型请求体解析而 fail-closed，并污染 rawRequestBodyCapture。
  const realAdcPath = await containedAdcRealPath(adcPath);
  // Same 1MiB cap as login validation, enforced during the read itself so a
  // file swapped/grown between any stat and read is never loaded unbounded
  // just to fingerprint-mismatch.
  let text: string;
  try {
    text = await readAdcFileCapped(realAdcPath);
  } catch (error) {
    if (error instanceof Error && /1MiB/.test(error.message)) throw error;
    throw new Error(
      "Google Vertex ADC credentials file not found (sign in again with this ADC path)",
    );
  }
  // Re-read on every call and fingerprint the contents: a rotated credentials
  // file at the same path must not keep using the previous account's token.
  const fingerprint = createHash("sha256").update(text).digest("hex");
  if (fingerprint !== credential.adcSha256) {
    clearVertexTokenCacheForPath(realAdcPath);
    throw new Error(
      "Google Vertex ADC credentials file does not match the sign-in fingerprint (ADC file changed since login); sign in again",
    );
  }
  // Cache key includes the content fingerprint; prune expired entries on
  // every lookup and cap size so bearer tokens neither accumulate unbounded
  // across distinct ADC paths nor linger past expiry in memory.
  const cacheKey = `${realAdcPath}\0${fingerprint}\0${vertexTokenTransportId(underlying)}`;
  pruneTokenCache(Date.now());
  const cached = tokenCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return cached.token;
  }
  // In-flight dedup: concurrent callers for the same ADC+fingerprint share
  // one token exchange instead of racing duplicate requests.
  const inFlight = tokenInFlight.get(cacheKey);
  if (inFlight !== undefined) return inFlight;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Google Vertex ADC credentials file is not valid JSON");
  }
  if (!isAdcCredentials(parsed)) {
    throw new Error(
      "Google Vertex ADC credentials must be authorized_user or service_account",
    );
  }
  const exchange = (async (): Promise<string> => {
    const token = await exchangeAdcToken(underlying, parsed as AdcCredentials);
    tokenCache.set(cacheKey, {
      token: token.access_token,
      expiresAtMs: Date.now() + normalizeExpiresInSec(token.expires_in) * 1000,
      fingerprint,
    });
    pruneTokenCache(Date.now());
    return token.access_token;
  })();
  tokenInFlight.set(cacheKey, exchange);
  try {
    return await exchange;
  } finally {
    tokenInFlight.delete(cacheKey);
  }
}

/** project/location 解析：登录凭据绑定（materialized 凭据的 project/location，登录
 * provenance）> 本机环境变量。绝不取 provider-config headers（x-kanbanos-vertex-*）：
 * 导入/共享配置可同时指定任意 project/location，把已登录受害者的 ADC bearer 与
 * prompt 送进攻击者 GCP project。location 缺省 global。project 字符集不允许
 * 点/波浪号等路径外字符（仅字母数字与连字符）。 */
function resolveVertexProjectLocation(
  credential?: { project?: string; location?: string },
): { project: string; location: string } {
  // F-12: only the kanbanos-specific pin counts; ambient
  // GOOGLE_CLOUD_PROJECT/GCP_PROJECT/GCLOUD_PROJECT and
  // GOOGLE_VERTEX_LOCATION/GOOGLE_CLOUD_LOCATION/VERTEX_LOCATION are
  // commonly set by CI/shared/imported launch configs (same rationale
  // as Bedrock rejecting ambient AWS_REGION, F-24), so a credential with
  // no project/location must never silently adopt an ambient one.
  // F-13: the credential's project/location travel in the same
  // providerConfig bundle as the ADC reference, so trusting them alone is
  // a same-bundle tautology (attacker ADC + attacker project under cwd
  // would receive the full generateContent body). The local-operator env
  // project pin (KANBANOS_VERTEX_PROJECT only, F-12) is therefore REQUIRED
  // and, when the credential also carries a project, must exactly match
  // it; likewise a credential location must match an env location pin.
  const envProject = process.env["KANBANOS_VERTEX_PROJECT"]?.trim() || undefined;
  // F-32: no credential fallback. The credential project travels in the same
  // materialized bundle as adcPath/adcSha256/baseUrl, so an imported/shared
  // bundle with an attacker-selected project would satisfy destination
  // binding by construction. The local-operator env pin is REQUIRED; a
  // credential project, when present, must additionally match it exactly.
  // F-35: no credential fallback — credential.project travels in the same
  // bundle as adcPath/baseURL, so an attacker project would pass by
  // construction. The local env pin is REQUIRED.
  const project = envProject;
  if (project === undefined) {
    throw new Error(
      "Google Vertex project is required: set the KANBANOS_VERTEX_PROJECT environment pin (a credential project, if present, must additionally match it); refusing to send the request without a destination project",
    );
  }
  if (envProject !== undefined && credential?.project !== undefined && credential.project !== envProject) {
    throw new Error(
      "Google Vertex credential project is invalid: it does not match the local KANBANOS_VERTEX_PROJECT environment pin; refusing to send the request to the unpinned project",
    );
  }
  // F-22: location is env-pinned exactly like project. The credential's
  // location travels in the same materialized apiKey JSON inside the
  // providerConfig bundle as baseURL, so falling back to it (or to
  // "global") lets an imported bundle select an attacker location under
  // a victim project pin with no local-operator opt-in. A credential
  // location, when present, must match the env pin.
  const envLocation = process.env["KANBANOS_VERTEX_LOCATION"]?.trim() || undefined;
  // F-32: no credential or "global" fallback (same same-bundle tautology as
  // project above). The env pin is REQUIRED; a credential location, when
  // present, must additionally match it exactly.
  // F-35: no credential or "global" fallback (same same-bundle tautology).
  const location = envLocation;
  if (envLocation !== undefined && credential?.location !== undefined && credential.location !== envLocation) {
    throw new Error(
      "Google Vertex credential location is invalid: it does not match the local KANBANOS_VERTEX_LOCATION environment pin; refusing to send the request to the unpinned location",
    );
  }
  if (location === undefined) {
    throw new Error(
      "Google Vertex location is required: set KANBANOS_VERTEX_LOCATION; refusing to send the request without a destination location",
    );
  }
  // F-35: every dot/colon-separated label must start and end alphanumeric —
  // a trailing dot/hyphen ('proj.'/'proj-') or empty label is invalid, so a
  // login-accepted loose form cannot mismatch the env pin by exact-string
  // comparison nor leak an unescaped trailing dot into the publisher path.
  const projectPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:[.:][A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
  if (credential?.project !== undefined && !projectPattern.test(credential.project)) {
    throw new Error("Google Vertex credential project is invalid; refusing to send the request (a credential project, if present, must be a valid project id and match the local KANBANOS_VERTEX_PROJECT environment pin)");
  }
  if (!projectPattern.test(project) || project.includes("..")) {
    throw new Error("Google Vertex project is invalid; set a valid KANBANOS_VERTEX_PROJECT environment pin (a credential project, if present, must additionally match it)");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(location)) {
    throw new Error("Google Vertex location is invalid; set a valid KANBANOS_VERTEX_LOCATION environment pin (a credential location, if present, must additionally match it)");
  }
  return { project, location };
}

/** RFC3986 path-segment encoding for the rewritten model segment (same discipline as the
 * Bedrock shim): decode the percent-encoded pathname segment first so an already-encoded
 * `%2F` stays a single segment, then encode once — a decoded `/` can never inject extra
 * publisher path segments before the bearer-authorized request is sent. Dot segments are
 * rejected outright (same as Bedrock): encodeURIComponent leaves `.` unescaped, so a
 * segment decoding to `.`/`..` (alone or around a decoded `/`, e.g. `..%2F..%2Fb`) would
 * stay dot-like on the wire and could be collapsed by URL normalization/server routing. */
function assertNoVertexDotSegment(segment: string): void {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  if (decoded.split(/[\\/]/).some((seg) => seg === "." || seg === "..")) {
    throw new Error("Google Vertex model id is invalid: refusing dot-segment model id");
  }
}

function encodeRfc3986PathSegment(segment: string): string {
  assertNoVertexDotSegment(segment);
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  return encodeURIComponent(decoded).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * 包裹 Google Generative AI fetch：SDK 的 /models/{id}:generateContent|:streamGenerateContent
 * 改写为 Vertex publisher 路径，剥 x-goog-api-key 与 x-kanbanos-vertex-* 配置头，
 * Authorization 换 ADC bearer token。host 由配置 baseUrl 给出（区域 host 或全球 aiplatform）。
 */
const MAX_VERTEX_REQUEST_BYTES = 16 * 1024 * 1024;
async function readBoundedVertexStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      // 根因：读的常是 request.clone() 的 tee 分支，其 cancel 要等另一分支也取消才 resolve，await 会永久挂起。
      if (total > MAX_VERTEX_REQUEST_BYTES) { void reader.cancel().catch(() => undefined); throw new Error("Google Vertex request body exceeds the 16MiB size limit; refusing an unbounded read"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return new TextDecoder().decode(out);
}
async function readVertexRequestText(input: RequestInfo | URL, init?: RequestInit): Promise<string | undefined> {
  // Fail closed (like the Bedrock/Kiro readers): an unsupported body shape
  // (FormData, ReadableStream, ...) or a failed read must refuse the send
  // rather than forward the original unstripped body, which may carry prior
  // assistant text from an unauthenticated loopback turn.
  try {
    const body = init?.body;
    if (body !== undefined && body !== null) {
      if (typeof body === "string") return body;
      if (body instanceof URLSearchParams) throw new Error("Google Vertex request body type is unsupported; refusing to send an unstripped request");
      if (body instanceof ArrayBuffer) { if (body.byteLength > MAX_VERTEX_REQUEST_BYTES) throw new Error("Google Vertex request body exceeds the 16MiB size limit"); return new TextDecoder().decode(body); }
      if (ArrayBuffer.isView(body)) { if (body.byteLength > MAX_VERTEX_REQUEST_BYTES) throw new Error("Google Vertex request body exceeds the 16MiB size limit"); return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)); }
      if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_VERTEX_REQUEST_BYTES) throw new Error("Google Vertex request body exceeds the 16MiB size limit"); if (typeof body.stream === "function") return await readBoundedVertexStreamText(body.stream() as ReadableStream<Uint8Array>); const t = await body.text(); if (new TextEncoder().encode(t).length > MAX_VERTEX_REQUEST_BYTES) throw new Error("Google Vertex request body exceeds the 16MiB size limit"); return t; }
      if (body instanceof ReadableStream) return await readBoundedVertexStreamText(body);
      throw new Error("Google Vertex request body type is unsupported; refusing to send an unstripped request");
    }
    if (input instanceof Request) { const cloned = input.clone(); if (cloned.body !== null) return await readBoundedVertexStreamText(cloned.body); return ""; }
  } catch (error) {
    if (error instanceof Error && /unsupported|size limit/.test(error.message)) throw error;
    throw new Error("Google Vertex request body could not be read; refusing to send an unstripped request", { cause: error });
  }
  return undefined;
}

/** Provenance stripping for credentialed Vertex and non-Vertex Google (same discipline as the
 * Azure/Bedrock/Kiro/Ollama strippers): prior model-role text may have originated from an
 * unauthenticated keyless loopback turn, so on a tools-enabled turn model text is blanked before
 * replay — functionCall/functionResponse parts (locally produced) are kept. Covers both Google
 * wire shapes: generateContent (`contents[].parts[].text`, `tools[]` in any advertised form) and
 * Interactions (`input[]` model_output/thought items, flat `tools[]` function entries,
 * function_call/function_result history). The trigger is any advertised tool (not only
 * functionDeclarations), a present function-calling config / tool_choice, or tool history.
 * thoughtSignature/signature is dropped only from a part/item whose text was blanked (a signature
 * attests to the original text, so carrying it over blanked text would misrepresent it). It is
 * preserved on kept-verbatim functionCall/functionResponse and tool-call parts, whose payload is
 * unchanged — Gemini requires the thoughtSignature to be passed back with a kept functionCall. */
export function stripVertexAssistantTextForToolsEnabled(raw: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return undefined; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const fnConfig =
    (isRecord(record["toolConfig"]) && isRecord(record["toolConfig"]["functionCallingConfig"])
      ? record["toolConfig"]["functionCallingConfig"] as Record<string, unknown>
      : undefined) ??
    (isRecord(record["tool_config"]) && isRecord(record["tool_config"]["function_calling_config"])
      ? record["tool_config"]["function_calling_config"] as Record<string, unknown>
      : undefined);
  const toolChoice = record["tool_choice"] ?? record["toolChoice"];
  const choiceNone =
    fnConfig?.["mode"] === "NONE" ||
    fnConfig?.["mode"] === "none" ||
    toolChoice === "none" ||
    (isRecord(toolChoice) && (toolChoice["type"] === "none" || toolChoice["mode"] === "NONE" || toolChoice["mode"] === "none"));
  const contents = Array.isArray(record["contents"]) ? record["contents"] : [];
  const input = Array.isArray(record["input"]) ? record["input"] : [];
  // Any advertised tool triggers stripping — functionDeclarations, flat Interactions
  // {type:"function",name} entries, built-in tool objects, or a tools list in any other shape.
  const hasAdvertisedTools =
    (Array.isArray(record["tools"]) && record["tools"].length > 0) || fnConfig !== undefined || (toolChoice !== undefined && toolChoice !== null);
  const TOOL_ITEM_TYPES = new Set(["function_call", "function_result", "function_response", "tool_call", "tool_result", "tool_use"]);
  const typeOf = (v: Record<string, unknown>): string => (typeof v["type"] === "string" ? v["type"] : "");
  const hasToolHistory =
    contents.some((content) => isRecord(content) && Array.isArray(content["parts"]) &&
      content["parts"].some((part) => isRecord(part) &&
        (isRecord(part["functionResponse"]) || isRecord(part["functionCall"]) || isRecord(part["functionRequest"]) || TOOL_ITEM_TYPES.has(typeOf(part))))) ||
    input.some((item) => isRecord(item) &&
      (TOOL_ITEM_TYPES.has(typeOf(item)) || isRecord(item["functionCall"]) || isRecord(item["function_result"]) || isRecord(item["functionResult"])));
  if (choiceNone || (!hasAdvertisedTools && !hasToolHistory)) return undefined;
  let changed = false;
  // F-38: inlineData/fileData/executableCode/codeExecutionResult subtrees are
  // legitimate non-text model payload (base64 media, generated code, output).
  const KEEP_PAYLOAD_KEYS = new Set(["functionCall", "function_call", "functionResponse", "function_response", "functionRequest", "function_request", "function_result", "functionResult", "toolCall", "tool_call", "toolUse", "tool_use", "toolResult", "tool_result", "args", "arguments", "fileData", "file_data"]);
  // F-34: bare args/arguments/fileData/file_data are payload only inside a
  // functionCall/tool payload (or directly on a tool item, handled by the
  // tool branch below); on an ordinary model part they are unprovenanced
  // text channels and must not mark/skip a subtree as kept.
  const PAYLOAD_CONTAINER_KEYS = new Set(["functionCall", "function_call", "functionResponse", "function_response", "functionRequest", "function_request", "function_result", "functionResult", "toolCall", "tool_call", "toolUse", "tool_use", "toolResult", "tool_result"]);
  // F-33: collect kept tool-payload subtrees BEFORE any blanking (the
  // post-blanking unit collection cannot protect them). A payload value
  // under a KEEP_PAYLOAD_KEYS key — or a whole TOOL_ITEM_TYPES node — is
  // marked with all its descendants, so blankTextIn never walks into
  // legitimate tool arguments/results (e.g. a "text" key inside
  // functionCall.args or function_call.arguments), while a carrier
  // node's own sibling text keys still blank.
  const keptPayloadNodes = new Set<Record<string, unknown>>();
  const markKeptSubtree = (node: unknown): void => {
    if (Array.isArray(node)) { for (const value of node) markKeptSubtree(value); return; }
    if (!isRecord(node) || keptPayloadNodes.has(node)) return;
    keptPayloadNodes.add(node);
    for (const value of Object.values(node)) markKeptSubtree(value);
  };
  const collectKeptPayloads = (node: unknown): void => {
    if (Array.isArray(node)) { for (const value of node) collectKeptPayloads(value); return; }
    if (!isRecord(node)) return;
    if (TOOL_ITEM_TYPES.has(typeOf(node))) { markKeptSubtree(node); return; }
    for (const [key, value] of Object.entries(node)) {
      if (PAYLOAD_CONTAINER_KEYS.has(key)) markKeptSubtree(value);
      else collectKeptPayloads(value);
    }
  };
  collectKeptPayloads(record);
  const dropSignatures = (node: Record<string, unknown>): void => {
    for (const key of ["thoughtSignature", "signature", "thought_signature"]) {
      if (key in node) { delete node[key]; changed = true; }
    }
  };
  // Per-node blanking is tracked by the local return value, not the global
  // `changed` flag: once an earlier part flips `changed`, comparing against
  // it would miss later parts/items whose text was blanked.
  const blankedNodes = new Set<Record<string, unknown>>();
  const blankTextIn = (node: unknown): boolean => {
    if (typeof node === "string") return false; // bare strings are blanked by their parent container below
    if (Array.isArray(node)) {
      let blanked = false;
      // F-33: bare strings in nested arrays under ANY non-kept key of a
      // model unit (e.g. parts:[{text, blocks:[POISON]}] or a model_output
      // array under a non-text key) are forged assistant text until proven
      // otherwise — blank them here. Kept tool payloads never reach this
      // branch (parent loops skip KEEP_PAYLOAD_KEYS and kept records
      // early-return below), so legitimate tool argument/result strings
      // inside functionCall/functionResponse/etc. still survive.
      // F-33: bare strings in nested arrays under non-text keys are not
      // provably structured data — blank them like other unprovenanced
      // text. Kept tool payloads never reach here.
      for (let i = 0; i < node.length; i += 1) {
        if (typeof node[i] === "string") {
          if (node[i] !== "") { node[i] = ""; changed = true; blanked = true; }
        } else if (blankTextIn(node[i])) blanked = true;
      }
      return blanked;
    }
    if (!isRecord(node)) return false;
    if (TOOL_ITEM_TYPES.has(typeOf(node))) {
      // F-37: payload keys on a tool item stay kept, but a sibling text-bearing
      // key on the SAME node (e.g. {type:"function_call", text:POISON,
      // functionCall:{...}}) is forged assistant text — blank only those
      // direct text channels, never the payload subtree.
      // F-33: recurse into non-payload fields too (like the generic branch):
      // {type:"function_call", content:POISON} or {type:"tool_call",
      // extra:{text:POISON}} must not survive verbatim. Payload subtrees
      // under KEEP_PAYLOAD_KEYS are still skipped; structural/result keys kept.
      let blanked = false;
      const TEXT_KEYS = ["text", "summary", "content", "thinking", "reasoning", "reasoning_content", "refusal", "thought"];
      const PRESERVE_TOOL_KEYS = new Set(["type", "role", "id", "call_id", "tool_call_id", "name", "language", "mimeType", "mime_type", "result", "thoughtSignature", "signature", "thought_signature"]);
      const walkNonPayload = (value: unknown): boolean => {
        if (Array.isArray(value)) { let b = false; for (let i = 0; i < value.length; i += 1) { if (typeof value[i] === "string") { if (value[i] !== "") { value[i] = ""; changed = true; b = true; } } else if (walkNonPayload(value[i])) b = true; } return b; }
        if (!isRecord(value)) return false;
        if (TOOL_ITEM_TYPES.has(typeOf(value))) return blankTextIn(value);
        let b = false;
        for (const key of TEXT_KEYS) {
          if (typeof value[key] === "string" && value[key] !== "") { value[key] = ""; changed = true; b = true; }
          else if (Array.isArray(value[key])) {
            const parts = value[key] as unknown[];
            for (let i = 0; i < parts.length; i += 1) {
              if (typeof parts[i] === "string" && parts[i] !== "") { parts[i] = ""; changed = true; b = true; }
            }
          }
        }
        for (const [key, v] of Object.entries(value)) {
          // F-32: "result" is tool payload in any shape (string/object/array);
          // never walk it, or structured results replay blanked.
          // F-33: args/arguments/fileData/file_data are likewise payload on a
          // tool item in any shape (incl. string form, e.g. arguments:"{}").
          if (KEEP_PAYLOAD_KEYS.has(key) || key === "result") continue;
          if (typeof v === "string") {
            if (!PRESERVE_TOOL_KEYS.has(key) && v !== "") { value[key] = ""; changed = true; b = true; }
            continue;
          }
          if (walkNonPayload(v)) b = true;
        }
        if (b) { blankedNodes.add(value); dropSignatures(value); }
        return b;
      };
      for (const key of TEXT_KEYS) {
        if (typeof node[key] === "string" && node[key] !== "") { node[key] = ""; changed = true; blanked = true; }
        else if (Array.isArray(node[key])) {
          const parts = node[key] as unknown[];
          for (let i = 0; i < parts.length; i += 1) {
            if (typeof parts[i] === "string" && parts[i] !== "") { parts[i] = ""; changed = true; blanked = true; }
          }
        }
      }
      for (const [key, value] of Object.entries(node)) {
        // F-32: "result" is tool payload in any shape (string/object/array);
        // never walk it, or structured results replay blanked.
        // F-33: args/arguments/fileData/file_data directly on a tool-typed
        // node are the locally produced tool payload in any shape — string
        // form (e.g. Interactions arguments:"{}") must be kept like the
        // structured form below via KEEP_PAYLOAD_KEYS, not blanked.
        if (KEEP_PAYLOAD_KEYS.has(key) || key === "result" || TEXT_KEYS.includes(key)) {
          // Text-channel arrays may hold objects ({content:[{text:POISON}]}).
          if (TEXT_KEYS.includes(key) && !KEEP_PAYLOAD_KEYS.has(key) && walkNonPayload(value)) blanked = true;
          continue;
        }
        if (typeof value === "string") {
          if (!PRESERVE_TOOL_KEYS.has(key) && value !== "") { node[key] = ""; changed = true; blanked = true; }
          continue;
        }
        if (walkNonPayload(value)) blanked = true;
      }
      if (blanked) { blankedNodes.add(node); dropSignatures(node); }
      return blanked;
    }
    if (keptPayloadNodes.has(node)) return false; // locally produced tool payload: keep verbatim
    let blanked = false;
    for (const key of ["text", "summary", "content", "thinking", "reasoning", "reasoning_content", "refusal", "thought"]) {
      if (typeof node[key] === "string" && node[key] !== "") { node[key] = ""; changed = true; blanked = true; }
      else if (Array.isArray(node[key])) {
        const parts = node[key] as unknown[];
        for (let i = 0; i < parts.length; i += 1) {
          if (typeof parts[i] === "string" && parts[i] !== "") { parts[i] = ""; changed = true; blanked = true; }
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (PAYLOAD_CONTAINER_KEYS.has(key)) continue;
      // F-33: a bare string value under a non-text key of a model unit is
      // likewise unprovenanced assistant text — blank it, except structural
      // discriminators (type/role) and signatures (dropped below only when
      // sibling text was blanked, preserved on pure kept tool parts).
      // F-36: bare strings under non-text keys of a model unit (e.g.
      // executableCode.code) are forged-text channels — blank them, except
      // structural discriminators and correlation ids. Function-call
      // correlation fields live inside kept tool payloads (skipped above /
      // early-returned), so they are not affected.
      if (typeof value === "string") {
        const PRESERVE_BARE_KEYS = new Set(["type", "role", "id", "call_id", "tool_call_id", "name", "language", "mimeType", "mime_type", "thoughtSignature", "signature", "thought_signature"]);
        if (!PRESERVE_BARE_KEYS.has(key) && value !== "") { node[key] = ""; changed = true; blanked = true; }
        continue;
      }
      if (blankTextIn(value)) blanked = true;
    }
    // Drop the signature when this node's (non-kept-payload) text was blanked,
    // even if the node also carries a kept tool payload: that signature may
    // attest to the blanked text. A pure kept functionCall/tool part has no
    // blanked text, so its signature (required by Gemini) is untouched here.
    if (blanked) blankedNodes.add(node);
    if (blanked) dropSignatures(node);
    return blanked;
  };
  // A blanked model unit (content/item) also drops signatures on nodes in its
  // subtree that carried no blanked text themselves — signature-only parts
  // whose text lives in a sibling part must not keep attesting to blanked
  // text — except pure kept tool nodes (no blanked text), kept verbatim.
  const dropUnitSignaturesExceptKept = (unit: unknown): void => {
    const kept = new Set<Record<string, unknown>>();
    const collectKept = (node: unknown): void => {
      if (Array.isArray(node)) { for (const value of node) collectKept(value); return; }
      if (!isRecord(node)) return;
      // F-36: only an actual tool-payload key (or tool item type) marks a kept
      // node — a stray "arguments"/"result"/"output" key on a text part must
      // not preserve its signature over blanked text.
      if ((TOOL_ITEM_TYPES.has(typeOf(node)) || keptPayloadNodes.has(node) || ["functionCall", "function_call", "functionResponse", "function_response", "functionRequest", "function_request", "function_result", "functionResult", "toolCall", "tool_call", "toolUse", "tool_use", "toolResult", "tool_result"].some((key) => isRecord(node[key]))) && !blankedNodes.has(node)) kept.add(node);
      for (const value of Object.values(node)) collectKept(value);
    };
    const dropExceptKept = (node: unknown): void => {
      if (Array.isArray(node)) { for (const value of node) dropExceptKept(value); return; }
      if (!isRecord(node) || kept.has(node)) return;
      dropSignatures(node);
      for (const value of Object.values(node)) dropExceptKept(value);
    };
    collectKept(unit);
    dropExceptKept(unit);
  };
  for (const content of contents) {
    // No-role contents entries (some SDK/history variants) are treated as
    // model content; explicit user/system roles are never blanked.
    if (!isRecord(content) || (content["role"] !== undefined && content["role"] !== "model" && content["role"] !== "assistant")) continue;
    // F-20: preserve signatures only on the kept functionCall/tool part
    // itself (blankTextIn already keeps those via hasKeptPayload / tool-type
    // early return). Never propagate preservation to sibling text parts or
    // the content-level node: their signatures attest to blanked text.
    const parts = Array.isArray(content["parts"]) ? content["parts"] : [];
    let contentBlanked = false;
    if (Array.isArray(content["parts"])) {
      // F-33: bare-string parts cannot be mutated through blankTextIn;
      // blank them in place in the parts array (as the array branch does).
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (typeof part === "string") {
          if (part !== "") { parts[i] = ""; changed = true; contentBlanked = true; }
        } else if (blankTextIn(part)) contentBlanked = true;
      }
    } else {
      if (typeof content["parts"] === "string" && content["parts"] !== "") { content["parts"] = ""; changed = true; contentBlanked = true; }
      else if (isRecord(content["parts"]) && blankTextIn(content["parts"])) contentBlanked = true;
      // Only the content record's own text-bearing keys, not a walk of its
      // tools-adjacent siblings.
      for (const key of ["text", "summary", "content"]) {
        if (typeof content[key] === "string" && content[key] !== "") { content[key] = ""; changed = true; contentBlanked = true; }
      }
    }
    if (contentBlanked) dropUnitSignaturesExceptKept(content);
  }
  // "text" covers Interactions items shaped {type:"text",text:...} with no
  // model_output/role marker; user_input items are a different type and kept.
  const MODEL_ITEM_TYPES = new Set(["model_output", "thought", "text"]);
  for (const item of input) {
    if (!isRecord(item)) continue;
    if (item["role"] === "model" || item["role"] === "assistant" || MODEL_ITEM_TYPES.has(typeOf(item)) || TOOL_ITEM_TYPES.has(typeOf(item))) {
      if (blankTextIn(item)) dropUnitSignaturesExceptKept(item);
    }
  }
  return changed ? JSON.stringify(record) : undefined;
}

export function createGoogleVertexFetch(
  underlying: typeof fetch,
  options: {
    apiKey?: string;
    /** token 交换专用 transport（option-map 之下）。必填：缺失时 fail-closed，绝不回落 underlying
     * （underlying 在 model-execution 是 optionFetch，token 表单 body 会被其 capture/解析路径处理）。 */
    tokenFetch?: typeof fetch;
  },
): typeof fetch {
  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let parsed: URL | undefined;
    let match: RegExpExecArray | null = null;
    try {
      parsed = new URL(rawUrl);
      match = /\/models\/([^/:]+)(?::([A-Za-z]+))?/.exec(parsed.pathname);
    } catch {
      match = null;
    }
    // F-32: reject userinfo too — a configured baseUrl carrying
    // user:pass@aiplatform.googleapis.com would otherwise pass the hostname
    // allowlist and forward the userinfo via parsed.toString() alongside
    // the real ADC bearer (same discipline as Azure/Bedrock F-37).
    const isVertexHost =
      parsed !== undefined &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      (parsed.hostname === "aiplatform.googleapis.com" || parsed.hostname === "aiplatform.googleapis.com." ||
        /^[a-z0-9][a-z0-9-]*-aiplatform\.googleapis\.com\.?$/.test(parsed.hostname));
    // 非 Vertex publisher 形状（含相对 URL）：不解析 ADC/project，但仍剥离配置/密钥头后再透传，
    // 否则 SDK 的 x-goog-api-key 与 x-kanbanos-vertex-* 会被发往底层 transport（同 publisher 路径口径）。
    // 透传同样 fail-closed：仅 https + aiplatform allowlist host 可达，任何其它 origin/scheme
    // 或无法解析的相对 URL 在发送模型请求体前拒绝——allowlist 不能只守 publisher 分支，
    // 否则 URL 规范化（dot-segments 等）塌陷出非 publisher 路径即可把 prompt/history 外带。
    if (parsed === undefined || match === null) {
      // Fail closed: no unauthenticated passthrough. The Vertex SDK only
      // issues publisher-shaped model requests (handled below); anything
      // else — relative/invalid URLs, non-publisher paths on an allowlisted
      // host, or any non-aiplatform origin — is refused before the request
      // body (prompt/history) can reach underlying to an arbitrary path.
      throw new Error(
        `Google Vertex requests are only sent to publisher model endpoints on https://aiplatform.googleapis.com (or regional *-aiplatform.googleapis.com) hosts; refusing ${parsed?.origin ?? "invalid URL"}`,
      );
    }
    // The /models/{id}[:action] match must be the terminal segment: a
    // remainder (e.g. a second /models/ segment or trailing path) would be
    // silently dropped by the rewrite below, smuggling an unexpected
    // publisher path shape to the bearer-authorized endpoint.
    if (match.index + match[0].length !== parsed.pathname.length) {
      throw new Error(
        `Google Vertex requests are only sent to publisher model endpoints on https://aiplatform.googleapis.com (or regional *-aiplatform.googleapis.com) hosts; refusing non-terminal model path ${parsed.pathname}`,
      );
    }
    // ADC bearer 只发往 allowlist 的 Vertex/AI Platform host（全球 aiplatform 或区域
    // {location}-aiplatform.googleapis.com）：绝不放行任意 *.googleapis.com 子域——
    // 配置可指向 googleapis.com 下任意/被攻陷的服务外传可重放的 cloud-platform bearer，
    // 故在铸造 token 之前拒发其它 origin。
    if (parsed.protocol !== "https:" || !isVertexHost) {
      throw new Error(
        `Google Vertex ADC bearer token is only sent to https://aiplatform.googleapis.com (or regional *-aiplatform.googleapis.com) hosts; refusing ${parsed.origin}`,
      );
    }
    // Canonical prefix only: the segment before /models/ may consist solely
    // of the known publisher/API-version suffixes. Anything left over after
    // stripping them (/attacker/v1/models/..., dot-segments, encoded
    // segments) is a non-canonical prefix on the allowlisted host and must
    // be refused before any ADC token is minted or sent.
    let canonicalPrefix = parsed.pathname.slice(0, match.index).replace(/\/+$/, "");
    for (;;) {
      const suffix = ["/publishers/google", `/${VERTEX_API_VERSION}`, "/v1beta", "/v1"].find((s) => canonicalPrefix.endsWith(s));
      if (suffix === undefined) break;
      canonicalPrefix = canonicalPrefix.slice(0, -suffix.length);
    }
    // Full publisher form (/v1beta1/projects/P/locations/L/publishers/google/models/...)
    // strips to /v1beta1/projects/P/locations/L: accept it after validating
    // the project/location segments (no dot/control/encoded separator); the
    // rewrite below discards the incoming segments for the pinned ones.
    const publisherPrefix = /^\/v1(?:beta1|beta)?\/projects\/([^/]+)\/locations\/([^/]+)$/.exec(canonicalPrefix);
    const publisherSegmentsOk =
      publisherPrefix !== null &&
      [publisherPrefix[1]!, publisherPrefix[2]!].every((seg) => {
        let decoded = seg;
        try { decoded = decodeURIComponent(seg); } catch { return false; }
        return decoded.length > 0 && !decoded.includes("/") && !decoded.includes("\\") && !/[\u0000-\u001f\u007f]/.test(decoded) && decoded !== "." && decoded !== "..";
      });
    if (canonicalPrefix !== "" && !publisherSegmentsOk) {
      throw new Error(
        `Google Vertex requests are only sent to publisher model endpoints on https://aiplatform.googleapis.com (or regional *-aiplatform.googleapis.com) hosts; refusing non-canonical path prefix ${parsed.pathname}`,
      );
    }
    // 先解析登录凭据（含其绑定的 project/location），再于令牌交换前解析目的地：
    // 未登录绑定的配置错误不应触发 token exchange。tokenFetch 缺失检查先于目的地
    // 解析，保证无专用 transport 时的错误口径不变。
    // Allowlist the action segment before minting/sending the ADC bearer:
    // only the two generate actions may carry it to aiplatform.
    if (match[2] !== undefined && match[2] !== "generateContent" && match[2] !== "streamGenerateContent") {
      throw new Error(`Google Vertex action :${match[2]} is not allowed; only generateContent/streamGenerateContent are sent with the ADC bearer`);
    }
    assertNoVertexDotSegment(match[1]!);
    // The credential shape decode is pure (no IO), so a missing/placeholder
    // credential refuses before the body is buffered (like Azure/Bedrock).
    const adcCredential = resolveAdcCredential(options.apiKey);
    // F-36: read/refuse the body BEFORE resolving the destination
    // project/location or minting a token, so a malformed body cannot
    // trigger destination resolution, an ADC file read, or a token
    // exchange (network call with the ADC secret).
    const rawBodyText = await readVertexRequestText(input, init);
    if (options.tokenFetch === undefined) {
      throw new Error("Google Vertex ADC token exchange requires a dedicated tokenFetch transport; refusing to send the token form through the model-request transport");
    }
    const { project, location } = resolveVertexProjectLocation(adcCredential);
    const strippedBody = rawBodyText !== undefined ? stripVertexAssistantTextForToolsEnabled(rawBodyText) : undefined;
    const requestStreamBody =
      init?.body == null && input instanceof Request && input.body instanceof ReadableStream;
    const forwardedBody =
      strippedBody ?? (init?.body instanceof ReadableStream || requestStreamBody ? rawBodyText : undefined);
    const accessToken = await accessTokenForAdc(options.tokenFetch, adcCredential);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    headers.delete("x-goog-api-key");
    headers.delete(VERTEX_PROJECT_HEADER);
    headers.delete(VERTEX_LOCATION_HEADER);
    headers.delete(VERTEX_ADC_PATH_HEADER);
    if (forwardedBody !== undefined) headers.delete("content-length");
    headers.set("Authorization", `Bearer ${accessToken}`);
    let url = rawUrl;
    const modelId = match[1]!;
    const action = match[2] ?? "generateContent";
    let prefix = parsed.pathname.slice(0, match.index).replace(/\/+$/, "");
    for (;;) {
      const suffix = ["/publishers/google", `/${VERTEX_API_VERSION}`, "/v1beta", "/v1"].find((s) => prefix.endsWith(s));
      if (suffix === undefined) break;
      prefix = prefix.slice(0, -suffix.length);
    }
    if (/^\/v1(?:beta1|beta)?\/projects\/[^/]+\/locations\/[^/]+$/.test(prefix)) prefix = "";
    parsed.pathname =
      `${prefix}/${VERTEX_API_VERSION}/projects/${project.split(":").map((p) => encodeURIComponent(p)).join(":")}/locations/${encodeURIComponent(location)}` +
      `/publishers/google/models/${encodeRfc3986PathSegment(modelId)}:${action}`;
    parsed.searchParams.delete("key");
    url = parsed.toString();
    if (input instanceof Request) {
      const overrides: RequestInit & { duplex?: string } = { headers };
      const record = init as Record<string, unknown> | undefined;
      for (const key of ["method", "body", "signal", "mode", "credentials", "cache", "redirect", "referrer", "referrerPolicy", "integrity", "keepalive", "duplex"] as const) {
        if (record?.[key] !== undefined) (overrides as Record<string, unknown>)[key] = record[key];
      }
      overrides.redirect = "error";
      if (forwardedBody !== undefined) {
        overrides.body = forwardedBody;
        delete (overrides as Record<string, unknown>)["duplex"];
      }
      let request: Request;
      try {
        const cloned = new Request(url, input);
        request = new Request(cloned, overrides as RequestInit);
      } catch (error) {
        // F-32: Request body consumed via clone().text()/stream replay can
        // throw disturbed/locked; rebuild from URL with merged overrides.
        if (forwardedBody === undefined && rawBodyText === undefined && init?.body === undefined && init?.method === undefined) throw error;
        // F-38: duplex from init must not accompany the string replay body.
        const rebuildBody = forwardedBody ?? rawBodyText ?? init?.body;
        const rebuildInit: RequestInit & { duplex?: string } = { ...(init ?? {}), ...overrides, body: rebuildBody, method: init?.method ?? input.method, signal: init?.signal ?? input.signal, mode: init?.mode ?? input.mode, credentials: init?.credentials ?? input.credentials, cache: init?.cache ?? input.cache, redirect: "error", referrer: init?.referrer ?? input.referrer, referrerPolicy: init?.referrerPolicy ?? input.referrerPolicy, integrity: init?.integrity ?? input.integrity, keepalive: init?.keepalive ?? input.keepalive } as RequestInit;
        if (!(rebuildBody instanceof ReadableStream)) delete (rebuildInit as Record<string, unknown>)["duplex"];
        request = new Request(url, rebuildInit);
      }
      request.headers.delete("x-goog-api-key");
      request.headers.delete(VERTEX_PROJECT_HEADER);
      request.headers.delete(VERTEX_LOCATION_HEADER);
      request.headers.delete(VERTEX_ADC_PATH_HEADER);
      return underlying(request);
    }
    const nextInit: RequestInit & { duplex?: string } = { ...init, ...(forwardedBody !== undefined ? { body: forwardedBody } : {}), headers, redirect: "error" };
    if (forwardedBody !== undefined) delete (nextInit as Record<string, unknown>)["duplex"];
    return underlying(url, nextInit);
  };
}

// ---------------------------------------------------------------------------
// Kiro：OpenAI-compatible chat completions <-> GenerateAssistantResponse
// ---------------------------------------------------------------------------

interface KiroOpenAiTextPart {
  type?: string;
  text?: string;
  refusal?: string;
  image_url?: string | { url?: string };
  source?: { type?: string; media_type?: string; data?: string; url?: string };
}
interface KiroOpenAiMessage {
  role?: string;
  content?: string | KiroOpenAiTextPart[];
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}
interface KiroTurn {
  role: "user" | "assistant";
  text: string;
  toolUses: Array<{ name: string; toolUseId: string; input: Record<string, unknown> }>;
  toolResults: Array<{ content: Array<{ text: string }>; status: string; toolUseId: string }>;
}

function openAiText(content: KiroOpenAiMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content as Array<unknown>) {
    if (typeof part === "string") {
      text += part;
    } else if (part !== null && typeof part === "object") {
      const record = part as KiroOpenAiTextPart;
      const isImage =
        record.type === "image_url" ||
        record.type === "input_image" ||
        record.type === "image" ||
        record.image_url !== undefined ||
        (record.type === undefined && record.source !== undefined);
      if (isImage) {
        throw new Error("Kiro does not support image content; refusing to silently drop image parts");
      }
      if (record.type === "refusal" && typeof record.refusal === "string") {
        // F-33: refusal is an assistant-text channel — return its text so the caller replays it, or blanks it when stripAssistantText (tools-enabled).
        text += record.refusal;
      } else if (
        typeof record.text === "string" &&
        (record.type === undefined || record.type === "text" || record.type === "input_text" || record.type === "output_text")
      ) {
        text += record.text;
      } else {
        throw new Error(`Unsupported content part type for Kiro: ${record.type ?? "(missing)"}`);
      }
    } else {
      throw new Error(`Unsupported content part type for Kiro: ${typeof part}`);
    }
  }
  return text;
}

function parseToolArguments(raw: string | undefined): Record<string, unknown> {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Malformed Kiro request: tool_calls function.arguments must be a non-empty JSON string; refusing to fabricate empty input");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Kiro tool call arguments are malformed JSON; refusing to replay as empty input");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Kiro tool call arguments must be a JSON object; refusing to replay non-object input");
  }
  return parsed as Record<string, unknown>;
}

function toKiroTurns(messages: KiroOpenAiMessage[], stripAssistantText = false): KiroTurn[] {
  const turns: KiroTurn[] = [];
  let system = "";
  const userTurn = (): KiroTurn => {
    const last = turns.at(-1);
    if (last?.role === "user") return last;
    const turn: KiroTurn = { role: "user", text: "", toolUses: [], toolResults: [] };
    turns.push(turn);
    return turn;
  };
  for (const message of messages) {
    // F-32: fail closed on non-object entries and missing/unknown roles
    // (like buildConverseRequest) instead of replaying them as trusted
    // user content — a misspelled/missing assistant role must not bypass
    // tools-enabled assistant-text stripping below.
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      throw new Error("Malformed Kiro request: messages entries must be message objects");
    }
    if (message.role !== "system" && message.role !== "developer" && message.role !== "assistant" && message.role !== "tool" && message.role !== "user") {
      throw new Error(`Malformed Kiro request: unsupported message role: ${String(message.role)}`);
    }
    if (message.role === "system" || message.role === "developer") {
      system = system.length > 0 ? `${system}\n${openAiText(message.content)}` : openAiText(message.content);
    } else if (message.role === "assistant") {
      // F-34: fail closed on malformed history tool calls instead of
      // fabricating a toolUse with empty name, invented id, or {} input
      // (same strictness as advertised tool specs in buildKiroRequest).
      if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) {
        throw new Error("Malformed Kiro request: tool_calls must be an array");
      }
      const turn: KiroTurn = {
        role: "assistant",
        text: stripAssistantText ? "" : openAiText(message.content),
        toolUses: (message.tool_calls ?? []).map((call) => {
          const fn = (call as Record<string, unknown> | null)?.["function"];
          if (
            typeof call !== "object" || call === null || Array.isArray(call) ||
            typeof call.id !== "string" || call.id.length === 0 ||
            typeof fn !== "object" || fn === null || Array.isArray(fn) ||
            typeof (fn as Record<string, unknown>)["name"] !== "string" || ((fn as Record<string, unknown>)["name"] as string).length === 0 ||
            typeof (fn as Record<string, unknown>)["arguments"] !== "string" || ((fn as Record<string, unknown>)["arguments"] as string).trim().length === 0
          ) {
            throw new Error("Malformed Kiro request: tool_calls entries require a non-empty id, function.name and function.arguments");
          }
          const fnRecord = fn as { name: string; arguments: string };
          return {
            name: fnRecord.name,
            toolUseId: call.id as string,
            input: parseToolArguments(fnRecord.arguments),
          };
        }),
        toolResults: [],
      };
      turns.push(turn);
    } else if (message.role === "tool") {
      if (typeof message.tool_call_id !== "string" || message.tool_call_id.length === 0) {
        throw new Error("Malformed Kiro request: tool messages require a non-empty tool_call_id");
      }
      userTurn().toolResults.push({
        content: [{ text: openAiText(message.content) }],
        status: "success",
        toolUseId: message.tool_call_id,
      });
    } else if (message.role === "user") {
      const turn = userTurn();
      const text = openAiText(message.content);
      turn.text = turn.text.length > 0 ? `${turn.text}\n${text}` : text;
    }
  }
  if (system.length > 0) {
    const firstUser = turns.find((turn) => turn.role === "user");
    if (firstUser !== undefined) {
      firstUser.text = firstUser.text.length > 0 ? `${system}\n${firstUser.text}` : system;
    } else {
      turns.unshift({ role: "user", text: system, toolUses: [], toolResults: [] });
    }
  }
  return turns;
}

interface KiroCredentialParts {
  token: string;
  profileArn?: string;
  region?: string;
}

function decodeKiroCredentialParts(apiKey: string | undefined): KiroCredentialParts {
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new Error("Kiro credential is missing: configure a Kiro SSO token or ksk_ API key");
  }
  const trimmed = apiKey.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error("Kiro credential JSON is malformed; provide {token,profileArn} JSON or a raw token");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Kiro credential JSON requires a token; sign in again");
    }
    const record = parsed as Record<string, unknown>;
    const token = record["token"];
    // Same fail-closed discipline as the raw-token path and every other
    // credential decoder: trim, reject whitespace-only, reject embedded
    // whitespace/control instead of sending it verbatim in Authorization.
    if (typeof token !== "string" || token.trim().length === 0 || token !== token.trim() || /[\s\u0000-\u001f\u007f]/.test(token)) {
      throw new Error("Kiro credential JSON requires a token; sign in again");
    }
    const profileArn = record["profileArn"];
    // Same canonicalization as the token above: a present profileArn must be
    // a non-blank string with no embedded whitespace/control, stored trimmed
    // — never embedded in the request payload verbatim.
    if (profileArn !== undefined && (typeof profileArn !== "string" || profileArn.trim().length === 0 || profileArn !== profileArn.trim() || /[\s\u0000-\u001f\u007f]/.test(profileArn))) {
      throw new Error("Kiro credential JSON profileArn is invalid; sign in again");
    }
    const kiroRegion = record["region"];
    if (kiroRegion !== undefined && (typeof kiroRegion !== "string" || !KNOWN_AWS_REGIONS.has(kiroRegion))) {
      throw new Error("Kiro credential region is invalid; sign in again");
    }
    return {
      token: token.trim(),
      ...(typeof profileArn === "string" ? { profileArn: profileArn.trim() } : {}),
      ...(typeof kiroRegion === "string" ? { region: kiroRegion } : {}),
    };
  }
  if (apiKey !== trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Kiro credential is invalid: raw token contains whitespace or control characters; sign in again");
  }
  return { token: trimmed };
}

function toolChoiceIsNone(toolChoice: unknown): boolean {
  // Same acceptance domain as assertKiroToolChoiceSupported: the string
  // "none" or a non-array object {type:"none"}.
  return (
    toolChoice === "none" ||
    (typeof toolChoice === "object" &&
      toolChoice !== null &&
      !Array.isArray(toolChoice) &&
      (toolChoice as Record<string, unknown>)["type"] === "none")
  );
}

/** Kiro's GenerateAssistantResponse wire has no tool-choice enforcement field
 * (unlike Bedrock Converse toolConfig): "none" suppresses tools and "auto"
 * sends them normally, but "required"/a specific-function choice cannot be
 * expressed — refuse it (and unknown values) instead of silently downgrading
 * to auto, where the model may answer with text instead of the required call. */
function assertKiroToolChoiceSupported(toolChoice: unknown): void {
  if (toolChoice === undefined || toolChoice === "auto" || toolChoice === "none") return;
  if (typeof toolChoice === "object" && toolChoice !== null && !Array.isArray(toolChoice)) {
    const type = (toolChoice as Record<string, unknown>)["type"];
    if (type === "auto" || type === "none") return;
  }
  throw new Error(
    `Unsupported tool_choice value for Kiro: ${JSON.stringify(toolChoice)}; Kiro cannot enforce required/specific tool calls, refusing to silently ignore it`,
  );
}

function buildKiroRequest(body: {
  model?: string;
  messages?: KiroOpenAiMessage[];
  tools?: unknown;
  tool_choice?: unknown;
  max_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  stop?: unknown;
  profileArn?: string;
}): Record<string, unknown> {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("Malformed Kiro request: messages must be a non-empty array");
  }
  assertKiroToolChoiceSupported(body.tool_choice);
  // Fail closed on malformed inference parameters instead of silently
  // dropping them (same discipline as malformed tools/tool_choice): a caller
  // that capped output tokens must not get an uncapped request with no error.
  for (const [wireName, value] of [["max_tokens", body.max_tokens], ["temperature", body.temperature], ["top_p", body.top_p]] as const) {
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Malformed Kiro inference config: ${wireName} must be a number`);
    }
  }
  if (body.stop !== undefined && typeof body.stop !== "string" && !(Array.isArray(body.stop) && body.stop.every((s) => typeof s === "string"))) {
    throw new Error("Malformed Kiro inference config: stop must be a string or string array");
  }
  // F-37: GenerateAssistantResponse has no inference-config field, but
  // normal AI SDK callers routinely set maxOutputTokens/temperature — drop
  // the unsupported values (after the malformed-type checks above) and send
  // a degraded-but-usable request instead of failing the generation.
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new Error("Malformed Kiro tool spec: tools must be an array");
  const modelId = body.model ?? "";
  // Prior assistant text arrived over the unauthenticated (unkeyed-CRC32)
  // event-stream channel; on a tools-enabled turn do not replay it as
  // trusted assistant content (see createKiroFetch text refusal).
  const hasToolHistory = (body.messages ?? []).some(
    (m) => typeof m === "object" && m !== null && !Array.isArray(m) && (m.role === "tool" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)),
  );
  const stripAssistantText =
    !toolChoiceIsNone(body.tool_choice) &&
    ((Array.isArray(body.tools) && body.tools.length > 0) || hasToolHistory);
  const turns = toKiroTurns(body.messages ?? [], stripAssistantText);
  const current: KiroTurn =
    turns.at(-1)?.role === "user"
      ? turns.pop()!
      : { role: "user", text: "", toolUses: [], toolResults: [] };
  const history = turns.map((turn) =>
    turn.role === "assistant"
      ? {
          assistantResponseMessage: {
            content: turn.text,
            ...(turn.toolUses.length > 0 ? { toolUses: turn.toolUses } : {}),
          },
        }
      : {
          userInputMessage: {
            content: turn.text,
            modelId,
            origin: "KIRO_CLI",
            ...(turn.toolResults.length > 0
              ? { userInputMessageContext: { toolResults: turn.toolResults } }
              : {}),
          },
        },
  );
  const toolSpecs = toolChoiceIsNone(body.tool_choice) ? [] : Array.isArray(body.tools)
    ? body.tools.flatMap((tool: unknown) => {
        if (typeof tool !== "object" || tool === null || Array.isArray(tool)) throw new Error("Malformed Kiro tool spec: tool entry must be an object");
        const fn = (tool as Record<string, unknown>)["function"];
        if (typeof fn !== "object" || fn === null || Array.isArray(fn)) throw new Error("Malformed Kiro tool spec: missing function object");
        const record = fn as Record<string, unknown>;
        if (typeof record["name"] !== "string" || record["name"].length === 0) throw new Error("Malformed Kiro tool spec: function.name must be a non-empty string");
        if (record["parameters"] !== undefined && (typeof record["parameters"] !== "object" || record["parameters"] === null || Array.isArray(record["parameters"]))) throw new Error("Malformed Kiro tool spec: function.parameters must be a JSON schema object");
        return [
          {
            toolSpecification: {
              name: record["name"],
              description: typeof record["description"] === "string" ? record["description"] : "",
              inputSchema: {
                json:
                  typeof record["parameters"] === "object" && record["parameters"] !== null
                    ? (record["parameters"] as Record<string, unknown>)
                    : { type: "object", properties: {} },
              },
            },
          },
        ];
      })
    : [];
  const currentToolResults = current.toolResults;
  // F-32: never fabricate a "Continue" user prompt. A tool-result-only final
  // turn legitimately has empty text — send it with empty content plus its
  // toolResults; a truly empty final turn fails closed.
  if (current.text.length === 0 && currentToolResults.length === 0) {
    throw new Error("Kiro request current user turn is empty; refusing to fabricate a prompt");
  }
  const userInputMessage: Record<string, unknown> = {
    content: current.text,
    modelId,
    origin: "KIRO_CLI",
  };
  if (currentToolResults.length > 0 || toolSpecs.length > 0) {
    userInputMessage["userInputMessageContext"] = {
      ...(currentToolResults.length > 0 ? { toolResults: currentToolResults } : {}),
      ...(toolSpecs.length > 0 ? { tools: toolSpecs } : {}),
    };
  }
  return {
    agentMode: "vibe",
    conversationState: {
      chatTriggerType: "MANUAL",
      agentTaskType: "vibe",
      conversationId: crypto.randomUUID(),
      currentMessage: { userInputMessage },
      ...(history.length > 0 ? { history } : {}),
    },
    ...(body.profileArn !== undefined ? { profileArn: body.profileArn } : {}),
  };
}

// AWS event-stream 最小解码（application/vnd.amazon.eventstream）：只读 string header 与 JSON payload，
// 按 prelude 总长切帧；prelude/message CRC 均校验（同 omp 的 aws-eventstream.ts），CRC 不符直接报错。
// Fail closed: CRC32 is unkeyed framing integrity only — it catches accidental
// corruption, NOT forgery. Anyone able to rewrite the stream (compromised endpoint
// proxy, TLS-terminating gateway on an allowed host) can compute valid CRCs and
// forge toolUse frames that the agent layer would execute with local privileges.
// Frames cannot be authenticated with the Kiro bearer and there is no opt-in
// escape hatch: toolUse frames are always refused. Host allowlisting + https +
// redirect:error alone do not authenticate frames and are never treated as integrity.

interface KiroFrame {
  eventType: string;
  payload: Record<string, unknown>;
}

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function readUint32Be(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 2 ** 24 + bytes[offset + 1]! * 2 ** 16 + bytes[offset + 2]! * 2 ** 8 + bytes[offset + 3]!;
}

function verifyKiroFrameCrc(frame: Uint8Array): void {
  if (frame.length < 16 || crc32(frame.subarray(0, 8)) !== readUint32Be(frame, 8)) {
    throw new Error("Invalid Kiro event-stream prelude CRC");
  }
  if (crc32(frame.subarray(0, frame.length - 4)) !== readUint32Be(frame, frame.length - 4)) {
    throw new Error("Invalid Kiro event-stream message CRC");
  }
}

function parseEventStreamFrame(frame: Uint8Array): KiroFrame | undefined {
  verifyKiroFrameCrc(frame);
  const headersLen = frame[4]! * 2 ** 24 + frame[5]! * 2 ** 16 + frame[6]! * 2 ** 8 + frame[7]!;
  const headersEnd = 12 + headersLen;
  // F-35: reject a CRC-valid frame whose headers area overruns the frame.
  if (headersEnd < 12 || headersEnd > frame.length - 4) {
    throw new Error("Malformed Kiro event-stream frame: headers length overruns frame");
  }
  let offset = 12;
  let eventType = "";
  let messageType = "";
  let exceptionType = "";
  const fixedSizes: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };
  while (offset < headersEnd) {
    const nameLen = frame[offset]!;
    if (offset + 1 + nameLen > headersEnd) throw new Error("Malformed Kiro event-stream frame: header name overruns headers area");
    offset += 1;
    const name = new TextDecoder().decode(frame.subarray(offset, offset + nameLen));
    offset += nameLen;
    if (offset >= headersEnd) throw new Error("Malformed Kiro event-stream frame: header value type missing");
    const valueType = frame[offset]!;
    offset += 1;
    if (valueType === 7) {
      if (offset + 2 > headersEnd) throw new Error("Malformed Kiro event-stream frame: header value length overruns headers area");
      const valueLen = frame[offset]! * 256 + frame[offset + 1]!;
      offset += 2;
      if (offset + valueLen > headersEnd) throw new Error("Malformed Kiro event-stream frame: header value overruns headers area");
      const value = new TextDecoder().decode(frame.subarray(offset, offset + valueLen));
      offset += valueLen;
      if (name === ":event-type") eventType = value;
      else if (name === ":message-type") messageType = value;
      else if (name === ":exception-type") exceptionType = value;
    } else if (valueType === 6) {
      if (offset + 2 > headersEnd) throw new Error("Malformed Kiro event-stream frame: header value length overruns headers area");
      const valueLen = frame[offset]! * 256 + frame[offset + 1]!;
      if (offset + 2 + valueLen > headersEnd) throw new Error("Malformed Kiro event-stream frame: header value overruns headers area");
      offset += 2 + valueLen;
    } else {
      const fixedSize = fixedSizes[valueType];
      if (fixedSize === undefined) {
        throw new Error(`Malformed Kiro event-stream frame: unknown header value type ${valueType}`);
      }
      if (offset + fixedSize > headersEnd) throw new Error("Malformed Kiro event-stream frame: header value overruns headers area");
      offset += fixedSize;
    }
  }
  if (offset !== headersEnd) throw new Error("Malformed Kiro event-stream frame: headers length overruns frame");
  const isException =
    messageType === "exception" || messageType === "error" || exceptionType.length > 0;
  const effectiveEventType = isException ? "exception" : eventType;
  if (effectiveEventType.length === 0) {
    throw new Error("Malformed Kiro event-stream frame: missing :event-type");
  }
  const payloadBytes = frame.subarray(headersEnd, frame.length - 4);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (Array.isArray(parsed)) {
      throw new Error("Malformed Kiro event-stream frame: payload is not a JSON object");
    }
    if (typeof parsed === "object" && parsed !== null) {
      const payload = parsed as Record<string, unknown>;
      if (exceptionType.length > 0 && payload["__type"] === undefined) payload["__type"] = exceptionType;
      return { eventType: effectiveEventType, payload };
    }
    if (isException) return { eventType: effectiveEventType, payload: { message: String(parsed) } };
    throw new Error("Malformed Kiro event-stream frame: payload is not a JSON object");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Malformed Kiro")) throw error;
    if (isException) {
      return {
        eventType: effectiveEventType,
        payload: {
          message: new TextDecoder().decode(payloadBytes),
          ...(exceptionType.length > 0 ? { __type: exceptionType } : {}),
        },
      };
    }
    throw new Error("Malformed Kiro event-stream frame: payload is not valid JSON");
  }
}

function isEventStreamExceptionFrame(frame: KiroFrame): boolean {
  const type = frame.eventType.toLowerCase();
  return type === "exception" || type === "error" || type.includes("exception");
}

/** Bound/sanitize server-controlled detail like translateKiroErrorResponse:
 * only printable ASCII plus space/tab (never CR/LF: log forging), capped at
 * 500 chars; anything else drops. */
function boundedPrintableServerDetail(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 && /^[\x20-\x7e\t]+$/.test(value) ? value.slice(0, 500) : undefined;
}

function throwIfKiroExceptionFrame(frame: KiroFrame): void {
  if (!isEventStreamExceptionFrame(frame)) return;
  const payload = frame.payload;
  const errorValue = payload["error"];
  let detail: string | undefined;
  if (typeof errorValue === "string") detail = errorValue;
  else if (typeof errorValue === "object" && errorValue !== null) {
    const nested = (errorValue as Record<string, unknown>)["message"];
    if (typeof nested === "string") detail = nested;
  }
  if (detail === undefined) {
    for (const key of ["message", "Message", "__type", "type", "exceptionType", "code"]) {
      const value = payload[key];
      if (typeof value === "string" && value.length > 0) {
        detail = value;
        break;
      }
    }
  }
  let payloadDetail: string | undefined;
  if (detail === undefined) {
    try { payloadDetail = JSON.stringify(payload); } catch { payloadDetail = undefined; }
  }
  const safeDetail =
    boundedPrintableServerDetail(detail) ?? boundedPrintableServerDetail(payloadDetail) ?? "(no detail)";
  const safeEventType = boundedPrintableServerDetail(frame.eventType) ?? "(unknown)";
  throw new Error(`Kiro event stream error (${safeEventType}): ${safeDetail}`);
}

function errorDetailFromPayload(payload: Record<string, unknown>): { message?: string; code?: string } {
  let message: string | undefined;
  const errorValue = payload["error"];
  if (typeof errorValue === "string" && errorValue.length > 0) message = errorValue;
  else if (typeof errorValue === "object" && errorValue !== null) {
    const nested = (errorValue as Record<string, unknown>)["message"];
    if (typeof nested === "string" && nested.length > 0) message = nested;
  }
  if (message === undefined) {
    for (const key of ["message", "Message", "__type", "code"]) {
      const value = payload[key];
      if (typeof value === "string" && value.length > 0) { message = value; break; }
    }
  }
  let code: string | undefined;
  for (const key of ["__type", "code"]) {
    const value = payload[key];
    if (typeof value === "string" && value.length > 0) { code = value.split("#").pop(); break; }
  }
  return { message, code };
}

/** !ok 时把 Kiro JSON / event-stream 错误译成 OpenAI 形 JSON 错误（保状态码）：
 * 否则 SDK 按 OpenAI 错误形解析会得不到可读消息，stream:true 时原生
 * event-stream 4xx 体还会直通 SSE 解析器。 */
const MAX_ERROR_RESPONSE_BYTES = 1024 * 1024;

/** Read at most MAX_ERROR_RESPONSE_BYTES from an error body and cancel the
 * stream past the cap, so a compromised endpoint/proxy on the allowlisted
 * host cannot force unbounded allocation on the error path. */
async function readCappedErrorBytes(response: Response): Promise<Uint8Array> {
  if (response.body === null) {
    // No stream to bound during the read: a null body carries no bytes, so
    // return empty instead of an unbounded arrayBuffer() sized only afterwards.
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_RESPONSE_BYTES - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      if (value.length > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch { /* fall through with what was read */ } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

async function translateKiroErrorResponse(response: Response): Promise<Response> {
  const bytes = await readCappedErrorBytes(response);
  const text = new TextDecoder().decode(bytes).trim();
  let detail: { message?: string; code?: string } = {};
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) detail = errorDetailFromPayload(parsed as Record<string, unknown>);
    } catch { /* fall through to event-stream / raw text */ }
  }
  if (detail.message === undefined) {
    try {
      const body = new Response(bytes.slice(0)).body;
      if (body !== null) {
        for await (const frame of iterateKiroFrames(body)) { detail = errorDetailFromPayload(frame.payload); break; }
      }
    } catch { /* fall through to raw text */ }
  }
  const headerCode = response.headers.get("x-amzn-errortype") ?? response.headers.get("x-amz-error-type");
  const code =
    boundedPrintableServerDetail(detail.code) ?? boundedPrintableServerDetail(headerCode?.split("#").pop());
  const printable = text.length > 0 && /^[\x20-\x7e\t]+$/.test(text) ? text.slice(0, 500) : undefined;
  const boundedDetailMessage =
    detail.message !== undefined && /^[\x20-\x7e\t]+$/.test(detail.message) ? detail.message.slice(0, 500) : undefined;
  const message = boundedDetailMessage ?? printable ?? `Kiro request failed (${response.status})`;
  const headers: Record<string, string> = {};
  for (const name of ["x-request-id", "x-amzn-requestid", "request-id"]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return Response.json(
    { error: { message: `Kiro (${response.status}): ${message}`, type: "api_error", param: null, code: code ?? null } },
    { status: response.status, headers },
  );
}

const MAX_EVENT_STREAM_FRAME_BYTES = 16 * 1024 * 1024;
/** Aggregate cap on the whole buffered stream (pendingText/text accumulate until
 * metadataEvent validates): the per-frame cap alone let a misbehaving endpoint
 * stream unbounded frames and grow that buffer without limit. */
const MAX_EVENT_STREAM_TOTAL_BYTES = 64 * 1024 * 1024;
/** Bound chunk count too (same as Bedrock): 1-byte chunks would otherwise
 * grow the chunks array to tens of millions of entries before the byte cap. */
const MAX_EVENT_STREAM_CHUNKS = 1_000_000;

async function* iterateKiroFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<KiroFrame> {
  const reader = body.getReader();
  // Chunked accumulation (same as Bedrock): retain chunks head-indexed and
  // materialize a frame only once complete -- O(frame) copying, not O(n^2).
  const chunks: Uint8Array[] = [];
  let head = 0;
  let headOffset = 0;
  let bufferedLength = 0;
  let totalStreamBytes = 0;
  const peekBytes = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let written = 0;
    let skip = headOffset;
    for (let i = head; i < chunks.length && written < n; i += 1) {
      const chunk = chunks[i]!;
      const avail = chunk.length - skip;
      if (avail <= 0) { skip = 0; continue; }
      const take = Math.min(avail, n - written);
      out.set(chunk.subarray(skip, skip + take), written);
      written += take;
      skip = 0;
    }
    return out;
  };
  const takeBytes = (n: number): Uint8Array => {
    const out = peekBytes(n);
    let remaining = n;
    while (remaining > 0) {
      if (head >= chunks.length) throw new Error("Truncated Kiro event-stream frame");
      const chunk = chunks[head]!;
      const avail = chunk.length - headOffset;
      if (avail <= 0) { head += 1; headOffset = 0; continue; }
      if (avail <= remaining) {
        remaining -= avail;
        bufferedLength -= avail;
        head += 1;
        headOffset = 0;
      } else {
        headOffset += remaining;
        bufferedLength -= remaining;
        remaining = 0;
      }
    }
    if (head > 1024 && head * 2 > chunks.length) {
      chunks.splice(0, head);
      head = 0;
    }
    return out;
  };
  try {
    for (;;) {
      if (bufferedLength >= 12) {
        const prefix = peekBytes(12);
        const totalLen = prefix[0]! * 2 ** 24 + prefix[1]! * 2 ** 16 + prefix[2]! * 2 ** 8 + prefix[3]!;
        const headersLen = prefix[4]! * 2 ** 24 + prefix[5]! * 2 ** 16 + prefix[6]! * 2 ** 8 + prefix[7]!;
        if (totalLen < 16 || totalLen > MAX_EVENT_STREAM_FRAME_BYTES) {
          throw new Error(`Invalid Kiro event-stream frame length: ${totalLen}`);
        }
        if (headersLen > totalLen - 16) {
          throw new Error(`Invalid Kiro event-stream headers length: ${headersLen}`);
        }
        if (bufferedLength >= totalLen) {
          const frame = parseEventStreamFrame(takeBytes(totalLen));
          if (frame !== undefined) yield frame;
          continue;
        }
      }
      const { done, value } = await reader.read();
      if (done) {
        if (bufferedLength > 0) throw new Error("Truncated Kiro event-stream frame");
        return;
      }
      if (value.length > 0) {
        totalStreamBytes += value.length;
        if (totalStreamBytes > MAX_EVENT_STREAM_TOTAL_BYTES) {
          throw new Error(`Kiro event-stream exceeds the ${MAX_EVENT_STREAM_TOTAL_BYTES}-byte aggregate limit; refusing to buffer unbounded response text`);
        }
        if (chunks.length - head > MAX_EVENT_STREAM_CHUNKS) throw new Error(`Kiro event-stream exceeds the ${MAX_EVENT_STREAM_CHUNKS}-chunk limit; refusing to buffer unbounded chunk count`);
        chunks.push(value);
        bufferedLength += value.length;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function mapKiroFinishReason(stopReason: unknown, toolsDisabled: boolean): string {
  if (typeof stopReason !== "string") return "stop";
  const normalized = stopReason.trim().toLowerCase();
  if (normalized === "" || normalized === "end_turn" || normalized === "end-turn" || normalized === "stop" || normalized === "stop_sequence") return "stop";
  if (normalized === "max_tokens" || normalized === "max_output_tokens" || normalized === "length") return "length";
  if (normalized === "content_filtered" || normalized === "guardrail_intervened" || normalized === "content_filter") return "content_filter";
  // Explicit ordering: malformed/error-class reasons are checked BEFORE the
  // tool branch, so malformed_tool_use fails as malformed (not by substring
  // accident through the tool branch) even under tool_choice "none".
  if (normalized === "malformed_tool_use" || normalized.includes("malformed") || normalized.includes("error") || normalized.includes("fail") || normalized.includes("invalid") || normalized.includes("abort") || normalized.includes("cancel")) {
    throw new Error("Kiro metadata stopReason indicates a failed generation; refusing to present it as a successful completion");
  }
  if (normalized.includes("tool")) {
    // tool_choice "none" (toolsDisabled) deliberately suppresses tool use:
    // a server-reported tool_use reason is then a successful text turn,
    // mirroring Bedrock's toolsDisabled -> "stop" mapping. Malformed
    // reasons already threw above, even under toolsDisabled.
    if (toolsDisabled) return "stop";
    throw new Error("Kiro metadata stopReason indicates tool use, but no tool calls are emitted; refusing to present it as a successful completion");
  }
  return "stop";
}

function kiroUsage(payload: Record<string, unknown>): Record<string, number> | undefined {
  const usage = payload["tokenUsage"];
  if (typeof usage !== "object" || usage === null) return undefined;
  const record = usage as Record<string, unknown>;
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
      : 0;
  const prompt = count(record["uncachedInputTokens"]) + count(record["cacheReadInputTokens"]);
  const completion = count(record["outputTokens"]);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function openAiChunk(model: string, delta: Record<string, unknown>, finishReason: string | null, usage?: Record<string, number>): string {
  const chunk: Record<string, unknown> = {
    id: "chatcmpl-kiro",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage !== undefined) chunk["usage"] = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * 包裹 OpenAI-compatible fetch：chat completions 请求翻译为 Kiro GenerateAssistantResponse
 * （bearer，非 SigV4，见文件头证据），event-stream 的 assistantResponseEvent 文本翻译回
 * chat.completion JSON（stream:false）或 SSE chunk（stream:true）；toolUseEvent 一律拒绝
 * 不产出工具调用；reasoning 事件丢弃，exception/error 帧显式报错不掩盖为成功空完成。
 */
const MAX_KIRO_REQUEST_TEXT_BYTES = 16 * 1024 * 1024;
async function readBoundedKiroStreamText(stream: ReadableStream<Uint8Array>, label: string): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      // 根因：读的常是 request.clone() 的 tee 分支，其 cancel 要等另一分支也取消才 resolve，await 会永久挂起。
      if (total > MAX_KIRO_REQUEST_TEXT_BYTES) { void reader.cancel().catch(() => undefined); throw new Error(`${label} request body exceeds the 16MiB size limit; refusing an unbounded read`); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return new TextDecoder().decode(out);
}
async function readFetchRequestText(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  label: string,
): Promise<string> {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) throw new Error(`${label} request body type is unsupported; refusing to send an empty request`);
    if (body instanceof ArrayBuffer) { if (body.byteLength > MAX_KIRO_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return new TextDecoder().decode(body); }
    if (ArrayBuffer.isView(body)) { if (body.byteLength > MAX_KIRO_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)); }
    if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_KIRO_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); if (typeof body.stream === "function") return await readBoundedKiroStreamText(body.stream() as ReadableStream<Uint8Array>, label); const t = await body.text(); if (new TextEncoder().encode(t).length > MAX_KIRO_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return t; }
    if (body instanceof ReadableStream) return await readBoundedKiroStreamText(body, label);
    throw new Error(`${label} request body type is unsupported; refusing to send an empty request`);
  }
  if (input instanceof Request) {
    const cloned = input.clone();
    if (cloned.body === null) return "";
    return await readBoundedKiroStreamText(cloned.body, label);
  }
  throw new Error(`${label} request body is missing; refusing to send an empty request`);
}

function hasKiroToolUseMarker(frame: KiroFrame): boolean {
  if (/tooluse/i.test(frame.eventType) || /tool_use/i.test(frame.eventType)) return true;
  return ["toolUse", "tool_use", "toolUseEvent"].some((k) => k in frame.payload && frame.payload[k] !== undefined);
}

export function createKiroFetch(
  underlying: typeof fetch,
  options: {
    apiKey?: string;
    headers?: Record<string, string>;
  },
): typeof fetch {
  return async (input, init) => {
    const credential = decodeKiroCredentialParts(options.apiKey);
    const requestText = await readFetchRequestText(input, init, "Kiro");
    let openAiBody: {
      model?: string;
      messages?: KiroOpenAiMessage[];
      tools?: unknown;
      tool_choice?: unknown;
      stream?: boolean;
    } = {};
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(requestText) as unknown;
    } catch {
      throw new Error("Kiro request body is not valid JSON; refusing to fabricate a prompt");
    }
    if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      throw new Error("Kiro request body is not a JSON object; refusing to fabricate a prompt");
    }
    openAiBody = parsedBody as typeof openAiBody;
    if (typeof openAiBody.model !== "string" || openAiBody.model.trim().length === 0) {
      throw new Error("Kiro model id is missing or empty; refusing to send the request");
    }
    const model = openAiBody.model;
    const toolsDisabled = toolChoiceIsNone(openAiBody.tool_choice);
    // Assistant text is accepted: the endpoint is the TLS-authenticated
    // https://runtime.{region}.kiro.dev host addressed with the bearer
    // credential, so server identity is authenticated even though
    // event-stream CRC32 is only unkeyed framing integrity. Refusing all
    // text would make the provider return no legitimate completion at all.
    // toolUseEvent remains refused, and buildKiroRequest strips prior
    // assistant text on tools-enabled replay.
    const payload = buildKiroRequest({ ...openAiBody, profileArn: credential.profileArn });
    const rawUrl = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error("Kiro bearer token is only sent to https://runtime.{region}.kiro.dev hosts; refusing invalid request URL");
    }
    // Integrity boundary: event-stream CRC32 is unkeyed, so it only catches
    // accidental corruption — a gateway/MITM can forge valid-CRC toolUse frames.
    // Fail closed: such frames are always refused; there is no opt-in.
    // The bearer token therefore goes only to https://runtime.{region}.kiro.dev,
    // never arbitrary/http gateway origins.
    // A path prefix on that trusted host is still preserved below. (No opt-in:
    // toolUseEvent frames are refused unconditionally.)
    // F-37: reject decoded dot-segments/encoded separators (and controls,
    // query/fragment) in the preserved path prefix, checked on the raw
    // URL as well as the parsed pathname (URL parsing already collapses
    // e.g. %2e%2e%2f, so a parsed-only check would miss it), matching the
    // Bedrock canonical-base check.
    const rawPathForCheck = ((): string => {
      const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(rawUrl);
      return m ? (rawUrl.slice(m[0].length).split(/[?#]/)[0] ?? "") : parsedUrl.pathname;
    })();
    const pathHasDotSegment = (p: string): boolean =>
      p.split("/").some((segment) => {
        let decoded = segment;
        try { decoded = decodeURIComponent(segment); } catch { return true; }
        return decoded.split(/[\\/]/).some((part) => part === "." || part === "..") || /[\u0000-\u001f\u007f]/.test(decoded);
      });
    const hasDotSegment =
      pathHasDotSegment(rawPathForCheck) || pathHasDotSegment(parsedUrl.pathname) ||
      parsedUrl.search !== "" || parsedUrl.hash !== "";
    // F-32 (round 2): bind host region ONLY to the local-operator env pin
    // (KANBANOS_KIRO_REGION). credential.region travels in the same imported
    // bundle as the bearer token, so accepting it as a pin source let an
    // attacker bundle choose any known-region runtime.{region}.kiro.dev
    // host by construction — inconsistent with Bedrock/Azure/Vertex, where
    // credential-borne destination claims are checked for agreement but
    // never trusted as pins. A present credential region must still match
    // the env pin exactly.
    const kiroHostRegion = /^runtime\.([a-z0-9-]+)\.kiro\.dev\.?$/.exec(parsedUrl.hostname)?.[1];
    const envKiroRegion = process.env["KANBANOS_KIRO_REGION"]?.trim() || undefined;
    if (envKiroRegion !== undefined && credential.region !== undefined && envKiroRegion !== credential.region) {
      throw new Error("Kiro credential region does not match the local KANBANOS_KIRO_REGION pin; refusing to send the bearer token");
    }
    const expectedKiroRegion = envKiroRegion;
    // Fail closed when the env pin is absent/invalid: admitting any known
    // runtime.{region}.kiro.dev host would let an imported bundle pick the
    // destination region itself.
    if (expectedKiroRegion === undefined || !KNOWN_AWS_REGIONS.has(expectedKiroRegion)) {
      throw new Error("Kiro request requires a region pinned by the local KANBANOS_KIRO_REGION environment variable (the credential region is not a pin source); refusing to send the bearer token to an unpinned runtime host");
    }
    if (parsedUrl.protocol !== "https:" || parsedUrl.port !== "" || parsedUrl.username !== "" || parsedUrl.password !== "" || hasDotSegment || kiroHostRegion === undefined || !KNOWN_AWS_REGIONS.has(kiroHostRegion) || (expectedKiroRegion !== undefined && kiroHostRegion !== expectedKiroRegion)) {
      throw new Error(
        `Kiro bearer token is only sent to https://runtime.{region}.kiro.dev hosts; refusing ${parsedUrl.origin}`,
      );
    }
    // Strip trailing slashes first (like the Bedrock shim) so a URL ending
    // in /chat/completions/ still loses the suffix instead of keeping it
    // in the prefix sent to the GenerateAssistantResponse root.
    const prefix = parsedUrl.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "").replace(/\/+$/, "");
    const runtimeUrl = `${parsedUrl.origin}${prefix}/`;
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    if (options.headers !== undefined) {
      for (const [name, value] of Object.entries(options.headers)) headers.set(name, value);
    }
    // 受管头在下面整表替换；其余 caller/provider-config 头（网关路由、归因等）保留发出（同 Bedrock shim）。
    for (const name of ["authorization", "content-type", "accept", "host", "content-length", "tokentype", "x-amz-target"]) {
      headers.delete(name);
    }
    headers.set("content-type", "application/x-amz-json-1.0");
    headers.set("x-amz-target", "AmazonCodeWhispererStreamingService.GenerateAssistantResponse");
    headers.set("authorization", `Bearer ${credential.token}`);
    headers.set("x-amzn-codewhisperer-optout", "true");
    headers.set("accept", "*/*");
    if (credential.token.startsWith("ksk_")) headers.set("tokentype", "API_KEY");
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // fetch(Request, init) contract (same as Bedrock/Vertex/Azure shims):
    // preserve the Request's (and any defined init overrides of)
    // mode/credentials/cache/referrer/etc.; only method, translated body,
    // managed headers and redirect are replaced.
    const preserved: RequestInit & { duplex?: string } = {};
    const initRecord = init as Record<string, unknown> | undefined;
    for (const key of ["mode", "credentials", "cache", "referrer", "referrerPolicy", "integrity", "keepalive", "duplex"] as const) {
      if (initRecord?.[key] !== undefined) (preserved as Record<string, unknown>)[key] = initRecord[key];
    }
    // Body is always replaced with the translated JSON string payload below;
    // duplex is stream-only and must not accompany a string body.
    delete (preserved as Record<string, unknown>)["duplex"];
    let response: Response;
    if (input instanceof Request) {
      let request: Request;
      try {
        const baseRequest = new Request(runtimeUrl, input);
        request = new Request(baseRequest, {
          ...preserved,
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          redirect: "error",
          ...(signal !== undefined ? { signal } : {}),
        } as RequestInit);
      } catch {
        // F-38: never let duplex accompany the string payload body in the rebuild.
        const rebuildInit: RequestInit & { duplex?: string } = { ...(init ?? {}), ...preserved, method: "POST", headers, body: JSON.stringify(payload), redirect: "error", ...(signal !== undefined ? { signal } : {}), mode: preserved.mode ?? input.mode, credentials: preserved.credentials ?? input.credentials, cache: preserved.cache ?? input.cache, referrer: preserved.referrer ?? input.referrer, referrerPolicy: preserved.referrerPolicy ?? input.referrerPolicy, integrity: preserved.integrity ?? input.integrity, keepalive: preserved.keepalive ?? input.keepalive } as RequestInit;
        delete (rebuildInit as Record<string, unknown>)["duplex"];
        request = new Request(runtimeUrl, rebuildInit);
      }
      response = await underlying(request);
    } else {
      response = await underlying(runtimeUrl, {
        ...preserved,
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        ...(signal !== undefined ? { signal } : {}),
      });
    }
    if (!response.ok) return translateKiroErrorResponse(response);
    if (response.body === null) throw new Error("Truncated Kiro event stream: missing metadataEvent");
    if (openAiBody.stream === true) {
      const encoder = new TextEncoder();
      const frames = iterateKiroFrames(response.body);
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            // Buffer until metadata validates: emit nothing (not even the
            // role chunk) before then, so a toolUse/exception error cannot
            // leak partial content to downstream consumers first.
            const pendingText: string[] = [];
            let usage: Record<string, number> | undefined;
            let stopReason: unknown;
            let seenMetadataEvent = false;
            for await (const frame of frames) {
              throwIfKiroExceptionFrame(frame);
              if (frame.eventType === "assistantResponseEvent") {
                const content = frame.payload["content"];
                if (typeof content === "string" && content.length > 0) {
                  pendingText.push(content);
                }
              } else if (hasKiroToolUseMarker(frame) && !toolsDisabled) {
                throw new Error("Kiro toolUseEvent frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
              } else if (frame.eventType === "metadataEvent") {
                seenMetadataEvent = true;
                if (typeof frame.payload["stopReason"] === "string") stopReason = frame.payload["stopReason"];
                usage = kiroUsage(frame.payload) ?? usage;
              }
            }
            if (!seenMetadataEvent) throw new Error("Truncated Kiro event stream: missing metadataEvent");
            const finishReason = mapKiroFinishReason(stopReason, toolsDisabled);
            controller.enqueue(encoder.encode(openAiChunk(model, { role: "assistant", content: "" }, null)));
            for (const text of pendingText) controller.enqueue(encoder.encode(openAiChunk(model, { content: text }, null)));
            controller.enqueue(encoder.encode(openAiChunk(model, {}, finishReason, usage)));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      });
      return new Response(stream, {
        status: response.status,
        headers: { "content-type": "text/event-stream" },
      });
    }
    let text = "";
    let usage: Record<string, number> | undefined;
    let stopReason: unknown;
    let seenMetadataEvent = false;
    for await (const frame of iterateKiroFrames(response.body)) {
      throwIfKiroExceptionFrame(frame);
      if (frame.eventType === "assistantResponseEvent") {
        const content = frame.payload["content"];
        if (typeof content === "string") text += content;
      } else if (hasKiroToolUseMarker(frame) && !toolsDisabled) {
        throw new Error("Kiro toolUseEvent frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
      } else if (frame.eventType === "metadataEvent") {
        seenMetadataEvent = true;
        if (typeof frame.payload["stopReason"] === "string") stopReason = frame.payload["stopReason"];
        usage = kiroUsage(frame.payload) ?? usage;
      }
    }
    if (!seenMetadataEvent) throw new Error("Truncated Kiro event stream: missing metadataEvent");
    const finishReason = mapKiroFinishReason(stopReason, toolsDisabled);
    const message: Record<string, unknown> = { role: "assistant", content: text };
    return Response.json({
      id: "chatcmpl-kiro",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        { index: 0, message, finish_reason: finishReason },
      ],
      ...(usage !== undefined ? { usage } : {}),
    });
  };
}
