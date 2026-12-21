// OpenAI Codex 登录的后置校验（oh-my-pi openAICodexProfileHook）：从 access token JWT 提取
// ChatGPT 账号身份；登录阶段既无 account_id 也无 email 时拒绝（token 不属于可识别账号）。
// 账号 id 存入 credential.accountId（运行时 ChatGPT-Account-Id 头的来源），email 只作校验不落盘。
import type { OAuthCredential } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";

const JWT_AUTH_CLAIM = "https://api.openai.com/auth";
const JWT_PROFILE_CLAIM = "https://api.openai.com/profile";

export interface CodexTokenProfile {
  readonly accountId?: string;
  readonly email?: string;
}

function decodeJwtPayload(token: string): Readonly<Record<string, unknown>> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const decoded = Buffer.from(parts[1] ?? "", "base64").toString("utf-8");
    const parsed: unknown = JSON.parse(decoded);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 从 Codex access token 提取账号身份（同 oh-my-pi getTokenProfile 的 access token 部分）。 */
export function codexProfileFromAccessToken(token: Secret): CodexTokenProfile {
  const payload = decodeJwtPayload(token.reveal());
  if (payload === null) return {};
  const auth = payload[JWT_AUTH_CLAIM];
  const profile = payload[JWT_PROFILE_CLAIM];
  const accountId = isRecord(auth) ? auth["chatgpt_account_id"] : undefined;
  const email = isRecord(profile) ? profile["email"] : undefined;
  return {
    ...(typeof accountId === "string" && accountId.length > 0 ? { accountId } : {}),
    ...(typeof email === "string" && email.trim().length > 0
      ? { email: email.trim().toLowerCase() }
      : {}),
  };
}

/** 校验并把 ChatGPT account id_stamp 到凭据上；无身份（无 account id 且无 email）抛 invalid_credential。 */
export function attachCodexProfile(credential: OAuthCredential): OAuthCredential {
  const profile = codexProfileFromAccessToken(credential.accessToken);
  if (profile.accountId === undefined && profile.email === undefined) {
    throw new AuthError(
      "invalid_credential",
      "OpenAI Codex token has no account identity; sign in again",
    );
  }
  return profile.accountId === undefined
    ? credential
    : { ...credential, accountId: profile.accountId };
}
