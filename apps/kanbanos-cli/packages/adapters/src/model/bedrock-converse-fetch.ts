// Amazon Bedrock ConverseStream 的 fetch 适配（SPE-53329 slice 3）：OpenAI-compatible
// chat completions <-> Bedrock ConverseStream（SigV4 签名 + application/vnd.amazon.eventstream）。
//
// 路线证据：adapters 依赖 ai@6.0.193 / @ai-sdk/openai@3 / anthropic@3 / google@3，pnpm-workspace.yaml
// 无 catalog、版本内联在 adapters/package.json；新增 @ai-sdk/amazon-bedrock 需改 lockfile 并冒 peer
// 升级风险，故不引入依赖，走执行层 shim（同 vertex-kiro-fetch 的 Kiro 路线）。
//
// Provenance: oh-my-pi packages/ai/src/providers/amazon-bedrock.ts（MIT, Copyright (c) 2025 Mario Zechner;
// (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.）——ConverseStream 请求形状（messages/system/
// inferenceConfig/toolConfig，:969）、端点 `/model/{id}/converse-stream`（resolveBedrockRequestUrl）、
// 区域 host 重指向、事件形状（messageStart/contentBlockStart/contentBlockDelta/messageStop/metadata）
// 与 usage 字段口径；签名算法同 oh-my-pi aws-sigv4.ts（AWS4-HMAC-SHA256、kSecret→kDate→kRegion→
// kService→kSigning HMAC 链、host;x-amz-date;x-amz-content-sha256 等签名头），本切片按要求用
// node:crypto 同步实现，替代上游 WebCrypto。凭据只来自登录凭据录入序列化的 apiKey JSON
// （accessKeyId/secretAccessKey/sessionToken?/region?，见 auth credential-entry），缺失/非法直接报错，
// 不发未签名请求。
import { createHash, createHmac } from "node:crypto";
import { KNOWN_AWS_REGIONS } from "@kanbanos/shared";

export interface BedrockCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  accountId: string;
}

// Known AWS regions come from @kanbanos/shared (F-34) so login validation
// and this decoder cannot drift; an unknown label fails at decode.

const EMBEDDED_WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;

/** 登录凭据录入的序列化凭据（credential store，经 materialize 成为 personal provider 的 apiKey）。 */
export function decodeBedrockCredentials(apiKey: string | undefined): BedrockCredentials {
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new Error("Amazon Bedrock credentials are missing; sign in with accessKeyId/secretAccessKey/region first");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(apiKey);
  } catch {
    throw new Error("Amazon Bedrock credential is not the serialized access-key JSON; sign in again");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Amazon Bedrock credential is malformed; sign in again");
  }
  const record = parsed as Record<string, unknown>;
  const accessKeyId = record["accessKeyId"];
  const secretAccessKey = record["secretAccessKey"];
  if (typeof accessKeyId !== "string" || accessKeyId.trim().length === 0 ||
      typeof secretAccessKey !== "string" || secretAccessKey.trim().length === 0) {
    throw new Error("Amazon Bedrock credential requires accessKeyId and secretAccessKey; sign in again");
  }
  const optional = (name: string): string | undefined => {
    const value = record[name];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  // sessionToken is key material like accessKeyId/secretAccessKey: check the
  // RAW value (before any trim) below so leading/trailing whitespace is
  // rejected consistently everywhere, not silently accepted trimmed.
  const rawSessionToken = record["sessionToken"];
  if (rawSessionToken !== undefined && typeof rawSessionToken !== "string") {
    throw new Error("Amazon Bedrock credential sessionToken is invalid; sign in again");
  }
  // F-37: a present-but-blank (whitespace-only) sessionToken is invalid key
  // material, not absent: dropping it would silently sign with long-term keys.
  if (typeof rawSessionToken === "string" && rawSessionToken.trim().length === 0) {
    throw new Error("Amazon Bedrock credential sessionToken is invalid; sign in again");
  }
  const sessionToken =
    typeof rawSessionToken === "string" && rawSessionToken.trim().length > 0 ? rawSessionToken : undefined;
  // Region is checked on its RAW value like sessionToken/key material above:
  // optional() trims, so testing only the trimmed region would silently accept
  // surrounding whitespace (e.g. " us-east-1 ") at runtime while login rejects
  // raw whitespace in key material — the two canonicalizations must agree.
  const rawRegion = record["region"];
  const region = optional("region");
  // Embedded whitespace/control in key material would reach the Authorization
  // header construction / SigV4 scope; reject instead of only trimming ends.
  // The raw-vs-trimmed equality check is independent of the regex below, so
  // leading/trailing whitespace is rejected (and the returned values are the
  // raw values, untrimmed) even if the regex is ever narrowed.
  for (const [name, value] of [
    ["accessKeyId", accessKeyId],
    ["secretAccessKey", secretAccessKey],
    ...(sessionToken !== undefined ? [["sessionToken", sessionToken] as const] : []),
  ] as const) {
    if (value !== value.trim() || EMBEDDED_WHITESPACE_OR_CONTROL.test(value)) {
      throw new Error(`Amazon Bedrock credential ${name} is invalid; sign in again`);
    }
  }
  if (region === undefined) {
    throw new Error("Amazon Bedrock credential requires region; sign in again");
  }
  // rawRegion is the untrimmed JSON field (optional() above only derived the
  // trimmed `region`); reject when it differs from the trimmed value, so a
  // region like " us-east-1 " fails here directly, not only via the regex.
  if (!KNOWN_AWS_REGIONS.has(region) || rawRegion !== region) {
    throw new Error("Amazon Bedrock credential region is invalid; sign in again");
  }
  // F-28: region alone is shared by every AWS account, so the credential must
  // also carry the 12-digit account ID its keys belong to; the fetch shim
  // binds it to the local-operator KANBANOS_BEDROCK_ACCOUNT_ID pin.
  const rawAccountId = record["accountId"];
  if (typeof rawAccountId !== "string" || rawAccountId.trim().length === 0) {
    throw new Error("Amazon Bedrock credential requires accountId; sign in again");
  }
  if (!/^\d{12}$/.test(rawAccountId)) {
    throw new Error("Amazon Bedrock credential accountId is invalid; sign in again");
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    region,
    accountId: rawAccountId,
  };
}

// ---------------------------------------------------------------------------
// SigV4（同步 node:crypto 版，对齐 omp aws-sigv4.ts 的 signRequest）
// ---------------------------------------------------------------------------

const ALGORITHM = "AWS4-HMAC-SHA256";
const KEY_TYPE = "aws4_request";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacHex(key: string | Buffer, data: string): string {
  return createHmac("sha256", key).update(data).digest("hex");
}

