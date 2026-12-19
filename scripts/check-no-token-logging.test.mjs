import { describe, expect, it } from "vitest";
import { scanSource } from "./check-no-token-logging.mjs";

describe("check-no-token-logging", () => {
  it("flags logging calls and interpolated secrets but not redacted handling", () => {
    const bad = [
      "console.log(credential)",
      "logger.warn('refresh failed', { token })",
      "throw new Error(`bad key ${apiKey}`)",
    ].join("\n");
    expect(scanSource(bad).map((f) => f.line)).toEqual([1, 2, 3]);
    const ok = [
      "// console.log(secret) is forbidden",
      "const key = new Secret(value);",
      "throw new AuthError('invalid_credential', 'rejected');",
    ].join("\n");
    expect(scanSource(ok)).toEqual([]);
  });
});
