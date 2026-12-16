import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  materializeKanbanOSBuiltinProviderConfig,
  NodeKanbanOSBuiltinProviderConfigSource,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
  KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV,
  KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
} from "@kanbanos/provider-node";
import type { CliEnv } from "./env.js";

export const SEA_KANBANOS_BUILTIN_PROVIDER_CONFIG_ASSET_KEY = "kanbanos-provider/kanbanos-builtin.json";

type SeaProviderConfigAssets = Pick<typeof import("node:sea"), "getAsset" | "isSea">;

interface PrepareCliProviderRuntimeEnvOptions {
  readonly argv: readonly string[];
  readonly env: CliEnv;
  readonly dataBaseDir?: string;
  readonly entrypoint?: string;
  readonly sea?: SeaProviderConfigAssets;
}

/** 为运行 Core 或写入模型选择的 CLI Entry 定位同一 Environment 的 Provider Config。 */
export async function prepareCliProviderRuntimeEnv(
  options: PrepareCliProviderRuntimeEnvOptions,
): Promise<Record<string, string>> {
  if (!requiresProviderRuntime(options.argv)) return {};

  const explicitKanbanOSBuiltin = options.env[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  const explicitPersonal = options.env[KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]?.trim();
  const dataBaseDir = options.dataBaseDir ?? options.env.KANBANOS_DATA_BASE_DIR?.trim() ?? homedir();
  if (explicitKanbanOSBuiltin && explicitPersonal) {
    // 显式注入的文件就是调用方指定的 Built-in 来源；同时声明为 Bundled 路径，
    // 让下游 Standalone Runtime 的 bundled-only 选择有明确依据，而不是把
    // CONFIG 路径默认为随包文件（旧 Active 缓存路径也可能从这里进来）。
    return {
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: explicitKanbanOSBuiltin,
      [KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV]: explicitKanbanOSBuiltin,
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: explicitPersonal,
    };
  }

  const kanbanosBuiltinFilePath =
    explicitKanbanOSBuiltin ??
    (await resolveBundledKanbanOSBuiltinProviderConfig({
      dataBaseDir,
      entrypoint: options.entrypoint ?? process.argv[1],
      sea: options.sea ?? getSeaProviderConfigAssets(),
    }));
  const personalFilePath =
    explicitPersonal ?? join(dataBaseDir, ".kanbanos", "v2", PERSONAL_PROVIDER_CONFIG_FILE_NAME);
  // 只校验并使用随包 Bundled 文件；不再维护 CDN 的 Active 缓存。
  const source = new NodeKanbanOSBuiltinProviderConfigSource({
    bundledFilePath: kanbanosBuiltinFilePath,
    watch: false,
  });
  // 入口只准备资源和路径；下载由 Prompt/TUI 长生命周期 Runtime 持有并取消。
  try {
    await source.read();
  } finally {
    source.dispose();
  }

  return {
    [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
    [KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
    [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
  };
}

function requiresProviderRuntime(argv: readonly string[]): boolean {
  if (argv.some((arg) => arg === "--help" || arg === "-h" || arg === "--version" || arg === "-v")) {
    return false;
  }
  if (
    argv.some(
      (arg) =>
        arg === "--prompt" ||
        arg.startsWith("--prompt=") ||
        arg === "--target" ||
        arg.startsWith("--target="),
    )
  ) {
    return true;
  }

  const command = argv[0];
  if (command === undefined || command.startsWith("-")) return true;
  return (
    command === "tui" ||
    command === "app-server" ||
    command === "agent-server" ||
    command === "login" ||
    command === "logout"
  );
}

async function resolveBundledKanbanOSBuiltinProviderConfig(input: {
  readonly dataBaseDir: string;
  readonly entrypoint: string | undefined;
  readonly sea: SeaProviderConfigAssets | undefined;
}): Promise<string> {
  if (input.sea?.isSea()) {
    const content = input.sea.getAsset(SEA_KANBANOS_BUILTIN_PROVIDER_CONFIG_ASSET_KEY, "utf8");
    return materializeKanbanOSBuiltinProviderConfig({
      environmentConfigRoot: join(input.dataBaseDir, ".kanbanos", "v2"),
      content,
    });
  }

  const entrypoint = input.entrypoint?.trim();
  if (!entrypoint) throw new Error("无法定位 CLI KanbanOS Built-in Provider Config：缺少入口路径");
  // 全局 bin 可以是软链接，随包配置必须相对真实入口定位。
  const entryDirectory = dirname(realpathSync(resolve(entrypoint)));
  const candidates = [
    join(entryDirectory, "provider", "kanbanos-builtin.json"),
    resolve(entryDirectory, "../../../../../config/provider/kanbanos-builtin.json"),
  ];
  const candidate = candidates.find((filePath) => existsSync(filePath));
  if (candidate) return candidate;
  throw new Error(`无法定位 CLI KanbanOS Built-in Provider Config：${candidates.join(", ")}`);
}

function getSeaProviderConfigAssets(): SeaProviderConfigAssets | undefined {
  const getBuiltinModule = process.getBuiltinModule as
    | ((id: "node:sea") => typeof import("node:sea"))
    | undefined;
  return getBuiltinModule?.("node:sea");
}
