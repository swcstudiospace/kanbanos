// 闲时任务 transient 派发失败退避回归（spec「派发失败分类」验收场景 1–3）。
// App 业务单测已退役（docs/testing/unit-test-quality.md）；这里是经评审同意的例外：
// 退避/挂起逻辑全在 OffPeakTaskRepo 的 SQL 里，只能对真实临时库取样，进程内 mock 覆盖不到。
// 使用 node:test，不进入工程 Vitest 清单；相关文件改动的 MR 上由 CI/手动执行：
// pnpm --filter @kanbanos/desktop test:off-peak-dispatch-retry
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OffPeakTaskRepo } from "../../services/src/session/offPeakTaskRepo.js";
import { settleOffPeakDispatchResult } from "../src/scheduler/offPeakDispatchSettlement.js";

const MODEL_SELECTION = { providerId: "account:zai-offpeak-idle-plan", modelId: "glm-test" };
const T0 = 1_700_000_000_000;
// spec 固定值：30s 起、15min 封顶退避，连续失败第 12 次转 paused。
const BASE_MS = 30_000;
const CAP_MS = 15 * 60_000;
const MAX_ATTEMPTS = 12;

interface RetryRow {
  status: string;
  attempt_count: number;
  retry_at: number | null;
  last_error: string | null;
}

/** attempt_count/retry_at/last_error 不在领域类型上（rowToTask 未投影），只能按库行断言。 */
function readRetryRow(dbPath: string, offPeakTaskId: string): RetryRow {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        "SELECT status, attempt_count, retry_at, last_error FROM off_peak_tasks WHERE off_peak_task_id = ?",
      )
      .get(offPeakTaskId) as RetryRow | undefined;
    assert.ok(row, `off_peak_tasks row missing: ${offPeakTaskId}`);
    return row;
  } finally {
    db.close();
  }
}

async function createSchedulableTask(
  repo: OffPeakTaskRepo,
  offPeakTaskId: string,
  now: number,
): Promise<void> {
  await repo.create(
    {
      title: "retry probe",
      prompt: "do the thing",
      permissionMode: "build",
      modelSelection: MODEL_SELECTION,
      workspacePath: "/tmp/off-peak-retry-probe",
    },
    { now, offPeakTaskId, schedulable: true },
  );
}

function withTempRepo(run: (repo: OffPeakTaskRepo, dbPath: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "kanbanos-offpeak-retry-"));
    const dbPath = join(dir, "tasks-index.sqlite");
    const repo = new OffPeakTaskRepo(dbPath);
    try {
      await run(repo, dbPath);
    } finally {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 认领一次并记录一次 transient 失败；断言本次认领确实命中目标任务（退避到期前会返回空）。 */
async function claimAndFail(
  repo: OffPeakTaskRepo,
  offPeakTaskId: string,
  now: number,
  error: string,
): Promise<{ attempts: number; retryAt: number | null }> {
  const claimed = await repo.claimDue(now);
  assert.deepEqual(
    claimed.map((task) => task.offPeakTaskId),
    [offPeakTaskId],
    `task must be claimable at now=${now}`,
  );
  const failure = await repo.recordDispatchFailure(offPeakTaskId, { error, now });
  assert.ok(failure, "recordDispatchFailure must settle a claimed queued task");
  return failure;
}

test(
  "claimDue filters out tasks whose retry_at has not arrived, and backoff grows exponentially",
  withTempRepo(async (repo, dbPath) => {
    await createSchedulableTask(repo, "offpeak-retry-filter", T0);

    const first = await claimAndFail(repo, "offpeak-retry-filter", T0, "boom-1");
    assert.equal(first.attempts, 1);
    assert.equal(first.retryAt, T0 + BASE_MS);

    // 退避到期前（含到期前 1ms）：不认领，且失败计数已落库。
    assert.deepEqual(await repo.claimDue(T0 + BASE_MS - 1), []);
    assert.deepEqual(readRetryRow(dbPath, "offpeak-retry-filter"), {
      status: "queued",
      attempt_count: 1,
      retry_at: T0 + BASE_MS,
      last_error: "boom-1",
    });

    // 到期当刻可认领；第二次失败退避翻倍（30s << 1）。
    const second = await claimAndFail(repo, "offpeak-retry-filter", T0 + BASE_MS, "boom-2");
    assert.equal(second.attempts, 2);
    assert.equal(second.retryAt, T0 + BASE_MS + BASE_MS * 2);
  }),
);

test(
  "the 12th consecutive transient failure transitions the task to paused instead of rescheduling",
  withTempRepo(async (repo, dbPath) => {
    await createSchedulableTask(repo, "offpeak-twelve", T0);

    let now = T0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const failure = await claimAndFail(repo, "offpeak-twelve", now, `boom-${attempt}`);
      assert.equal(failure.attempts, attempt);
      if (attempt < MAX_ATTEMPTS) {
        const delay = Math.min(BASE_MS << (attempt - 1), CAP_MS);
        assert.equal(failure.retryAt, now + delay, `backoff after failure ${attempt}`);
        now = failure.retryAt!;
      } else {
        // 第 12 次：不再排退避，挂起为 paused 并保留最后错误，等用户 Continue。
        assert.equal(failure.retryAt, null);
      }
    }

    const task = await repo.get("offpeak-twelve");
    assert.equal(task?.status, "paused");
    assert.deepEqual(readRetryRow(dbPath, "offpeak-twelve"), {
      status: "paused",
      attempt_count: MAX_ATTEMPTS,
      retry_at: null,
      last_error: `boom-${MAX_ATTEMPTS}`,
    });
    // paused 不再被自动认领，即使退避上限早已过去。
    assert.deepEqual(await repo.claimDue(now + CAP_MS * 24), []);
  }),
);

