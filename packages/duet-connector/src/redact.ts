/**
 * Removes secret values from any text that leaves the server. Only values of a useful length are
 * replaced, so short configuration words are never mangled into unreadable output.
 */
const MIN_SECRET_LENGTH = 6;
const MARK = "[redacted]";

export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret === undefined || secret.length < MIN_SECRET_LENGTH) continue;
    out = out.split(secret).join(MARK);
  }
  return out;
}
