# Duet MCP connector: contract and acceptance scenarios

Owner module: `packages/duet-connector` (`@kanbanos/duet-connector`). Plan: the "Claude Duet connector plan" doc, decisions as answered on 2026-12-21: Duet reaches the server on the VPS, one combined server, read and write tools, a new package in kanbanos.

## Product rules

1. One MCP server exposes curated tools from Substrate, Swarm and Core (gsd-pstack). Ultrathink keeps its own hosted connector and is not wrapped here. Realm is not in this build; its tools wait for a live sandbox.
2. The server runs on the VPS next to the repositories. Duet connects over HTTP with a bearer token, or over stdio when a host starts the process locally.
3. Every tool names its module and its risk in its description. Read tools carry `readOnlyHint: true`. Write tools carry `readOnlyHint: false` and never run without the caller's arguments.
4. Repository paths are never trusted. A tool that touches a repository accepts only a path whose real location sits under one of the roots in `DUET_REPO_ROOTS`. A file a script reads (`changed_file`) must be a regular file whose real location sits inside that repository.
5. A missing backend degrades one module, never the server. A module with no configured root or token reports `unavailable` with the variable it needs; its tools stay listed and return an error result.
6. Secrets never leave the server. `SUBSTRATE_TOKEN` and `DUET_MCP_TOKEN` are read from the environment, never echoed in results, logs or tool descriptions. Child processes do not inherit either token.
7. Substrate tools are proxied by name to `substrate-mcp`. Their input schemas come from the upstream `tools/list`. The server adds no memory gate or lease logic of its own; substrate enforces its own rules.
8. Swarm and Core tools run their existing Python scripts as child processes with a fixed argument vector, a timeout and a 256 KiB output cap. No shell is involved.
9. Script output is judged by exit code and stdout. Exit 0 is a result. Exit 1 is a findings report: the result stays a success, and the text says so. Any other exit code, a timeout, output past the cap, or exit 1 with no stdout (a crash, such as a failed import) is an error result. A structured tool whose script does not print exactly one JSON object is an error result.
10. Swarm gate verdicts (`qa_gate`, `rev_gate`, `sec_gate`, `rel_plan`), `swarm_run`, and every Realm and Ultrathink ship tool stay out of this server.

## Tool catalog (version 1: 30 tools)

Reads: 20 (12 substrate, 3 swarm, 5 core). Writes: 10 (9 substrate, 1 swarm).

| Name | Module | Kind | Backend |
| --- | --- | --- | --- |
| `memory_brief`, `memory_search`, `memory_recall`, `docs_search`, `events_query`, `events_verify`, `graph_get`, `graph_frontier`, `graph_health`, `coord_drift_scan`, `coord_handoff_verify`, `loop_health` | substrate | read | substrate-mcp proxy |
| `events_emit`, `graph_claim`, `graph_heartbeat`, `graph_release`, `graph_complete`, `coord_handoff`, `memory_write`, `htil_ask`, `htil_answer` | substrate | write | substrate-mcp proxy |
| `swarm_status` | swarm | read | `scripts/orch_status.py --repo <repo> --json` |
| `swarm_live` | swarm | read | `scripts/swarm_live.py --repo <repo> --json` |
| `swarm_receipt_export` | swarm | read | `scripts/receipt_export.py --repo <repo> --json` |
| `swarm_plan` | swarm | write | `scripts/orch_plan.py --repo <repo> --brief-text <brief> --pattern <p> --risk-class <r> --json` |
| `gsd_planning_health` | core | read | `omp-plugin/scripts/planning_health.py --root <repo>` |
| `gsd_planning_stats` | core | read | `omp-plugin/scripts/planning_stats.py --root <repo>` |
| `gsd_progress_report` | core | read | `omp-plugin/scripts/progress_report.py --root <repo>` |
| `gsd_milestone_close_check` | core | read | `omp-plugin/scripts/milestone_close_check.py --root <repo>` |
| `gsd_blast_radius_scan` | core | read | `omp-plugin/scripts/blast_radius_scan.py --root <repo> --changed <changed_file>` |

