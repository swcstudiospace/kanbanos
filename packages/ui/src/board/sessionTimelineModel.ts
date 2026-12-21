import type { KanbanOSPersistedMessage } from "@kanbanos/shared";

/** 展开任务窗口内单个会话的时间线条目（由持久化消息派生，不调用模型）。 */
export interface SessionTimelineEntry {
  readonly id: string;
  readonly role: "user" | "assistant";
  /** 展示用截断文本（原始内容不回写任何状态）。 */
  readonly text: string;
  readonly at: number;
  readonly toolCount: number;
  readonly interrupted: boolean;
}

const TIMELINE_TEXT_LIMIT = 240;

/**
 * 从持久化消息派生时间线：保留时间序，只取最近 limit 条有内容的条目
 * （纯附件/空文本轮次若无工具调用则跳过，避免时间线被占位条目淹没）。
 */
export function deriveSessionTimeline(
  messages: readonly KanbanOSPersistedMessage[],
  limit = 50,
): readonly SessionTimelineEntry[] {
  const entries: SessionTimelineEntry[] = [];
  const seenIds = new Set<string>();
  messages.forEach((message, index) => {
    if (!Number.isFinite(message.timestamp)) return;
    const text = message.content.trim();
    const toolCount = message.tools?.length ?? 0;
    if (text === "" && toolCount === 0) return;
    const baseId = message.id ?? `${message.role}-${message.timestamp}-${index}`;
    const id = seenIds.has(baseId) ? `${baseId}#${index}` : baseId;
    seenIds.add(id);
    const codePoints = Array.from(text);
    entries.push({
      id,
      role: message.role,
      text:
        codePoints.length > TIMELINE_TEXT_LIMIT
          ? `${codePoints.slice(0, TIMELINE_TEXT_LIMIT).join("")}…`
          : text,
      at: message.timestamp,
      toolCount,
      interrupted: message.interrupted === true,
    });
  });
  entries.sort((a, b) => a.at - b.at);
  return entries.slice(-limit);
}
