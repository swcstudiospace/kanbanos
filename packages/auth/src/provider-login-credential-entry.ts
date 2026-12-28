// 凭据录入型登录（Cloudflare AI Gateway,同 oh-my-pi loginCloudflareGateway 的 serializeCloudflareCredential）：
// 用户在表单直接填 token + accountId + gatewayId,无 OAuth 跳转。begin 只做校验与会话登记,
// 首次 poll 即完成：credential.accessToken 为序列化 JSON（凭据库口径）,poll.apiKey 为原始 token
// （materialize 用）,credential.endpoint 为 {accountId, gatewayId} JSON（端点 token 替换用）。
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { Secret } from "#auth/secret";
import { KNOWN_AWS_REGIONS } from "@kanbanos/shared/providerLoginRules";

/** 凭据录入流的字段形状（字段名与校验规则由 provider spec 决定）。 */
export interface ProviderCredentialEntryFlow {
  readonly kind: "credential-entry";
  readonly providerId: string;
  /** Raw form fields by name (e.g. token, accountId, gatewayId). */
  readonly fields: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/** 凭据录入登录返回的供应商控制台地址（表单会用浏览器打开）。 */
const CREDENTIAL_CONSOLE_URLS: Readonly<Record<string, string>> = {
  "bedrock-mantle": "https://console.aws.amazon.com/bedrock",
  "amazon-bedrock": "https://console.aws.amazon.com/bedrock",
  "google-vertex": "https://console.cloud.google.com/vertex-ai",
  azure: "https://portal.azure.com",
  kiro: "https://app.kiro.dev",
};

export function credentialConsoleUrl(providerId: string): string {
  // 其余凭据录入 provider 只有两个 cloudflare-*。
  return CREDENTIAL_CONSOLE_URLS[providerId] ?? "https://dash.cloudflare.com";
}

interface CredentialEntrySpec {
  /** Required field names in form order. */
  readonly required: readonly string[];
  /** Fields validated against the URL-path-safe id charset. */
  readonly idFields: readonly string[];
  /** Optional fields copied into the serialized credential when present. */
  readonly optional?: readonly string[];
}

/** Per-provider entry specs (mirrors the bootstrap port's required-fields map). */
const CREDENTIAL_ENTRY_SPECS: Readonly<Record<string, CredentialEntrySpec>> = {
  "cloudflare-ai-gateway": {
    required: ["token", "accountId", "gatewayId"],
    idFields: ["accountId", "gatewayId"],
  },
  "cloudflare-workers-ai": {
    required: ["token", "accountId"],
    idFields: ["accountId"],
  },
  "bedrock-mantle": {
    required: ["token", "region"],
    idFields: ["region"],
  },
  // Google Vertex：只录 ADC 文件路径引用（校验与序列化在 credentialEntryResult 特判），token 素材不进凭据库。
  "google-vertex": {
    required: ["adcPath"],
    idFields: [],
    // project/location 可选录入：登录时写入 materialized 凭据成为目的地绑定，
    // 运行时不再从导入的 provider-config headers 取目的地（见 vertex-kiro-fetch）。
    optional: ["project", "location"],
  },
  // Amazon Bedrock（omp env hook `aws-bedrock`）：录入 IAM access key + region，sessionToken 可选；
  // 密钥序列化进凭据库（同 bedrock-mantle 的 sink 口径），region 只进 endpoint 元数据。
  "amazon-bedrock": {
    required: ["accessKeyId", "secretAccessKey", "region", "accountId"],
    idFields: ["region", "accountId"],
    optional: ["sessionToken"],
  },
  // Kiro：ksk_ API key 或 SSO bearer token，profileArn 可选（形状同 vertex-kiro-fetch 的解码器）。
  kiro: {
    required: ["token"],
    idFields: [],
    optional: ["profileArn"],
  },
  // Azure OpenAI：录入 apiKey + tenantHost，序列化为凭据库的 {apiKey, tenantHost}
  // 登录绑定凭据（见 azure-openai-fetch resolveAzureCredential），使 shim 的
  // tenant pin 来自登录 provenance 而不依赖本机环境变量或导入配置。
  azure: {
    required: ["apiKey", "tenantHost"],
    idFields: [],
  },
};

/** Uniform ADC validation failure: never echo the path or distinguish
 * not-found / invalid-JSON / wrong-type, so login validation cannot be used
 * as a local file existence/content oracle. */
function invalidAdc(): never {
  throw new AuthError(
    "invalid_credential",
    "ADC credentials file is invalid; enter a readable ADC file under your home or temp directory",
  );
}

function isUnderRoot(filePath: string, root: string): boolean {
  const rel = relative(root, filePath);
  // Escape is exactly ".." or "../" / "..\"-prefixed; a name like "..hidden/x" under the root is contained.
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !isAbsolute(rel))
  );
}

