import {
  collectVisibleKanbanOSBackgroundTaskControlItems,
  getKanbanOSBackgroundTaskControlItemElapsedMs,
  isActiveKanbanOSBackgroundTaskControlItem,
  parseKanbanOSBackgroundTaskControlItems,
  type KanbanOSBackgroundTaskControlItem,
  type KanbanOSBackgroundTaskControlStatus,
} from "./background-task-controls.js";

export type KanbanOSBackgroundBashJobStatus = KanbanOSBackgroundTaskControlStatus;
export type KanbanOSBackgroundBashJob = KanbanOSBackgroundTaskControlItem & {
  taskKind: "bash";
};

export function parseKanbanOSBackgroundBashJobs(value: unknown): KanbanOSBackgroundBashJob[] {
  return parseKanbanOSBackgroundTaskControlItems(value).filter(isBackgroundBashJob);
}

export function isActiveKanbanOSBackgroundBashJob(job: KanbanOSBackgroundBashJob): boolean {
  return isActiveKanbanOSBackgroundTaskControlItem(job);
}

export function getKanbanOSBackgroundBashJobElapsedMs(
  job: KanbanOSBackgroundBashJob,
  now = Date.now(),
): number {
  return getKanbanOSBackgroundTaskControlItemElapsedMs(job, now);
}

export function collectVisibleKanbanOSBackgroundBashJobs(
  jobs: readonly KanbanOSBackgroundBashJob[],
  now = Date.now(),
  thresholdMs = 30_000,
): Array<KanbanOSBackgroundBashJob & { elapsedMs: number }> {
  return collectVisibleKanbanOSBackgroundTaskControlItems(jobs, now, thresholdMs) as Array<
    KanbanOSBackgroundBashJob & { elapsedMs: number }
  >;
}

function isBackgroundBashJob(
  job: KanbanOSBackgroundTaskControlItem,
): job is KanbanOSBackgroundBashJob {
  return job.taskKind === "bash";
}
