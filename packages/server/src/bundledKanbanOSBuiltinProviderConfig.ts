import { materializeKanbanOSBuiltinProviderConfig } from "@kanbanos/services/node";

declare const __KANBANOS_BUILTIN_PROVIDER_CONFIG_JSON__: string | undefined;

export interface MaterializeBundledKanbanOSBuiltinProviderConfigOptions {
  readonly environmentConfigRoot: string;
  readonly content: string;
}

/** 返回构建时嵌入远端 Server 的 KanbanOS Built-in Provider Config。 */
export function readBundledKanbanOSBuiltinProviderConfig(): string {
  if (typeof __KANBANOS_BUILTIN_PROVIDER_CONFIG_JSON__ !== "string") {
    throw new Error("当前构建未嵌入 KanbanOS Built-in Provider Config");
  }
  return __KANBANOS_BUILTIN_PROVIDER_CONFIG_JSON__;
}

/**
 * 将 KanbanOS Built-in Config 原子物化到所属环境的固定资源副本。
 * 升级前退出旧进程；不保留按内容 hash 增长的历史文件。
 */
export async function materializeBundledKanbanOSBuiltinProviderConfig(
  options: MaterializeBundledKanbanOSBuiltinProviderConfigOptions,
): Promise<string> {
  return materializeKanbanOSBuiltinProviderConfig(options);
}