test(
  "manual Pause and Continue (setPaused) reset attempt_count and retry_at",
  withTempRepo(async (repo, dbPath) => {
    await createSchedulableTask(repo, "offpeak-manual-reset", T0);
    await claimAndFail(repo, "offpeak-manual-reset", T0, "boom-1");
    await claimAndFail(repo, "offpeak-manual-reset", T0 + BASE_MS, "boom-2");
    assert.equal(readRetryRow(dbPath, "offpeak-manual-reset").attempt_count, 2);

    // 手动 Pause 清零（spec：计数在 Continue / 成功进入 running / 手动 Pause 时清零）。
    const paused = await repo.setPaused("offpeak-manual-reset", true, { now: T0 + BASE_MS });
    assert.equal(paused?.status, "paused");
    assert.deepEqual(readRetryRow(dbPath, "offpeak-manual-reset"), {
      status: "paused",
      attempt_count: 0,
      retry_at: null,
      last_error: "boom-2",
    });

    // 再攒一次失败计数后 Continue：立即可认领，且计数从 0 重新开始（不是在旧值上累加）。
    await repo.setPaused("offpeak-manual-reset", false, { now: T0 + BASE_MS });
    const afterContinue = await claimAndFail(repo, "offpeak-manual-reset", T0 + BASE_MS, "boom-3");
    assert.equal(afterContinue.attempts, 1);
    assert.equal(afterContinue.retryAt, T0 + BASE_MS + BASE_MS);
  }),
);

test(
  "Continue after the 12-failure pause makes the task immediately claimable with a fresh count",
  withTempRepo(async (repo) => {
    await createSchedulableTask(repo, "offpeak-continue", T0);

    let now = T0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const failure = await claimAndFail(repo, "offpeak-continue", now, `boom-${attempt}`);
      now = failure.retryAt ?? now;
    }
    assert.equal((await repo.get("offpeak-continue"))?.status, "paused");

    const continued = await repo.setPaused("offpeak-continue", false, { now });
    assert.equal(continued?.status, "queued");

    // 验收场景 3：Continue 后立即可认领，计数从 0 开始。
    const failure = await claimAndFail(repo, "offpeak-continue", now, "boom-after-continue");
    assert.equal(failure.attempts, 1);
    assert.equal(failure.retryAt, now + BASE_MS);
  }),
);

