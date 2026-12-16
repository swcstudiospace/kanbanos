import { describe, expect, it } from "vitest";

import { meetsMinimum, parseVersion, probeRuntime } from "../src/prerequisites.js";
import type { Exec } from "../src/prerequisites.js";

const signal = new AbortController().signal;

describe("version parsing", () => {
  it("reads x.y.z and x.y forms from tool output", () => {
    expect(parseVersion("Python 3.12.4")).toEqual([3, 12, 4]);
    expect(parseVersion("v22.13")).toEqual([22, 13, 0]);
    expect(parseVersion("no version here")).toBeUndefined();
  });

  it("compares versions component-wise, not lexically", () => {
    expect(meetsMinimum([3, 11, 0], [3, 11, 0])).toBe(true);
    expect(meetsMinimum([3, 9, 9], [3, 11, 0])).toBe(false);
    expect(meetsMinimum([22, 13, 1], [22, 13, 0])).toBe(true);
    expect(meetsMinimum([4, 0, 0], [3, 99, 99])).toBe(true);
  });
});

describe("probeRuntime", () => {
  const answering = (table: Record<string, string | null>): Exec => async (command) => {
    const out = table[command];
    return out === undefined || out === null ? { code: null, stdout: "", stderr: "" } : { code: 0, stdout: out, stderr: "" };
  };

  it("falls back from python3 to python and accepts a new enough version", async () => {
    const probe = await probeRuntime("python", answering({ python: "Python 3.12.1" }), signal);
    expect(probe).toMatchObject({ ok: true, version: "3.12.1" });
  });

  it("tries every candidate: python3 too old but python current is accepted", async () => {
    const probe = await probeRuntime("python", answering({ python3: "Python 3.9.2", python: "Python 3.12.1" }), signal);
    expect(probe).toMatchObject({ ok: true, version: "3.12.1" });
  });

  it("honours a per-connector minimum (Swarm needs Python 3.12)", async () => {
    const exec = answering({ python3: "Python 3.11.9" });
    expect((await probeRuntime("python", exec, signal)).ok).toBe(true);
    const strict = await probeRuntime("python", exec, signal, "3.12");
    expect(strict.ok).toBe(false);
    expect(strict.reason).toContain("3.12.0 or newer is required");
  });

  it("reports an old version with what is needed", async () => {
    const probe = await probeRuntime("python", answering({ python3: "Python 3.9.2" }), signal);
    expect(probe.ok).toBe(false);
    expect(probe.reason).toContain("3.11.0 or newer is required");
  });

  it("reports a missing runtime with an install hint", async () => {
    const probe = await probeRuntime("bun", answering({}), signal);
    expect(probe).toMatchObject({ ok: false });
    expect(probe.reason).toContain("not found on PATH");
    expect(probe.install).toContain("Bun");
  });
});