function hmacBytes(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function getSigningKey(secretAccessKey: string, shortDate: string, region: string, service = "bedrock"): Buffer {
  const kDate = hmacBytes(`AWS4${secretAccessKey}`, shortDate);
  const kRegion = hmacBytes(kDate, region);
  const kService = hmacBytes(kRegion, service);
  return hmacBytes(kService, KEY_TYPE);
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalPath(path: string): string {
  // path 已按 wire 编码（model 段经 encodeURIComponent）；先解码再单次 RFC3986 编码，
  // 避免对已编码的 % 再次编码为 %25（AWS 按原始 URI 重算 canonical URI）。
  return path
    .split("/")
    .map((seg) => {
      if (seg.length === 0) return "";
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        decoded = seg;
      }
      return encodeRfc3986(decoded);
    })
    .join("/");
}

function decodePercentEncodedBytes(data: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < data.length;) {
    if (data[i] === "%" && /^[0-9a-fA-F]{2}$/.test(data.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(data.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      const codePoint = data.codePointAt(i) ?? 0;
      const char = String.fromCodePoint(codePoint);
      bytes.push(...Buffer.from(char, "utf8"));
      i += char.length;
    }
  }
  return Buffer.from(bytes);
}

function formatAmzDate(d: Date): { longDate: string; shortDate: string } {
  const iso = d.toISOString();
  const longDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return { longDate, shortDate: longDate.slice(0, 8) };
}

interface SignedBedrockHeaders {
  host: string;
  "x-amz-date": string;
  "x-amz-content-sha256": string;
  authorization: string;
  "x-amz-security-token"?: string;
}

function signBedrockRequest(params: {
  host: string;
  path: string;
  body: string;
  region: string;
  credentials: BedrockCredentials;
  now: Date;
}): SignedBedrockHeaders {
  const { host, path, body, region, credentials } = params;
  const { longDate, shortDate } = formatAmzDate(params.now);
  const payloadHash = sha256Hex(body);
  const signed: Record<string, string> = {
    host,
    "x-amz-date": longDate,
    "x-amz-content-sha256": payloadHash,
    accept: "application/vnd.amazon.eventstream",
    "content-type": "application/json",
  };
  if (credentials.sessionToken !== undefined) signed["x-amz-security-token"] = credentials.sessionToken;
  const sortedNames = Object.keys(signed).sort();
  const canonicalHeaders = `${sortedNames.map((n) => `${n}:${signed[n]}`).join("\n")}\n`;
  const signedHeadersStr = sortedNames.join(";");
  const canonicalRequest = [
    "POST",
    canonicalPath(path),
    "",
    canonicalHeaders,
    signedHeadersStr,
    payloadHash,
  ].join("\n");
  const scope = `${shortDate}/${region}/bedrock/${KEY_TYPE}`;
  const stringToSign = [ALGORITHM, longDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = hmacHex(getSigningKey(credentials.secretAccessKey, shortDate, region), stringToSign);
  const out: SignedBedrockHeaders = {
    host,
    "x-amz-date": longDate,
    "x-amz-content-sha256": payloadHash,
    authorization: `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeadersStr}, Signature=${signature}`,
  };
  if (credentials.sessionToken !== undefined) out["x-amz-security-token"] = credentials.sessionToken;
  return out;
}

// ---------------------------------------------------------------------------
// OpenAI chat completions <-> ConverseStream
// ---------------------------------------------------------------------------

interface BedrockOpenAiTextPart {
  type?: string;
  text?: string;
  refusal?: string;
  image_url?: string | { url?: string };
  source?: { type?: string; media_type?: string; data?: string; url?: string };
}
interface BedrockOpenAiMessage {
  role?: string;
  content?: string | BedrockOpenAiTextPart[];
  tool_call_id?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
}

const BEDROCK_IMAGE_FORMATS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function bedrockImageBlock(part: BedrockOpenAiTextPart): Record<string, unknown> {
  const source = part.source;
  if (source?.type === "base64" && typeof source.data === "string") {
    const format = source.media_type !== undefined ? BEDROCK_IMAGE_FORMATS[source.media_type] : undefined;
    if (format === undefined) {
      throw new Error(`Unsupported Amazon Bedrock image media type: ${source.media_type ?? "(missing)"}`);
    }
    return { image: { format, source: { bytes: source.data.replace(/\s+/g, "") } } };
  }
  const url =
    typeof part.image_url === "string"
      ? part.image_url
      : typeof part.image_url?.url === "string"
        ? part.image_url.url
        : typeof source?.url === "string"
          ? source.url
          : undefined;
  if (url === undefined) throw new Error("Amazon Bedrock image content part is missing an image URL");
  const dataMatch = /^data:([^;,]*)([^,]*),([\s\S]*)$/.exec(url);
  if (dataMatch === null) {
    // Bedrock Converse image blocks embed bytes; remote URLs cannot be forwarded as-is.
    throw new Error("Amazon Bedrock image content must be a data URL; remote image URLs are unsupported");
  }
  const format = BEDROCK_IMAGE_FORMATS[dataMatch[1] ?? ""];
  if (format === undefined) {
    throw new Error(`Unsupported Amazon Bedrock image media type: ${dataMatch[1] || "(missing)"}`);
  }
  const data = dataMatch[3] ?? "";
  const isBase64 = (dataMatch[2] ?? "").split(";").some((p) => p.trim().toLowerCase() === "base64");
  const bytes = isBase64
      ? data.replace(/\s+/g, "")
      : decodePercentEncodedBytes(data).toString("base64");
  return { image: { format, source: { bytes } } };
}

function isBedrockImagePart(part: BedrockOpenAiTextPart): boolean {
  return (
    part.type === "image_url" ||
    part.type === "input_image" ||
    part.type === "image" ||
    part.image_url !== undefined ||
    (part.type === undefined && part.source !== undefined)
  );
}

function openAiBlocks(content: BedrockOpenAiMessage["content"]): Array<Record<string, unknown>> {
  if (typeof content === "string") return content.length > 0 ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content as ReadonlyArray<string | (typeof content)[number]>) {
    if (typeof part === "string") {
      if (part.length > 0) blocks.push({ text: part });
    } else if (part !== null && typeof part === "object" && isBedrockImagePart(part)) {
      blocks.push(bedrockImageBlock(part));
    } else if (part !== null && typeof part === "object" && part.type === "refusal" && typeof part.refusal === "string") {
      // F-33: refusal is a first-class assistant-text channel; replay as text here (assistant stripping happens in caller via openAiText).
      if (part.refusal.length > 0) blocks.push({ text: part.refusal });
    } else if (part !== null && typeof part === "object" && typeof part.text === "string") {
      if (part.text.length > 0) blocks.push({ text: part.text });
    } else {
      throw new Error(
        `Unsupported content part type for Amazon Bedrock: ${typeof part === "object" && part !== null ? (part.type ?? "(missing)") : typeof part}`,
      );
    }
  }
  return blocks;
}

function openAiText(content: BedrockOpenAiMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (typeof part === "string") {
      text += part;
    } else if (part !== null && typeof part === "object" && isBedrockImagePart(part)) {
      throw new Error("Amazon Bedrock image content is only supported in user/tool messages");
    } else if (part !== null && typeof part === "object" && part.type === "refusal" && typeof part.refusal === "string") {
      // F-33: refusal is an assistant-text channel — return its text so the caller replays it, or blanks it when stripAssistantText (tools-enabled).
      text += part.refusal;
    } else if (part !== null && typeof part === "object" && typeof part.text === "string") {
      text += part.text;
    } else {
      throw new Error(
        `Unsupported content part type for Amazon Bedrock: ${typeof part === "object" && part !== null ? (part.type ?? "(missing)") : typeof part}`,
      );
    }
  }
  return text;
}

function parseBedrockToolArguments(raw: string | undefined): unknown {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Malformed Amazon Bedrock request: tool_calls function.arguments must be a non-empty JSON string; refusing to fabricate empty input");
  }
  try {
    // Converse toolUse input is a document: a tool whose schema is not
    // type:object legitimately carries an array/scalar input, so any valid
    // JSON value replays verbatim; only malformed JSON fails closed.
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Amazon Bedrock tool call arguments are malformed JSON; refusing to replay as empty input");
  }
}

