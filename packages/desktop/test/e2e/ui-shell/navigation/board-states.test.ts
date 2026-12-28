import { execFileSync } from "node:child_process";
import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { DEFAULT_WORKSPACE, clearAppData, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const LARGE_COUNT = 300;
const HOUR_MS = 60 * 60 * 1000;

type BoardStoreWindow = Window & {
  __kanbanosSessionStoreE2E?: {
    getState(): {
      upsertOptimisticTaskListItem(workspacePath: string, task: unknown): void;
      removeOptimisticTaskListItem(workspacePath: string, taskId: string): void;
    };
  };
};

// specs/agentic-kanban-board.md「States / Acceptance」。卡片事实经 E2E store bridge 注入到任务树的
// 乐观层：blocked/stale 需要可控的相位与时间，真实会话做不到确定性。
describe("看板状态", () => {
  let injected: string[] = [];

  before(async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await pinE2ELocale("en-US");
    await openBoard();
  });

  afterEach(async () => {
    await browser.keys("Escape");
    await browser.execute(
      (workspacePath, taskIds) => {
        const store = (window as BoardStoreWindow).__kanbanosSessionStoreE2E;
        for (const taskId of taskIds) {
          store?.getState().removeOptimisticTaskListItem(workspacePath, taskId);
        }
      },
      DEFAULT_WORKSPACE,
      injected,
    );
    injected = [];
  });

  after(async () => {
    await clearAppData();
  });

  async function inject(tasks: KanbanOSTaskMeta[]) {
    injected = tasks.map((task) => task.taskId);
    await browser.execute(
      (workspacePath, items) => {
        const store = (window as BoardStoreWindow).__kanbanosSessionStoreE2E;
        if (!store) throw new Error("缺少 E2E session store");
        for (const item of items) {
          store.getState().upsertOptimisticTaskListItem(workspacePath, item);
        }
      },
      DEFAULT_WORKSPACE,
      tasks,
    );
  }

  it("BOARD01：没有任务时显示空看板", async () => {
    await $('[data-testid="board-empty"]').waitForDisplayed({ timeout: 30_000 });
    await expect($('[data-testid="board-main-view"]')).not.toBeExisting();
  });

  it("BOARD02：大看板保留全部卡片，末尾卡片可打开", async function () {
    this.timeout(120_000);
    const now = Date.now();
    await inject(
      Array.from({ length: LARGE_COUNT }, (_, index) =>
        task(`board-large-${index}`, { status: "completed", updatedAt: now - index * 1000 }),
      ),
    );
    await browser.waitUntil(
      async () =>
        (await $$('[data-testid="board-column-done"] [data-testid="board-card"]').length) ===
        LARGE_COUNT,
      { timeout: 60_000, timeoutMsg: `Done 列没有渲染 ${LARGE_COUNT} 张卡片` },
    );
    const last = (await $$('[data-testid="board-column-done"] [data-testid="board-card"]'))[
      LARGE_COUNT - 1
    ]!;
    await last.scrollIntoView({ block: "center" });
    await last.click();
    await $('[data-testid="board-task-window"]').waitForDisplayed();
    expect(await $('[data-testid="board-task-window"]').getText()).toContain(
      `board-large-${LARGE_COUNT - 1}`,
    );
  });

  it("BOARD03：长时间无活动的进行中任务标记 stale 且不换列", async () => {
    await inject([
      task("board-stale", { status: "running", updatedAt: Date.now() - HOUR_MS }),
      task("board-fresh", { status: "running", updatedAt: Date.now() }),
    ]);
    const stale = card("running", "board-stale");
    await stale.waitForDisplayed();
    expect(await stale.getText()).toContain("No recent activity");
    expect(await card("running", "board-fresh").getText()).not.toContain("No recent activity");
  });

  it("BOARD04：有待处理交互的任务进入 Blocked 列", async () => {
    await inject([
      task("board-blocked", {
        status: "running",
        pendingInteraction: {
          interactionId: "e2e-permission",
          kind: "permission",
          toolName: "Bash",
        },
      }),
    ]);
    const blocked = card("blocked", "board-blocked");
    await blocked.waitForDisplayed();
    expect(await blocked.getText()).toContain("Waiting for permission");
    await expect(card("running", "board-blocked")).not.toBeExisting();
  });

  it("BOARD05：没有任何 Issue 来源数据的任务如实显示空状态", async () => {
    await inject([task("board-unlinked", { status: "completed" })]);
    await card("done", "board-unlinked").click();
    const issues = $('[data-testid="board-task-issues"]');
    await issues.waitForDisplayed();
    await browser.waitUntil(
      async () => (await issues.getText()).includes("No issues are linked to this task."),
      { timeout: 15_000, timeoutMsg: "Issues 区没有显示空状态" },
    );
    // 无关联任务不索要跟踪器凭据，也没有可写回的移动控件。
    await expect($('[data-testid="board-tracker-token-form"]')).not.toBeExisting();
    await expect($('[data-testid="board-linear-move"]')).not.toBeExisting();
  });

  it("BOARD06：sessions-index 首帧未到时显示加载中", async function () {
    if (process.platform === "win32") this.skip();
    this.timeout(180_000);
    // 暂停本应用自己的 Agent 进程再重载界面：首帧订阅无人应答，加载态可确定性观察。
    // 自定义 Agent 命令会被启动期存储准备拒绝，所以不能用假 Agent。
    const agents = await listAppAgentPids();
    expect(agents.length).toBeGreaterThan(0);
    for (const pid of agents) process.kill(pid, "SIGSTOP");
    try {
      await browser.refresh();
      await openBoard();
      await $('[data-testid="board-loading"]').waitForDisplayed({ timeout: 30_000 });
      // 首帧仍未送达：过几秒依然是加载中，只闪现一下不算。
      await browser.pause(5_000);
      await expect($('[data-testid="board-loading"]')).toBeDisplayed();
      await expect($('[data-testid="board-empty"]')).not.toBeExisting();
    } finally {
      for (const pid of agents) process.kill(pid, "SIGCONT");
    }
    // 首帧送达后加载态必须收口为空看板。
    await $('[data-testid="board-empty"]').waitForDisplayed({ timeout: 60_000 });
  });
});

