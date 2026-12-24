import { describe, expect, it } from "vitest";
import type {
  ExpertWorkflowRunSnapshot,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowGraphRecord,
  WorkflowRunListItem,
  WorkflowStorePort,
} from "@kanbanos/contracts";
import {
  ExpertWorkflowRuntime,
  DEFAULT_EXPERT_WORKFLOW_STRATEGY,
  holdInterruptedWorkflowRuns,
  type ExpertWorkflowAgentRunner,
} from "../src/workflow/expert.js";

class MemoryWorkflowStore implements WorkflowStorePort {
  artifacts = new Map<string, string>();
  events: WorkflowEvent[] = [];
  graphRecords: WorkflowGraphRecord[] = [];
  snapshots = new Map<string, ExpertWorkflowRunSnapshot>();

  async appendEvent(event: WorkflowEvent): Promise<void> {
    this.events.push(event);
  }

  async appendGraphRecord(_runId: string, record: WorkflowGraphRecord): Promise<void> {
    this.graphRecords.push(record);
  }

  async listRuns(): Promise<WorkflowRunListItem[]> {
    return [...this.snapshots.values()]
      .map((snapshot) => ({
        completedAt: snapshot.completedAt,
        createdAt: snapshot.createdAt,
        cwd: snapshot.cwd,
        kind: snapshot.kind,
        runId: snapshot.runId,
        status: snapshot.status,
        task: snapshot.task,
        updatedAt: snapshot.updatedAt,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async readEvents(runId: string): Promise<WorkflowEvent[]> {
    return this.events.filter((event) => event.runId === runId);
  }

  async readLatestRun(): Promise<ExpertWorkflowRunSnapshot | null> {
    const [latest] = await this.listRuns();
    return latest ? (this.snapshots.get(latest.runId) ?? null) : null;
  }

  async readRun(runId: string): Promise<ExpertWorkflowRunSnapshot | null> {
    return this.snapshots.get(runId) ?? null;
  }

  async writeArtifact(
    runId: string,
    relativePath: string,
    content: string,
  ): Promise<{ path: string; relativePath: string }> {
    const key = `${runId}/${relativePath}`;
    this.artifacts.set(key, content);
    return {
      path: key,
      relativePath,
    };
  }

  async writeReport(
    runId: string,
    content: string,
  ): Promise<{ path: string; relativePath: string }> {
    return this.writeArtifact(runId, "report.md", content);
  }

  async writeSnapshot(snapshot: ExpertWorkflowRunSnapshot): Promise<void> {
    this.snapshots.set(snapshot.runId, snapshot);
  }

  async writeSnapshotIfUnchanged(
    expected: ExpertWorkflowRunSnapshot,
    next: ExpertWorkflowRunSnapshot,
  ): Promise<boolean> {
    const current = this.snapshots.get(next.runId);
    if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return false;
    this.snapshots.set(next.runId, next);
    return true;
  }
}

function makeRunningSnapshot(
  runId: string,
  sessionId: string,
  updatedAt: string,
): ExpertWorkflowRunSnapshot {
  return {
    activities: [],
    artifacts: [],
    createdAt: updatedAt,
    cwd: "/repo",
    graph: {
      edges: [],
      nodes: [{ dependsOn: [], id: "phase:clarify", kind: "phase", phase: "clarify", status: "active", title: "Clarify" }],
    },
    kind: "expert",
    phaseOrder: ["clarify"],
    phases: [{ phase: "clarify", status: "active" }],
    recoveryActions: [],
    runId,
    schemaVersion: 1,
    sessionId,
    sessionLinks: [],
    status: "running",
    strategy: DEFAULT_EXPERT_WORKFLOW_STRATEGY,
    task: "work",
    updatedAt,
  };
}

function criticRunner(phases: string[], critic: () => object): ExpertWorkflowAgentRunner {
  return {
    run: async (input) => {
      phases.push(input.phase);
      return {
        response:
          input.phase === "final_critic" ? JSON.stringify(critic()) : `# ${input.phase}\n\nok`,
        sessionId: `sess-${input.phase}`,
      };
    },
  };
}

describe("ExpertWorkflowRuntime", () => {
  it("runs the GSAP-inspired phase schedule and writes artifacts", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    let now = 0;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          if (input.phase === "final_critic") {
            return {
              response: JSON.stringify({
                reasoning: "looks good",
                verdict: "pass",
              }),
              sessionId: `sess-${input.phase}`,
              traceId: `trace-${input.phase}`,
              turnId: `turn-${input.phase}`,
            };
          }
          return {
            response: `# ${input.phase}\n\nok`,
            sessionId: `sess-${input.phase}`,
            traceId: `trace-${input.phase}`,
            turnId: `turn-${input.phase}`,
          };
        },
      },
      createRunId: () => "wf_expert_test",
      now: () => new Date(1_700_000_000_000 + now++),
      store,
    });

    const result = await runtime.start({
      cwd: "/repo",
      task: "implement login",
    });

    expect(result.status).toBe("completed");
    expect(result.runId).toBe("wf_expert_test");
    expect(phases).toEqual([
      "clarify",
      "task_analysis",
      "arch_decompose",
      "env_setup",
      "meta_prompt",
      "exec",
      "final_critic",
    ]);
    expect(result.snapshot?.definitionId).toBe("expert");
    expect(result.snapshot?.definitionVersion).toBe("2");
    expect(result.snapshot?.strategy).toEqual(DEFAULT_EXPERT_WORKFLOW_STRATEGY);
    expect(result.snapshot?.phases.every((phase) => phase.status === "completed")).toBe(true);
    expect(result.snapshot?.activities.map((activity) => activity.sessionId)).toEqual([
      "sess-clarify",
      "sess-task_analysis",
      "sess-arch_decompose",
      "sess-env_setup",
      "sess-meta_prompt",
      "sess-exec",
      "sess-final_critic",
    ]);
    expect(store.artifacts.has("wf_expert_test/artifacts/01-clarify.md")).toBe(true);
    expect(store.artifacts.has("wf_expert_test/artifacts/06-exec.md")).toBe(true);
    expect(store.artifacts.has("wf_expert_test/report.md")).toBe(true);
    expect(store.events.map((event) => event.type)).toContain("run_completed");
    expect(store.events.map((event) => event.type)).toContain("node_started");
    expect(store.events.map((event) => event.type)).toContain("executor_completed");
    expect(store.events.map((event) => event.type)).toContain("critic_passed");
    expect(
      store.graphRecords.some(
        (record) =>
          record.recordType === "meta" &&
          record.definitionId === "expert" &&
          record.definitionVersion === "2",
      ),
    ).toBe(true);
    expect(
      store.graphRecords.some(
        (record) =>
          record.recordType === "op" && record.phase === "exec" && record.status === "completed",
      ),
    ).toBe(true);
  });