/** Vertex ADC 文件校验（同 oh-my-pi google-auth.ts 的来源形状）：
 * regular file (size-capped, any extension — the runtime honors noext paths) contained under home/temp (after
 * realpath, so symlinks cannot escape), parseable JSON, type
 * authorized_user|service_account with required fields present.
 * Async fs/promises only: a large/special file must never block the auth
 * process with a synchronous read/stat. Returns the canonical realpath plus
 * the SHA-256 of the validated file contents; the runtime requires this
 * login fingerprint to still match, so a bare/imported path pointing at an
 * ambient ADC file is not honored. */
async function validateGoogleVertexAdcPath(
  adcPath: string,
): Promise<{ realPath: string; sha256: string }> {
  if (/[\u0000-\u001f\u007f]/.test(adcPath) || adcPath === "~") invalidAdc();
  // Absolute or ~/ only (same shape as bootstrap
  // validateGoogleVertexCredentialEntry and runtime isAdcPathLike): a
  // relative path resolves against cwd, so a file in a home-located
  // workspace could pass home containment and be stored as the canonical
  // realpath, weakening the cwd-containment policy.
  const pathLike =
    adcPath.startsWith("/") ||
    adcPath.startsWith("\\\\") ||
    /^[A-Za-z]:[\\/]/.test(adcPath) ||
    /^~[\\/]/.test(adcPath);
  if (!pathLike) invalidAdc();
  let text: string;
  let realPath: string;
  try {
    const expanded =
      adcPath === "~"
        ? homedir()
        : /^~[\\/]/.test(adcPath)
          ? join(homedir(), adcPath.slice(2))
          : adcPath;
    const resolved = resolve(expanded);
    const real = await realpath(resolved);
    realPath = real;
    const roots = await Promise.all(
      [homedir(), tmpdir()].map(async (root) => {
        try {
          return await realpath(root);
        } catch {
          return resolve(root);
        }
      }),
    );
    if (!roots.some((root) => isUnderRoot(real, root))) invalidAdc();
    // Bounded read: enforce 1MiB during the read itself, not only via stat,
    // so a file grown/swapped after stat is never loaded unbounded.
    // Stat before opening: open(real, "r") on a FIFO blocks until a writer
    // appears, so the isFile guard would never run. O_NONBLOCK on the open
    // closes the stat->open swap race the same way (no effect on regular
    // files); the post-open handle.stat() re-check below is retained.
    const preStat = await stat(real);
    if (!preStat.isFile() || preStat.size > 1024 * 1024) invalidAdc();
    const handle = await open(real, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const fileStat = await handle.stat();
      if (!fileStat.isFile() || fileStat.size > 1024 * 1024) invalidAdc();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const buf = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > 1024 * 1024) invalidAdc();
        chunks.push(buf.subarray(0, bytesRead));
      }
      text = Buffer.concat(chunks, total).toString("utf8");
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof AuthError) throw error;
    invalidAdc();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text!) as unknown;
  } catch {
    invalidAdc();
  }
  const record =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  const type = record?.["type"];
  if (type !== "authorized_user" && type !== "service_account") invalidAdc();
  // 与运行时 isAdcCredentials 同口径：type 之外各凭据形态的必填字段必须齐全。
  const requiredFields =
    type === "authorized_user"
      ? ["client_id", "client_secret", "refresh_token"]
      : ["client_email", "private_key"];
  const missing = requiredFields!.filter(
    (name) => typeof record?.[name] !== "string" || (record[name] as string).trim().length === 0,
  );
  if (missing.length > 0) invalidAdc();
  const privateKeyId = record?.["private_key_id"];
  if (
    type === "service_account" &&
    privateKeyId !== undefined &&
    (typeof privateKeyId !== "string" || privateKeyId.trim().length === 0)
  )
    invalidAdc();
  return { realPath: realPath!, sha256: createHash("sha256").update(text!).digest("hex") };
}

