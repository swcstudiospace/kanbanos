import { describe, expect, it } from "vitest";
import {
  buildTaskIssueTree,
  findNotionStateProperty,
  pickNotionStateName,
  planNotionColumnMove,
  flattenLinearIssueNodes,
  flattenNotionChildPages,
  groupTaskIssuesByState,
  LINEAR_COLUMN_STATE,
  mapNotionPage,
  pickLinearStateId,
  planLinearColumnMove,
  normalizeLinearColumnStateOverrides,
  normalizeLinkedIssues,
  parseLinkedIssueInput,
  type TaskIssue,
} from "../src/board/taskIssueLinks.js";
import { kanbanosTaskMetaSchema } from "../src/validation.js";

describe("parseLinkedIssueInput", () => {
  it("accepts a Linear identifier or issue URL and normalizes the identifier", () => {
    expect(parseLinkedIssueInput("linear", "spe-52307")).toEqual({
      source: "linear",
      id: "SPE-52307",
      identifier: "SPE-52307",
    });
    expect(
      parseLinkedIssueInput("linear", "https://linear.app/acme/issue/SPE-52307/fix-the-gate?x=1"),
    ).toEqual({
      source: "linear",
      id: "SPE-52307",
      identifier: "SPE-52307",
      url: "https://linear.app/acme/issue/SPE-52307/fix-the-gate",
    });
  });

  it("rejects non-Linear URLs and malformed identifiers", () => {
    expect(parseLinkedIssueInput("linear", "https://example.com/acme/issue/SPE-1")).toBeNull();
    expect(parseLinkedIssueInput("linear", "SPE")).toBeNull();
    expect(parseLinkedIssueInput("linear", "  ")).toBeNull();
  });

  it("accepts a Notion page URL, 32-hex id or UUID and returns a dashed lowercase id", () => {
    const dashed = "12345678-1234-1234-1234-1234567890ab";
    expect(
      parseLinkedIssueInput(
        "notion",
        "https://www.notion.so/acme/Page-Title-123456781234123412341234567890ab",
      ),
    ).toEqual({
      source: "notion",
      id: dashed,
      url: "https://www.notion.so/acme/Page-Title-123456781234123412341234567890ab",
    });
    expect(parseLinkedIssueInput("notion", "123456781234123412341234567890AB")).toEqual({
      source: "notion",
      id: dashed,
    });
    expect(parseLinkedIssueInput("notion", dashed.toUpperCase())).toEqual({
      source: "notion",
      id: dashed,
    });
  });

  it("links the peeked page, not the database, for Notion side-peek URLs", () => {
    const view = `https://www.notion.so/acme/${"a".repeat(32)}?v=${"b".repeat(32)}`;
    expect(
      parseLinkedIssueInput("notion", `${view}&p=123456781234123412341234567890ab&pm=s`),
    ).toEqual({
      source: "notion",
      id: "12345678-1234-1234-1234-1234567890ab",
      url: "https://www.notion.so/123456781234123412341234567890ab",
    });
    expect(parseLinkedIssueInput("notion", view)).toBeNull();
  });

  it("rejects a non-Notion URL", () => {
    expect(
      parseLinkedIssueInput("notion", "https://example.com/123456781234123412341234567890ab"),
    ).toBeNull();
  });
});

describe("normalizeLinkedIssues", () => {
  it("dedupes on source+id keeping first order", () => {
    expect(
      normalizeLinkedIssues([
        { source: "linear", id: "SPE-1", identifier: "SPE-1" },
        { source: "notion", id: "a" },
        { source: "linear", id: "SPE-1", identifier: "SPE-1" },
      ]),
    ).toEqual([
      { source: "linear", id: "SPE-1", identifier: "SPE-1" },
      { source: "notion", id: "a" },
    ]);
  });
});

describe("kanbanosTaskMetaSchema linkedIssues", () => {
  const base = {
    taskId: "t1",
    traceId: "kanbanos-t1",
    title: "t",
    workspacePath: "/repo",
    createdAt: 1,
    updatedAt: 2,
    mode: "default",
  };

  it("keeps linkedIssues round-trip and rejects unknown sources", () => {
    const parsed = kanbanosTaskMetaSchema.parse({
      ...base,
      linkedIssues: [{ source: "linear", id: "SPE-1", identifier: "SPE-1" }],
    });
    expect(parsed.linkedIssues).toEqual([{ source: "linear", id: "SPE-1", identifier: "SPE-1" }]);
    expect(
      kanbanosTaskMetaSchema.safeParse({ ...base, linkedIssues: [{ source: "jira", id: "X-1" }] })
        .success,
    ).toBe(false);
  });
});

