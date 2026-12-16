import { inspect } from "node:util";

export const REDACTED = "[REDACTED]";

const secretValues = new WeakMap<Secret, string>();

/**
 * Opaque wrapper around a sensitive string. The value lives in a module-private WeakMap,
 * so it is invisible to Object.keys, JSON, structuredClone and util.inspect.
 */
export class Secret {
  constructor(value: string) {
    secretValues.set(this, value);
  }

  reveal(): string {
    const value = secretValues.get(this);
    if (value === undefined) {
      throw new TypeError("Secret is not initialised");
    }
    return value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

export function isSecret(value: unknown): value is Secret {
  return value instanceof Secret;
}

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, REDACTED],
  [
    /("?(?:authorization|proxy-authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|token|secret|password|passphrase)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
    `$1${REDACTED}`,
  ],
];

const SENSITIVE_KEY =
  /^(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|token|secret|password|passphrase|cookie|set-cookie)$/i;

const SENSITIVE_KEY_WORDS: ReadonlySet<string> = new Set([
  "authorization",
  "auth",
  "token",
  "secret",
  "password",
  "passphrase",
  "credential",
  "credentials",
  "cookie",
  "key",
]);

/**
 * A key is sensitive when it matches a known credential name exactly, or when any of
 * its words (camelCase / snake_case / kebab-case split) is a credential word — so
 * `authToken`, `secretAccessKey` and `x-api-key` are all caught, while `monkey` or
 * `keyboard` are not.
 */
function isSensitiveKey(key: string): boolean {
  if (SENSITIVE_KEY.test(key)) return true;
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
  return words.some((word) => {
    if (SENSITIVE_KEY_WORDS.has(word)) return true;
    // Plural forms (apiKeys, accessTokens, clientSecrets) split to plural words;
    // singularise before lookup so they are caught too.
    return word.length > 1 && word.endsWith("s") && SENSITIVE_KEY_WORDS.has(word.slice(0, -1));
  });
}

/** Masks known secrets (exact values) and common credential shapes inside free text. */
export function redactString(text: string, secrets: readonly Secret[] = []): string {
  let out = text;
  const known = secrets
    .map((secret) => secret.reveal())
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const value of known) {
    out = out.split(value).join(REDACTED);
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Returns a deep, JSON-safe copy of `value` with secrets and sensitive keys masked. */
export function redactDeep(value: unknown, secrets: readonly Secret[] = []): unknown {
  return walk(value, secrets, new WeakSet<object>());
}

function walk(value: unknown, secrets: readonly Secret[], seen: WeakSet<object>): unknown {
  if (value instanceof Secret) return REDACTED;
  if (typeof value === "string") return redactString(value, secrets);
  if (typeof value === "function" || typeof value === "symbol") return `[${typeof value}]`;
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "[Invalid Date]" : value.toISOString();
    }
    if (value instanceof Error) {
      const code = (value as { code?: unknown }).code;
      return {
        name: redactString(value.name, secrets),
        message: redactString(value.message, secrets),
        ...(typeof code === "string" ? { code: redactString(code, secrets) } : {}),
      };
    }
    if (Array.isArray(value)) {
      return value.map((item: unknown) => walk(item, secrets, seen));
    }
    if (value instanceof Map) {
      return Array.from(value.entries()).map(([k, v]: [unknown, unknown]) => [
        walk(k, secrets, seen),
        typeof k === "string" && isSensitiveKey(k) && v !== undefined && v !== null
          ? REDACTED
          : walk(v, secrets, seen),
      ]);
    }
    if (value instanceof Set) {
      return Array.from(value.values()).map((item: unknown) => walk(item, secrets, seen));
    }
    const entries: Array<[string, unknown]> = [];
    for (const [key, child] of Object.entries(value)) {
      const masked =
        isSensitiveKey(key) && child !== undefined && child !== null
          ? REDACTED
          : walk(child, secrets, seen);
      entries.push([key, masked]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}