function buildConverseRequest(body: {
  model?: string;
  messages?: BedrockOpenAiMessage[];
  tools?: unknown;
  tool_choice?: unknown;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
}): Record<string, unknown> {
  // F-34: fail closed on malformed messages/tool_calls shapes (like tools/
  // tool_choice/inferenceConfig below) instead of iterating a string
  // char-by-char or fabricating toolUse blocks from a non-array.
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("Malformed Amazon Bedrock request: messages must be a non-empty array");
  }
  for (const message of body.messages) {
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      throw new Error("Malformed Amazon Bedrock request: messages entries must be message objects");
    }
    // F-37: fail closed on unknown/missing roles instead of replaying them as trusted user content.
    if (message.role !== "system" && message.role !== "developer" && message.role !== "assistant" && message.role !== "tool" && message.role !== "user") {
      throw new Error(`Malformed Amazon Bedrock request: unsupported message role: ${String(message.role)}`);
    }
    if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) {
      throw new Error("Malformed Amazon Bedrock request: tool_calls must be an array");
    }
    if (message.role === "tool" && (typeof message.tool_call_id !== "string" || message.tool_call_id.length === 0)) {
      throw new Error("Malformed Amazon Bedrock request: tool messages require a non-empty tool_call_id");
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (typeof call !== "object" || call === null || Array.isArray(call)) {
          throw new Error("Malformed Amazon Bedrock request: tool_calls entries must be objects");
        }
        // F-33: fail closed on missing/fabricated fields instead of signing
        // a toolUse block with empty name, invented id, or {} input (same
        // strictness as advertised tool specs below).
        const fn = (call as Record<string, unknown>)["function"];
        if (
          typeof call.id !== "string" || call.id.length === 0 ||
          typeof fn !== "object" || fn === null || Array.isArray(fn) ||
          typeof (fn as Record<string, unknown>)["name"] !== "string" || ((fn as Record<string, unknown>)["name"] as string).length === 0 ||
          typeof (fn as Record<string, unknown>)["arguments"] !== "string" || ((fn as Record<string, unknown>)["arguments"] as string).trim().length === 0
        ) {
          throw new Error("Malformed Amazon Bedrock request: tool_calls entries require a non-empty id, function.name and function.arguments");
        }
      }
    }
  }
  const system: Array<{ text: string }> = [];
  const messages: Array<Record<string, unknown>> = [];
  // Bedrock Converse requires alternating user/assistant roles; OpenAI
  // histories may repeat a role consecutively (or follow tool results with
  // a user turn), so append blocks to the trailing same-role message
  // instead of pushing a new one (mirrors the Kiro translator's userTurn).
  const pushMessage = (role: string, content: Array<Record<string, unknown>>): void => {
    const last = messages.at(-1);
    const lastContent = last?.role === role ? last["content"] : undefined;
    if (Array.isArray(lastContent)) {
      (lastContent as Array<Record<string, unknown>>).push(...content);
    } else {
      messages.push({ role, content });
    }
  };
  // Prior assistant text arrived over the unauthenticated (unkeyed-CRC32)
  // event-stream channel, so on a tools-enabled turn it is not replayed as
  // trusted assistant content: a forged instruction persisted in history
  // must not steer the genuine model into a structured tool call. Tool
  // blocks/tool results (locally produced) still replay. Tools-enabled
  // means tools advertised OR tool_call/tool-result history present even
  // when no tools array is advertised (same trigger as the
  // Ollama/Azure/Anthropic/Vertex strippers).
  const hasToolHistory = (body.messages ?? []).some(
    (m) => m.role === "tool" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0),
  );
  const stripAssistantText =
    !toolChoiceIsNone(body.tool_choice) &&
    ((Array.isArray(body.tools) && body.tools.length > 0) || hasToolHistory);
  for (const message of body.messages ?? []) {
    if (message.role === "system" || message.role === "developer") {
      const text = openAiText(message.content);
      if (text.length > 0) system.push({ text });
    } else if (message.role === "assistant") {
      const text = openAiText(message.content);
      const content: Array<Record<string, unknown>> = [];
      if (!stripAssistantText && text.length > 0) content.push({ text });
      for (const call of message.tool_calls ?? []) {
        const input = parseBedrockToolArguments(call.function?.arguments);
        content.push({
          toolUse: { toolUseId: call.id as string, name: call.function?.name as string, input },
        });
      }
      // Converse TextBlocks require non-empty text: drop now-empty assistant messages (toolUse-only stays).
      if (content.length > 0) pushMessage("assistant", content);
    } else if (message.role === "tool") {
      const blocks = openAiBlocks(message.content);
      if (blocks.length === 0) throw new Error("Malformed Amazon Bedrock request: tool messages must have non-empty content");
      const toolBlock = {
        toolResult: { toolUseId: message.tool_call_id as string, content: blocks },
      };
      pushMessage("user", [toolBlock]);
    } else if (message.role === "user") {
      const blocks = openAiBlocks(message.content);
      if (blocks.length === 0) throw new Error("Malformed Amazon Bedrock request: user messages must have non-empty content");
      pushMessage("user", blocks);
    } else {
      throw new Error(`Malformed Amazon Bedrock request: unsupported message role: ${String(message.role)}`);
    }
  }
  if (messages.length === 0) throw new Error("Malformed Amazon Bedrock request: messages must produce at least one non-empty Converse message");
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new Error("Malformed Amazon Bedrock tool spec: tools must be an array");
  const tools = Array.isArray(body.tools)
    ? body.tools.flatMap((tool: unknown) => {
        if (typeof tool !== "object" || tool === null || Array.isArray(tool)) throw new Error("Malformed Amazon Bedrock tool spec: tool entry must be an object");
        const fn = (tool as Record<string, unknown>)["function"];
        if (typeof fn !== "object" || fn === null || Array.isArray(fn)) throw new Error("Malformed Amazon Bedrock tool spec: missing function object");
        const record = fn as Record<string, unknown>;
        if (typeof record["name"] !== "string" || record["name"].length === 0) throw new Error("Malformed Amazon Bedrock tool spec: function.name must be a non-empty string");
        if (record["parameters"] !== undefined && (typeof record["parameters"] !== "object" || record["parameters"] === null || Array.isArray(record["parameters"]))) throw new Error("Malformed Amazon Bedrock tool spec: function.parameters must be a JSON schema object");
        return [
          {
            toolSpec: {
              name: record["name"],
              ...(typeof record["description"] === "string" ? { description: record["description"] } : {}),
              inputSchema: {
                json:
                  typeof record["parameters"] === "object" && record["parameters"] !== null
                    ? record["parameters"]
                    : { type: "object", properties: {} },
              },
            },
          },
        ];
      })
    : [];
  let toolChoice: Record<string, unknown> | undefined;
  if (body.tool_choice === "required") toolChoice = { any: {} };
  else if (body.tool_choice === "none") toolChoice = { none: {} };
  else if (body.tool_choice === "auto") toolChoice = { auto: {} };
  else if (body.tool_choice !== undefined) {
    if (typeof body.tool_choice === "object" && body.tool_choice !== null && !Array.isArray(body.tool_choice)) {
      const record = body.tool_choice as Record<string, unknown>;
      // Object forms {type:"none"|"auto"|"required"} (accepted by Kiro's
      // assertKiroToolChoiceSupported) map like their string equivalents.
      if (record["type"] === "none") toolChoice = { none: {} };
      else if (record["type"] === "auto") toolChoice = { auto: {} };
      else if (record["type"] === "required") toolChoice = { any: {} };
      else {
        const fn = record["function"];
        const fnName = typeof fn === "object" && fn !== null ? (fn as Record<string, unknown>)["name"] : undefined;
        // OpenAI documented direct form {type:"function",name} (no nested
        // function object) maps to the same specific-tool choice (F-34).
        const directName = record["type"] === "function" && typeof record["name"] === "string" ? record["name"] : undefined;
        const name = directName ?? fnName;
        if (typeof name === "string" && name.length > 0) toolChoice = { tool: { name } };
      }
    }
    if (toolChoice === undefined) {
      throw new Error(`Unsupported tool_choice value for Amazon Bedrock: ${JSON.stringify(body.tool_choice)}`);
    }
  }
  const inferenceConfig: Record<string, unknown> = {};
  // Fail closed on malformed inference parameters instead of silently
  // dropping them: a caller that capped max_tokens must not get an uncapped
  // request (same discipline as malformed tools/tool_choice above).
  for (const [wireName, value] of [["max_tokens", body.max_tokens], ["temperature", body.temperature], ["top_p", body.top_p]] as const) {
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Malformed Amazon Bedrock inference config: ${wireName} must be a number`);
    }
  }
  if (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || body.max_tokens < 1)) throw new Error("Malformed Amazon Bedrock inference config: max_tokens must be a positive integer");
  if (body.temperature !== undefined && (body.temperature < 0 || body.temperature > 1)) throw new Error("Malformed Amazon Bedrock inference config: temperature must be between 0 and 1");
  if (body.top_p !== undefined && (body.top_p < 0 || body.top_p > 1)) throw new Error("Malformed Amazon Bedrock inference config: top_p must be between 0 and 1");
  if (typeof body.max_tokens === "number") inferenceConfig["maxTokens"] = body.max_tokens;
  if (typeof body.temperature === "number") inferenceConfig["temperature"] = body.temperature;
  if (typeof body.top_p === "number") inferenceConfig["topP"] = body.top_p;
  if (body.stop !== undefined && typeof body.stop !== "string" && !(Array.isArray(body.stop) && body.stop.every((s) => typeof s === "string"))) {
    throw new Error("Malformed Amazon Bedrock inference config: stop must be a string or string array");
  }
  const stopSequences = (typeof body.stop === "string" ? [body.stop] : Array.isArray(body.stop) ? body.stop : []).filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  if (stopSequences.length > 0) inferenceConfig["stopSequences"] = stopSequences;
  return {
    messages,
    ...(system.length > 0 ? { system } : {}),
    ...(Object.keys(inferenceConfig).length > 0 ? { inferenceConfig } : {}),
    // An explicit tool_choice is honoured even with an empty tools list:
    // "none"/"required"/a specific tool must not be silently dropped just
    // because no tools were advertised.
    ...(tools.length > 0 || toolChoice !== undefined
      ? { toolConfig: { tools, toolChoice: toolChoice ?? { auto: {} } } }
      : {}),
  };
}

// AWS event-stream 最小解码（同 vertex-kiro-fetch 口径）：按 prelude 总长切帧，
// 只读 string/byte-array header 与 JSON payload；prelude/message CRC 均校验，不符直接报错。
interface BedrockFrame {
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

function verifyBedrockFrameCrc(frame: Uint8Array): void {
  if (frame.length < 16 || crc32(frame.subarray(0, 8)) !== readUint32Be(frame, 8)) {
    throw new Error("Invalid Amazon Bedrock event-stream prelude CRC");
  }
  if (crc32(frame.subarray(0, frame.length - 4)) !== readUint32Be(frame, frame.length - 4)) {
    throw new Error("Invalid Amazon Bedrock event-stream message CRC");
  }
}

function parseEventStreamFrame(frame: Uint8Array): BedrockFrame | undefined {
  verifyBedrockFrameCrc(frame);
  const headersLen = frame[4]! * 2 ** 24 + frame[5]! * 2 ** 16 + frame[6]! * 2 ** 8 + frame[7]!;
  const headersEnd = 12 + headersLen;
  // F-35: reject a CRC-valid frame whose headers area overruns the frame.
  if (headersEnd < 12 || headersEnd > frame.length - 4) {
    throw new Error("Malformed Amazon Bedrock event-stream frame: headers length overruns frame");
  }
  let offset = 12;
  let eventType = "";
  let messageType = "";
  let exceptionType = "";
  const fixedSizes: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 };
  while (offset < headersEnd) {
    const nameLen = frame[offset]!;
    if (offset + 1 + nameLen > headersEnd) throw new Error("Malformed Amazon Bedrock event-stream frame: header name overruns headers area");
    offset += 1;
    const name = new TextDecoder().decode(frame.subarray(offset, offset + nameLen));
    offset += nameLen;
    if (offset >= headersEnd) throw new Error("Malformed Amazon Bedrock event-stream frame: header value type missing");
    const valueType = frame[offset]!;
    offset += 1;
    if (valueType === 7 || valueType === 6) {
      if (offset + 2 > headersEnd) throw new Error("Malformed Amazon Bedrock event-stream frame: header value length overruns headers area");
      const valueLen = frame[offset]! * 256 + frame[offset + 1]!;
      offset += 2;
      if (offset + valueLen > headersEnd) throw new Error("Malformed Amazon Bedrock event-stream frame: header value overruns headers area");
      const value = valueType === 7 ? new TextDecoder().decode(frame.subarray(offset, offset + valueLen)) : "";
      offset += valueLen;
      if (name === ":event-type") eventType = value;
      else if (name === ":message-type") messageType = value;
      else if (name === ":exception-type") exceptionType = value;
    } else {
      const fixedSize = fixedSizes[valueType];
      if (fixedSize === undefined) {
        throw new Error(`Malformed Amazon Bedrock event-stream frame: unknown header value type ${valueType}`);
      }
      if (offset + fixedSize > headersEnd) throw new Error("Malformed Amazon Bedrock event-stream frame: header value overruns headers area");
      offset += fixedSize;
    }
  }
  if (offset !== headersEnd) throw new Error("Malformed Amazon Bedrock event-stream frame: headers length overruns frame");
  const isException = messageType === "exception" || messageType === "error" || exceptionType.length > 0;
  const effectiveEventType = isException ? "exception" : eventType;
  if (effectiveEventType.length === 0) {
    throw new Error("Malformed Amazon Bedrock event-stream frame: missing :event-type");
  }
  const payloadBytes = frame.subarray(headersEnd, frame.length - 4);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (Array.isArray(parsed)) {
      if (isException) return { eventType: effectiveEventType, payload: { message: JSON.stringify(parsed), ...(exceptionType.length > 0 ? { __type: exceptionType } : {}) } };
      throw new Error("Malformed Amazon Bedrock event-stream frame: payload is not a JSON object");
    }
    if (typeof parsed === "object" && parsed !== null) {
      const payload = parsed as Record<string, unknown>;
      if (exceptionType.length > 0 && payload["__type"] === undefined) payload["__type"] = exceptionType;
      return { eventType: effectiveEventType, payload };
    }
    if (isException) return { eventType: effectiveEventType, payload: { message: String(parsed) } };
    throw new Error("Malformed Amazon Bedrock event-stream frame: payload is not a JSON object");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Malformed Amazon Bedrock")) throw error;
    if (isException) {
      return {
        eventType: effectiveEventType,
        payload: {
          message: new TextDecoder().decode(payloadBytes),
          ...(exceptionType.length > 0 ? { __type: exceptionType } : {}),
        },
      };
    }
    throw new Error("Malformed Amazon Bedrock event-stream frame: payload is not valid JSON");
  }
}

/** Bound/sanitize server-controlled detail like translateBedrockErrorResponse:
 * only printable ASCII plus space/tab (never CR/LF: log forging), capped at
 * 500 chars; anything else drops. */
function boundedPrintableServerDetail(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 && /^[\x20-\x7e\t]+$/.test(value) ? value.slice(0, 500) : undefined;
}

function throwIfBedrockExceptionFrame(frame: BedrockFrame): void {
  const type = frame.eventType.toLowerCase();
  if (!(type === "exception" || type === "error" || type.includes("exception"))) return;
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
      if (typeof value === "string" && value.length > 0) { detail = value; break; }
    }
  }
  let payloadDetail: string | undefined;
  if (detail === undefined) {
    try { payloadDetail = JSON.stringify(payload); } catch { payloadDetail = undefined; }
  }
  const safeDetail =
    boundedPrintableServerDetail(detail) ?? boundedPrintableServerDetail(payloadDetail) ?? "(no detail)";
  const safeEventType = boundedPrintableServerDetail(frame.eventType) ?? "(unknown)";
  throw new Error(`Amazon Bedrock event stream error (${safeEventType}): ${safeDetail}`);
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

/** !ok 时把 AWS JSON / event-stream 错误译成 OpenAI 形 JSON 错误（保状态码）：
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

async function translateBedrockErrorResponse(response: Response): Promise<Response> {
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
        for await (const frame of iterateBedrockFrames(body)) { detail = errorDetailFromPayload(frame.payload); break; }
      }
    } catch { /* fall through to raw text */ }
  }
  const headerCode = response.headers.get("x-amzn-errortype") ?? response.headers.get("x-amz-error-type");
  const code =
    boundedPrintableServerDetail(detail.code) ?? boundedPrintableServerDetail(headerCode?.split("#").pop());
  const printable = text.length > 0 && /^[\x20-\x7e\t]+$/.test(text) ? text.slice(0, 500) : undefined;
  const boundedDetailMessage =
    detail.message !== undefined && /^[\x20-\x7e\t]+$/.test(detail.message) ? detail.message.slice(0, 500) : undefined;
  const message = boundedDetailMessage ?? printable ?? `Amazon Bedrock request failed (${response.status})`;
  const headers: Record<string, string> = {};
  for (const name of ["x-request-id", "x-amzn-requestid", "request-id"]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return Response.json(
    { error: { message: `Amazon Bedrock (${response.status}): ${message}`, type: "api_error", param: null, code: code ?? null } },
    { status: response.status, headers },
  );
}

const MAX_EVENT_STREAM_FRAME_BYTES = 16 * 1024 * 1024;
/** Aggregate cap on the whole buffered stream (pendingText/text accumulate until
 * messageStop/metadata validates): the per-frame cap alone let a misbehaving
 * endpoint stream unbounded frames and grow that buffer without limit. */
const MAX_EVENT_STREAM_TOTAL_BYTES = 64 * 1024 * 1024;
/** F-34: bound chunk count too — 1-byte chunks would otherwise grow the
 * chunks array unbounded (64M entries) long before the byte cap bites. */
const MAX_EVENT_STREAM_CHUNKS = 1_000_000;

async function* iterateBedrockFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<BedrockFrame> {
  const reader = body.getReader();
  // Chunked accumulation: retain read chunks (head-indexed) and materialize a
  // frame only once complete, so many tiny chunks for a large frame cost
  // O(frame) total copying instead of O(n^2) re-copying per chunk.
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
      if (head >= chunks.length) throw new Error("Truncated Amazon Bedrock event-stream frame");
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
          throw new Error(`Invalid Amazon Bedrock event-stream frame length: ${totalLen}`);
        }
        if (headersLen > totalLen - 16) {
          throw new Error(`Invalid Amazon Bedrock event-stream headers length: ${headersLen}`);
        }
        if (bufferedLength >= totalLen) {
          const frame = parseEventStreamFrame(takeBytes(totalLen));
          if (frame !== undefined) yield frame;
          continue;
        }
      }
      const { done, value } = await reader.read();
      if (done) {
        if (bufferedLength > 0) throw new Error("Truncated Amazon Bedrock event-stream frame");
        return;
      }
      if (value.length > 0) {
        totalStreamBytes += value.length;
        if (totalStreamBytes > MAX_EVENT_STREAM_TOTAL_BYTES) {
          throw new Error(`Amazon Bedrock event-stream exceeds the ${MAX_EVENT_STREAM_TOTAL_BYTES}-byte aggregate limit; refusing to buffer unbounded response text`);
        }
        if (chunks.length - head > MAX_EVENT_STREAM_CHUNKS) throw new Error(`Amazon Bedrock event-stream exceeds the ${MAX_EVENT_STREAM_CHUNKS}-chunk limit; refusing to buffer unbounded chunk count`);
        chunks.push(value);
        bufferedLength += value.length;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function bedrockUsage(payload: Record<string, unknown>): Record<string, number> | undefined {
  const usage = payload["usage"];
  if (typeof usage !== "object" || usage === null) return undefined;
  const record = usage as Record<string, unknown>;
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
      : 0;
  const prompt = count(record["inputTokens"]);
  const completion = count(record["outputTokens"]);
  const totalValue = count(record["totalTokens"]);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: totalValue > 0 ? totalValue : prompt + completion };
}

function mapFinishReason(stopReason: string | undefined): string {
  switch (stopReason) {
    case "tool_use":
      // Fail closed like Kiro: toolUse frames are refused above, so a
      // tool_use stop with no emitted tool calls is a truncated/malformed
      // tool-use turn -- never present it as a successful "stop" completion.
      // Callers only reach here when tools are not disabled
      // (tool_choice:"none" suppression deliberately maps to "stop").
      throw new Error("Amazon Bedrock stopReason tool_use: no tool calls are emitted; refusing to present it as a successful completion");
    case "malformed_tool_use":
      // Explicit ordering: callers pre-check this under tool_choice "none"
      // too (before their toolsDisabled bypass); throw here as defense in
      // depth rather than ever presenting it as a successful completion.
      throw new Error("Amazon Bedrock stopReason malformed_tool_use: tool block is invalid; refusing to emit it as a tool call");
    case "max_tokens":
      return "length";
    case "guardrail_intervened":
    case "content_filtered":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
    case undefined:
      return "stop";
    default:
      // Fail soft: a newer/model-specific stopReason must not discard received
      // text/tool calls; map unknown reasons to a terminal "stop".
      return "stop";
  }
}

function hasToolUseMarker(record: Record<string, unknown>): boolean {
  return ["toolUse", "tool_use", "toolUseEvent"].some((k) => k in record && record[k] !== undefined);
}

function toolChoiceIsNone(toolChoice: unknown): boolean {
  // Same acceptance domain as buildConverseRequest's object-form mapping
  // ({type:"none"} -> {none:{}}): non-array objects only.
  return (
    toolChoice === "none" ||
    (typeof toolChoice === "object" &&
      toolChoice !== null &&
      !Array.isArray(toolChoice) &&
      (toolChoice as Record<string, unknown>)["type"] === "none")
  );
}

function openAiChunk(
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: Record<string, number>,
): string {
  const chunk: Record<string, unknown> = {
    id: "chatcmpl-bedrock",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage !== undefined) chunk["usage"] = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * 包裹 OpenAI-compatible fetch：chat completions 请求翻译为 ConverseStream（SigV4），
 * eventstream 的 text delta 翻译回 chat.completion JSON（stream:false）或
 * SSE chunk（stream:true）。toolUse 帧不翻译：event-stream CRC32 无密钥，
 * 伪造帧可冒充工具调用在本地执行，故一律拒绝（tool_choice:"none" 时抑制）。
 * reasoningContent delta 不翻译（同 Kiro 切片口径，历史轮
 * reasoning 也不回放）。区域：登录凭据绑定的 region（decode 时缺失 fail-closed，不回落 hostRegion/us-east-1）；
 * AWS 区域 host 按区域重指向（同 omp resolveBedrockBaseUrl），网关 baseUrl 的 origin/路径前缀保留。
 */
const MAX_REQUEST_TEXT_BYTES = 16 * 1024 * 1024;
async function readBoundedStreamText(stream: ReadableStream<Uint8Array>, label: string): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      // 根因：读的常是 request.clone() 的 tee 分支，其 cancel 要等另一分支也取消才 resolve，await 会永久挂起。
      if (total > MAX_REQUEST_TEXT_BYTES) { void reader.cancel().catch(() => undefined); throw new Error(`${label} request body exceeds the 16MiB size limit; refusing an unbounded read`); }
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
    if (body instanceof ArrayBuffer) { if (body.byteLength > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return new TextDecoder().decode(body); }
    if (ArrayBuffer.isView(body)) { if (body.byteLength > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)); }
    if (typeof Blob !== "undefined" && body instanceof Blob) { if (body.size > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); if (typeof body.stream === "function") return await readBoundedStreamText(body.stream() as ReadableStream<Uint8Array>, label); const t = await body.text(); if (new TextEncoder().encode(t).length > MAX_REQUEST_TEXT_BYTES) throw new Error(`${label} request body exceeds the 16MiB size limit`); return t; }
    if (body instanceof ReadableStream) return await readBoundedStreamText(body, label);
    throw new Error(`${label} request body type is unsupported; refusing to send an empty request`);
  }
  if (input instanceof Request) {
    const cloned = input.clone();
    if (cloned.body === null) return "";
    return await readBoundedStreamText(cloned.body, label);
  }
  throw new Error(`${label} request body is missing; refusing to send an empty request`);
}

// F-28/F-32: the accountId inside the credential JSON is only a claim — the
// same bundle carries the access keys, and 12-digit account IDs are
// semi-public. Before signing any Converse payload, check key ownership with
// STS GetCallerIdentity signed by the credential secret itself, addressed to
// the PINNED region (never credentials.region) and compared against the
// PINNED account (never only the credential claim). LIMIT: a compromised /
// TLS-terminating transport on the STS path can forge the XML account text —
// no fetch-level check over that same transport can authenticate the
// response — so this step is a consistency check against honest AWS, NOT
// standalone proof of ownership against a compromised proxy, and no success
// is cached for later reuse. It is verified fresh on every request.

/** GetCallerIdentity XML is normally well under 1KiB; 64KiB is a generous
 * yet small cap. A compromised endpoint/proxy on the allowlisted STS host
 * must not force unbounded allocation via response.text(). */
const MAX_STS_CALLER_IDENTITY_RESPONSE_BYTES = 64 * 1024;

/** Bounded STS-response read (mirrors the Vertex token-response reader):
 * cancel past the cap and throw — never truncate-and-accept — so the
 * caller fails closed. */
async function readBoundedStsCallerIdentityText(response: Response): Promise<string> {
  if (response.body === null) {
    throw new Error("Amazon Bedrock STS GetCallerIdentity response body is missing; refusing an unbounded read past the 64KiB size limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_STS_CALLER_IDENTITY_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Amazon Bedrock STS GetCallerIdentity response exceeds the 64KiB size limit");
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

/** Fresh on every request, never cached: later requests must re-verify
 * key account ownership instead of signing on a stale successful check. */
function verifyBedrockCallerIdentity(
  underlying: typeof fetch,
  credentials: BedrockCredentials,
  now: () => Date,
  pin: { region: string; accountId: string },
): Promise<boolean> {
  const promise = (async (): Promise<boolean> => {
    try {
      const partitionSuffix = pin.region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
      const host = `sts.${pin.region}.${partitionSuffix}`;
      const body = "Action=GetCallerIdentity&Version=2011-06-15";
      const { longDate, shortDate } = formatAmzDate(now());
      const payloadHash = sha256Hex(body);
      // F-34: when a session token is sent it must be signed too, or SigV4
      // verification of temporary credentials fails.
      const hasSessionToken = credentials.sessionToken !== undefined;
      const signedHeadersStr = hasSessionToken
        ? "content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token"
        : "content-type;host;x-amz-content-sha256;x-amz-date";
      const canonicalHeaders =
        `content-type:application/x-www-form-urlencoded\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${longDate}\n` +
        (hasSessionToken ? `x-amz-security-token:${credentials.sessionToken}\n` : "");
      const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeadersStr, payloadHash].join("\n");
      const scope = `${shortDate}/${pin.region}/sts/${KEY_TYPE}`;
      const stringToSign = [ALGORITHM, longDate, scope, sha256Hex(canonicalRequest)].join("\n");
      const signature = hmacHex(getSigningKey(credentials.secretAccessKey, shortDate, pin.region, "sts"), stringToSign);
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": longDate,
        authorization: `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeadersStr}, Signature=${signature}`,
      };
      if (credentials.sessionToken !== undefined) headers["x-amz-security-token"] = credentials.sessionToken;
      const response = await underlying(`https://${host}/`, { method: "POST", headers, body, redirect: "error" });
      if (!response.ok) { try { await response.body?.cancel(); } catch { /* drain best-effort */ } return false; }
      const text = await readBoundedStsCallerIdentityText(response);
      // F-32: strict single-occurrence parse. This is only a consistency
      // check against honest AWS over the (possibly compromised) transport:
      // it does NOT prove key ownership against a TLS-terminating/MITM
      // transport, which could forge this XML. The env account pin remains
      // the binding; STS agreement must not be presented as verified ownership.
      const accounts = [...text.matchAll(/<Account>(\d{12})<\/Account>/g)];
      const arns = [...text.matchAll(/<Arn>([^<]+)<\/Arn>/g)];
      if (accounts.length !== 1 || arns.length !== 1) return false;
      const arnAccount = /^arn:[^:<]+:[^:<]+:[^:<]*:(\d{12}):[^<]+$/.exec(arns[0]![1]!)?.[1];
      const ok = accounts[0]![1] === pin.accountId && arnAccount === pin.accountId;
      return ok;
    } catch {
      return false;
    }
  })();
  return promise;
}

