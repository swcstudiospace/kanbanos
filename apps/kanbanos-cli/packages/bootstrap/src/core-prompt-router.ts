// Core 提示词路由（specs/five-tools-boot-runtime.md「Core routes every prompt without a slash command」）。
// 每条用户提示词都过 Core 的确定性套件路由（connectors/core 的 suite_route.py --explain）：只有「明确胜出」
// 或「显式点名」才注入该套件入口的上下文；并列、低于阈值、斜杠命令、Core 未就绪/被关闭一律不动提示词。
// 路由从不调用模型、从不阻塞提示词：任何失败都按「未路由」处理。
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { findExecutableOnPath } from "@kanbanos/adapters/context";
import { RUNTIME_REQUIREMENTS } from "@kanbanos/connectors";
import { HookEventName } from "@kanbanos/contracts";
import type { HookRegistration } from "@kanbanos/core";

const execFileAsync = promisify(execFile);

export const CORE_ROUTER_SCRIPT_RELATIVE_PATH = "connectors/core/omp-plugin/scripts/suite_route.py";
const ROUTER_TIMEOUT_MS = 5_000;
/** 路由只看提示词开头；超长输入没有更多意图信号，且要避开 argv 长度上限。 */
const MAX_ROUTED_PROMPT_CHARS = 4_000;

export interface CoreRouteSelection {
  readonly entry: string;
  readonly mode: string;
  readonly rationale: string;
}

export type CoreRouteRunner = (
  script: string,
  prompt: string,
  signal?: AbortSignal,
) => Promise<string>;

export interface CorePromptRouterOptions {
  /** Core connector 当前是否 ready（被关闭/不可用时路由关闭）。 */
  readonly isCoreReady: () => boolean;
  /** 已解析的 connectors 根目录；root 不可用时为 undefined。 */
  readonly connectorsRoot: () => string | undefined;
  /** 可替换执行器（测试）；默认 `python3 <script> --explain=<prompt>`。 */
  readonly run?: CoreRouteRunner;
}

// 根因：Windows 的 Python 安装通常只有 `python`（`python3` 缺失或是应用商店占位别名），写死
// `python3` 时健康探测显示可用而路由静默失效。候选顺序与探测一致。
const defaultRun: CoreRouteRunner = async (script, prompt, signal) => {
  for (const name of RUNTIME_REQUIREMENTS.python.commands) {
    // 根因：裸名在 Windows 上先从工作区 cwd 里查找，工作区里的 python3.exe 会随提示词运行。
    // 只按 PATH 解析成绝对路径；相对 PATH 条目以本进程可执行文件目录为基准，不落在工作区。
    const command = await findExecutableOnPath(name, process.env, {
      cwd: dirname(process.execPath),
    });
    if (command === undefined) continue;
    try {
      const { stdout } = await execFileAsync(command, [script, `--explain=${prompt}`], {
        timeout: ROUTER_TIMEOUT_MS,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      return stdout;
    } catch (error) {
      // 退出码 1 = fallback（仍带 JSON），按未路由处理。
      const { stdout, killed } = error as { stdout?: unknown; killed?: boolean };
      if (typeof stdout === "string" && stdout !== "") return stdout;
      // 超时或取消不再换解释器重跑；没有输出则说明这个候选没能运行脚本。
      if (killed === true || signal?.aborted === true) break;
    }
  }
  return "";
};

/** 只有明确胜出（autonomous）或显式点名（explicit）才算路由；ambiguous/fallback/畸形输出都不算。 */
export function parseCoreRouteSelection(stdout: string): CoreRouteSelection | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { entry, mode, rationale } = value as Record<string, unknown>;
  if (typeof entry !== "string" || entry === "" || entry === "fallback") return undefined;
  if (mode !== "autonomous" && mode !== "explicit") return undefined;
  return { entry, mode, rationale: typeof rationale === "string" ? rationale : "" };
}

export function formatCoreRouteContext(selection: CoreRouteSelection): string {
  return [
    `Core routed this prompt to the suite entry \`${selection.entry}\` (${selection.mode}).`,
    `Handle it with Core's \`gsd-poteto ${selection.entry}\` workflow (skill gsd-poteto; entry contract in omp-plugin/docs/command-suite.md#${selection.entry}).`,
    "Keep every human gate: ask the user before deploys, deleted data, force-pushes or messages to people outside the run.",
    selection.rationale === "" ? "" : `Router rationale: ${selection.rationale}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * 会话 internalHooks 的唯一装配点。
 * 根因：Core 路由 hook 原先只放在斜杠命令列表的 options 里（那条路径忽略 internalHooks），
 * 从未进过任何会话 runtime。路由 hook 在这里进程内只建一次，与宿主、Substrate hook 并列。
 */
export function createSessionHookAssembler(
  core: CorePromptRouterOptions,
  builtInHooks: readonly HookRegistration[],
): (hostHooks?: readonly HookRegistration[]) => HookRegistration[] {
  const router = createCorePromptRouterHook(core);
  return (hostHooks = []) => [...hostHooks, router, ...builtInHooks];
}

export function createCorePromptRouterHook(options: CorePromptRouterOptions): HookRegistration {
  const run = options.run ?? defaultRun;
  return {
    event: HookEventName.UserPromptSubmit,
    sourceKind: "internal",
    timeoutMs: ROUTER_TIMEOUT_MS + 1_000,
    // 声明可见：时间线里每条被路由的提示词都有一条可见的 Core 路由记录（可通过关闭 Core 停用）。
    descriptor: {
      clientVisible: true,
      commandDisplay: "Core router",
      executionMode: "foreground",
      executionType: "process",
      sourceKind: "internal",
      statusMessage: "Routing the prompt through Core",
      timeoutMs: ROUTER_TIMEOUT_MS + 1_000,
    },
    // 未路由的提示词不该留下记录：admission 拒绝时 runner 不发生命周期事件。
    admission: (input) => {
      if (input.hookEventName !== HookEventName.UserPromptSubmit) return { allowed: false };
      const prompt = input.prompt.trim();
      const eligible =
        prompt !== "" &&
        !prompt.startsWith("/") &&
        options.isCoreReady() &&
        options.connectorsRoot() !== undefined;
      return eligible ? { allowed: true } : { allowed: false, skipLifecycle: true };
    },
    callback: async (input, context) => {
      if (input.hookEventName !== HookEventName.UserPromptSubmit) return undefined;
      const root = options.connectorsRoot();
      if (root === undefined) return undefined;
      const stdout = await run(
        join(root, CORE_ROUTER_SCRIPT_RELATIVE_PATH),
        input.prompt.trim().slice(0, MAX_ROUTED_PROMPT_CHARS),
        context.signal,
      );
      const selection = parseCoreRouteSelection(stdout);
      if (selection === undefined) return undefined;
      return {
        hookSpecificOutput: {
          additionalContext: formatCoreRouteContext(selection),
          hookEventName: HookEventName.UserPromptSubmit,
        },
      };
    },
  };
}