/** 当前 Electron 进程树里的 Agent app-server；按父子关系过滤，避免碰到机器上其它实例。 */
async function listAppAgentPids(): Promise<number[]> {
  const appPid = (await browser.electron.execute(() => process.pid)) as number;
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[3]! }] : [];
    });
  const tree = new Set([appPid]);
  for (let size = 0; size !== tree.size; ) {
    size = tree.size;
    for (const row of rows) if (tree.has(row.ppid)) tree.add(row.pid);
  }
  // Agent 启动后把进程标题改为 kanbanos-cli，ps 里看不到原始命令行。
  return rows
    .filter((row) => tree.has(row.pid) && row.args.trim() === "kanbanos-cli")
    .map((row) => row.pid);
}

async function openBoard() {
  const open = $('[data-testid="board-sidebar-open"]');
  await open.waitForClickable({ timeout: 60_000 });
  await open.click();
}

function card(column: string, title: string) {
  return $(
    `//*[@data-testid="board-column-${column}"]//*[@data-testid="board-card"][.//span[text()="${title}"]]`,
  );
}

function task(title: string, overrides: Partial<KanbanOSTaskMeta>): KanbanOSTaskMeta {
  const now = Date.now();
  return {
    taskId: `e2e-${title}`,
    traceId: `trace-${title}`,
    title,
    workspacePath: DEFAULT_WORKSPACE,
    mode: "build",
    createdAt: now - HOUR_MS * 2,
    updatedAt: now,
    ...overrides,
  };
}