describe("buildTaskIssueTree", () => {
  const issue = (id: string, parentId?: string): TaskIssue => ({
    id,
    identifier: id.toUpperCase(),
    title: id,
    state: "Todo",
    ...(parentId ? { parentId } : {}),
  });

  it("nests children under their parent and keeps orphans as roots", () => {
    const tree = buildTaskIssueTree([
      issue("a"),
      issue("b", "a"),
      issue("c", "b"),
      issue("d"),
      issue("e", "missing"),
    ]);
    expect(
      tree.map((node) => [node.issue.id, node.children.map((child) => child.issue.id)]),
    ).toEqual([
      ["a", ["b"]],
      ["d", []],
      ["e", []],
    ]);
    expect(tree[0]?.children[0]?.children[0]?.issue.id).toBe("c");
  });

  it("shows every issue in a parent cycle and avoids recursion", () => {
    const tree = buildTaskIssueTree([issue("x", "y"), issue("y", "x"), issue("z", "z")]);
    // 纯环没有根：x 被提升为根，y 挂在 x 下，z 的父是自己所以是根（全部显示，且不递归）。
    expect(tree.map((node) => node.issue.id).sort()).toEqual(["x", "z"]);
    expect(tree.find((node) => node.issue.id === "x")?.children[0]?.issue.id).toBe("y");
  });
});

