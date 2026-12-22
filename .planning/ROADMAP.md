# ROADMAP — Autonogrammer upgrade

Source of sequencing: Ultrathink graph ut-026acdbc5d-8af00c64, synthesize node SPE-48379 (Waves 1–9). No prior ROADMAP existed in repo (n1 audit). HITL Q1–Q4 confirmed by user 2026-12-14; Q5–Q12 adopted defaults. Missing inputs: Omp repo URL (Q3), USSR inventory (Q4) — referenced by user but not yet present in message/workspace.

| Wave | Content                                                                                                   | Linear                | Gate                | Status                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------- | --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | HITL register, repo audit, source inventory                                                               | SPE-48430/48372/48431 | Q1–Q12 recorded     | Done (realm artifacts tmp-HITL-DECISIONS.md, tmp-n1-repo-audit.md, tmp-source-inventory.md)                                                                                                                                                                                                                                                                                                                                           |
| 2    | File-ownership map + contracts                                                                            | SPE-48432             | W1 evidence         | Done (tmp-FILE-OWNERSHIP.md, tmp-CONTRACT-TRACES.md)                                                                                                                                                                                                                                                                                                                                                                                  |
| 3    | Rebrand sweep, logo, LICENSE, README banner                                                               | SPE-48433             | Q1, Q11             | In progress: logo/banner SVG + LICENSE draft + README/README.en/CONTEXT heads + package.json identity landed (hash-verified); LICENSE notice and NOTICE.md aligned to AGPL-3.0-only with Spectrum Web Co holder (realm, 2026-12-15, verified); package.json already AGPL-3.0-only. Host: icon binaries (exec cannot write the workspace; targets and method in tmp-REALM-STATUS-2026-12-15.md), full sweep (tmp-REBRAND-EXECUTION.md) |
| 4    | Core foundation                                                                                           | SPE-48434             | Q8                  | Pending (host)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 5    | Auth, Substrate, pairing, Ultrathink, Realm, Swarm, Poteto, providers, USSR registry (parallel, disjoint) | SPE-48434             | Q5–Q8               | Pending (host)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 6    | Migration, Omp providers, USSR tools, Bot Mode foundation                                                 | SPE-48435             | Q3, Q4, Q7, Q9      | Inputs resolved by evidence (oh-my-pi MIT; USSR registries). 15 unverified realm drafts exist (13 in packages/provider-node, 2 in apps/zcode-cli core tool); unregistered, must be finished with tests or moved out of typecheck before merge (tmp-REALM-STATUS-2026-12-15.md). Host execution required.                                                                                                                              |
| 7    | Composition wiring (native by default)                                                                    | SPE-48436             | W5+W6               | Pending (host). Boot contract: specs/five-tools-boot-runtime.md (eager, HITL 2026-12-15); tools not yet in repo, so port (W5–6) precedes wiring                                                                                                                                                                                                                                                                                       |
| 8    | Matrices, acceptance evidence, docs                                                                       | SPE-48378             | Q2 rubric           | Register drafted (tmp-EVIDENCE-REGISTER.md): E3/E20 Pass, E2/E16 Partial, rest Blocked                                                                                                                                                                                                                                                                                                                                                |
| 9    | Tracker sync, STATE/ROADMAP closeout, ship to Main                                                        | SPE-48436             | Green CI + 5/5 (Q2) | Pending (host;kickoff/ship unreachable in realm)                                                                                                                                                                                                                                                                                                                                                                                      |

Merge rule: PR to Main only, all checks green, 5/5 evidenced per Q2. Never bypass. Realm artifacts are root-staged tmp-\*.md (realm denies .planning/ creation) — move into .planning/ on host commit.

## Addendum — Omp → Muse takeover (2026-12-17)

The Omp session that was executing work in this repo died on a 429 at 03:34 AEDT 2026-12-17; Muse continued it as a separate four-wave takeover (this addendum only — the Autonogrammer-upgrade record above is untouched). Full record: `.planning/phases/01-takeover/takeover-summary.md`; current position: `.planning/STATE.md`.