/** F-36: canonical Bedrock base only — known-region runtime host, no
 * userinfo/port/query/fragment, and no path prefix beyond the SDK's
 * `/chat/completions` suffix (an attacker prefix such as
 * `/attacker-prefix` or an encoded dot segment must be refused, not
 * carried verbatim into the signed converse-stream URL). */
function assertCanonicalBedrockBase(base: URL, _regionPin?: string): void {
  const hostRegion = /^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?\.?$/.exec(base.hostname)?.[1];
  // F-32/F-36: any known-region canonical Bedrock host is admitted as the
  // template/base here; the caller repoints it to the pinned/credential
  // region's canonical host (partition suffix derived from the pinned
  // region, e.g. cn-* -> .com.cn) before signing, so the shipped
  // us-east-1 template host must not be required to equal the pin. No
  // path prefix beyond the SDK's /chat/completions suffix is signed.
  const cleanPath = base.pathname.replace(/\/+$/, "");
  const hasDotSegment = base.pathname.split("/").some((segment) => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { return true; }
    return decoded.split(/[\\/]/u).some((part) => part === "." || part === "..") || /[\u0000-\u001f\u007f]/u.test(decoded);
  });
  if (
    base.protocol !== "https:" || base.port !== "" || base.username !== "" || base.password !== "" ||
    base.search !== "" || base.hash !== "" || hostRegion === undefined || !KNOWN_AWS_REGIONS.has(hostRegion) ||
    (cleanPath !== "" && cleanPath !== "/chat/completions") ||
    hasDotSegment
  ) {
    throw new Error(`Amazon Bedrock credentials are only sent to https://bedrock-runtime.{region}.amazonaws.com hosts; refusing ${base.origin}`);
  }
}