The core scripts print one JSON object, on findings too. The swarm scripts print one JSON object under `--json`.

Deferred, not in version 1:

- `gsd_verification_map_check`: its `--root` is a skills tree (every skill must have a trigger, an evidence rule and a done check), not a repository. It returns when it gets its own `skills_dir` input, checked the same way as `changed_file`.
- `arch_cycle_check`, `be_route_collision` (swarm registry lane tools): their inputs need a graph and a route list that this version does not collect.

## Configuration

| Variable | Required for | Meaning |
| --- | --- | --- |
| `DUET_MCP_TOKEN` | HTTP mode | Bearer token that Duet presents. Compared in constant time. |
| `DUET_MCP_PORT`, `DUET_MCP_HOST` | HTTP mode | Defaults `7450` and `127.0.0.1`. TLS terminates at a reverse proxy. |
| `DUET_REPO_ROOTS` | all repo tools | Colon-separated absolute directories. A repo argument must resolve inside one of them. |
| `SUBSTRATE_MCP_URL` | substrate module | Defaults to `http://127.0.0.1:7410/mcp`. |
| `SUBSTRATE_TOKEN` | substrate module | Bearer token for substrate-mcp. Never printed. |
| `SWARM_ROOT` | swarm module | Absolute path of the swarm checkout. The swarm scripts import its native extension `swarm._native`, which must be built on the host. |
| `GSD_PSTACK_ROOT` | core module | Absolute path of the gsd-pstack checkout. |
| `PYTHON_BIN` | script modules | Defaults to `python3`. |

## Acceptance scenarios

| # | Scenario | Test file |
| --- | --- | --- |
| 1 | Server lists exactly the 30 version-1 tool names when every module is configured | `test/server.test.ts` |
| 2 | A module without its variable lists its tools and returns an error result on call | `test/server.test.ts` |
| 3 | A repo path outside `DUET_REPO_ROOTS` is refused before any process starts | `test/paths.test.ts`, `test/scripts.test.ts` |
| 4 | A symlink that escapes a root is refused | `test/paths.test.ts` |
| 5 | A script run over the output cap returns a truncation error, not partial JSON | `test/exec.test.ts`, `test/scripts.test.ts` |
| 6 | A script that exceeds its timeout is killed and reported | `test/exec.test.ts`, `test/scripts.test.ts` |
| 7 | Substrate proxy forwards name and arguments unchanged and returns the upstream result | `test/substrate.test.ts` |
| 8 | Substrate tools absent from the allowlist are never forwarded | `test/substrate.test.ts` |
| 9 | HTTP mode refuses a missing or wrong bearer token with 401 | `test/http.test.ts` |
| 10 | Streamable HTTP and the in-memory protocol both answer `tools/list` through the MCP client. Stdio is not covered by an automated test in version 1. | `test/http.test.ts`, `test/server.test.ts` |
| 11 | No secret value appears in any tool result or error text, and no child process receives a bearer token | `test/exec.test.ts`, `test/scripts.test.ts`, `test/substrate.test.ts`, `test/server.test.ts` |
| 12 | A changed-paths file outside the repository is refused before any process starts, including through a symlink | `test/paths.test.ts`, `test/scripts.test.ts` |
| 13 | Exit 1 with no stdout is an error; exit 1 with a JSON report is findings; a JSON array or scalar is an error for a structured tool | `test/scripts.test.ts` |

The flags of the swarm and core scripts were checked against the checkouts on 2026-12-21. The swarm scripts ran with `SWARM_PURE_PYTHON=1` because this sandbox cannot build `swarm._native`; the VPS must build it before `swarm_*` tools return results.

## Out of scope

Realm tools, Ultrathink ship, swarm gates, `swarm_run`, OAuth, Duet-side registration, deployment to the VPS, and any change inside `connectors/*`.