describe("flattenLinearIssueNodes", () => {
  it("flattens an issue with two levels of sub-issues and sets parentId", () => {
    const data = {
      data: {
        issue: {
          id: "root",
          identifier: "SPE-1",
          title: "Root",
          url: "https://linear.app/acme/issue/SPE-1",
          state: { name: "In Progress" },
          children: {
            nodes: [
              {
                id: "child",
                identifier: "SPE-2",
                title: "Child",
                url: "https://linear.app/acme/issue/SPE-2",
                state: { name: "Todo" },
                children: {
                  nodes: [
                    {
                      id: "grand",
                      identifier: "SPE-3",
                      title: "Grand",
                      url: null,
                      state: { name: "Done" },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    expect(flattenLinearIssueNodes(data)).toEqual([
      {
        id: "root",
        identifier: "SPE-1",
        title: "Root",
        url: "https://linear.app/acme/issue/SPE-1",
        state: "In Progress",
      },
      {
        id: "child",
        identifier: "SPE-2",
        title: "Child",
        url: "https://linear.app/acme/issue/SPE-2",
        state: "Todo",
        parentId: "root",
      },
      { id: "grand", identifier: "SPE-3", title: "Grand", state: "Done", parentId: "child" },
    ]);
  });

  it("returns an empty list for errors or unexpected payloads", () => {
    expect(flattenLinearIssueNodes({ data: { issue: null } })).toEqual([]);
    expect(flattenLinearIssueNodes({ errors: [{ message: "nope" }] })).toEqual([]);
    expect(flattenLinearIssueNodes(null)).toEqual([]);
  });
});

describe("mapNotionPage / flattenNotionChildPages", () => {
  it("maps title from the title property, state from Status and keeps the page url", () => {
    const page = mapNotionPage({
      id: "12345678-1234-1234-1234-1234567890ab",
      url: "https://www.notion.so/acme/Page-123456781234123412341234567890ab",
      properties: {
        Name: { type: "title", title: [{ plain_text: "Control " }, { plain_text: "Centre" }] },
        Status: { type: "status", status: { name: "In progress" } },
      },
    });
    expect(page).toEqual({
      id: "12345678-1234-1234-1234-1234567890ab",
      identifier: "12345678-1234-1234-1234-1234567890ab",
      title: "Control Centre",
      state: "In progress",
      url: "https://www.notion.so/acme/Page-123456781234123412341234567890ab",
    });
  });

  it("returns null for unexpected payloads and maps only child_page blocks as sub-issues", () => {
    expect(mapNotionPage({ id: "" })).toBeNull();
    expect(mapNotionPage(null)).toBeNull();
    expect(
      flattenNotionChildPages(
        {
          results: [
            { id: "p1", type: "child_page", child_page: { title: "Sub 1" } },
            { id: "b1", type: "paragraph", paragraph: {} },
            { id: "p2", type: "child_page", child_page: {} },
          ],
        },
        "root",
      ),
    ).toEqual([
      { id: "p1", identifier: "p1", title: "Sub 1", state: "", parentId: "root" },
      { id: "p2", identifier: "p2", title: "", state: "", parentId: "root" },
    ]);
    expect(flattenNotionChildPages({}, "root")).toEqual([]);
  });
});

describe("planLinearColumnMove / pickLinearStateId / groupTaskIssuesByState", () => {
  const linear = { source: "linear" as const, id: "SPE-1", identifier: "SPE-1" };

  it("maps each column to its Linear state and rejects unclassified or unlinked moves", () => {
    expect(LINEAR_COLUMN_STATE).toEqual({
      failed: "Canceled",
      blocked: "Blocked",
      running: "In Progress",
      done: "Done",
      backlog: "Backlog",
    });
    expect(planLinearColumnMove("done", [linear])).toEqual({
      ok: true,
      issueRefs: ["SPE-1"],
      targetState: "Done",
    });
    expect(planLinearColumnMove("unclassified", [linear])).toEqual({
      ok: false,
      reason: "column-not-mappable",
    });
    expect(planLinearColumnMove("done", [{ source: "notion", id: "p1" }])).toEqual({
      ok: false,
      reason: "no-linear-link",
    });
    expect(planLinearColumnMove("done")).toEqual({ ok: false, reason: "no-linear-link" });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Shipped" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({
      ok: true,
      targetState: "Shipped",
    });
    // F-23: overrides are opt-in at this layer — without the explicit flag they
    // are ignored entirely (no override target, no conflict from them).
    expect(planLinearColumnMove("done", [linear], { done: "Shipped" })).toMatchObject({
      ok: true,
      targetState: "Done",
    });
    expect(planLinearColumnMove("done", [linear], { done: "Canceled" })).toMatchObject({
      ok: true,
      targetState: "Done",
    });
    expect(planLinearColumnMove("done", [linear], { done: "  " })).toMatchObject({
      ok: true,
      targetState: "Done",
    });
    // 覆盖写成另一列的默认状态名（污染示例 done→Canceled）拒绝移动，不静默回退错移。
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    expect(
      planLinearColumnMove(
        "running",
        [linear],
        { running: "Done" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    // 反向同样冲突：另一列的覆盖等于目标列默认名时，向目标列移动也拒绝（F-2）。
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { running: "Done" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { running: "done" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    expect(
      planLinearColumnMove(
        "failed",
        [linear],
        { done: "Canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    // 本列自己的默认名（无标志时走默认）与非默认自定义名（需 opt-in）仍可用。
    // "Canceled" 是 failed 的默认名，必须用真正非默认的 "Closed" + opt-in
    // 标志才能证明 failed 列的 override 处理（F-24）。
    expect(planLinearColumnMove("failed", [linear], { failed: "Canceled" })).toMatchObject({
      ok: true,
      targetState: "Canceled",
    });
    expect(
      planLinearColumnMove(
        "failed",
        [linear],
        { failed: "Closed" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({
      ok: true,
      targetState: "Closed",
    });
    expect(planLinearColumnMove("failed", [linear], { failed: "Closed" })).toMatchObject({
      ok: true,
      targetState: "Canceled",
    });
    // 两列撞上同一自定义名（大小写不敏感）时拒绝移动（F-4），不静默回退；
    // 目标列的单列自定义名不受影响。
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Shipped", running: "Shipping" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Shipped" });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Shipped", running: "Shipped" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove(
        "running",
        [linear],
        { done: "shipped", running: "SHIPPED" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    // ASCII I/i 大小写：canonical toLowerCase 下与 running 默认名冲突（tr-TR toLocaleLowerCase 会漏判，F-3）。
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "in progress" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    // 覆盖命名另一列默认名、或两列同名自定义名，向目标列移动同样拒绝（F-1）。
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Backlog" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Todo", backlog: "Todo" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({
      ok: false,
      reason: "state-conflict",
    });
    // F-8: a column remapped away frees its default name: {failed:'Closed',
    // done:'Canceled'} has distinct effective names, so moving to done (or
    // failed) is allowed instead of a false state-conflict.
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { failed: "Closed", done: "Canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({
      ok: true,
      targetState: "Canceled",
    });
    expect(
      planLinearColumnMove(
        "failed",
        [linear],
        { failed: "Closed", done: "Canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({
      ok: true,
      targetState: "Closed",
    });
    // A dropped case/NFC-variant raw value still resolves to its own column
    // default (failed → "Canceled"), so it occupies that name: done→"Canceled"
    // conflicts instead of two columns resolving to the same Linear state.
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { failed: "canceled", done: "Canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    // Same when the variant-bearing column is the one effectively at its
    // default and the target names that default via its own case variant.
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { failed: "CANCELED", done: "canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    // F-24: a conflict between two non-target columns does not block an
    // unrelated move; only conflicts involving the target column do.
    expect(
      planLinearColumnMove(
        "backlog",
        [linear],
        { done: "Shipped", running: "SHIPPED" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Backlog" });
    expect(
      planLinearColumnMove(
        "backlog",
        [linear],
        { running: "Done" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({
      ok: true,
      targetState: "Backlog",
    });
    expect(
      planLinearColumnMove(
        "backlog",
        [linear],
        { done: "Backlog" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    // F-24: invalid override on a non-target column does not block an unrelated move...
    expect(
      planLinearColumnMove(
        "backlog",
        [linear],
        { running: "x".repeat(101) },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Backlog" });
    // ...but an invalid override on the target column still fails closed.
    expect(
      planLinearColumnMove(
        "running",
        [linear],
        { running: "x".repeat(101) },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    // Raw cross-column check: a non-string/blank other-column raw value
    // normalizes away to that column's default, so it blocks only a target
    // naming that default; a non-string TARGET raw fails closed, while a
    // blank target raw is a clear and falls through to the column default.
    expect(
      planLinearColumnMove("done", [linear], { done: "Canceled", failed: 42 } as never, {
        allowColumnStateOverrides: true,
      }),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove("done", [linear], { done: "Shipped", failed: 42 } as never, {
        allowColumnStateOverrides: true,
      }),
    ).toMatchObject({ ok: true, targetState: "Shipped" });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Canceled", failed: " " },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Shipped", failed: " " },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Shipped" });
    // F-1: an invalid string other-column override drops to its default,
    // so it blocks only a target naming that default; its raw intended
    // name ALSO fails closed when it canonicalizes to the target key
    // (control-char whitespace collapses in the canonical key), whether
    // the target names it via its override or its column default. An
    // invalid other whose default and raw intent both miss the target
    // still does not block the move.
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Canceled", failed: "x".repeat(101) },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Shipped", failed: "x".repeat(101) },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Shipped" });
    // F-7: invalid other raw drops to its default and never executes, so
    // its canonical intent matching the target no longer blocks.
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "Resolved", failed: "In\u0009Progress" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "Resolved" });
    expect(
      planLinearColumnMove(
        "running",
        [linear],
        { failed: "In\u0009Progress" },
        { allowColumnStateOverrides: true },
      ),
    ).toMatchObject({ ok: true, targetState: "In Progress" });
    // F-1: control-whitespace-only target override fails closed (not a clear).
    expect(
      planLinearColumnMove("done", [linear], { done: "\t" }, { allowColumnStateOverrides: true }),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove("done", [linear], { done: 42 } as never, {
        allowColumnStateOverrides: true,
      }),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove("done", [linear], { done: "  " }, { allowColumnStateOverrides: true }),
    ).toMatchObject({ ok: true, targetState: "Done" });
    // F-5: case-variant target raw naming another column's default still
    // conflicts via the raw check; a blank target falls back to its default
    // and conflicts via the effective check when another column owns it.
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: "canceled" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    expect(
      planLinearColumnMove(
        "done",
        [linear],
        { done: " ", failed: "Done" },
        { allowColumnStateOverrides: true },
      ),
    ).toEqual({ ok: false, reason: "state-conflict" });
    // 本列默认名的大小写变体等同于未覆盖，走本列默认（F-5）。
    expect(planLinearColumnMove("done", [linear], { done: "DONE" })).toMatchObject({
      ok: true,
      targetState: "Done",
    });
  });

  it("normalizeLinearColumnStateOverrides keeps only movable columns with trimmed non-empty names", () => {
    expect(
      normalizeLinearColumnStateOverrides({
        done: "  Shipped  ",
        running: "In Progress",
        backlog: "",
        failed: 42,
        unclassified: "Anywhere",
        bogus: "Nope",
      }),
    ).toEqual({ done: "Shipped" });
    // 本列默认名的大小写变体视同未覆盖，不落冗余覆盖（F-5）；真正的自定义名保留原样。
    expect(normalizeLinearColumnStateOverrides({ done: "done" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ done: "DONE" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ running: "in progress" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ failed: "canceled" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ done: "Shipped" })).toEqual({
      done: "Shipped",
    });
    expect(normalizeLinearColumnStateOverrides(null)).toEqual({});
    expect(normalizeLinearColumnStateOverrides("x")).toEqual({});
    // F-14: control characters (incl. embedded newline/tab/DEL) and
    // implausibly long names are rejected, normal names kept.
    expect(normalizeLinearColumnStateOverrides({ done: "Ship\nped" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ done: "Ship\tped" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ done: "Ship\u007Fped" })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ done: "x".repeat(101) })).toEqual({});
    expect(normalizeLinearColumnStateOverrides({ done: "x".repeat(100) })).toEqual({
      done: "x".repeat(100),
    });
  });

  it("picks the workflow state id case-insensitively and returns null when absent", () => {
    const states = [
      { id: "s1", name: "Todo" },
      { id: "s2", name: " in progress " },
    ];
    expect(pickLinearStateId(states, "In Progress")).toBe("s2");
    // Locale-independent: ASCII "in progress" matches regardless of runtime
    // locale (tr-TR toLocaleLowerCase would produce "ın progress").
    expect(pickLinearStateId([{ id: "s2", name: "In Progress" }], "in progress")).toBe("s2");
    expect(pickLinearStateId(states, "Done")).toBeNull();
    // F-5: NBSP/Unicode-space runs canonicalize like ASCII runs (same key
    // as conflict detection), so they match a real "In Progress" state.
    expect(pickLinearStateId([{ id: "s2", name: "In Progress" }], "In\u00A0Progress")).toBe("s2");
    expect(pickLinearStateId([{ id: "s2", name: "In\u00A0Progress" }], "In Progress")).toBe("s2");
    // F-6: exact whitespace wins over an earlier canonical-only match.
    const variants = [
      { id: "nbsp", name: "In\u00A0Progress" },
      { id: "space", name: "In Progress" },
    ];
    expect(pickLinearStateId(variants, "In Progress")).toBe("space");
    expect(pickLinearStateId(variants, "In\u00A0Progress")).toBe("nbsp");
  });

  it("groups issues by state keeping first-seen order", () => {
    const issue = (id: string, state: string) => ({ id, identifier: id, title: id, state });
    expect(
      groupTaskIssuesByState([
        issue("a", "Done"),
        issue("b", "Todo"),
        issue("c", "Done"),
        issue("d", ""),
      ]),
    ).toEqual([
      { state: "Done", issues: [issue("a", "Done"), issue("c", "Done")] },
      { state: "Todo", issues: [issue("b", "Todo")] },
      { state: "", issues: [issue("d", "")] },
    ]);
  });
});

describe("Notion column move planning", () => {
  it("accepts app.notion.com page links", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(parseLinkedIssueInput("notion", `https://app.notion.com/p/Title-${id}`)).toMatchObject({
      source: "notion",
      id: "01234567-89ab-cdef-0123-456789abcdef",
    });
  });

  const notion = { source: "notion" as const, id: "p1" };
  const linear = { source: "linear" as const, id: "SPE-1" };

  it("targets only Notion links and rejects unlinked or unclassified moves", () => {
    expect(planNotionColumnMove("done", [linear, notion])).toEqual({
      ok: true,
      pageIds: ["p1"],
      targetStates: ["Done"],
    });
    expect(planNotionColumnMove("done", [linear])).toEqual({
      ok: false,
      reason: "no-notion-link",
    });
    expect(planNotionColumnMove("unclassified", [notion])).toEqual({
      ok: false,
      reason: "column-not-mappable",
    });
  });

  it("finds a writable Status/State property and only picks existing options", () => {
    const page = {
      parent: { database_id: "db1" },
      properties: { State: { type: "select", select: null } },
    };
    const property = findNotionStateProperty(page)!;
    expect(property).toEqual({ key: "State", type: "select", databaseId: "db1" });
    expect(
      findNotionStateProperty({ ...page, properties: { Name: { type: "title" } } }),
    ).toBeNull();
    const database = { properties: { State: { select: { options: [{ name: "Not started" }] } } } };
    expect(pickNotionStateName(database, property, ["Backlog", "Not started"])).toBe("Not started");
    expect(pickNotionStateName(database, property, ["Done"])).toBeNull();
  });
});