export function createBedrockConverseFetch(
  underlying: typeof fetch,
  options: {
    apiKey?: string;
    now?: () => Date;
    headers?: Record<string, string>;
    expectedRegion?: string;
    expectedAccountId?: string;
    /** STS GetCallerIdentity 专用 transport（option-map 之下）。必填：缺失时 fail-closed，绝不回落 underlying
     * （underlying 在 model-execution 是 optionFetch，STS 表单 body 非 JSON，会被其当模型请求体解析而
     * fail-closed 并污染 rawRequestBodyCapture，同 Vertex tokenFetch 的口径）。 */
    stsFetch?: typeof fetch;
  },
): typeof fetch {
  return async (input, init) => {
    const credentials = decodeBedrockCredentials(options.apiKey);
    // F-12: the SigV4 host/region comes from credentials.region inside the
    // same providerConfig bundle as baseUrl, so a shared/imported bundle
    // with attacker keys + attacker region would sign the full
    // prompt/system/history body to the attacker's AWS account by
    // construction. Bind the region independently: the local-operator
    // KANBANOS_BEDROCK_REGION env pin — or a trusted in-code caller's
    // expectedRegion — must be present and exactly match the credential
    // region, else fail closed before signing. F-24: ambient
    // AWS_REGION/AWS_DEFAULT_REGION are NOT accepted: CI/shared
    // environments and imported launch configs commonly set them, so an
    // attacker bundle using keys in the ambient region would pass by
    // construction; only the kanbanos-specific opt-in var (or a trusted
    // in-code caller) has local-operator provenance.
    const envRegionPin =
      process.env["KANBANOS_BEDROCK_REGION"]?.trim() || undefined;
    // F-39: env and trusted options pins must agree when both present;
    // silently preferring env made the documented options escape hatch
    // unusable (and hid disagreement). Disagreement fails closed.
    const optionsRegionPin = options.expectedRegion?.trim() || undefined;
    if (envRegionPin !== undefined && optionsRegionPin !== undefined && envRegionPin !== optionsRegionPin) {
      throw new Error("Amazon Bedrock region pin mismatch: KANBANOS_BEDROCK_REGION and expectedRegion disagree; refusing to sign the request");
    }
    // F-34: no credential fallback — credentials.region travels in the same
    // imported bundle as the keys, so attacker keys claiming the victim
    // region would pass by construction (STS honestly returns the
    // attacker's own account). An env or trusted options pin is required.
    const regionPin = envRegionPin ?? optionsRegionPin;
    if (regionPin === undefined || !KNOWN_AWS_REGIONS.has(regionPin) || regionPin !== credentials.region) {
      throw new Error("Amazon Bedrock region must match the signed-in credential region (or the KANBANOS_BEDROCK_REGION pin when set); refusing to sign the request");
    }
    // F-28: a region pin alone does not bind the destination account — every
    // AWS account shares regions, so an imported/shared bundle carrying
    // attacker keys with the victim's pinned region would sign the full
    // Converse payload into the attacker's account (where invocation
    // logging captures it). Bind the credential's accountId to the
    // local-operator KANBANOS_BEDROCK_ACCOUNT_ID pin (or a trusted in-code
    // caller's expectedAccountId), exactly like Azure's tenant-host pin and
    // Vertex's project pin; ambient AWS_ACCOUNT_ID is not accepted.
    const envAccountPin = process.env["KANBANOS_BEDROCK_ACCOUNT_ID"]?.trim() || undefined;
    const optionsAccountPin = options.expectedAccountId?.trim() || undefined;
    if (envAccountPin !== undefined && optionsAccountPin !== undefined && envAccountPin !== optionsAccountPin) {
      throw new Error("Amazon Bedrock account pin mismatch: KANBANOS_BEDROCK_ACCOUNT_ID and expectedAccountId disagree; refusing to sign the request");
    }
    // F-34: no credential fallback — an imported bundle with attacker keys
    // claiming an account passes STS for its own account by construction.
    // An env or trusted options account pin is required.
    const accountPin = envAccountPin ?? optionsAccountPin;
    if (accountPin === undefined || !/^\d{12}$/.test(accountPin) || accountPin !== credentials.accountId) {
      throw new Error("Amazon Bedrock account must match the signed-in credential accountId (or the KANBANOS_BEDROCK_ACCOUNT_ID pin when set); refusing to sign the request");
    }
    // F-43/F-33: credential-pin checks and destination validation run
    // before buffering the prompt body; the body is then read and fully
    // validated before the STS consistency check below.
    if (options.stsFetch === undefined) {
      throw new Error("Amazon Bedrock STS GetCallerIdentity requires a dedicated stsFetch transport; refusing to send the STS form through the model-request transport");
    }
    {
      const earlyRawUrl = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
      let earlyBase: URL;
      try {
        earlyBase = new URL(earlyRawUrl);
      } catch {
        throw new Error("Amazon Bedrock request URL is invalid; refusing to forward the credentialed request");
      }
      assertCanonicalBedrockBase(earlyBase, regionPin);
    }
    // F-33/F-34: read and fully validate the body (JSON shape, model id
    // incl. dot segments, and buildConverseRequest's messages/tool_calls/
    // tools/inference checks) BEFORE any credential-signed STS call, so a
    // malformed request never triggers a GetCallerIdentity network call.
    const requestText = await readFetchRequestText(input, init, "Amazon Bedrock");
    let openAiBody: {
      model?: string;
      messages?: BedrockOpenAiMessage[];
      tools?: unknown;
      tool_choice?: unknown;
      max_tokens?: number;
      temperature?: number;
      top_p?: number;
      stream?: boolean;
    } = {};
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(requestText) as unknown;
    } catch {
      throw new Error("Amazon Bedrock request body is not valid JSON; refusing to fabricate an empty prompt");
    }
    if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
      throw new Error("Amazon Bedrock request body is not a JSON object; refusing to fabricate an empty prompt");
    }
    openAiBody = parsedBody as typeof openAiBody;
    if (typeof openAiBody.model !== "string" || openAiBody.model.trim().length === 0) {
      throw new Error("Amazon Bedrock model id is missing or empty; refusing to sign the request");
    }
    const model = openAiBody.model;
    // F-36: reject dot-segment model ids before any credential-bearing
    // network call (STS below) or signing.
    let decodedModel: string;
    try {
      decodedModel = decodeURIComponent(model);
    } catch {
      throw new Error("Amazon Bedrock model id is invalid; refusing to sign the request");
    }
    if (decodedModel.split(/[\\/]/).some((seg) => seg === "." || seg === "..")) {
      throw new Error(`Amazon Bedrock model id is invalid: refusing dot-segment model id ${JSON.stringify(model)}`);
    }
    const toolsDisabled = toolChoiceIsNone(openAiBody.tool_choice);
    // Text deltas are accepted: the endpoint is the TLS-authenticated
    // https://bedrock-runtime.{region}.amazonaws.com host and the request is
    // SigV4-signed, so the stream's server identity is authenticated even
    // though event-stream CRC32 is only unkeyed framing integrity. Refusing
    // all text would make the provider return no legitimate completion at
    // all. toolUse frames remain refused, and buildConverseRequest strips
    // prior assistant text on tools-enabled replay.
    const payload = JSON.stringify(buildConverseRequest(openAiBody));
    // F-33/F-34: only now — after pin, destination, body/model/messages
    // validation above — run the credential-signed STS consistency check
    // (fresh on every request, never cached; F-32). Destination was
    // validated above and is re-checked below before signing.
    const identityVerified = await verifyBedrockCallerIdentity(options.stsFetch, credentials, options.now ?? (() => new Date()), { region: regionPin, accountId: accountPin });
    if (!identityVerified) {
      throw new Error("Amazon Bedrock credentials are inconsistent with STS GetCallerIdentity for the pinned account (STS over the request transport is a consistency check only, not proof of ownership against a compromised transport); refusing to sign the request");
    }
    const rawUrl = input instanceof Request ? input.url : typeof input === "string" ? input : input.href;
    let base: URL;
    try {
      base = new URL(rawUrl);
    } catch {
      // Fail closed: init may carry Authorization built from the serialized
      // credentials (which contain secretAccessKey); never forward it unchanged.
      throw new Error("Amazon Bedrock request URL is invalid; refusing to forward the credentialed request");
    }
    // Integrity boundary: event-stream CRC32 is unkeyed framing integrity only,
    // NOT authentication — anyone able to rewrite the stream (compromised proxy,
    // TLS-terminating gateway on the allowed host) can forge valid-CRC toolUse
    // frames. There is no frame authentication and no opt-in escape hatch:
    // toolUse frames are always refused rather than translated into locally
    // executed tool_calls.
    // SigV4 credentials therefore go only to
    // https://bedrock-runtime.{region}.amazonaws.com[.cn] (cn-* regions use the
    // .amazonaws.com.cn China-partition suffix), never arbitrary/http origins.
    assertCanonicalBedrockBase(base, regionPin);
    // Match/rewrite by hostname, not host: host includes any non-default
    // port, which would defeat the pattern and leave the request on the
    // template region while SigV4 signs for the credential region.
    const hostRegion = /^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?\.?$/.exec(base.hostname)?.[1];
    const region = regionPin;
    if (!KNOWN_AWS_REGIONS.has(region)) {
      throw new Error("Amazon Bedrock region is not a known AWS region; refusing to sign a request for it");
    }
    const partitionSuffix = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
    if (hostRegion !== undefined) base.hostname = `bedrock-runtime.${region}.${partitionSuffix}`;
    const prefix = base.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    // F-36: a model id whose percent-decoded form contains a dot segment
    // (e.g. "a%2F..%2Fb" -> "a/../b") must never reach the signed path:
    // reject it instead of relying on %2F re-encoding alone, since a
    // downstream decoder could collapse it into a different endpoint.
    {
      let decodedModel = model;
      try { decodedModel = decodeURIComponent(model); } catch { throw new Error("Amazon Bedrock model id is invalid; refusing to sign the request"); }
      if (decodedModel.split(/[\\/]/u).some((seg) => seg === "." || seg === "..")) {
        throw new Error("Amazon Bedrock model id is invalid; refusing to sign the request");
      }
    }
    const urlPath = `${prefix}/model/${encodeRfc3986(model)}/converse-stream`;
    const url = `${base.origin}${urlPath}`;
    const signed = signBedrockRequest({
      host: base.host,
      path: urlPath,
      body: payload,
      region,
      credentials,
      now: (options.now ?? (() => new Date()))(),
    });
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    }
    if (options.headers !== undefined) {
      for (const [name, value] of Object.entries(options.headers)) headers.set(name, value);
    }
    // Signed/managed headers are replaced below; all other caller/provider-config
    // headers (gateway routing, attribution, …) are preserved.
    for (const name of ["authorization", "content-type", "accept", "host", "content-length", "x-amz-date", "x-amz-content-sha256", "x-amz-security-token"]) {
      headers.delete(name);
    }
    headers.set("content-type", "application/json");
    headers.set("accept", "application/vnd.amazon.eventstream");
    headers.set("x-amz-date", signed["x-amz-date"]);
    headers.set("x-amz-content-sha256", signed["x-amz-content-sha256"]);
    headers.set("authorization", signed.authorization);
    if (signed["x-amz-security-token"] !== undefined) {
      headers.set("x-amz-security-token", signed["x-amz-security-token"]);
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // fetch(Request, init) contract: preserve the Request's (and any defined
    // init overrides of) mode/credentials/cache/referrer/etc.; only method,
    // body, managed headers and redirect are replaced by the translation.
    const preserved: RequestInit & { duplex?: string } = {};
    const initRecord = init as Record<string, unknown> | undefined;
    for (const key of ["mode", "credentials", "cache", "redirect", "referrer", "referrerPolicy", "integrity", "keepalive", "duplex"] as const) {
      if (initRecord?.[key] !== undefined) (preserved as Record<string, unknown>)[key] = initRecord[key];
    }
    // Body is always replaced with the translated string payload below;
    // duplex is stream-only and must not accompany a string body.
    delete (preserved as Record<string, unknown>)["duplex"];
    let response: Response;
    if (input instanceof Request) {
      let request: Request;
      try {
        const baseRequest = new Request(url, input);
        request = new Request(baseRequest, {
          ...preserved,
          method: "POST",
          headers,
          body: payload,
          redirect: "error",
          ...(signal !== undefined ? { signal } : {}),
        } as RequestInit);
      } catch {
        // F-32: Request body consumed via clone().text() can throw
        // disturbed/locked on reconstruction; rebuild from URL (payload
        // string body is already fully materialized above).
        // F-38: never let duplex accompany the string payload body in the rebuild.
        const rebuildInit: RequestInit & { duplex?: string } = { ...(init ?? {}), ...preserved, method: "POST", headers, body: payload, redirect: "error", ...(signal !== undefined ? { signal } : {}), mode: preserved.mode ?? input.mode, credentials: preserved.credentials ?? input.credentials, cache: preserved.cache ?? input.cache, referrer: preserved.referrer ?? input.referrer, referrerPolicy: preserved.referrerPolicy ?? input.referrerPolicy, integrity: preserved.integrity ?? input.integrity, keepalive: preserved.keepalive ?? input.keepalive } as RequestInit;
        delete (rebuildInit as Record<string, unknown>)["duplex"];
        request = new Request(url, rebuildInit);
      }
      response = await underlying(request);
    } else {
      response = await underlying(url, {
        ...preserved,
        method: "POST",
        headers,
        body: payload,
        redirect: "error",
        ...(signal !== undefined ? { signal } : {}),
      });
    }
    if (!response.ok) return translateBedrockErrorResponse(response);
    if (response.body === null) throw new Error("Truncated Amazon Bedrock event stream: missing messageStop");

    const isStream = openAiBody.stream === true;
    const frames = iterateBedrockFrames(response.body);
    if (isStream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            // Buffer everything until the stream validates (messageStop +
            // malformed check): no role/text chunk is emitted before then,
            // so a later toolUse/exception error cannot leak partial content.
            const pendingText: string[] = [];
            let stopReason: string | undefined;
            let seenMessageStop = false;
            let usage: Record<string, number> | undefined;
            for await (const frame of frames) {
              throwIfBedrockExceptionFrame(frame);
              if (frame.eventType === "contentBlockStart") {
                const start = frame.payload["start"];
                const toolUse =
                  typeof start === "object" && start !== null
                    ? (start as Record<string, unknown>)["toolUse"]
                    : undefined;
                if ((toolUse !== undefined || hasToolUseMarker(frame.payload)) && !toolsDisabled) {
                  throw new Error("Amazon Bedrock toolUse frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
                }
              } else if (frame.eventType === "contentBlockDelta") {
                const delta = frame.payload["delta"];
                // F-34: a payload-level toolUse marker must be refused
                // even on a delta-less frame, before the delta guard skips it.
                if (hasToolUseMarker(frame.payload) && !toolsDisabled) {
                  throw new Error("Amazon Bedrock toolUse frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
                }
                if (typeof delta !== "object" || delta === null) continue;
                const record = delta as Record<string, unknown>;
                if ((hasToolUseMarker(record) || hasToolUseMarker(frame.payload)) && !toolsDisabled) {
                  throw new Error("Amazon Bedrock toolUse frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
                }
                if (typeof record["text"] === "string" && record["text"].length > 0) {
                  pendingText.push(record["text"]);
                }
              } else if (frame.eventType === "messageStop") {
                seenMessageStop = true;
                stopReason = typeof frame.payload["stopReason"] === "string" ? frame.payload["stopReason"] : stopReason;
              } else if (frame.eventType === "metadata") {
                usage = bedrockUsage(frame.payload) ?? usage;
              }
            }
            if (!seenMessageStop) throw new Error("Truncated Amazon Bedrock event stream: missing messageStop");
            if (stopReason === "malformed_tool_use") throw new Error("Amazon Bedrock stopReason malformed_tool_use: tool block is invalid; refusing to emit it as a tool call");
            const finishReason = toolsDisabled ? "stop" : mapFinishReason(stopReason);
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
      return new Response(stream, { status: response.status, headers: { "content-type": "text/event-stream" } });
    }

    let text = "";
    let stopReason: string | undefined;
    let seenMessageStop = false;
    let usage: Record<string, number> | undefined;
    for await (const frame of frames) {
      throwIfBedrockExceptionFrame(frame);
      if (frame.eventType === "contentBlockStart") {
        const start = frame.payload["start"];
        const toolUse =
          typeof start === "object" && start !== null ? (start as Record<string, unknown>)["toolUse"] : undefined;
        if ((toolUse !== undefined || hasToolUseMarker(frame.payload)) && !toolsDisabled) {
          throw new Error("Amazon Bedrock toolUse frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
        }
      } else if (frame.eventType === "contentBlockDelta") {
        const delta = frame.payload["delta"];
        // F-34: a payload-level toolUse marker must be refused even on a
        // delta-less frame, before the delta guard skips it.
        if (hasToolUseMarker(frame.payload) && !toolsDisabled) {
          throw new Error("Amazon Bedrock toolUse frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
        }
        if (typeof delta !== "object" || delta === null) continue;
        const record = delta as Record<string, unknown>;
        if ((hasToolUseMarker(record) || hasToolUseMarker(frame.payload)) && !toolsDisabled) {
          throw new Error("Amazon Bedrock toolUse frames are unauthenticated (event-stream CRC32 is unkeyed) and are refused; refusing to translate them into locally executed tool_calls");
        }
        if (typeof record["text"] === "string") text += record["text"];
      } else if (frame.eventType === "messageStop") {
        seenMessageStop = true;
        stopReason = typeof frame.payload["stopReason"] === "string" ? frame.payload["stopReason"] : stopReason;
      } else if (frame.eventType === "metadata") {
        usage = bedrockUsage(frame.payload) ?? usage;
      }
    }
    if (!seenMessageStop) throw new Error("Truncated Amazon Bedrock event stream: missing messageStop");
    if (stopReason === "malformed_tool_use") throw new Error("Amazon Bedrock stopReason malformed_tool_use: tool block is invalid; refusing to emit it as a tool call");
    const finishReason = toolsDisabled ? "stop" : mapFinishReason(stopReason);
    const message: Record<string, unknown> = { role: "assistant", content: text };
    return Response.json({
      id: "chatcmpl-bedrock",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      ...(usage !== undefined ? { usage } : {}),
    });
  };
}