export interface CredentialEntryResult {
  readonly credential: OAuthCredential;
  readonly apiKey: Secret;
}

const CLOUDFLARE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function requireField(fields: Readonly<Record<string, string>>, name: string): string {
  const trimmed = (fields[name] ?? "").trim();
  if (trimmed === "") {
    throw new AuthError("invalid_credential", `${name} is required`);
  }
  return trimmed;
}

/**
 * 组装凭据录入结果（序列化同 oh-my-pi serializeCloudflareCredential：{token, accountId?, gatewayId?}）；
 * endpoint 只放 id 字段（网关 {accountId, gatewayId} / Workers {accountId}）。
 * Async because google-vertex validates the ADC file on disk: every caller
 * must await the Promise<CredentialEntryResult> (both ProviderLoginEngine
 * call sites in provider-login.ts do; no other in-repo caller exists).
 * F-37: documented break — this synchronous export throws AuthError
 * "protocol_error" for google-vertex (see below); google-vertex callers
 * must use credentialEntryResultAsync / await credentialEntryResult.
 */
export function credentialEntryResultSync(
  flow: ProviderCredentialEntryFlow,
  nowMs: number,
): CredentialEntryResult {
  const spec = CREDENTIAL_ENTRY_SPECS[flow.providerId];
  if (spec === undefined) {
    throw new AuthError(
      "protocol_error",
      `Unsupported credential-entry provider: ${flow.providerId}`,
    );
  }
  const values: Record<string, string> = {};
  for (const name of spec.required) {
    values[name] = requireField(flow.fields, name);
  }
  if (flow.providerId === "google-vertex") {
    // Validate entered project/location format BEFORE touching the filesystem:
    // otherwise an invalid project would act as an oracle distinguishing a
    // valid ADC file (uniform ADC error) from an invalid one ("project is
    // invalid" only after ADC passes), defeating invalidAdc()'s purpose.
    const vertexProject = (flow.fields["project"] ?? "").trim();
    const vertexLocation = (flow.fields["location"] ?? "").trim();
    if (
      vertexProject.length > 0 &&
      (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:[.:][A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
        vertexProject,
      ) ||
        vertexProject.includes(".."))
    ) {
      throw new AuthError("invalid_credential", "project is invalid");
    }
    if (vertexLocation.length > 0 && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(vertexLocation)) {
      throw new AuthError("invalid_credential", "location is invalid");
    }
    // F-38: the sync entry point cannot validate/read the ADC file (async
    // fs only, see validateGoogleVertexAdcPath), so it must never fabricate
    // a credential from empty placeholders. Synchronous callers for
    // google-vertex are unsupported — use credentialEntryResult.
    throw new AuthError(
      "protocol_error",
      "google-vertex credential entry requires the async credentialEntryResult (ADC file validation is asynchronous)",
    );
  }
  // F-35: amazon-bedrock region/accountId are validated below with
  // provider-specific messages; skip the generic id pattern for them.
  for (const name of flow.providerId === "amazon-bedrock" ? [] : spec.idFields) {
    if (!CLOUDFLARE_ID_PATTERN.test(values[name] ?? "")) {
      throw new AuthError(
        "invalid_credential",
        `${name} may only contain letters, digits, '-' and '_'`,
      );
    }
  }
  if (flow.providerId === "amazon-bedrock") {
    // F-34: KNOWN_AWS_REGIONS shared from @kanbanos/shared (same list as runtime).
    // Same raw-whitespace canonicalization as access keys/sessionToken and
    // the runtime decoder: reject surrounding whitespace in region instead
    // of silently storing the requireField-trimmed value.
    const rawBedrockRegion = flow.fields["region"] ?? "";
    if (rawBedrockRegion !== values["region"]! || !KNOWN_AWS_REGIONS.has(values["region"]!)) {
      throw new AuthError("invalid_credential", "region is invalid");
    }
    const embeddedWhitespaceOrControl = /[\s\u0000-\u001f\u007f]/;
    for (const name of ["accessKeyId", "secretAccessKey"] as const) {
      const rawValue = flow.fields[name] ?? "";
      if (rawValue !== rawValue.trim() || embeddedWhitespaceOrControl.test(values[name]!)) {
        throw new AuthError("invalid_credential", `${name} is invalid`);
      }
    }
    // Same canonicalization as access keys above and the runtime decoder:
    // reject raw leading/trailing whitespace instead of trimming it away.
    const rawBedrockSessionToken = flow.fields["sessionToken"] ?? "";
    const bedrockSessionToken = rawBedrockSessionToken.trim();
    if (
      rawBedrockSessionToken.length > 0 &&
      (bedrockSessionToken.length === 0 ||
        rawBedrockSessionToken !== bedrockSessionToken ||
        embeddedWhitespaceOrControl.test(bedrockSessionToken))
    ) {
      throw new AuthError("invalid_credential", "sessionToken is invalid");
    }
    // F-28: accountId binds the keys to one AWS account (region is shared by
    // every account); raw-whitespace rejection matches region/key material.
    const rawBedrockAccountId = flow.fields["accountId"] ?? "";
    if (rawBedrockAccountId !== values["accountId"]! || !/^\d{12}$/.test(values["accountId"]!)) {
      throw new AuthError("invalid_credential", "accountId is invalid");
    }
    // SigV4 凭据素材只进凭据库：序列化 {accessKeyId, secretAccessKey, sessionToken?} 为 accessToken，
    // apiKey 返回同一序列化（materialize 沿用），region 只进 endpoint。绝不写入 builtin 模板/provider 配置字段。
    const serializedCredentials: Record<string, string> = {
      accessKeyId: values["accessKeyId"]!,
      secretAccessKey: values["secretAccessKey"]!,
      // region 必须随序列化凭据走：执行层 shim 只拿到 materialize 后的 apiKey，靠它选 SigV4 region/重指向 host。
      region: values["region"]!,
      accountId: values["accountId"]!,
    };
    const sessionToken = (flow.fields["sessionToken"] ?? "").trim();
    if (sessionToken.length > 0) serializedCredentials["sessionToken"] = sessionToken;
    const serializedJson = JSON.stringify(serializedCredentials);
    return {
      credential: {
        kind: "oauth",
        accessToken: new Secret(serializedJson),
        expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
        scopes: [],
        tokenType: "Bearer",
        endpoint: JSON.stringify({ region: values["region"]!, accountId: values["accountId"]! }),
      },
      apiKey: new Secret(serializedJson),
    };
  }
  if (flow.providerId === "kiro") {
    // 解码器对裸 token 与 {token,profileArn} JSON 都按可见 ASCII 处理；空白/控制字符在登录时就拒绝，
    // 避免存下一个每次请求都失败的凭据。以 "{" 开头的 token 会被解码器当作 JSON。
    const token = flow.fields["token"] ?? "";
    if (/[^!-~]/.test(token) || token.startsWith("{")) {
      throw new AuthError("invalid_credential", "token is invalid");
    }
    const profileArn = flow.fields["profileArn"] ?? "";
    if (/[^!-~]/.test(profileArn)) {
      throw new AuthError("invalid_credential", "profileArn is invalid");
    }
    const serializedKiro = profileArn === "" ? token : JSON.stringify({ token, profileArn });
    return {
      credential: {
        kind: "oauth",
        accessToken: new Secret(serializedKiro),
        expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
        scopes: [],
        tokenType: "Bearer",
        endpoint: JSON.stringify({}),
      },
      apiKey: new Secret(serializedKiro),
    };
  }
  if (flow.providerId === "azure") {
    const azureApiKey = values["apiKey"]!;
    // Reject raw surrounding whitespace like the Bedrock login below and
    // the runtime decoder: requireField trims, so testing only the trimmed
    // value would silently canonicalize padded key material.
    const rawAzureApiKey = flow.fields["apiKey"] ?? "";
    // F-33: printable ASCII only (same charset as the runtime decoder
    // /[^!-~]/ in azure-openai-fetch): a non-ASCII key must be rejected
    // at login, not materialize and then fail every fetch as malformed.
    if (rawAzureApiKey !== azureApiKey || /[^!-~]/.test(rawAzureApiKey)) {
      throw new AuthError("invalid_credential", "apiKey is invalid");
    }
    // F-39: reject a padded tenantHost on the raw field (like apiKey
    // above) instead of silently canonicalizing via requireField's trim;
    // bootstrap preserves the raw value so this boundary is the only one.
    if ((flow.fields["tenantHost"] ?? "") !== values["tenantHost"]!) {
      throw new AuthError("invalid_credential", "tenantHost is invalid");
    }
    const rawTenantHost = values["tenantHost"]!;
    let tenantUrl: URL;
    try {
      tenantUrl = new URL(
        /^[a-z][a-z0-9+.-]*:\/\//i.test(rawTenantHost) ? rawTenantHost : `https://${rawTenantHost}`,
      );
    } catch {
      throw new AuthError("invalid_credential", "tenantHost is invalid");
    }
    // Strip a trailing dot like runtime normalizeAzureTenantPin: login,
    // bootstrap materialization (bare-host regex), and the runtime pin
    // must all agree on the stored host shape.
    const tenantHost = tenantUrl.hostname.endsWith(".")
      ? tenantUrl.hostname.slice(0, -1)
      : tenantUrl.hostname;
    if (
      tenantUrl.protocol !== "https:" ||
      tenantUrl.port !== "" ||
      tenantUrl.username !== "" ||
      tenantUrl.password !== "" ||
      // Same strictness as runtime normalizeAzureTenantPin: reject (never
      // silently strip) any path/query/fragment or non-default port.
      (tenantUrl.pathname !== "/" && tenantUrl.pathname !== "") ||
      tenantUrl.search !== "" ||
      tenantUrl.hash !== "" ||
      // Same first-label shape bootstrap materialization requires (alphanumeric
      // start, then alphanumerics/hyphens): a looser login shape would be stored
      // then fail materialization with "Login endpoint metadata is invalid".
      !/^[a-z0-9][a-z0-9-]*\.(?:openai|cognitiveservices)\.azure\.(?:com|cn)$/.test(tenantHost) ||
      tenantHost.startsWith("your-resource.")
    ) {
      throw new AuthError(
        "invalid_credential",
        "tenantHost must be a *.openai.azure.com resource host and not the your-resource placeholder",
      );
    }
    const serializedAzure = JSON.stringify({ apiKey: azureApiKey, tenantHost });
    return {
      credential: {
        kind: "oauth",
        accessToken: new Secret(serializedAzure),
        expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
        scopes: [],
        tokenType: "Bearer",
        endpoint: JSON.stringify({ tenantHost }),
      },
      apiKey: new Secret(serializedAzure),
    };
  }
  const serialized: Record<string, string> = { token: values["token"]! };
  if (values["accountId"] !== undefined) serialized["accountId"] = values["accountId"];
  if (values["gatewayId"] !== undefined) serialized["gatewayId"] = values["gatewayId"];
  // region 只进 endpoint 元数据不进序列化凭据（同 oh-my-pi mantle 只存 bearer token）。
  const endpoint: Record<string, string> = {};
  for (const name of spec.idFields) {
    if (values[name] !== undefined) endpoint[name] = values[name]!;
  }
  const apiKey = new Secret(values["token"]!);
  return {
    credential: {
      kind: "oauth",
      accessToken: new Secret(JSON.stringify(serialized)),
      expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
      scopes: [],
      tokenType: "Bearer",
      endpoint: JSON.stringify(endpoint),
    },
    apiKey,
  };
}