| Wave | Content                                                                                                                                              | Gate result                                                                                                                  | Status |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1    | Connectors (PR #2)                                                                                                                                   | 5/5 + green CI, merged `b0f7a405`                                                                                            | Done   |
| 2    | Auth package (PR #5), provider catalog (PR #6), registry wiring (PR #7); umbrella PR #3 closed as superseded (diff over the review tool 512 KiB cap) | Each 5/5 + green CI; merged `8ca8d432` / `c3c3220d` / `8582c21f`; post-merge main CI success                                 | Done   |
| 3    | Onboarding spec verbatim from the dead session record (PR #4)                                                                                        | Owner ruled 2026-12-17: amend the spec to match the code, then gate normally; amended spec 5/5 + green CI, merged `7daff3bd` | Done   |
| 4    | Boot / Realm / Zai lanes from the dead author briefs                                                                                                 | Each lane 5/5 + green CI; merged `e0d36fc5` / `3f60ac0f` / `16234639`; post-merge main CI success                            | Done   |

---

# Milestone v2.0 — Control Centre & Toolkit Boot

Commissioned 2026-12-19. Source: Ultrathink session dbc07c0c-57be-4591-99f7-ede4a13c5535 (graph `ut-dbc07c0c`), HITL rulings 2026-12-19 recorded in STATE.md. Tracker: Linear SPE-52279 (Task) → phase issues → unit sub-issues, mirrored in Notion (Agent Task Graph). Merge gate (owner ruling): every PR merges to main with all CI checks green (legacy-names, typecheck, lint, architecture, connectors); no review gate.

## Overview

Import every live oh-my-pi provider with first-boot onboarding; auto-load Core, Ultrathink, Substrate, Swarm and Realm at boot (all toggleable by slash command; Core routes every prompt without a slash); Swarm roster plus Rust/Elixir runtime reach; Substrate per-session attach with auto (pausable) steering; an Agentic Kanban Control Centre.

## Phases

- [ ] **Phase 2: Contracts, specs & quality baseline** - Spec-first foundation: typed protocol messages, toggleable connector contract, specs for provider onboarding / five-tool boot (Core) / board, catalog auth-kind discriminator, CLI quality baseline.
- [ ] **Phase 3: Five-tool boot runtime, toggles & Core routing** - Core, Ultrathink, Substrate, Swarm, Realm load eagerly at boot without blocking the window; per-tool state; slash-command toggles for all five; Core intent-routes every prompt without a slash command.
- [ ] **Phase 4: Provider import completion (all live oh-my-pi providers)** - Import every remaining live oh-my-pi provider (OAuth-code/PKCE, device-code, cloud-credential, custom multi-field, local/optional-key); all enabled per owner ruling; credentials never logged.
- [ ] **Phase 5: First-boot provider onboarding UI** - Skippable first-boot provider onboarding (second layer in OnboardingDialog), search, auth-kind sub-forms, all states, a11y, i18n, re-entry from settings; onboardingRecord v3 migration.
- [ ] **Phase 6: Swarm roster, runtime reach & Substrate session attach** - All 30 Swarm agents + swarm\_\* tools/skills callable as subagents; Rust/Elixir runtime (gsd-nif Phoenix loopback) supervised and reachable; Substrate attaches to every session as an Agent with auto Live Session Steering (pausable).
- [ ] **Phase 7: Agentic Kanban Control Centre** - Board main view with columns derived from live session state, session-per-task cards, expanded Task window (recap, timeline, Issues/Sub-Issues), two-way Linear/Notion issue source.
- [ ] **Phase 8: Hardening, E2E/CUA & milestone closeout** - E2E/CUA for onboarding, boot degradation, toggle round-trip, board states; docs; milestone audit; main CI green.

## Phase Details

### Phase 2: Contracts, specs & quality baseline

**Goal**: Spec-first foundation: typed protocol messages, toggleable connector contract, specs for provider onboarding / five-tool boot (Core) / board, catalog auth-kind discriminator, CLI quality baseline.
**Depends on**: Nothing (first phase)
**Requirements**: [U0a, U0b, U0c, Q1]
**Success Criteria** (what must be TRUE):

1. U0a: Protocol and connector contract: typed tool-state/toggle/roster/steering/provider-login/board messages; connectors contract defaultEnabled/userToggleable replacing builtin:true/removable:false
2. U0b: Specs: provider-onboarding, five-tools-boot-runtime amendment (Core replaces Poteto, all five toggleable, Core every-prompt routing, auto steering with pause), agentic-kanban-board
3. U0c: Catalog auth-kind discriminator + record inception/yolo-auto as excluded; API-key tier output byte-identical
4. Q1: Quality baseline: fix apps/kanbanos-cli cli.unit.test.ts TS2741, stabilise process-provider-registry-runtime flaky test, retire stale auto-update-source-security-smoke, ensure CLI is in the typecheck gate
   **Plans**: 4 plans

Plans:

- [x] 02-01: U0a — SPE-52287 — files: packages/shared/src/kanbanos-protocol/index.ts, packages/connectors/src/contract.ts — merged PR #14
- [x] 02-02: U0b — SPE-52289 — files: specs/provider-onboarding.md, specs/five-tools-boot-runtime.md, specs/agentic-kanban-board.md — merged PR #14
- [x] 02-03: U0c — SPE-52291 — files: config/provider/gen-provider-catalog.mjs, config/provider/omp-catalog.report.md — merged PR #28 (auth-kind ledger omp-provider-coverage.generated.json; inception/yolo-auto recorded as excluded; API-key tier output byte-identical)
- [ ] 02-04: Q1 — SPE-52290 — files: apps/kanbanos-cli, package.json, packages/desktop/scripts — OPEN PR #103 (quality baseline fixes: TS2741 literal, registry-runtime poll rewrite, retire stale auto-update smoke script); unticked until merged

### Phase 3: Five-tool boot runtime, toggles & Core routing

**Goal**: Core, Ultrathink, Substrate, Swarm, Realm load eagerly at boot without blocking the window; per-tool state; slash-command toggles for all five; Core intent-routes every prompt without a slash command.
**Depends on**: Phase 2
**Requirements**: [U1a, U3c, U5d]
**Success Criteria** (what must be TRUE):

1. U1a: CLI five-tool supervisor: concurrent starts, timeout/backoff, idle/starting/ready/unavailable/failed state machine, persisted toggle override
2. U3c: Toggle surface is the Settings switch (connector-native realm-on/off and ultrathink-on/off unchanged); Core router every prompt, visible, disable-able and Core router (every prompt, visible disable-able record); Ultrathink via control.json with kanbanos host id; Realm to KANBANOS_REALM without widening policy
3. U5d: Desktop relay + renderer tool-status UI: non-awaited startFiveTools() at app.whenReady, per-tool status and toggles
   **Plans**: 3 plans

Plans:

- [x] 03-01: U1a — SPE-52288 — files: apps/kanbanos-cli/packages/bootstrap/src/connectors-boot/index.ts, kanbanos-protocol-entrypoint.ts, packages/connectors/src/supervisor/\* — protocol half merged PR #19 (`toolkit/snapshot`, `toolkit/toggle`, connector status codes, toolkit state mapper); eager supervisor/backoff pending — supervisor/backoff merged PR #24 (failing probes retried after 2 s doubling to the 30 s cadence)
- [ ] 03-02: U3c — SPE-52295 — files: packages/connectors/src/commands/\*, CLI UserPromptSubmit hook seam — Core prompt router merged PR #22 (internal UserPromptSubmit hook via `AgentRuntimeDeps.internalHooks`, visible hook row); no `/toolkit` composer command or per-tool aliases (Settings switch is the toggle surface) — OPEN PR #104 (SPE-52295: KANBANOS_REALM routing + Ultrathink host-id overlay, the U3c leftovers); unticked until merged
- [x] 03-03: U5d — SPE-52296 — Settings switches + Host replay merged PR #21; — files: packages/desktop/src/main/index.ts, packages/ui/src/settings/ToolStatus\*

### Phase 4: Provider import completion (all live oh-my-pi providers)

**Goal**: Import every remaining live oh-my-pi provider (OAuth-code/PKCE, device-code, cloud-credential, custom multi-field, local/optional-key); all enabled per owner ruling; credentials never logged.
**Depends on**: Phase 2
**Requirements**: [U1b, U2a, U2b, U2c, U2d, U5b]
**Success Criteria** (what must be TRUE):

1. U1b: Credential store multi-field extension, shared device-code poller (cancel/expiry/slow_down), redaction helpers, no-token-logging CI grep gate
2. U2a: Slice S1 device-code: github-copilot, gitlab-duo, gitlab-duo-agent, qwen-portal
3. U2b: Slice S2 OAuth-code/PKCE: cursor, devin, openai-codex, xai-oauth, google-ai-ultra, antigravity-cli, muse-code (loopback callback bound to initiating window + manual paste)
4. U2c: Slice S3 custom multi-field: cloudflare-ai-gateway, cloudflare-workers-ai, kilo, mistral, snowflake
5. U2d: Slice S4 cloud + optional-key/local: amazon-bedrock, google-vertex, bedrock-mantle, local, web
6. U5b: Catalog regeneration + completeness check failing when a live omp provider is neither present nor excluded
   **Plans**: 6 plans

Plans:

- [x] 04-01: U1b — SPE-52292 — files: packages/auth/src/\*, credential store module — guard merged PR #16 (multi-field credentials, device poller, PKCE and loopback already existed in packages/auth)
- [ ] 04-02: U2a — SPE-52294 — files: new auth-hook + catalog fragments — PARTIAL, PR #40: qwen-portal imported as an API-key provider (Tier-D policy now excludes only non-api-key logins; 39 generated / 20 login-required). Open: github-copilot, gitlab-duo, gitlab-duo-agent, muse-code, xai-oauth login flows — PR #44: generated declarative login rules for all 20 login-required providers (config/provider/omp-provider-login.generated.json) + providerLoginRules classification; owner ruling 2026-12-20: import ALL oh-my-pi providers (device-code, oauth-code, custom, cloud, keyless); next: login engine slices. — PR #46: ProviderLoginEngine for declarative device-code and oauth-code flows in packages/auth (loopback or manual-paste callback, PKCE/state, single poll attempt, idempotent terminal results, lazy sweep); next: protocol handlers provider/loginBegin|loginPoll|loginCancel|validate + generated-rule mapping. — PR #49: declarativeProviderLoginFlow maps the generated rules to the engine flow config or refuses with hook/keyless/missing-field. — PRs #51/#52/#53/#54: provider/login\* protocol methods + contracts, bootstrap handlers + providerLogin port wired to ProviderLoginEngine with shared credential-store sink, login rules shipped with the build, provider/loginCatalog. — PR #75 annotated as merged (github-copilot declarative device-code login; login-only, copilot custom headers/model wire not generatable — a `--require-complete` exclusion; merge commit not cited in this diff — verify on origin/main before relying on it) — PR #84 annotated as merged (gitlab-duo-agent model client via duo token exchange; merge commit not cited in this diff — verify on origin/main before relying on it). Unticked: copilot headers remain open (see STATE Position 2026-12-22)
- [ ] 04-03: U2b — SPE-52293 — files: new auth-hook + catalog fragments — PARTIAL (merged on origin/main): PR #72 codex oauth login, PR #76 cursor login, PR #77 devin login, PR #86 codex model client, PR #88 snowflake/codex token refresh. Unticked: cursor/devin agent APIs are `--require-complete` exclusions (PR #76 cursor-agent protobuf wire not generatable; PR #77 devin-agent protobuf wire blocked); remaining slice providers not evidenced complete here
- [ ] 04-04: U2c — SPE-52298 — files: new auth-hook + catalog fragments — PARTIAL (merged on origin/main): PR #66 kilo login, PR #68 mistral login, PR #69 snowflake login, PR #80 cloudflare-ai-gateway credential-entry login, PR #82 cloudflare-workers-ai credential-entry login, PR #88 token refresh. Unticked: workers-ai wire blocked (PR #82 login-only; `--require-complete` exclusion)
- [ ] 04-05: U2d — SPE-52297 — files: new auth-hook + catalog fragments — PARTIAL (merged on origin/main): PR #83 bedrock-mantle credential-entry login usable end to end. Unticked: OPEN PR #108 (5 wire kinds in diff, ProviderApiType enum 7 -> 12 — `azure-openai-responses` + `ollama-chat` named in its stale PR title, plus bedrock/vertex kinds and a fifth kind in the diff; title understates scope, see 04-07) and OPEN PR #106 (local keyless provider UI) are unmerged
- [x] 04-06: U5b — SPE-52301 — files: generated catalog, config/provider/omp-catalog.report.md, check script — merged PR #28; `check:provider-catalog --require-complete` is not enabled in CI because 21 login-required providers (S1–S4) are not imported yet — reconcile note 2026-12-22: `--require-complete` still not enabled; remaining exclusions are cursor/devin agent APIs, copilot custom headers, and workers-ai wire (STATE Position 2026-12-22)
- [ ] 04-07: U2e — SPE-53329 — provider wire kinds — **SCOPE FLAG: OPEN PR #108 is titled `azure-openai-responses + ollama-chat wire kinds` (2 kinds) but its diff adds 5 kinds (ProviderApiType enum 7 -> 12), including bedrock/vertex kinds not named in the title — title is stale; track SPE-53329 scope as the 5 kinds in the diff, not the 2 in the title** (spec-first, HITL `wire_kinds_plus_hooks`); unticked until merged

### Phase 5: First-boot provider onboarding UI

**Goal**: Skippable first-boot provider onboarding (second layer in OnboardingDialog), search, auth-kind sub-forms, all states, a11y, i18n, re-entry from settings; onboardingRecord v3 migration.
**Depends on**: Phase 2, Phase 4 (catalog)
**Requirements**: [U1c, U5a]
**Success Criteria** (what must be TRUE):

1. U1c: onboardingRecord v3: additive providers status + partial flag, v2 migration marks configured users completed
2. U5a: Onboarding provider step UI with curated list, search, per-auth-kind forms, loading/empty/validating/invalid/offline/partial states, a11y, onboarding.providers.\* i18n, settings re-entry
   **Plans**: 2 plans

Plans:

- [x] 05-01: U1c — SPE-52299 — files: packages/shared/src/onboardingRecord.ts, packages/services/src/onboarding/onboardingRecordService.ts — merged PR #25 as an additive optional `providers` field on the v2 record (no version bump; renderer derives absence from provider availability)
- [ ] 05-02: U5a — SPE-52300 — files: packages/ui/src/onboarding/OnboardingDialog.tsx, packages/ui/src/onboarding/providers/\*, packages/ui/src/settings/ModelProviderSection.tsx, locales — PARTIAL, PR #29: searchable all-API-key-providers step at first boot (WelcomeScreen) and gate change (any usable provider satisfies it, owner ruling). Open: other auth kinds, provider/validate before saving, skipped/partial status and Settings resume, search in the Settings picker — PR #31: search in the Settings provider picker and skipped/completed status recorded from both login entry and Settings save — PRs #55/#56: ProviderLoginForm (device-code / oauth-code manual paste) + ProviderLoginSection in first-boot onboarding and Settings provider picker. — OPEN PR #106 (keyless local provider sub-form in onboarding, SPE-52297); unticked until merged

### Phase 6: Swarm roster, runtime reach & Substrate session attach

**Goal**: All 30 Swarm agents + swarm\_\* tools/skills callable as subagents; Rust/Elixir runtime (gsd-nif Phoenix loopback) supervised and reachable; Substrate attaches to every session as an Agent with auto Live Session Steering (pausable).
**Depends on**: Phase 3
**Requirements**: [U3a, U3b]
**Success Criteria** (what must be TRUE):

1. U3a: Swarm roster loader, Phoenix loopback supervision 127.0.0.1:4041 with per-boot bearer + port-collision fallback, swarm\_\* tools exposed, drain-on-off
2. U3b: Substrate attach: idempotent non-blocking SessionStart hook, merged MCP entry for 127.0.0.1:7410, credentials-missing state, auto steering with pause control
   **Plans**: 2 plans

Plans:

- [ ] 06-01: U3a — SPE-52302 — files: packages/connectors/src/swarm/\* — roster loader merged PR #17; Phoenix supervision + swarm\_\* exposure pending — BLOCKED on contract: the pinned connectors checkouts (connectors/swarm, connectors/core at connectors.lock.json) contain no Phoenix/NIF loopback definition (no 4041, gsd-nif or per-boot bearer contract), so the supervision cannot be built against a real interface yet; roster loader remains the only merged part — reconcile note 2026-12-22: OPEN PR #102 (Phoenix supervision + SessionStart/steering contract spec, SPE-52302/SPE-52303; HITL `spec_then_build`) and OPEN stacked PR #107 (Phoenix loopback supervisor core, base `lane/phoenix-spec`); the BLOCKED-on-contract note above is superseded by the #102 spec effort, not by merged code. Unticked until merged
- [ ] 06-02: U3b — SPE-52303 — files: packages/connectors/src/substrate/\*, apps/kanbanos-cli/packages/bootstrap/src/mcp-config.ts — attach decision + MCP entry merged PR #17; SessionStart hook + steering pending — reconcile note 2026-12-22: OPEN PR #102 (contract spec, SPE-52303) and OPEN stacked PR #107 (supervisor core; U3b SessionStart/steering is the next slice per PR #107 body); unticked until merged

### Phase 7: Agentic Kanban Control Centre

**Goal**: Board main view with columns derived from live session state, session-per-task cards, expanded Task window (recap, timeline, Issues/Sub-Issues), two-way Linear/Notion issue source.
**Depends on**: Phase 2 (U1d/U4a/U5c need only existing protocol)
**Requirements**: [U1d, U4a, U5c, U6]
**Success Criteria** (what must be TRUE):

1. U1d: Pure deriveBoardColumns (Failed>Blocked>Running>Done>Backlog, Unclassified, stale overlay) + fixtures
2. U4a: Board main view: WorkspaceMainView 'board', columns, cards, virtualisation, mobile + reduced-motion
3. U5c: Expanded Task window: recap, session timeline, controls, issues/sub-issues via TaskIssueSource
4. U6: Two-way Linear/Notion TaskIssueSource, column-move intents with visible illegal-move rejection, GSD phase mirror
   **Plans**: 4 plans

Plans:

- [x] 07-01: U1d — SPE-52308 — files: packages/shared/src/board/deriveBoardColumns.ts — merged PR #15
- [ ] 07-02: U4a — SPE-52307 — files: packages/ui/src/app-shell/types.js, packages/ui/src/board/\* — PARTIAL, PR #26: board main view, sidebar entry, derived columns, stale marker, mobile switcher. Open: sessions-working-it/subagent children, last assistant preview, plan/goal progress on cards — PR #37: goal status/token progress and sub-session count on cards — PR #43: keyboard column moves on board cards (Alt+ArrowLeft/Right via shared adjacentBoardColumn). — PR #90 annotated as merged (last assistant preview on board cards; merge commit not cited in this diff — verify on origin/main before treating that 07-02 open item as closed). Unticked (conservative): sessions-working-it/subagent children remain listed open above with no closing merged PR annotated here
- [ ] 07-03: U5c — SPE-52304 — files: packages/ui/src/board/ControlCentre/\* — PARTIAL, PR #27: Task window with recap, sessions and issues via TaskIssueSource (null source = honest not-connected state). Open: session timeline, plan/goal progress, interrupt control — PR #35: phase status grouping (issue + sub-issue states) in the Task window — PR #37: goal objective/status/tokens in the recap — PR #91 annotated as merged (interrupt control; merge commit not cited in this diff — verify on origin/main before treating the 07-03 open item as closed) — PR #92 annotated as merged (session timeline in expanded Task window; merge commit not cited in this diff — verify on origin/main before treating the 07-03 open item as closed). Unticked (conservative): plan/goal progress remains listed open above with no cited merged PR/commit annotated here as closing it in the Task window itself (PR #37 evidences goal objective/status/tokens in the recap only; no verification against origin/main in this diff)
- [ ] 07-04: U6 — SPE-52306 — files: packages/ui/src/board/sources/\*, board move-intent handlers — NOT STARTED. Owner ruling 2026-12-19: link a task to its tracker issues through ids stored on the task (set at kickoff or linked in the Task window); sub-issues come from the tracker parent links — PRs #32 (linkedIssues on task meta + manual linking in the Task window), #33 (Linear read source), #34 (Notion source + composite source + per-tracker credential form), #35 (move write-back: column→Linear state mapping, illegal moves rejected with nothing written, phase status mirror; owner rulings 2026-12-20). Open: Notion write-back, configurable state mapping, kickoff-time linking — PR #39: drag-and-drop column moves on the board using the same move path and feedback — PR #43: keyboard column moves on board cards (Alt+ArrowLeft/Right via shared adjacentBoardColumn) — OPEN PR #97 (configurable Linear column-state mapping per workspace, SPE-52306 remainder; fix lane per HITL 2026-12-22); unticked until merged. Still open on the merged record: Notion write-back, kickoff-time linking

### Phase 8: Hardening, E2E/CUA & milestone closeout

**Goal**: E2E/CUA for onboarding, boot degradation, toggle round-trip, board states; docs; milestone audit; main CI green.
**Depends on**: Phases 2-7
**Requirements**: [H1]
**Success Criteria** (what must be TRUE):

1. H1: E2E/CUA scenarios + redaction gate + docs + milestone audit
   **Plans**: 1 plans

Plans:

- [ ] 08-01: H1 — SPE-52305 — files: packages/desktop/test/e2e, docs/

## Dual-Harness programme — Wave 3: Realm plugin

**Status (2026-12-20):** STEP 0 report, build, contract conformance C-01…C-16, and the live UR-8 transport proof are complete on branch `lane/realm-plugin`. PR #47 annotated as merged (correction 2026-12-22: STATE update 8 records the concurrent #47 merge push cancelling #46's post-merge CI — in-repo evidence of a #47 merge push, but no #47 merge commit SHA is cited in this diff; verify on origin/main before relying on it — the open/unmerged status originally recorded here is superseded only to that extent). UR-8 closed client-side; UR-6 (`kanbanos` host id) and UR-9 (sandbox workspace writability) remain open upstream. Evidence: `.planning/phases/02-dual-harness/wave3-realm-plugin.md`, `wave3-ur8-evidence.json`, `wave3-c02-evidence.json`, `wave3-baseline-catalogue.json`, `wave3-conformance-evidence.json`.

## Muse AI bridge token connection UI (Dual-Harness follow-up)

**Status (2026-12-20):** **Merged** — PR #64 merged at `3e900ea4` (2026-12-20T22:03:13Z); PR CI and post-merge main CI green (5/5 jobs). Linear SPE-53025 (phase) + SPE-53026..SPE-53029 (sub-issues) and planner nodes SPE-52955..SPE-52962 Done. UI verified in a throwaway Vite harness (desktop connected/connect/disconnect; 390x844 mobile unsupported + rejected token). HITL answers: the KanbanOS-side bridge seam is the provider login chain (credential store + materializeLoginProvider); token = opaque Muse AI bridge token verified by an active GET + Bearer call against the bridge endpoint over Tailscale; Tailscale target = tailnet status + `muse` peer online (env override `KANBANOS_MUSE_TAILSCALE_PEER`); UI = Settings → Muse AI bridge section shared with onboarding (masked token, optional Bridge URL / `KANBANOS_MUSE_BRIDGE_URL`, Tailscale row + Recheck, live status, Connect/Verify/Disconnect; web/mobile shows honest unsupported for Tailscale while token flow works). Evidence: `specs/muse-bridge.md`, `.planning/phases/03-muse-bridge/{CONTEXT,PLAN,SUMMARY,tracking}.md`, tests in `packages/shared/test/museBridgeProtocol.test.ts`, `packages/desktop/test/tailscaleStatus.test.ts`, `apps/kanbanos-cli/packages/bootstrap/tests/muse-bridge-port.test.ts`. Audit finding: no standalone Harness-to-Harness connector code in KanbanOS main (all refs/PRs/Omega-Prime/gsd-pstack searched; only PR #47 Realm plugin). Notion mirror blocked (`restricted_resource`).

## Muse bridge hardening + live hello-world (Phase 03.1, 2026-12-21)

**Status:** Implemented on top of PR #64; Linear SPE-53030. Changes: `loadTailscaleStatus` dedup + DESIGN-Motion entry animations in `MuseAiBridgeSection`; single `resolveEndpoint`, token trim, response-body release, and a WebSocket challenge/connect probe for `ws(s)` endpoints in `muse-bridge-port.ts` (HTTP probe retained for REST bridges). Live evidence: `wss://vps.hedgehog-mooneye.ts.net:8443/bridge/v1` challenge→hello-ok (protocol 4) + `health` ok:true via raw client and shipped port; user-supplied token ⇒ `AUTH_TOKEN_MISMATCH`, gateway token ⇒ connected. Spec: `specs/muse-bridge.md` "Live hello-world".

## EmbedStandby Option A alignment (Phase 03.2, 2026-12-21)

**Status:** Live on both bridge endpoints; Linear SPE-53031. `standby.py` (reconciled Mac fork) now serves `/bridge/v1` per Option A (bare upgrade, `link.hello` token check, `link.hello.ack`, 1008 refusal, kill-switch env) on the Mac listener and the VPS dev endpoint (`:3458` behind Serve `/bridge`). Mac `.bearer` and VPS TEI caller configs rotated to the handed-over bridge token. Evidence: `test_bridge_endpoint.py` 8/8 + live probes (wrong→1008, right→ack, forced-drop reconnect) on both endpoints. Spec: `specs/muse-bridge.md`.

## Muse bridge link UP + prompt scope block (Phase 03.3, 2026-12-21)

**Status:** Link UP via VPS dev endpoint (hello accepted, `link.sync`, `link.ping` keepalives; frame-type logging live). Hello World prompt via OpenClaw gateway refused: token-only connect granted `auth.scopes: []`, `chat.send`/`agent` → `missing scope: operator.write` (device-auth pairing derives grants). Follow-up filed for device-scope grant. Spec: `specs/muse-bridge.md`.

## Clean dispatch path over EmbedStandby link (Phase 03.4, 2026-12-21)

**Status:** Injector implemented/deployed (loopback `POST /bridge/dispatch`, id-correlated; 12/12 tests); link UP both endpoints. Live Hello World dispatch unanswered (Muse disconnects ~30 s after both tried frame shapes, then redials) — exact dispatch/result schema is Muse-side §8, publish requested (**SPE-53033**). OpenClaw gateway explicitly not part of the design (SPE-53032 closed). Spec: `specs/muse-bridge.md`.

## Post-upgrade Hello World retest (Phase 03.5, 2026-12-21)

**Status:** Link UP (rotating ~36–95 s sessions, both endpoints). Hello World dispatch post-upgrade: flat frame → no reply, 504@30s, disconnect; post-sync attempt → 503 registry race. No assistant reply received. Schema confirmation requested (**SPE-53033** updated). Spec: `specs/muse-bridge.md`.

## Hello World retry post model-config change (Phase 03.6, 2026-12-21)

**Status:** Link UP (rotating sessions). Retry dispatch (flat frame, instant-on-live): sent, no reply frame, session dropped +19s → `503` failed-path. Ember→wonder is Muse-side expected-response config (plan-dictated model, not wire-selectable). Schema confirmation still requested (**SPE-53033**). Spec: `specs/muse-bridge.md`.

## Sync-schema discovery + retry (Phase 03.7, 2026-12-21)

**Status:** `link.sync` decoded (keys only): `{owner, generated_at, dispatches[28]{dispatch_id,stage,status,tier,claimed_by,updated_at,version}}` — programme queue state sync, no prompt carrier. Hello World retry unanswered (drop +19s → 503). Exact claim/advance contract requested from Muse (**SPE-53033**). Spec: `specs/muse-bridge.md`.

## Robust cross-platform bridge mechanism (Phase 03.8, 2026-12-21)

**Status:** Topology v2 implemented (**SPE-53310**): Muse bridge outbound-only dials KanbanOS listeners (VPS dev / Mac mini prod / XPS 15 installer). `LINK_TOKEN_FILE` contract + `/bridge/health` deployed VPS+Mac (verified). XPS deploy awaits manual installer run (no SSH). Claim/advance semantics: SPE-53033. Spec: `specs/muse-bridge.md`.

## Hello World retry 3 (Phase 03.9, 2026-12-21)

**Status:** Dispatch into live Mac session unanswered again (drop +21s → 503). Blind sync injection avoided (unknown semantics vs Muse queue). Awaiting dispatch/sync contract from Muse (**SPE-53033**).