  it("runs from a generic workflow definition instead of hardcoded expert phases", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    const definition: WorkflowDefinition = {
      definitionId: "audit",
      definitionVersion: "1",
      description: "Small custom workflow used to verify definition-driven dispatch.",
      kind: "audit",
      phaseOrder: ["inspect", "fix", "verify", "complete"],
      phases: [
        {
          behavior: "agent",
          description: "Inspect the target.",
          phase: "inspect",
          title: "Inspect",
        },
        {
          artifactPath: "artifacts/fix.md",
          behavior: "scheduled_graph",
          description: "Apply the fix through the graph scheduler.",
          phase: "fix",
          title: "Fix",
        },
        {
          behavior: "critic",
          description: "Verify the fixed graph.",
          phase: "verify",
          title: "Verify",
        },
        {
          behavior: "complete",
          description: "Write the report.",
          phase: "complete",
          title: "Complete",
        },
      ],
      strategy: DEFAULT_EXPERT_WORKFLOW_STRATEGY,
      title: "Audit Workflow",
    };
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          return {
            response:
              input.phase === "verify"
                ? JSON.stringify({ reasoning: "custom workflow passed", verdict: "pass" })
                : `# ${input.phase}\n\nok`,
            sessionId: `sess-${input.phase}`,
          };
        },
      },
      createRunId: () => "wf_audit_test",
      definition,
      store,
    });

    const result = await runtime.start({
      cwd: "/repo",
      task: "audit configuration",
    });

    expect(result.status).toBe("completed");
    expect(result.snapshot?.kind).toBe("audit");
    expect(result.snapshot?.definitionId).toBe("audit");
    expect(result.snapshot?.definitionVersion).toBe("1");
    expect(result.snapshot?.phaseOrder).toEqual(["inspect", "fix", "verify", "complete"]);
    expect(phases).toEqual(["inspect", "fix", "verify"]);
    expect(store.events.every((event) => event.kind === "audit")).toBe(true);
    expect(store.artifacts.has("wf_audit_test/artifacts/fix.md")).toBe(true);
  });

  it("seeds scheduled exec nodes from a legacy architecture graph artifact", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    const execNodeIds: string[] = [];
    let now = 0;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          if (input.phase === "arch_decompose") {
            return {
              response: [
                "```json",
                JSON.stringify({
                  collections: [
                    {
                      explorable: false,
                      goal: "Ship the API change",
                      metric: "Unit tests pass",
                      name: "implementation",
                      nodeNames: ["implement_api", "validate_api"],
                    },
                  ],
                  edges: [
                    {
                      interaction: "must_complete_before",
                      source: "implement_api",
                      target: "validate_api",
                      type: "edge",
                    },
                  ],
                  nodes: [
                    {
                      description: "Implement the API behavior.",
                      name: "implement_api",
                      prompt: "Update only the API boundary and keep validation scoped.",
                      references: [],
                      type: "node",
                    },
                    {
                      description: "Validate the API behavior.",
                      name: "validate_api",
                      references: ["implement_api"],
                      type: "node",
                    },
                  ],
                }),
                "```",
              ].join("\n"),
              sessionId: "sess-arch",
            };
          }
          if (input.phase === "exec") {
            const match = input.prompt.match(/Node id: ([^\n]+)/);
            execNodeIds.push(match?.[1] ?? "missing");
            if (match?.[1] === "implement_api") {
              expect(input.prompt).toContain(
                "Update only the API boundary and keep validation scoped.",
              );
            }
          }
          if (input.phase === "final_critic") {
            return {
              response: JSON.stringify({
                reasoning: "seeded graph passed",
                verdict: "pass",
              }),
              sessionId: "sess-final",
            };
          }
          return {
            response: `# ${input.phase}\n\nok`,
            sessionId: `sess-${input.phase}`,
          };
        },
      },
      createRunId: () => "wf_seeded_exec",
      now: () => new Date(1_700_000_000_000 + now++),
      store,
    });

    const result = await runtime.start({
      cwd: "/repo",
      task: "ship seeded exec graph",
    });

    expect(result.status).toBe("completed");
    expect(execNodeIds).toEqual(["implement_api", "validate_api"]);
    expect(phases.filter((phase) => phase === "exec")).toHaveLength(2);
    expect(result.snapshot?.graph.nodes.find((node) => node.id === "phase:exec")).toMatchObject({
      status: "completed",
    });
    expect(result.snapshot?.graph.nodes.find((node) => node.id === "implement_api")).toMatchObject({
      kind: "task",
      phase: "exec",
      status: "completed",
    });
    expect(result.snapshot?.graph.collections?.[0]).toMatchObject({
      collectionId: "implementation",
      nodeIds: ["implement_api", "validate_api"],
      phase: "exec",
    });
    expect(
      result.snapshot?.activities
        .filter((activity) => activity.phase === "exec")
        .map((activity) => activity.nodeId),
    ).toEqual(["implement_api", "validate_api"]);
    expect(
      store.graphRecords.some(
        (record) => record.recordType === "op" && record.type === "graph_seeded",
      ),
    ).toBe(true);
    expect(store.events.map((event) => event.type)).toContain("graph_expanded");
  });

  it("feeds meta prompt node instructions into scheduled exec nodes", async () => {
    const store = new MemoryWorkflowStore();
    const execPrompts: string[] = [];
    let now = 0;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          if (input.phase === "arch_decompose") {
            return {
              response: JSON.stringify({
                nodes: [
                  {
                    description: "Implement the public API.",
                    id: "implement_api",
                    title: "Implement API",
                  },
                ],
              }),
              sessionId: "sess-arch",
            };
          }
          if (input.phase === "meta_prompt") {
            return {
              response: JSON.stringify({
                nodePrompts: {
                  implement_api: {
                    description: "Implement only the public API boundary.",
                    instructions: "Preserve existing validation behavior and add focused tests.",
                    title: "Implement public API boundary",
                  },
                },
                reasoning: "node instructions refined",
              }),
              sessionId: "sess-meta",
            };
          }
          if (input.phase === "exec") {
            execPrompts.push(input.prompt);
          }
          if (input.phase === "final_critic") {
            return {
              response: JSON.stringify({
                reasoning: "meta prompt fed scheduler",
                verdict: "pass",
              }),
              sessionId: "sess-final",
            };
          }
          return {
            response: `# ${input.phase}\n\nok`,
            sessionId: `sess-${input.phase}`,
          };
        },
      },
      createRunId: () => "wf_meta_prompt_nodes",
      now: () => new Date(1_700_000_000_000 + now++),
      store,
    });

    const result = await runtime.start({
      cwd: "/repo",
      task: "ship meta prompt node instructions",
    });

    expect(result.status).toBe("completed");
    expect(execPrompts).toHaveLength(1);
    expect(execPrompts[0]).toContain("Node: Implement public API boundary");
    expect(execPrompts[0]).toContain("Implement only the public API boundary.");
    expect(execPrompts[0]).toContain(
      "Preserve existing validation behavior and add focused tests.",
    );
    expect(result.snapshot?.graph.nodes.find((node) => node.id === "implement_api")).toMatchObject({
      description: "Implement only the public API boundary.",
      prompt: "Preserve existing validation behavior and add focused tests.",
      title: "Implement public API boundary",
    });
    expect(
      store.graphRecords.some(
        (record) => record.recordType === "op" && record.type === "node_prompts_updated",
      ),
    ).toBe(true);
    expect(
      store.events.some((event) => {
        const nodeIds = event.payload?.nodeIds;
        return (
          event.type === "graph_updated" &&
          Array.isArray(nodeIds) &&
          nodeIds.includes("implement_api")
        );
      }),
    ).toBe(true);
  });

  it("reopens critic-proposed nodes and reruns the generic scheduler", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    let criticCalls = 0;
    let now = 0;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          if (input.phase === "final_critic") {
            criticCalls++;
            return {
              response:
                criticCalls === 1
                  ? JSON.stringify({
                      reasoning: "exec output missed validation",
                      reopen_proposals: [
                        {
                          node_name: "phase:exec",
                          reason: "rerun validation node",
                          severity: "major",
                        },
                      ],
                      verdict: "fail",
                    })
                  : JSON.stringify({
                      reasoning: "fixed",
                      verdict: "pass",
                    }),
              sessionId: `sess-${input.phase}-${criticCalls}`,
            };
          }
          return {
            response: `# ${input.phase}\n\nok ${phases.length}`,
            sessionId: `sess-${input.phase}-${phases.length}`,
          };
        },
      },
      createRunId: () => "wf_reopen",
      now: () => new Date(1_700_000_000_000 + now++),
      store,
    });

    const result = await runtime.start({
      cwd: "/repo",
      task: "ship critic reopen",
    });

    expect(result.status).toBe("completed");
    expect(phases.filter((phase) => phase === "exec")).toHaveLength(2);
    expect(phases.filter((phase) => phase === "final_critic")).toHaveLength(2);
    expect(result.snapshot?.graph.nodes.find((node) => node.id === "phase:exec")).toMatchObject({
      reopenAttempts: 1,
      status: "completed",
    });
    expect(store.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["critic_failed", "node_reopened", "critic_passed"]),
    );
    expect(
      store.graphRecords.some(
        (record) =>
          record.recordType === "op" &&
          record.type === "reopen_node" &&
          record.nodeId === "phase:exec",
      ),
    ).toBe(true);
  });

  it.each([
    { message: "without proposing any node", name: "no reopen proposal", proposals: [] as never[], criticRuns: 1 },
    {
      message: "none of its proposed nodes can be reopened",
      name: "no proposal that can be reopened",
      proposals: [{ nodeId: "missing-node", reason: "unknown node" }],
      criticRuns: 1,
    },
  ])("holds the run when a failing critic has $name", async ({ proposals, criticRuns, message }) => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    let verdict: "pass" | "fail" = "fail";
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: criticRunner(phases, () => ({ reopenProposals: proposals, verdict })),
      createRunId: () => "wf_critic_hold",
      store,
    });

    const held = await runtime.start({ cwd: "/repo", task: "ship unmet criteria" });

    expect(held.status).toBe("paused");
    expect(held.snapshot?.failure?.phase).toBe("final_critic");
    expect(held.snapshot?.failure?.message).toContain(message);
    expect(held.snapshot?.failure?.code).toBe("final_critic_not_passed");
    expect(store.events.map((event) => event.type)).not.toContain("critic_iteration_limit_reached");
    expect(held.snapshot?.recoveryActions.map((action) => action.action)).toContain("retry");
    expect(phases.filter((phase) => phase === "final_critic")).toHaveLength(criticRuns);
    expect(store.artifacts.has("wf_critic_hold/report.md")).toBe(false);

    // Resuming re-judges the work: the completed critic phase is not evidence.
    verdict = "pass";
    const resumed = await runtime.resume({ cwd: "/repo", runId: "wf_critic_hold" });

    expect(resumed.status).toBe("completed");
    expect(resumed.snapshot?.failure).toBeUndefined();
  });

  it("holds via the iteration-limit branch when each fail reopens a fresh node", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    const sequence = ["phase:exec", "phase:clarify", "phase:meta_prompt"];
    let criticCalls = 0;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          if (input.phase === "final_critic") {
            const nodeId = sequence[Math.min(criticCalls++, sequence.length - 1)];
            return {
              response: JSON.stringify({
                reasoning: "still failing",
                reopenProposals: [{ nodeId, reason: "rework" }],
                verdict: "fail",
              }),
              sessionId: `sess-critic-${criticCalls}`,
            };
          }
          return { response: `# ${input.phase}\n\nok`, sessionId: `sess-${input.phase}` };
        },
      },
      createRunId: () => "wf_critic_limit",
      store,
    });

    const held = await runtime.start({ cwd: "/repo", task: "ship unmet criteria" });

    // Every iteration reopened a distinct node (under the per-node cap of 2),
    // so the loop itself spent all 3 iterations and exited at the limit.
    expect(held.status).toBe("paused");
    expect(held.snapshot?.failure?.message).toContain("iteration limit reached");
    expect(phases.filter((p) => p === "final_critic")).toHaveLength(3);
    expect(phases.filter((p) => p === "exec")).toHaveLength(4);
    const types = store.events.map((event) => event.type);
    expect(types.filter((t) => t === "critic_iteration_limit_reached")).toHaveLength(1);
    expect(types.indexOf("critic_iteration_limit_reached")).toBeLessThan(types.indexOf("workflow_paused"));
    expect(
      store.events.filter((e) => e.type === "critic_started").map((e) => e.payload?.iteration),
    ).toEqual([1, 2, 3]);
  });

  it("keeps the critic iteration budget across an interrupted run", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    let interrupted: ExpertWorkflowRunSnapshot | undefined;
    let seenCriticFail = false;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: criticRunner(phases, () => ({
        reopenProposals: [{ nodeId: "phase:exec", reason: "rework" }],
        verdict: "fail",
      })),
      createRunId: () => "wf_interrupted",
      onWorkflowEvent: (event) => {
        // Capture a true mid-scheduler crash state: after the critic fail
        // verdict and reopen were persisted, exec has been re-dispatched.
        if (event.type === "critic_failed") seenCriticFail = true;
        if (seenCriticFail && event.type === "node_started") {
          interrupted ??= store.snapshots.get(event.runId);
        }
      },
      store,
    });
    await runtime.start({ cwd: "/repo", sessionId: "sess-owner", task: "rework" });
    // Restore what was on disk after the first verdict, as if the process died there.
    await store.writeSnapshot(interrupted!);

    // The owning session may be live: never held. A new process (different
    // session) holds the previous process's in-flight run.
    await expect(
      holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-owner", store }),
    ).resolves.toEqual([]);
    await expect(
      holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-other", store }),
    ).resolves.toEqual(["wf_interrupted"]);
    expect(store.snapshots.get("wf_interrupted")?.status).toBe("paused");

    store.events.length = 0;
    await runtime.resume({ cwd: "/repo", runId: "wf_interrupted" });

    expect(store.events.find((event) => event.type === "critic_started")?.payload).toEqual({
      iteration: 2,
    });
  });

  it("resumes an interrupted run with its persisted node error streak", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    let failExec = true;
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          if (input.phase === "exec" && failExec) throw new Error("node failed");
          return {
            response:
              input.phase === "final_critic"
                ? JSON.stringify({ verdict: "pass" })
                : `# ${input.phase}`,
            sessionId: `sess-${input.phase}`,
          };
        },
      },
      createRunId: () => "wf_streak",
      store,
    });
    const held = await runtime.start({ cwd: "/repo", sessionId: "sess-owner", task: "flaky node" });
    expect(held.status).toBe("paused");
    // Simulate crash after the scheduler persisted streak=2 but before the
    // paused snapshot: still running, exec pending, no failure hold yet.
    await store.writeSnapshot({
      ...held.snapshot!,
      errorStreaks: { exec: 2 },
      failure: undefined,
      graph: {
        ...held.snapshot!.graph,
        nodes: held.snapshot!.graph.nodes.map((node) =>
          node.id === "phase:exec" ? { ...node, status: "pending" } : node,
        ),
      },
      phases: held.snapshot!.phases.map((p) => (p.phase === "exec" ? { ...p, status: "active" as const } : p)),
      status: "running",
    });
    await expect(
      holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-new-process", store }),
    ).resolves.toEqual(["wf_streak"]);
    const interruptedSnap = store.snapshots.get("wf_streak");
    expect(interruptedSnap?.failure?.code).toBe("interrupted");
    expect(interruptedSnap?.errorStreaks?.exec).toBe(2);
    phases.length = 0;

    // Interrupted resume keeps the streak: one more failure hits the
    // threshold (3) and pauses after a single exec attempt, not three.
    const paused = await runtime.resume({ cwd: "/repo", runId: "wf_streak" });

    expect(paused.status).toBe("paused");
    expect(phases.filter((p) => p === "exec")).toHaveLength(1);
    expect(paused.snapshot?.errorStreaks?.exec).toBe(3);
  });

  it("pauses failed child sessions and retries with a new linked session", async () => {
    const store = new MemoryWorkflowStore();
    let calls = 0;
    const definition: WorkflowDefinition = {
      definitionId: "repairable",
      definitionVersion: "1",
      kind: "repairable",
      phaseOrder: ["work", "complete"],
      phases: [
        {
          behavior: "agent",
          description: "Do repairable work.",
          phase: "work",
          title: "Work",
        },
        {
          behavior: "complete",
          description: "Complete the workflow.",
          phase: "complete",
          title: "Complete",
        },
      ],
      strategy: DEFAULT_EXPERT_WORKFLOW_STRATEGY,
      title: "Repairable Workflow",
    };
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          calls++;
          await input.onChildSessionStarted?.({
            model: `test/model-${calls}`,
            sessionId: `sess-${calls}`,
            traceId: `trace-${calls}`,
            turnId: `turn-${calls}`,
          });
          if (calls === 1) {
            throw new Error("network down");
          }
          return {
            model: `test/model-${calls}`,
            response: "# work\n\nok",
            sessionId: `sess-${calls}`,
            traceId: `trace-${calls}`,
            turnId: `turn-${calls}`,
          };
        },
      },
      createRunId: () => "wf_repairable",
      definition,
      now: () => new Date(`2026-05-05T00:00:0${Math.min(calls, 9)}.000Z`),
      store,
    });

    const paused = await runtime.start({
      cwd: "/repo",
      task: "recover after network failure",
    });

    expect(paused.status).toBe("paused");
    expect(paused.snapshot?.failure).toMatchObject({
      activityId: expect.any(String),
      message: "network down",
      phase: "work",
    });
    expect(paused.snapshot?.recoveryActions.map((action) => action.action)).toEqual([
      "retry",
      "retry_with_current_model",
      "cancel",
    ]);
    expect(paused.snapshot?.sessionLinks).toEqual([
      expect.objectContaining({
        activityId: expect.any(String),
        attempt: 1,
        model: "test/model-1",
        phase: "work",
        sessionId: "sess-1",
        status: "failed",
      }),
    ]);

    const completed = await runtime.retry({
      cwd: "/repo",
      runId: "wf_repairable",
    });

    expect(completed.status).toBe("completed");
    expect(completed.snapshot?.failure).toBeUndefined();
    expect(completed.snapshot?.sessionLinks).toEqual([
      expect.objectContaining({
        attempt: 1,
        model: "test/model-1",
        sessionId: "sess-1",
        status: "failed",
      }),
      expect.objectContaining({
        attempt: 2,
        model: "test/model-2",
        sessionId: "sess-2",
        status: "completed",
      }),
    ]);
    expect(store.events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "workflow_paused",
        "workflow_retry_started",
        "workflow_session_linked",
      ]),
    );
  });

  it("holds previous-process runs despite a throwing handler, and never clobbers a peer write", async () => {
    const store = new MemoryWorkflowStore();
    await store.writeSnapshot(makeRunningSnapshot("wf_a", "sess-prev", "2026-05-05T00:00:02.000Z"));
    await store.writeSnapshot(makeRunningSnapshot("wf_b", "sess-prev", "2026-05-05T00:00:01.000Z"));
    await store.writeSnapshot(makeRunningSnapshot("wf_own", "sess-new", "2026-05-05T00:00:03.000Z"));

    const held = await holdInterruptedWorkflowRuns({
      cwd: "/repo",
      onWorkflowEvent: () => { throw new Error("listener down"); },
      sessionId: "sess-new",
      store,
    });

    expect(held.sort()).toEqual(["wf_a", "wf_b"]);
    expect(store.snapshots.get("wf_a")?.status).toBe("paused");
    expect(store.snapshots.get("wf_b")?.status).toBe("paused");
    expect(store.snapshots.get("wf_own")?.status).toBe("running");

    // CAS: a peer write landing between read and commit wins.
    const store2 = new MemoryWorkflowStore();
    await store2.writeSnapshot(makeRunningSnapshot("wf_peer", "sess-prev", "2026-05-05T00:00:01.000Z"));
    const originalReadEvents = store2.readEvents.bind(store2);
    store2.readEvents = async (runId) => {
      const events = await originalReadEvents(runId);
      const current = store2.snapshots.get("wf_peer")!;
      await store2.writeSnapshot({ ...current, task: "peer write", updatedAt: "2026-05-05T00:00:09.000Z" });
      return events;
    };
    await expect(
      holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-new", store: store2 }),
    ).resolves.toEqual([]);
    expect(store2.snapshots.get("wf_peer")?.status).toBe("running");
    expect(store2.snapshots.get("wf_peer")?.task).toBe("peer write");
    // Losing the CAS must leave no orphan audit records/events.
    expect(store2.events.filter((e) => e.runId === "wf_peer")).toEqual([]);
    expect(store2.graphRecords.filter((r) => r.runId === "wf_peer")).toEqual([]);
  });

  it("completes a critic phase whose pass landed at the limit before its completed snapshot", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: criticRunner(phases, () => ({ verdict: "pass" })),
      createRunId: () => "wf_pass_limit",
      store,
    });
    const done = await runtime.start({ cwd: "/repo", sessionId: "sess-owner", task: "ship" });
    expect(done.status).toBe("completed");
    // Crash after verdict+write at iteration==max, before phase completed.
    await store.writeSnapshot({
      ...done.snapshot!,
      critics: { final_critic: { iterations: 3, verdict: "pass" } },
      failure: { code: "interrupted", kind: "unknown", message: "interrupted", recoverable: true, retryable: true },
      graph: {
        ...done.snapshot!.graph,
        nodes: done.snapshot!.graph.nodes.map((n) => (n.id === "phase:final_critic" ? { ...n, status: "pending" as const } : n)),
      },
      phases: done.snapshot!.phases.map((p) => (p.phase === "final_critic" ? { ...p, completedAt: undefined, status: "pending" as const } : p)),
      status: "paused",
    });
    phases.length = 0;

    const resumed = await runtime.resume({ cwd: "/repo", runId: "wf_pass_limit" });

    expect(resumed.status).toBe("completed");
    expect(phases).not.toContain("final_critic");
    expect(resumed.snapshot?.phases.find((p) => p.phase === "final_critic")?.status).toBe("completed");
    expect(
      resumed.snapshot?.graph.nodes.find((n) => n.id === "phase:final_critic")?.status,
    ).toBe("completed");
  });

  it("replays persisted fail proposals whose reopens never landed", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    let criticVerdict: "pass" | "fail" = "pass";
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: criticRunner(phases, () => ({ verdict: criticVerdict })),
      createRunId: () => "wf_pending_replay",
      store,
    });
    const done = await runtime.start({ cwd: "/repo", sessionId: "sess-owner", task: "ship" });
    expect(done.status).toBe("completed");
    // Crash after the fail verdict (with proposals) but before any reopen.
    await store.writeSnapshot({
      ...done.snapshot!,
      critics: {
        final_critic: {
          iterations: 1,
          pendingReopens: [{ nodeId: "phase:exec", reason: "rework" }],
          verdict: "fail",
        },
      },
      failure: { code: "interrupted", kind: "unknown", message: "interrupted", recoverable: true, retryable: true },
      phases: done.snapshot!.phases.map((p) => (p.phase === "final_critic" ? { ...p, completedAt: undefined, status: "pending" as const } : p)),
      status: "paused",
    });
    phases.length = 0;
    store.events.length = 0;

    const resumed = await runtime.resume({ cwd: "/repo", runId: "wf_pending_replay" });

    expect(resumed.status).toBe("completed");
    expect(phases.filter((p) => p === "exec")).toHaveLength(1);
    expect(store.events.map((e) => e.type)).toContain("node_reopened");
    expect(
      store.events.filter((e) => e.type === "critic_started").map((e) => e.payload?.iteration),
    ).toEqual([2]);
  });

  it("preserves error streaks when retrying an interrupted hold", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async (input) => {
          phases.push(input.phase);
          if (input.phase === "exec") throw new Error("node failed");
          return {
            response: input.phase === "final_critic" ? JSON.stringify({ verdict: "pass" }) : `# ${input.phase}`,
            sessionId: `sess-${input.phase}`,
          };
        },
      },
      createRunId: () => "wf_retry_streak",
      store,
    });
    const held = await runtime.start({ cwd: "/repo", sessionId: "sess-owner", task: "flaky" });
    expect(held.status).toBe("paused");
    await store.writeSnapshot({
      ...held.snapshot!,
      errorStreaks: { exec: 2 },
      failure: { ...held.snapshot!.failure!, code: "interrupted" },
    });
    phases.length = 0;

    const retried = await runtime.retry({ cwd: "/repo", runId: "wf_retry_streak" });

    expect(retried.status).toBe("paused");
    expect(phases.filter((p) => p === "exec")).toHaveLength(1);
    expect(retried.snapshot?.errorStreaks?.exec).toBe(3);
  });

  it("marks the latest run cancelled", async () => {
    const store = new MemoryWorkflowStore();
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async () => ({
          response: "unused",
          sessionId: "sess-unused",
        }),
      },
      createRunId: () => "wf_cancel",
      now: () => new Date("2026-05-05T00:00:00Z"),
      store,
    });

    await store.writeSnapshot({
      activities: [
        {
          activityId: "act-exec",
          inputArtifactPaths: [],
          kind: "agent_session",
          nodeId: "phase:clarify",
          outputArtifactPaths: [],
          phase: "clarify",
          startedAt: "2026-05-05T00:00:00.000Z",
          status: "active",
        },
      ],
      artifacts: [],
      createdAt: "2026-05-05T00:00:00.000Z",
      cwd: "/repo",
      graph: {
        edges: [],
        nodes: [
          {
            dependsOn: [],
            id: "phase:clarify",
            kind: "phase",
            phase: "clarify",
            status: "active",
            title: "Clarify",
          },
        ],
      },
      kind: "expert",
      phaseOrder: ["clarify"],
      phases: [
        {
          activityId: "act-exec",
          phase: "clarify",
          status: "active",
        },
      ],
      runId: "wf_cancel",
      schemaVersion: 1,
      status: "running",
      strategy: DEFAULT_EXPERT_WORKFLOW_STRATEGY,
      task: "work",
      updatedAt: "2026-05-05T00:00:00.000Z",
    });

    const result = await runtime.cancel({
      cwd: "/repo",
    });

    expect(result.status).toBe("cancelled");
    const cancelled = await store.readRun("wf_cancel");
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.graph.nodes[0]?.status).toBe("cancelled");
    expect(cancelled?.phases[0]?.status).toBe("cancelled");
    expect(cancelled?.activities[0]?.status).toBe("cancelled");
    expect(store.graphRecords.some((record) => record.recordType === "op")).toBe(true);
  });

  it("does not hold a run whose foreign owner PID is still alive", async () => {
    const store = new MemoryWorkflowStore();
    await store.writeSnapshot({
      ...makeRunningSnapshot("wf_live", "sess-prev", "2026-05-05T00:00:01.000Z"),
      ownerPid: 424242,
    });
    await expect(
      holdInterruptedWorkflowRuns({
        cwd: "/repo",
        isProcessAlive: () => true,
        sessionId: "sess-new",
        store,
      }),
    ).resolves.toEqual([]);
    expect(store.snapshots.get("wf_live")?.status).toBe("running");
    await expect(
      holdInterruptedWorkflowRuns({
        cwd: "/repo",
        isProcessAlive: () => false,
        sessionId: "sess-new",
        store,
      }),
    ).resolves.toEqual(["wf_live"]);
  });

  it("fails safe without CAS instead of a non-atomic read-compare-write", async () => {
    const store = new MemoryWorkflowStore();
    await store.writeSnapshot(makeRunningSnapshot("wf_nocas", "sess-prev", "2026-05-05T00:00:01.000Z"));
    (store as { writeSnapshotIfUnchanged?: unknown }).writeSnapshotIfUnchanged = undefined;
    await expect(
      holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-new", store }),
    ).resolves.toEqual([]);
    expect(store.snapshots.get("wf_nocas")?.status).toBe("running");
  });

  it("recovers audit records lost after the hold CAS committed", async () => {
    const store = new MemoryWorkflowStore();
    await store.writeSnapshot(makeRunningSnapshot("wf_audit", "sess-prev", "2026-05-05T00:00:01.000Z"));
    await holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-new", store });
    // Crash after the CAS commit but before the audit appends landed.
    store.events.length = 0;
    store.graphRecords.length = 0;
    await expect(
      holdInterruptedWorkflowRuns({ cwd: "/repo", sessionId: "sess-new", store }),
    ).resolves.toEqual(["wf_audit"]);
    expect(store.snapshots.get("wf_audit")?.status).toBe("paused");
    expect(store.events.some((e) => e.type === "workflow_paused")).toBe(true);
  });

  it("keeps critics and errorStreaks absent on a plain failure pause", async () => {
    const store = new MemoryWorkflowStore();
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: {
        run: async () => {
          throw new Error("boom");
        },
      },
      createRunId: () => "wf_plain_pause",
      store,
    });
    const paused = await runtime.start({ cwd: "/repo", task: "fail fast" });
    expect(paused.status).toBe("paused");
    expect(paused.snapshot?.critics).toBeUndefined();
    expect(paused.snapshot?.errorStreaks).toBeUndefined();
  });

  it("does not count an unrelated pending node as a replayed reopen", async () => {
    const store = new MemoryWorkflowStore();
    const phases: string[] = [];
    const runtime = new ExpertWorkflowRuntime({
      agentRunner: criticRunner(phases, () => ({ verdict: "pass" })),
      createRunId: () => "wf_unrelated_pending",
      store,
    });
    const done = await runtime.start({ cwd: "/repo", sessionId: "sess-owner", task: "ship" });
    await store.writeSnapshot({
      ...done.snapshot!,
      critics: {
        final_critic: {
          iterations: 1,
          pendingReopens: [
            { nodeId: "phase:clarify", reason: "rework" },
            { nodeId: "phase:clarify", reason: "rework" },
          ],
          verdict: "fail",
        },
      },
      failure: { code: "interrupted", kind: "unknown", message: "interrupted", recoverable: true, retryable: true },
      graph: {
        ...done.snapshot!.graph,
        nodes: done.snapshot!.graph.nodes.map((n) =>
          n.id === "phase:clarify" ? { ...n, error: undefined, reopenAttempts: undefined, status: "pending" as const } : n,
        ),
      },
      phases: done.snapshot!.phases.map((p) =>
        p.phase === "final_critic" ? { ...p, completedAt: undefined, status: "pending" as const } : p,
      ),
      status: "paused",
    });
    phases.length = 0;
    store.events.length = 0;

    const resumed = await runtime.resume({ cwd: "/repo", runId: "wf_unrelated_pending" });

    expect(resumed.status).toBe("paused");
    expect(store.events.some((e) => e.type === "node_reopened")).toBe(false);
    expect(phases).not.toContain("final_critic");
  });
});
