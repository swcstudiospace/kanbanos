import { describe, expect, it } from "vitest";
import { runProcess } from "../src/exec.js";
import { redact } from "../src/redact.js";

const node = process.execPath;

describe("runProcess", () => {
  it("returns stdout and the exit code of a successful child", async () => {
    const result = await runProcess({
      command: node,
      args: ["-e", "process.stdout.write('hello')"],
      timeoutMs: 10_000,
      maxBytes: 1024,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello");
    expect(result.timedOut).toBe(false);
    expect(result.truncated).toBe(false);
  });

  it("kills a child that exceeds its timeout", async () => {
    const result = await runProcess({
      command: node,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      timeoutMs: 300,
      maxBytes: 1024,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  it("stops a child whose output passes the cap and reports truncation", async () => {
    const result = await runProcess({
      command: node,
      args: ["-e", "setInterval(() => process.stdout.write('x'.repeat(4096)), 5)"],
      timeoutMs: 10_000,
      maxBytes: 8192,
    });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(8192);
  });

  it("does not interpret arguments through a shell", async () => {
    const result = await runProcess({
      command: node,
      args: ["-e", "process.stdout.write(process.argv[1])", "$(echo injected)"],
      timeoutMs: 10_000,
      maxBytes: 1024,
    });
    expect(result.stdout).toBe("$(echo injected)");
  });
});

describe("redact", () => {
  it("replaces every occurrence of a secret of useful length", () => {
    const text = "token=abcdef123 and again abcdef123";
    expect(redact(text, ["abcdef123"])).toBe("token=[redacted] and again [redacted]");
  });

  it("leaves short values and undefined values alone", () => {
    expect(redact("ab cd", ["ab", undefined])).toBe("ab cd");
  });
});
