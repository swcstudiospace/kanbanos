import { createHash } from "node:crypto";
import { AuthError } from "#auth/errors";
import { Secret } from "#auth/secret";
import { isRecord } from "#auth/util";

export interface ProfileKey {
  readonly providerId: string;
  readonly profileId: string;
}

export interface ApiKeyCredential {
  readonly kind: "api_key";
  readonly key: Secret;
}

export interface OAuthCredential {
  readonly kind: "oauth";
  readonly accessToken: Secret;
  readonly refreshToken?: Secret;
  /** Engine-only endpoint metadata (e.g. the Snowflake account URL the login was scoped to). */
  readonly endpoint?: string;
  /** Engine-only account identity extracted from the token (e.g. ChatGPT account id for Codex). */
  readonly accountId?: string;
  /** Epoch milliseconds at which the access token expires. */
  readonly expiresAt: number;
  readonly scopes: readonly string[];
  readonly tokenType: string;
}

/** Opaque named secrets for aws/azure/gcp style credentials. */
export interface CloudCredential {
  readonly kind: "cloud";
  readonly fields: Readonly<Record<string, Secret>>;
}

export type Credential = ApiKeyCredential | OAuthCredential | CloudCredential;

const MAX_ID_LENGTH = 256;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasControlCharacter(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function assertProfileKey(key: ProfileKey): void {
  for (const part of [key.providerId, key.profileId]) {
    if (
      typeof part !== "string" ||
      part.length === 0 ||
      part.length > MAX_ID_LENGTH ||
      hasControlCharacter(part) ||
      hasLoneSurrogate(part)
    ) {
      throw new AuthError(
        "invalid_credential",
        "providerId and profileId must be non-empty strings without control characters",
      );
    }
  }
}

/** Stable, unambiguous string id for a profile (components are URI-encoded). */
export function profileKey(key: ProfileKey): string {
  assertProfileKey(key);
  return `${encodeURIComponent(key.providerId)}:${encodeURIComponent(key.profileId)}`;
}

/** Filesystem-safe fixed-length stem derived from the profile id (used for lock file names). */
export function profileFileStem(key: ProfileKey): string {
  return createHash("sha256").update(profileKey(key)).digest("hex").slice(0, 32);
}

/** JSON text of a credential with secrets revealed. ONLY for encrypted/keychain persistence. */
function encodeInvalid(message: string): never {
  throw new AuthError("invalid_credential", message);
}

export function encodeCredential(credential: Credential): string {
  switch (credential.kind) {
    case "api_key": {
      const key = credential.key.reveal();
      if (key === "") encodeInvalid("api key credential must not be empty");
      return JSON.stringify({ kind: "api_key", key });
    }
    case "oauth":
      if (credential.accessToken.reveal() === "") {
        encodeInvalid("oauth access token must not be empty");
      }
      if (credential.refreshToken !== undefined && credential.refreshToken.reveal() === "") {
        encodeInvalid("oauth refresh token must not be empty");
      }
      if (!Number.isFinite(credential.expiresAt)) {
        encodeInvalid("oauth expiresAt must be a finite timestamp");
      }
      return JSON.stringify({
        kind: "oauth",
        accessToken: credential.accessToken.reveal(),
        refreshToken: credential.refreshToken?.reveal(),
        expiresAt: credential.expiresAt,
        scopes: [...credential.scopes],
        tokenType: credential.tokenType,
      });
    case "cloud":
      return JSON.stringify({
        kind: "cloud",
        fields: Object.fromEntries(
          Object.entries(credential.fields).map(([name, value]) => [name, value.reveal()]),
        ),
      });
  }
}

function malformed(): never {
  throw new AuthError("store_corrupt", "stored credential is malformed");
}

export function decodeCredential(text: string): Credential {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return malformed();
  }
  if (!isRecord(raw)) return malformed();
  switch (raw["kind"]) {
    case "api_key": {
      const key = raw["key"];
      if (typeof key !== "string" || key === "") return malformed();
      return { kind: "api_key", key: new Secret(key) };
    }
    case "oauth": {
      const accessToken = raw["accessToken"];
      const refreshToken = raw["refreshToken"];
      const expiresAt = raw["expiresAt"];
      const scopes = raw["scopes"];
      const tokenType = raw["tokenType"];
      if (typeof accessToken !== "string" || accessToken === "") return malformed();
      if (refreshToken !== undefined && (typeof refreshToken !== "string" || refreshToken === "")) {
        return malformed();
      }
      if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return malformed();
      if (!Array.isArray(scopes) || !scopes.every((s): s is string => typeof s === "string")) {
        return malformed();
      }
      if (typeof tokenType !== "string") return malformed();
      const base = {
        kind: "oauth" as const,
        accessToken: new Secret(accessToken),
        expiresAt,
        scopes: scopes as string[],
        tokenType,
      };
      return typeof refreshToken === "string"
        ? { ...base, refreshToken: new Secret(refreshToken) }
        : base;
    }
    case "cloud": {
      const fields = raw["fields"];
      if (!isRecord(fields)) return malformed();
      const entries: Array<[string, Secret]> = [];
      for (const [name, value] of Object.entries(fields)) {
        if (typeof value !== "string") return malformed();
        entries.push([name, new Secret(value)]);
      }
      return { kind: "cloud", fields: Object.fromEntries(entries) };
    }
    default:
      return malformed();
  }
}

export type ResolveCredentialResult =
  | { readonly ok: true; readonly key: ProfileKey; readonly credential: Credential }
  | {
      readonly ok: false;
      readonly reason: "no_profile_selected" | "provider_mismatch" | "not_found";
      readonly key?: ProfileKey;
    };

export interface CredentialReader {
  get(key: ProfileKey): Promise<Credential | undefined>;
}

/**
 * Explicit profile resolution. There is NO implicit fallback: if no profile is selected, or the
 * selected profile belongs to another provider, or it does not exist, the caller gets a typed failure.
 */
export async function resolveCredential(
  reader: CredentialReader,
  selection: ProfileKey | undefined,
  options: { readonly providerId?: string } = {},
): Promise<ResolveCredentialResult> {
  if (selection === undefined) {
    return { ok: false, reason: "no_profile_selected" };
  }
  if (options.providerId !== undefined && selection.providerId !== options.providerId) {
    return { ok: false, reason: "provider_mismatch", key: selection };
  }
  const credential = await reader.get(selection);
  if (credential === undefined) {
    return { ok: false, reason: "not_found", key: selection };
  }
  return { ok: true, key: selection, credential };
}