test(
  "markRunning resets attempt_count, retry_at and last_error",
  withTempRepo(async (repo, dbPath) => {
    await createSchedulableTask(repo, "offpeak-running-reset", T0);
    const failure = await claimAndFail(repo, "offpeak-running-reset", T0, "boom-1");
    assert.equal(failure.attempts, 1);

    const claimed = await repo.claimDue(T0 + BASE_MS);
    assert.deepEqual(
      claimed.map((task) => task.offPeakTaskId),
      ["offpeak-running-reset"],
    );
    const running = await repo.markRunning("offpeak-running-reset", {
      startedAt: T0 + BASE_MS,
      conversationId: "conv-1",
      sessionId: "sess-1",
    });
    assert.equal(running?.status, "running");
    assert.deepEqual(readRetryRow(dbPath, "offpeak-running-reset"), {
      status: "running",
      attempt_count: 0,
      retry_at: null,
      last_error: null,
    });
  }),
);

test(
  "retry state persists across a scheduler restart and is still honored after recoverInterrupted",
  withTempRepo(async (repo, dbPath) => {
    await createSchedulableTask(repo, "offpeak-restart", T0);
    const failure = await claimAndFail(repo, "offpeak-restart", T0, "boom-1");
    assert.equal(failure.retryAt, T0 + BASE_MS);

    // 模拟 scheduler 进程重启：关掉旧 repo 连接，用同一 dbPath 新开一个 repo，
    // 并走启动路径的 recoverInterrupted（scheduler main 启动时先于任何派发调用）。
    repo.close();
    const restarted = new OffPeakTaskRepo(dbPath);
    try {
      await restarted.recoverInterrupted(T0 + 1_000);

      // 退避未到期：重启后仍不可认领，计数/错误原样保留在库里。
      assert.deepEqual(await restarted.claimDue(T0 + BASE_MS - 1), []);
      assert.deepEqual(readRetryRow(dbPath, "offpeak-restart"), {
        status: "queued",
        attempt_count: 1,
        retry_at: T0 + BASE_MS,
        last_error: "boom-1",
      });

      // 到期后可认领，下一次失败在持久化计数上累加（不是从 0 重数）。
      const next = await claimAndFail(restarted, "offpeak-restart", T0 + BASE_MS, "boom-2");
      assert.equal(next.attempts, 2);
      assert.equal(next.retryAt, T0 + BASE_MS + BASE_MS * 2);
    } finally {
      restarted.close();
    }
  }),
);

test(
  "lifecycleManaged settlement clears stale retry state on running tasks but leaves queued tasks untouched",
  withTempRepo(async (repo, dbPath) => {
    const settle = (offPeakTaskId: string, now: number) =>
      settleOffPeakDispatchResult(
        { repo, now: () => now, log: () => {} },
        { type: "offpeak-dispatch-result", offPeakTaskId, ok: true, lifecycleManaged: true },
      );

    // 已在 running 时 markRunning 静默 no-op 的等价行状态：累积两次失败后被再次认领，
    // 再由 host 落 running 但重试列未清；迟到 ACK 必须兜底清零，否则中断恢复回 queued
    // 后会从陈旧计数续算、远早于第 12 次连续失败就挂起。
    await createSchedulableTask(repo, "offpeak-lifecycle-running", T0);
    await claimAndFail(repo, "offpeak-lifecycle-running", T0, "boom-1");
    const second = await claimAndFail(repo, "offpeak-lifecycle-running", T0 + BASE_MS, "boom-2");
    await repo.claimDue(second.retryAt!);
    const seed = new DatabaseSync(dbPath);
    try {
      seed
        .prepare(
          "UPDATE off_peak_tasks SET status = 'running', claim_running = 0, claimed_at = NULL WHERE off_peak_task_id = ?",
        )
        .run("offpeak-lifecycle-running");
    } finally {
      seed.close();
    }
    assert.deepEqual(readRetryRow(dbPath, "offpeak-lifecycle-running"), {
      status: "running",
      attempt_count: 2,
      retry_at: second.retryAt,
      last_error: "boom-2",
    });

    await settle("offpeak-lifecycle-running", second.retryAt!);
    assert.deepEqual(readRetryRow(dbPath, "offpeak-lifecycle-running"), {
      status: "running",
      attempt_count: 0,
      retry_at: null,
      last_error: null,
    });

    // 列已干净时再到一个迟到 ACK：不得空写行（updated_at 保持不变）。
    const cleanedAt = (await repo.get("offpeak-lifecycle-running"))?.updatedAt;
    await settle("offpeak-lifecycle-running", second.retryAt! + 1_000);
    assert.equal((await repo.get("offpeak-lifecycle-running"))?.updatedAt, cleanedAt);

    // 仍在 queued 且有新票退避时，迟到 lifecycleManaged ACK 不得清零/覆写。
    await createSchedulableTask(repo, "offpeak-lifecycle-queued", T0);
    const failure = await claimAndFail(repo, "offpeak-lifecycle-queued", T0, "boom-queued");
    await settle("offpeak-lifecycle-queued", T0 + 1_000);
    assert.deepEqual(readRetryRow(dbPath, "offpeak-lifecycle-queued"), {
      status: "queued",
      attempt_count: 1,
      retry_at: failure.retryAt,
      last_error: "boom-queued",
    });
  }),
);