/** Async entry point (Google Vertex ADC validation is async fs); all other
 * providers delegate to the synchronous credentialEntryResultSync shim.
 * F-38: google-vertex is NOT supported by the Sync export (it throws) —
 * synchronous callers must await this async entry point instead.
 * F-35: this is the async name; `credentialEntryResult` below restores the
 * pre-PR synchronous contract for existing non-awaiting callers. */
export async function credentialEntryResultAsync(
  flow: ProviderCredentialEntryFlow,
  nowMs: number,
): Promise<CredentialEntryResult> {
  if (flow.providerId !== "google-vertex") return credentialEntryResultSync(flow, nowMs);
  const spec = CREDENTIAL_ENTRY_SPECS[flow.providerId];
  if (spec === undefined)
    throw new AuthError(
      "protocol_error",
      `Unsupported credential-entry provider: ${flow.providerId}`,
    );
  const adcPath = requireField(flow.fields, "adcPath");
  // F-35: reject a whitespace-padded raw path instead of silently
  // canonicalizing it via requireField's trim (same raw-path discipline
  // as bootstrap validateGoogleVertexCredentialEntry).
  if ((flow.fields["adcPath"] ?? "") !== adcPath) invalidAdc();
  const vertexProject = (flow.fields["project"] ?? "").trim();
  const vertexLocation = (flow.fields["location"] ?? "").trim();
  if (
    vertexProject.length > 0 &&
    (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:[.:][A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
      vertexProject,
    ) ||
      vertexProject.includes(".."))
  )
    throw new AuthError("invalid_credential", "project is invalid");
  if (vertexLocation.length > 0 && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(vertexLocation))
    throw new AuthError("invalid_credential", "location is invalid");
  const { realPath, sha256 } = await validateGoogleVertexAdcPath(adcPath);
  const serialized = JSON.stringify({
    adcPath: realPath,
    adcSha256: sha256,
    ...(vertexProject.length > 0 ? { project: vertexProject } : {}),
    ...(vertexLocation.length > 0 ? { location: vertexLocation } : {}),
  });
  return {
    credential: {
      kind: "oauth",
      accessToken: new Secret(serialized),
      expiresAt: nowMs + 3650 * 24 * 60 * 60 * 1000,
      scopes: [],
      tokenType: "Bearer",
      endpoint: JSON.stringify({}),
    },
    apiKey: new Secret(serialized),
  };
}

