// Notion 写回，以及把任务上 Linear 与 Notion 两类关联一起移动的入口。
// 根因：列移动原先只走 Linear，只关联 Notion 页面的任务移动被当作「没有关联」拒绝。
import {
  findNotionStateProperty,
  pickNotionStateName,
  planNotionColumnMove,
  type BoardColumnId,
  type KanbanOSTaskLinkedIssue,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";
import { moveLinkedLinearIssues, type LinearMoveResult } from "./linearIssueMove.js";
import { NOTION_API_URL, NOTION_API_VERSION } from "./notionIssueSource.js";
import { TrackerNotConfiguredError, type TrackerKind } from "./trackers.js";
import { logger } from "../logger.js";

type NotionRejection = {
  readonly status: "illegal";
  readonly reason: "column-not-mappable" | "no-status-property" | "notion-state-not-available";
};

export type TaskIssueMoveResult = LinearMoveResult | NotionRejection;

interface NotionWrite {
  readonly pageId: string;
  readonly body: string;
}

interface NotionDeps {
  readonly column: BoardColumnId;
  readonly linkedIssues: readonly KanbanOSTaskLinkedIssue[];
  readonly getToken: () => Promise<string | null>;
  readonly fetchImpl: typeof fetch;
}

/** 只读阶段：读每个页面和它的数据库 schema，全部可写才返回写入列表。token 只进请求头。 */
async function prepareNotionMove({
  column,
  linkedIssues,
  getToken,
  fetchImpl,
}: NotionDeps): Promise<
  | { readonly ok: true; readonly headers: Record<string, string>; readonly writes: NotionWrite[] }
  | { readonly ok: false; readonly rejection: NotionRejection }
> {
  const reject = (reason: NotionRejection["reason"]) =>
    ({ ok: false, rejection: { status: "illegal", reason } }) as const;
  const plan = planNotionColumnMove(column, linkedIssues);
  // 调用方只在有 Notion 关联时进来，这里的拒绝只剩列不可映射。
  if (!plan.ok) return reject("column-not-mappable");
  const token = (await getToken())?.trim();
  if (!token) throw new TrackerNotConfiguredError("notion");
  const headers = {
    Authorization: `Bearer ${token}`,
    "Notion-Version": NOTION_API_VERSION,
    "Content-Type": "application/json",
  };
  const read = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(`${NOTION_API_URL}/${path}`, { headers });
    if (!response.ok) throw new Error(`Notion request failed with status ${response.status}`);
    return response.json();
  };
  const writes: NotionWrite[] = [];
  for (const pageId of plan.pageIds) {
    const property = findNotionStateProperty(await read(`pages/${encodeURIComponent(pageId)}`));
    if (!property) return reject("no-status-property");
    const database = await read(`databases/${encodeURIComponent(property.databaseId)}`);
    const name = pickNotionStateName(database, property, plan.targetStates);
    if (name === null) return reject("notion-state-not-available");
    writes.push({
      pageId,
      body: JSON.stringify({ properties: { [property.key]: { [property.type]: { name } } } }),
    });
  }
  return { ok: true, headers, writes };
}

/**
 * 移动任务上全部关联 Issue。两类关联都校验通过之后才开始写（先 Linear 后 Notion），
 * 任一方非法则零写入；写到一半失败或被取消报 partial。
 */
export async function moveLinkedTaskIssues(params: {
  readonly column: BoardColumnId;
  readonly linkedIssues?: readonly KanbanOSTaskLinkedIssue[];
  readonly columnStateOverrides?: LinearColumnStateOverrides;
  readonly allowColumnStateOverrides?: boolean;
  readonly isCancelled?: () => boolean;
  readonly getToken: (tracker: TrackerKind) => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
}): Promise<TaskIssueMoveResult> {
  const linkedIssues = params.linkedIssues ?? [];
  const hasNotion = linkedIssues.some((issue) => issue.source === "notion");
  const hasLinear = linkedIssues.some((issue) => issue.source === "linear");
  const linearParams = { ...params, getToken: () => params.getToken("linear") };
  if (!hasNotion) return moveLinkedLinearIssues(linearParams);

  const fetchImpl = params.fetchImpl ?? fetch;
  const prepare = () =>
    prepareNotionMove({
      column: params.column,
      linkedIssues,
      getToken: () => params.getToken("notion"),
      fetchImpl,
    });
  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
  if (hasLinear) {
    const linear = await moveLinkedLinearIssues<NotionRejection>({
      ...linearParams,
      beforeWrite: async () => {
        prepared = await prepare();
        return prepared.ok ? null : prepared.rejection;
      },
    });
    if (linear.status !== "moved") return linear;
  } else {
    if (params.isCancelled?.()) return { status: "cancelled" };
    prepared = await prepare();
  }
  if (!prepared?.ok) return prepared?.rejection ?? { status: "cancelled" };

  let written = 0;
  // Linear 已落盘后的任何中断都必须报 partial，让看板刷新而不是停在旧状态。
  const landed = () => hasLinear || written > 0;
  for (const write of prepared.writes) {
    if (params.isCancelled?.()) return { status: landed() ? "partial" : "cancelled" };
    try {
      const response = await fetchImpl(
        `${NOTION_API_URL}/pages/${encodeURIComponent(write.pageId)}`,
        {
          method: "PATCH",
          headers: prepared.headers,
          body: write.body,
        },
      );
      if (!response.ok) throw new Error(`Notion request failed with status ${response.status}`);
    } catch (error) {
      if (!landed()) throw error;
      logger.warn("[board] 关联 Issue 只移动了一部分", { error: String(error) });
      return { status: "partial" };
    }
    written += 1;
  }
  return { status: "moved" };
}

export interface IssueMoveFeedback {
  readonly ok: boolean;
  readonly messageId: string;
  /** F-23: intentionally cancelled (zero writes) — must not surface as failure. */
  readonly cancelled?: boolean;
  /** F-30: some writes landed before cancellation — refresh + surface partial. */
  readonly partial?: boolean;
}

export async function attemptTaskIssueMove(params: {
  readonly task: { readonly linkedIssues?: readonly KanbanOSTaskLinkedIssue[] };
  readonly column: BoardColumnId;
  readonly columnStateOverrides?: LinearColumnStateOverrides;
  readonly allowColumnStateOverrides?: boolean;
  readonly isCancelled?: () => boolean;
  readonly getToken: (tracker: TrackerKind) => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
}): Promise<IssueMoveFeedback> {
  try {
    const { task, ...rest } = params;
    const result = await moveLinkedTaskIssues({ ...rest, linkedIssues: task.linkedIssues });
    if (result.status === "cancelled")
      return { ok: false, cancelled: true, messageId: "board.move.cancelled" };
    if (result.status === "partial")
      return { ok: false, partial: true, messageId: "board.move.partial" };
    return result.status === "moved"
      ? { ok: true, messageId: "board.move.moved" }
      : { ok: false, messageId: `board.move.illegal.${result.reason}` };
  } catch (error) {
    // F-3: a fetch rejecting after cancellation became true is an intentional
    // cancel (scope switch / external change), not a failure.
    if (params.isCancelled?.())
      return { ok: false, cancelled: true, messageId: "board.move.cancelled" };
    logger.warn("[board] 移动关联 Issue 失败", { error: String(error) });
    if (!(error instanceof Error) || error.name !== "TrackerNotConfiguredError")
      return { ok: false, messageId: "board.move.failed" };
    return {
      ok: false,
      messageId:
        (error as TrackerNotConfiguredError).tracker === "notion"
          ? "board.move.notConfigured.notion"
          : "board.move.notConfigured",
    };
  }
}