test(
  "a failed ticket renewal that was requeued before settlement keeps counting and backs off",
  withTempRepo(async (repo, dbPath) => {
    await createSchedulableTask(repo, "offpeak-renewal", T0);
    const first = await claimAndFail(repo, "offpeak-renewal", T0, "boom-1");

    // host 续票投递顺序：认领 → 预落 running → 投递失败 → 回队 → scheduler 结算失败回执。
    await repo.claimDue(first.retryAt!);
    await repo.markRunning("offpeak-renewal", {
      startedAt: first.retryAt!,
      keepRetryState: true,
    });
    await repo.requeueForContinuation("offpeak-renewal", { now: first.retryAt! });
    const second = await repo.recordDispatchFailure("offpeak-renewal", {
      error: "boom-2",
      now: first.retryAt!,
    });

    assert.deepEqual(second, { attempts: 2, retryAt: first.retryAt! + BASE_MS * 2 });
    assert.equal(readRetryRow(dbPath, "offpeak-renewal").status, "queued");
  }),
);

test(
  "claimDue reaps an expired claim regardless of a future retry_at or a null claimed_at",
  withTempRepo(async (repo, dbPath) => {
    // spec 固定值：认领超时 10 分钟。
    const staleMs = 10 * 60_000;
    await createSchedulableTask(repo, "offpeak-stale-future-retry", T0);
    await createSchedulableTask(repo, "offpeak-stale-null-claimed", T0 + 1);
    assert.equal((await repo.claimDue(T0 + 1)).length, 2);

    // 认领在途期间 retry_at 被写成未来值（legacy / 崩溃恢复行）：认领超时回收后
    // 不得被退避过滤挡住；claimed_at 为 NULL 的认领同样视为过期，否则永不回收。
    const seed = new DatabaseSync(dbPath);
    try {
      seed
        .prepare("UPDATE off_peak_tasks SET retry_at = ? WHERE off_peak_task_id = ?")
        .run(T0 + 60 * 60_000, "offpeak-stale-future-retry");
      seed
        .prepare(
          "UPDATE off_peak_tasks SET retry_at = ?, claimed_at = NULL WHERE off_peak_task_id = ?",
        )
        .run(T0 + 60 * 60_000, "offpeak-stale-null-claimed");
    } finally {
      seed.close();
    }

    const reclaimed = await repo.claimDue(T0 + 1 + staleMs);
    assert.deepEqual(reclaimed.map((task) => task.offPeakTaskId).sort(), [
      "offpeak-stale-future-retry",
      "offpeak-stale-null-claimed",
    ]);
    assert.equal(readRetryRow(dbPath, "offpeak-stale-future-retry").retry_at, null);
    assert.equal(readRetryRow(dbPath, "offpeak-stale-null-claimed").retry_at, null);
  }),
);
