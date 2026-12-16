import type { KanbanOSSessionFile, KanbanOSTaskMeta } from "@kanbanos/shared";
import {
  kanbanosSessionFileSchema,
  kanbanosTaskMetaSchema,
  kanbanosTaskModeSchema,
} from "@kanbanos/shared";

export type LegacyTaskSessionFile = Omit<KanbanOSSessionFile, "meta"> & {
  meta: Omit<KanbanOSTaskMeta, "mode"> & { mode?: KanbanOSTaskMeta["mode"] };
};

const legacyTaskSessionFileSchema = kanbanosSessionFileSchema.extend({
  // Claude 原生迁移会按清洗路径删除 meta.mode。
  // legacy snapshot 读取/写入仍要校验其它必需字段，但不能再强制把被过滤字段补回文件。
  meta: kanbanosTaskMetaSchema.extend({
    mode: kanbanosTaskModeSchema.optional(),
  }),
});

export function parseLegacyTaskSessionFile(input: unknown): LegacyTaskSessionFile {
  return legacyTaskSessionFileSchema.parse(input);
}

export function safeParseLegacyTaskSessionFile(input: unknown) {
  return legacyTaskSessionFileSchema.safeParse(input);
}