/** F-33 back-compat entry point restoring the pre-PR synchronous
 * contract for every provider credentialEntryResultSync handles:
 * non-vertex callers get the result synchronously (the returned Promise
 * additionally carries credential/apiKey fields), so existing
 * non-awaiting callers keep working. Validation failures throw
 * synchronously for non-vertex providers (the pre-PR contract): sync
 * callers expecting a throw must not get a rejected Promise instead.
 * Only google-vertex
 * (async ADC fs validation) returns a bare Promise with no synchronous
 * fields — hence Partial<...> here; its callers must await
 * (credentialEntryResultAsync). New callers should prefer
 * credentialEntryResultAsync, or credentialEntryResultSync for
 * provably non-vertex flows. */
export function credentialEntryResult(
  flow: ProviderCredentialEntryFlow,
  nowMs: number,
): Promise<CredentialEntryResult> {
  if (flow.providerId === "google-vertex") return credentialEntryResultAsync(flow, nowMs);
  // F-39: restore the pre-PR synchronous contract for every provider the
  // sync path handles — compute the result synchronously and attach its
  // fields to the returned Promise, so existing non-awaiting callers that
  // read .credential/.apiKey directly keep working, while awaiting
  // callers still receive the same Promise<CredentialEntryResult>.
  // F-35: validation failures throw synchronously (pre-PR contract)
  // instead of returning a rejected Promise that sync callers never
  // await (unhandled rejection) and then crash reading .credential.
  const result = credentialEntryResultSync(flow, nowMs);
  return Object.assign(Promise.resolve(result), result);
}

/** Engine session record for a credential-entry login (structural SessionBase fields + flow). */
export interface CredentialEntrySession {
  readonly kind: "credential-entry";
  readonly loginId: string;
  readonly providerId: string;
  readonly deadlineAt: number;
  readonly flow: ProviderCredentialEntryFlow;
}
