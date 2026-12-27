import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import type { ProcessOptions, ProcessResult } from "../src/exec.js";

/**
 * Shared on-disk layout for the tool tests: one allowed root holding one repository, a repository outside
 * that root, and fake checkouts of the swarm and gsd-pstack scripts. Every path is created under a fresh
 * temporary directory that `cleanup` removes.
 */
export interface Fixture {
  readonly repoRoot: string;
  readonly repo: string;
  readonly outside: string;
  readonly swarmRoot: string;
  readonly gsdRoot: string;
  readonly emptyRoot: string;
  cleanup(): Promise<void>;
}

const SWARM_SCRIPTS = [
  "scripts/orch_status.py",
  "scripts/swarm_live.py",
  "scripts/receipt_export.py",
  "scripts/orch_plan.py",
];

const GSD_SCRIPTS = [
  "omp-plugin/scripts/planning_health.py",
  "omp-plugin/scripts/planning_stats.py",
  "omp-plugin/scripts/progress_report.py",
  "omp-plugin/scripts/milestone_close_check.py",
  "omp-plugin/scripts/verification_map_check.py",
  "omp-plugin/scripts/blast_radius_scan.py",
];

/** Prints its argument vector and working directory as one JSON object, so a test can check the exact argv. */
const ECHO_SCRIPT = `import json, os, sys
print(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd()}))
`;

export async function makeFixture(): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "duet-test-")));
  const repoRoot = join(base, "repos");
  const repo = join(repoRoot, "project");
  const outside = join(base, "outside");
  const swarmRoot = join(base, "swarm");
  const gsdRoot = join(base, "gsd");
  const emptyRoot = join(base, "empty");
  await mkdir(repo, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(emptyRoot, { recursive: true });
  for (const [root, scripts] of [
    [swarmRoot, SWARM_SCRIPTS],
    [gsdRoot, GSD_SCRIPTS],
  ] as const) {
    for (const script of scripts) {
      const path = join(root, script);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, ECHO_SCRIPT, "utf8");
    }
  }
  return {
    repoRoot,
    repo,
    outside,
    swarmRoot,
    gsdRoot,
    emptyRoot,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

/** A process runner that never starts a process. It records each call and returns the given result. */
export function fakeRun(result: Partial<ProcessResult> = {}) {
  return vi.fn(
    async (_options: ProcessOptions): Promise<ProcessResult> => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
      timedOut: false,
      truncated: false,
      ...result,
    }),
  );
}

/** The text blocks of a tool result, joined. */
export function textOf(result: { readonly content: unknown }): string {
  const items = result.content as { readonly type: string; readonly text?: string }[];
  return items.map((item) => item.text ?? "").join("\n");
}
