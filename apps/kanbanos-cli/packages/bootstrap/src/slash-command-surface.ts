import { BUILTIN_KANBANOS_SLASH_COMMAND_HELP_ENTRIES } from "@kanbanos/shared";

/**
 * App `/` 面板与加号菜单按本顺序展示（UI 不维护排序白名单）。`workflow` 紧随 `goal`：两者都是
 * 「开启一段工作」的入口（docs/ui/chat-composer-action-menu.md「工作流入口」）；它受灰度门约束，
 * 由 kanbanos-protocol/slash-commands.ts 在装配时剔除。
 */
export const APP_PROTOCOL_VISIBLE_BUILTIN_SLASH_COMMAND_NAMES = [
  "goal",
  "workflow",
  "compact",
  "init",
] as const;

// Plan 由 Composer 本地操作提供，保留名称以防自定义命令接管该入口。
const EXTRA_RESERVED_SLASH_COMMAND_NAMES = ["compress", "plan"] as const;

/** 全部内置/保留名（帮助条目名 + 别名 + 额外保留名）：aggregate() 的 builtinNames 应传这一份，而非仅面板可见子集。 */
export const RESERVED_KANBANOS_SLASH_COMMAND_NAMES: ReadonlySet<string> = new Set(
  BUILTIN_KANBANOS_SLASH_COMMAND_HELP_ENTRIES.flatMap((entry) => [
    entry.name,
    ...(entry.aliases ?? []),
  ]).concat([...EXTRA_RESERVED_SLASH_COMMAND_NAMES]),
);

export function normalizeKanbanOSSlashCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

export function isReservedKanbanOSSlashCommandName(name: string): boolean {
  return RESERVED_KANBANOS_SLASH_COMMAND_NAMES.has(normalizeKanbanOSSlashCommandName(name));
}
