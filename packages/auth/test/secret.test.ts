import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { REDACTED, Secret, redactDeep, redactString } from "#auth/secret";

describe("Secret", () => {
  it("reveals only through reveal()", () => {
    const secret = new Secret("hunter2-value");
    expect(secret.reveal()).toBe("hunter2-value");
    expect(Object.keys(secret)).toEqual([]);
  });

  it("is redacted by toString, template strings, JSON and inspect", () => {
    const secret = new Secret("hunter2-value");
    expect(String(secret)).toBe(REDACTED);
    expect(`${secret}`).toBe(REDACTED);
    expect(JSON.stringify({ secret })).toBe(`{"secret":"${REDACTED}"}`);
    expect(inspect(secret)).toBe(REDACTED);
    expect(inspect({ nested: { secret } })).not.toContain("hunter2-value");
  });
});

describe("redactString", () => {
  it("masks exact secret values", () => {
    const out = redactString("the value is abc-123-xyz ok", [new Secret("abc-123-xyz")]);
    expect(out).toBe(`the value is ${REDACTED} ok`);
  });

  it("masks bearer tokens, sk- keys, GitHub tokens and JWTs", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc_DEF-123";
    const out = redactString(
      `Authorization: Bearer abc.def-ghi123 key=sk-abcdefghijkl1234 gh ghp_abcdefghijklmnopqrstuvwxyz0123456789 jwt ${jwt}`,
    );
    expect(out).not.toContain("abc.def-ghi123");
    expect(out).not.toContain("sk-abcdefghijkl1234");
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(out).not.toContain(jwt);
  });

  it("masks sensitive key/value pairs", () => {
    expect(redactString("password=hunter2hunter2&x=1")).toBe(`password=${REDACTED}&x=1`);
    expect(redactString('{"api_key": "abcd efgh", "ok": 1}')).not.toContain("abcd efgh");
    expect(redactString("tokenType: Bearer")).toBe("tokenType: Bearer");
  });
});

describe("redactDeep", () => {
  it("masks Secrets, sensitive keys and token-shaped strings recursively", () => {
    const input = {
      Authorization: "Bearer xyz12345",
      nested: { apiKey: "k-123", note: "tok ghp_abcdefgh12345678" },
      s: new Secret("v-secret"),
      list: [new Secret("a-secret"), "sk-abcdefghijk"],
      err: new Error("Bearer abcdefghij"),
      keep: "plain",
    };
    const output = redactDeep(input);
    const rendered = JSON.stringify(output);
    for (const leaked of [
      "xyz12345",
      "k-123",
      "ghp_abcdefgh12345678",
      "v-secret",
      "a-secret",
      "sk-abcdefghijk",
      "abcdefghij",
    ]) {
      expect(rendered).not.toContain(leaked);
    }
    expect(rendered).toContain("plain");
  });

  it("handles cycles", () => {
    const a: Record<string, unknown> = {};
    a["self"] = a;
    expect(redactDeep(a)).toEqual({ self: "[Circular]" });
  });
});
