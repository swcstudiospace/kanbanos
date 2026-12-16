# Source Inventory — W1 [SPE-48431]

| Source          | Searched                                                                                                                  | Result                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Omp (providers) | repo grep `github.com.*omp`, `oh-my-pi`; root listing                                                                     | Not Found — need exact URL + licence (Q3)   |
| USSR Toolkit    | repo grep `USSR`, `ussr-toolkit`                                                                                          | Not Found — need inventory + clearance (Q4) |
| Ultrathink      | repo grep; exists as OMP plugin/skill on host (`/root/.omp/agent/ultrathink/`, unreachable from realm: permission denied) | Host-only — need path/contract export (Q8)  |
| Swarm (A01)     | repo grep; exists as host agent skills (`~/.agents/skills/a01-*`), unreachable from realm                                 | Host-only (Q8)                              |
| Substrate       | repo grep; host resources not in workspace snapshot                                                                       | Not Found (Q5/Q8)                           |
| Realm           | repo grep; no in-repo contract found                                                                                      | Not Found (Q8)                              |
| Core            | no distinct Core project in repo; nearest analogues: apps/zcode-cli/packages/core, gsd-core on host                       | Ambiguous (Q8)                              |

Rule: nothing above is invented into a contract. Each Not Found blocks only its dependent wave (see HITL-DECISIONS.md).
