import { z } from "zod";

/**
 * KanbanOS agent 提供方的单一真源。
 *
 * 类型 KanbanOSProvider、运行时 schema kanbanosProviderSchema 都从这里派生,
 * 避免各处内联 z.enum([...]) 副本随新增/删除 provider 漂移。
 * 本模块只依赖 zod(叶子),可被 validation / kanbanos-protocol 等无环引用。
 */
export const KANBANOS_PROVIDERS = ["glm"] as const;

export const kanbanosProviderSchema = z.enum(KANBANOS_PROVIDERS);

export type KanbanOSProvider = (typeof KANBANOS_PROVIDERS)[number];
