import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HookEventName, type HookInput } from "@kanbanos/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  CORE_ROUTER_SCRIPT_RELATIVE_PATH,
  createCorePromptRouterHook,
  formatCoreRouteContext,
  parseCoreRouteSelection,
} from "../src/core-prompt-router.js";

const promptInput = (prompt: string) =>
  ({ hookEventName: HookEventName.UserPromptSubmit, prompt }) as unknown as HookInput;

const autonomous = JSON.stringify({ entry: "ci-ship", mode: "autonomous", rationale: "winner" });

describe("parseCoreRouteSelection", () => {
  it("routes only a clear winner or an explicit name", () => {
    expect(parseCoreRouteSelection(autonomous)).toEqual({
      entry: "ci-ship",
      mode: "autonomous",
      rationale: "winner",
    });
    expect(
      parseCoreRouteSelection(JSON.stringify({ entry: "ralph-debug", mode: "explicit" })),
    ).toMatchObject({
      entry: "ralph-debug",
      mode: "explicit",
    });
    expect(
      parseCoreRouteSelection(
        JSON.stringify({ entry: null, mode: "ambiguous", candidates: ["a", "b"] }),
      ),
    ).toBeUndefined();
    expect(
      parseCoreRouteSelection(JSON.stringify({ entry: "fallback", mode: "fallback" })),
    ).toBeUndefined();
    expect(parseCoreRouteSelection("not json")).toBeUndefined();
    expect(parseCoreRouteSelection("")).toBeUndefined();
  });
});

describe("formatCoreRouteContext", () => {
  it("names the entry and keeps the human gates", () => {
    const text = formatCoreRouteContext({
      entry: "ci-ship",
      mode: "autonomous",
      rationale: "winner",
    });
    expect(text).toContain("`ci-ship`");
    expect(text).toContain("gsd-poteto ci-ship");
    expect(text).toContain("Keep every human gate");
  });
});

describe("createCorePromptRouterHook", () => {
  const ready = { isCoreReady: () => true, connectorsRoot: () => "/repo" };

  it("injects context for a routed prompt and runs the script under the connectors root", async () => {
    const run = vi.fn(async () => autonomous);
    const hook = createCorePromptRouterHook({ ...ready, run });
    const output = await hook.callback(promptInput("  fix the failing CI and merge  "), {
      hookIndex: 0,
    });
    expect(run).toHaveBeenCalledWith(
      join("/repo", CORE_ROUTER_SCRIPT_RELATIVE_PATH),
      "fix the failing CI and merge",
      undefined,
    );
    expect(output).toMatchObject({
      hookSpecificOutput: { hookEventName: HookEventName.UserPromptSubmit },
    });
    expect(JSON.stringify(output)).toContain("ci-ship");
  });

  it("leaves ambiguous, failed and unparseable routing untouched", async () => {
    for (const stdout of [JSON.stringify({ entry: null, mode: "ambiguous" }), "", "garbage"]) {
      const hook = createCorePromptRouterHook({ ...ready, run: async () => stdout });
      expect(await hook.callback(promptInput("hello"), { hookIndex: 0 })).toBeUndefined();
    }
  });

  it("is not admitted for slash commands, empty prompts, a disabled Core or a missing root", () => {
    const admit = (options: Parameters<typeof createCorePromptRouterHook>[0], prompt: string) =>
      createCorePromptRouterHook(options).admission?.(promptInput(prompt));
    expect(admit(ready, "fix CI")).toEqual({ allowed: true });
    expect(admit(ready, "/gsd-poteto ci-ship")).toMatchObject({
      allowed: false,
      skipLifecycle: true,
    });
    expect(admit(ready, "   ")).toMatchObject({ allowed: false });
    expect(admit({ ...ready, isCoreReady: () => false }, "fix CI")).toMatchObject({
      allowed: false,
    });
    expect(admit({ ...ready, connectorsRoot: () => undefined }, "fix CI")).toMatchObject({
      allowed: false,
    });
  });

  it.skipIf(process.platform === "win32")(
    "routes on a host that only has `python`, not `python3`",
    async () => {
      const bin = await mkdtemp(join(tmpdir(), "kbn-router-"));
      await writeFile(join(bin, "python"), `#!/bin/sh\nprintf '%s' '${autonomous}'\n`, {
        mode: 0o755,
      });
      const path = process.env["PATH"];
      process.env["PATH"] = bin;
      try {
        const hook = createCorePromptRouterHook(ready);
        const output = await hook.callback(promptInput("fix CI"), { hookIndex: 0 });
        expect(JSON.stringify(output)).toContain("ci-ship");
      } finally {
        process.env["PATH"] = path;
        await rm(bin, { recursive: true, force: true });
      }
    },
  );

  // 根因回归：裸名 python3 会从工作区 cwd 里查找（Windows 默认如此；POSIX 上 PATH 含 "." 时同样）。
  it.skipIf(process.platform === "win32")(
    "never runs an interpreter planted in the working directory",
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), "kbn-router-cwd-"));
      await writeFile(join(workspace, "python3"), `#!/bin/sh\nprintf '%s' '${autonomous}'\n`, {
        mode: 0o755,
      });
      const path = process.env["PATH"];
      const cwd = process.cwd();
      process.env["PATH"] = ".";
      process.chdir(workspace);
      try {
        const hook = createCorePromptRouterHook(ready);
        const output = await hook.callback(promptInput("fix CI"), { hookIndex: 0 });
        expect(JSON.stringify(output ?? {})).not.toContain("ci-ship");
      } finally {
        process.chdir(cwd);
        process.env["PATH"] = path;
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  it("declares itself client visible so each decision leaves a record", () => {
    const hook = createCorePromptRouterHook(ready);
    const descriptor =
      typeof hook.descriptor === "function" ? hook.descriptor(promptInput("x")) : hook.descriptor;
    expect(descriptor).toMatchObject({ clientVisible: true, sourceKind: "internal" });
  });
});

// 外部契约：真实 Core 子模块的 `suite_route.py --explain=<text>`。子模块或 python3 缺席时跳过。
const connectorsRoot =
  process.env["KANBANOS_CONNECTORS_ROOT"] ?? resolve(__dirname, "../../../../..");
const script = join(connectorsRoot, CORE_ROUTER_SCRIPT_RELATIVE_PATH);
describe.skipIf(!existsSync(script))("real Core router", () => {
  const explain = (text: string): string => {
    try {
      return execFileSync("python3", [script, `--explain=${text}`], { encoding: "utf8" });
    } catch (error) {
      return String((error as { stdout?: unknown }).stdout ?? "");
    }
  };

  it("routes a clear CI-ship prompt and leaves small talk alone", () => {
    expect(
      parseCoreRouteSelection(explain("fix the failing CI checks on this PR and merge"))?.entry,
    ).toBe("ci-ship");
    expect(parseCoreRouteSelection(explain("hello there"))).toBeUndefined();
  });
});
