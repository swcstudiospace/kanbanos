# USSR Toolkit Reconciliation Matrix — draft [SPE-48400][SPE-48435]

Inventory sources (union + dedupe by tool name at execution):

- S1 gsd-pstack omp-plugin/registry/tools.json — 42 suite tools (rows below). Licence AGPL-3.0-only © Spectrum Web Co.
- S2 agent-swarm agents.json registered_tools — 30 agents × 10–15 tools (capability_policy). Licence AGPL.
- S3 Implementations: agent-swarm swarm/tools/aNN*tools.py (+shared*\*), gsd-pstack plugins/ + core_app/.
  Status: INVENTORIED = name/source located; registration + tests required for DONE. Permission: side-effecting tools deny-by-default behind capability declarations (Wave 5 registry framework).

## S1 — omp-plugin suite tools (42)

| Tool              | Source                            | Status      |
| ----------------- | --------------------------------- | ----------- |
| ralph-milestone   | omp-plugin/registry/tools.json:14 | INVENTORIED |
| ralph-exec        | tools.json:39                     | INVENTORIED |
| verify-uat        | tools.json:64                     | INVENTORIED |
| execute-wave      | tools.json:88                     | INVENTORIED |
| ci-ship           | tools.json:113                    | INVENTORIED |
| quick-fanout      | tools.json:141                    | INVENTORIED |
| review-fix        | tools.json:166                    | INVENTORIED |
| ralph-debug       | tools.json:193                    | INVENTORIED |
| lifecycle         | tools.json:218                    | INVENTORIED |
| plan-forge        | tools.json:243                    | INVENTORIED |
| workbook-select   | tools.json:268                    | INVENTORIED |
| audit-sweep       | tools.json:293                    | INVENTORIED |
| secure-gate       | tools.json:317                    | INVENTORIED |
| docs-verify       | tools.json:341                    | INVENTORIED |
| resume-pickup     | tools.json:366                    | INVENTORIED |
| spec-sharpen      | tools.json:393                    | INVENTORIED |
| learn-close       | tools.json:420                    | INVENTORIED |
| code-review-deep  | tools.json:449                    | INVENTORIED |
| eval-audit        | tools.json:476                    | INVENTORIED |
| phase-undo        | tools.json:502                    | INVENTORIED |
| compat-pass       | tools.json:539                    | INVENTORIED |
| spike-prototype   | tools.json:565                    | INVENTORIED |
| ui-contract       | tools.json:592                    | INVENTORIED |
| ui-review-loop    | tools.json:620                    | INVENTORIED |
| statechart-verify | tools.json:662                    | INVENTORIED |
| verify-forge      | tools.json:697                    | INVENTORIED |
| plugin-forge      | tools.json:739                    | INVENTORIED |
| plugin-review     | tools.json:774                    | INVENTORIED |
| planning-health   | tools.json:819                    | INVENTORIED |
| roadmap-crud      | tools.json:845                    | INVENTORIED |
| uat-test-plan     | tools.json:872                    | INVENTORIED |
| ai-spec-check     | tools.json:899                    | INVENTORIED |
| capture-queue     | tools.json:925                    | INVENTORIED |
| graphify-lite     | tools.json:951                    | INVENTORIED |
| discuss-forge     | tools.json:978                    | INVENTORIED |
| cursor-sdk-scan   | tools.json:1006                   | INVENTORIED |
| harness-drift     | tools.json:1032                   | INVENTORIED |
| cli-agent-lint    | tools.json:1058                   | INVENTORIED |
| teamkit-gates     | tools.json:1084                   | INVENTORIED |
| advisor-consult   | tools.json:1111                   | INVENTORIED |
| thermo-review     | tools.json:1138                   | INVENTORIED |
| canvas-packet     | tools.json:1165                   | INVENTORIED |

## S2/S3 — agent-swarm tools

Per-agent registered_tools in agents.json (30 arrays, lines 3893..81357 sampled); implementations swarm/tools/a01_tools.py..a30_tools.py + shared_handover/shared_runtime/shared_pool/support.py. Execution: enumerate names from agents.json via host jq/python, dedupe vs S1, one row per unique tool with owner agent + implementation file. Count reconciliation required before DONE claim.

## Registration target (Wave 5/6)

Base runtime registry = apps/zcode-cli/packages/core/src/tool/registry.ts (createToolRegistry seam traced in tmp-CONTRACT-TRACES.md). Per-tool DONE: documented name/purpose/IO contract, licence, permission requirements, error behavior, audit entry, invocation test. Zero silently-absent tools.
