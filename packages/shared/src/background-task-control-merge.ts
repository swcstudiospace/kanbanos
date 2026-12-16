import type { KanbanOSBackgroundTaskControlItem } from "./background-task-controls.js";

export function mergeKanbanOSBackgroundTaskControlItems(
  current: readonly KanbanOSBackgroundTaskControlItem[],
  updates: readonly KanbanOSBackgroundTaskControlItem[],
): KanbanOSBackgroundTaskControlItem[] {
  const jobsById = new Map(current.map((job) => [job.jobId, job] as const));
  for (const job of updates) {
    jobsById.set(job.jobId, job);
  }
  return Array.from(jobsById.values());
}
