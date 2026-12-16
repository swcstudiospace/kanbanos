export const KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV = "KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE";
export const KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE_ENV =
  "KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE";
export const KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV = "KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE";
export const PERSONAL_PROVIDER_CONFIG_FILE_NAME = "provider_config.json";

export interface NodeProviderRuntimePaths {
  readonly kanbanosBuiltinFilePath: string;
  readonly personalFilePath: string;
}

export function createNodeProviderRuntimePathEnv(
  paths: NodeProviderRuntimePaths,
): Record<string, string> {
  return {
    [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: paths.kanbanosBuiltinFilePath,
    [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: paths.personalFilePath,
  };
}

export function resolveNodeProviderRuntimePaths(
  env: Readonly<Record<string, string | undefined>>,
): NodeProviderRuntimePaths | null {
  const kanbanosBuiltinFilePath = env[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  const personalFilePath = env[KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]?.trim();
  if (!kanbanosBuiltinFilePath && !personalFilePath) return null;
  if (!kanbanosBuiltinFilePath || !personalFilePath) {
    throw new Error("KanbanOS Built-in 与 Personal Provider Config 路径必须同时提供");
  }
  return Object.freeze({ kanbanosBuiltinFilePath, personalFilePath });
}
