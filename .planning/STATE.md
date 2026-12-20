# STATE — current position

Last updated: 2026-12-18 (Muse takeover of Omp session 01a27f3d — COMPLETE).

## Takeover (2026-12-17 → 2026-12-18) — see .planning/phases/01-takeover/takeover-summary.md

- Wave 1 (connectors): DONE — PR #2 merged `b0f7a405` at 5/5 + green CI.
- Wave 2 (auth + provider catalog + registry wiring): DONE — PR #5 merged
  `8ca8d432`, PR #6 merged `c3c3220d`, PR #7 merged `8582c21f`, each at
  ultrathink-review 5/5 with all CI green and post-merge main CI success.
  Umbrella PR #3 closed as superseded (diff exceeded the review tool's
  512 KiB cap).
- Wave 3 (onboarding spec): DONE — the owner ruled on 2026-12-17
  (13:23 AEDT): "Amend the spec to match the code, then gate PR #4
  normally." The spec was amended to match the code and PR #4 merged
  `7daff3bd` at 5/5 + green CI.
- Wave 4 (Boot / Realm / Zai lanes): DONE — PR #9 (Boot) merged
  `e0d36fc5`, PR #10 (Realm) merged `3f60ac0f`, PR #11 (Zai) merged
  `16234639`, each at ultrathink-review 5/5 with all CI green and
  post-merge main CI success (PR #11: round 13 scored 5/5; post-merge
  main CI run 50220935287 completed success).

The takeover is complete: all four waves are merged to main at the
5/5 + green-CI gate. No owner exception was used on any PR; Greptile
was never invoked. Carried follow-ups (not blockers) are recorded in
the takeover summary's closing section.

## Autonogrammer upgrade (pre-takeover programme)

Waves 1–9 as recorded in ROADMAP.md (SPE-48372+). That record is unchanged
by the takeover; the takeover's progress is the addendum in ROADMAP.md and
the phase record above.

## Milestone v2.0 — Control Centre & Toolkit Boot (2026-12-19)

Phases 2–8 in ROADMAP.md; tracker map in `.planning/milestones/v2.0-tracker-map.md`; execution plan in `.planning/milestones/v2.0-ultrathink-plan.md`.

HITL rulings (owner, 2026-12-19): import all live oh-my-pi providers, all enabled (inception, yolo-auto excluded as shut down); all five tools toggleable by slash command; fifth tool is Core (Poteto = its runner), amend specs/five-tools-boot-runtime.md; board columns derived from live session state (no new Host table); tracker sync two-way; Tier-D providers all enabled without extra consent screen; Substrate steering applied automatically (with a pause control); Core routes every prompt. Merge gate: all CI green, no review gate, merge-commit method.

Position (2026-12-20, Muse bridge UI): **merged** — PR #64 merged 2026-12-20T22:03:13Z at `3e900ea4`; PR CI run 50685501100 success (all 5 jobs) and post-merge main CI run 50685940803 success. Owner directive + HITL answers (2026-12-20): the KanbanOS half of the Muse AI bridge is the provider login chain seam; build the UI to accept an opaque Muse AI bridge token, verify it with an active call over Tailscale against the `muse` peer, and mount the shared connect/verify component in Settings and onboarding. Delivered: museBridge/status|connect|verify|disconnect protocol + CLI port (GET + Bearer, 10s timeout, shared credential store `muse-bridge:token|endpoint|verified_at`, provider materialize hook), desktop `tailscale status --json` probe (10 states; peer `muse`, env `KANBANOS_MUSE_TAILSCALE_PEER`; web/mobile = unsupported), `MuseAiBridgeSection` (masked token, optional Bridge URL, Tailscale row + Recheck, live status, Connect/Verify/Disconnect) in Settings → Muse AI bridge and ProviderOnboardingForm, spec `specs/muse-bridge.md`, tests + planning phase 03-muse-bridge, Linear SPE-53025..SPE-53029 + graph nodes SPE-52955..SPE-52962 Done. UI runtime proof (throwaway Vite harness + headless Chromium): desktop connected/connect/disconnect and 390x844 mobile unsupported+token-rejected states verified. Audit: no standalone Harness-to-Harness connector code exists in KanbanOS main (only PR #47 Realm plugin); Notion mirror blocked (`restricted_resource`); full local `pnpm typecheck` timed out under host load but CI typecheck green. Merge gate per owner ruling: skip Muse review; merge on all CI green.

Position (2026-12-20, update 10): Owner ruling 2026-12-20: skip the Muse/Ember review gate; merge on all CI green. Phase 4/5 provider login chain merged with CI green: #51 protocol methods (provider/loginBegin|Poll|Cancel|validate) + contracts; #52 bootstrap handlers + providerLogin port (ProviderLoginEngine + generated rules + shared credential-store sink, entrypoint wiring, optional callbackUrl for manual paste); #53 build/packaging of omp-provider-login.generated.json beside kanbanos-builtin.json; #54 provider/loginCatalog (login-required providers + authKind/supported/reason); #55 UI: IKanbanOSAgentService/kanbanosAgentService provider login methods + ProviderLoginForm (device-code polling, oauth-code manual paste) + first-boot sign-in providers section; #56 shared ProviderLoginSection used by onboarding and Settings ProviderTemplatePicker. Open for provider integration: templates + an oauth/bearer access type so signed-in providers become selectable/usable (login tokens live in the shared credential store under provider:<id>:\* but the runtime reads access.apiKey), and 16 hook-dependent providers need their oh-my-pi hooks ported.

Position (2026-12-20, update 9): PR #49 merged at 5/5 Muse/Ember review + green CI: declarativeProviderLoginFlow (packages/shared/src/providerLoginRules.ts) maps a generated login rule to the auth engine flow config (device-code/oauth-code; clientId, endpoints, scopes, authorizeParams, callback.redirectUri) or refuses with hook/keyless/missing-field. Post-merge main CI success. Next Phase 4 slice: CLI protocol handlers provider/loginBegin|loginPoll|loginCancel|validate (method table + contracts + server dispatch + a providerLogin port wired to ProviderLoginEngine) and the credential write path; linking @kanbanos/auth into apps/kanbanos-cli/packages/bootstrap needs a package.json + pnpm-lock importer update.

Position (2026-12-20, update 8): PR #46 merged at 5/5 Muse/Ember review + green CI: packages/auth ProviderLoginEngine (begin/poll/cancel) for the declarative device-code and oauth-code login flows (loopback or manual-paste callback, PKCE + state validated on success and error callbacks, single poll attempt per poll with pending/slow_down(+5s)/complete/denied/expired/cancelled, idle-terminal results retained 5 min for idempotent polls, lazy expiry sweep, cancel waits for in-flight polls), plus pollDeviceTokenOnce refactoring the device poll outcome mapping. Review rounds 4 -> 4 -> 4 -> 4 -> 4 -> 4 -> 4 -> 5 (races and lifetime fixes). Post-merge main CI for the #46 merge commit was cancelled by the concurrent #47 merge push and passed on rerun (run 50656850737). Next Phase 4 slice: protocol handlers provider/loginBegin|loginPoll|loginCancel|validate in the CLI server, the rule-to-flow mapping from the generated rules (classifyProviderLoginRule), and the credential write path; hook-dependent providers (16 of 20) still need their oh-my-pi hooks ported.

Position (2026-12-20, update 7): Owner ruling 2026-12-20 (HITL): the merge gate is again **all CI green + Muse/Ember review 5/5** (`ultrathink-review`: score 5, 0 comments). The Muse subscription quota is exhausted until 2026-12-21T00:00Z and the OpenRouter key has insufficient credits, so the gate runs the same Ember review core through its documented explicit OpenRouter transport on a free model (`ULTRATHINK_REVIEW_MODEL=openrouter:z-ai/glm-5.3:free`); owner approved this route. PRs merged at this gate: #43 (keyboard column moves on board cards, Alt+ArrowLeft/Right; review rounds 4/5 -> 4/5 -> 5/5) and #44 (generated declarative login rules for all 20 login-required providers + providerLoginRules schema/classification; 5/5 first round). Both post-merge main CI runs completed success. Remaining v2.0 work unchanged except: owner ruled to import ALL oh-my-pi providers (all 20 login-required flows; provider access types must be extended beyond api-key/zhipu-account); Phase 6 U3a stays blocked until the owner provides the Phoenix/NIF loopback contract (owner answer: "provide"). Notion tracker sync is unavailable: the Notion workspace API returns restricted_resource (payment failed); Linear SPE-52279 phase/unit states were updated (phases 2/3/4/5/7/8 In Progress, phase 6 Todo; partial units reset to In Progress) and the milestone description now states the 5/5 gate.

Position (2026-12-20, update 6): PRs #39 (drag-and-drop column moves on the board with visible illegal-move feedback) and #40 (qwen-portal imported as an API-key provider: 39 generated, 24 covered, 33 excluded, 20 login-required; Built-in revision 61) merged with CI green. Remaining v2.0 work: 20 login-required provider login flows, Phase 5 auth kinds/provider/validate/partial status, Phase 6 U3a (blocked on the missing Phoenix contract) and U3b (Substrate SessionStart hook + steering), Phase 7 keyboard moves/Notion write-back/configurable mapping/last preview/session timeline/interrupt, Phase 8 E2E/CUA/docs/milestone audit.

Position (2026-12-20, update 5): PR #37 merged (goal status/token progress and sub-session count on board cards; goal summary in the Task window recap), CI green. Phase 6 U3a is blocked on a missing contract: searching connectors/swarm and connectors/core at the pinned submodule commits finds no 4041 / gsd-nif / per-boot-bearer Phoenix definition, so no supervision can be implemented honestly against it; U3b needs the Substrate SessionStart hook and steering wiring against substrate-mcp (127.0.0.1:7410) and was not started.

Position (2026-12-20, update 4): PRs #31 (Settings picker search, provider-step skipped/completed recording), #32 (linkedIssues on task meta + manual linking), #33 (Linear issue source + token form), #34 (Notion source + composite source), #35 (Linear move write-back with illegal-move rejection; phase status mirror) merged with CI green. Owner rulings (HITL, 2026-12-20): column→tracker state full mapping (Failed→Canceled, Blocked→Blocked, Running→In Progress, Done→Done, Backlog→Backlog, unclassified unmappable; Linear first); GSD phase mirror shows issue and sub-issue states grouped by state. U6 is partial (read + move write-back + mirror done; card drag/keyboard moves, Notion write-back, configurable mapping and kickoff-time linking open). Tracker credentials live in credentialService (integration:linear:apiKey, integration:notion:token) entered from the Task window. Not exercised at runtime: all of the above has CI typecheck/lint/architecture and pure-function tests only.

Position (2026-12-19, update 3): PRs #24 (probe backoff, closes U1a), #25 (provider step status on the onboarding record), #26 (board main view), #27 (Task window with the TaskIssueSource seam), #28 (provider import ledger + completeness check) and #29 (searchable first-boot provider step; any usable provider satisfies the login gate) merged with CI green. Owner rulings (HITL, 2026-12-19): any usable provider satisfies the first-boot gate; a task links to Linear/Notion issues through ids stored on the task. Phase 3 is complete except Ultrathink control.json host id and Realm KANBANOS_REALM routing (U3c). Not exercised at runtime: the Settings switches, the router hook, the board and Task window, and the first-boot provider step have only had CI typecheck/lint/architecture; no desktop or browser run.

Still open: Phase 4 login ports for the 21 login-required providers (see config/provider/omp-provider-coverage.generated.json) and the Q1 CLI baseline; Phase 5 other auth kinds, provider/validate, skipped/partial and Settings resume; Phase 6 Phoenix supervision, SessionStart hook and steering (the connector submodules are not checked out here, so their runtime APIs could not be read); Phase 7 U6 tracker source and card enrichments; Phase 8 E2E/CUA, docs and milestone audit.

Position (2026-12-19, update 2): PR #21 (Settings switches, `toolkitDisabledTools` setting replayed to every CLI as `toolkit/toggle`, `getToolkitSnapshot`) and PR #22 (Core prompt router as an internal UserPromptSubmit hook) merged with CI green. Phase 3 remaining: eager supervisor/backoff (U1a). Not verified at runtime: neither the Settings UI nor the router hook has been exercised in a running desktop app; the CLI router test ran only through a source-alias vitest config.

Position (2026-12-19, update): PR #19 merged `toolkit/snapshot` + `toolkit/toggle` (shared methods, CLI handlers over the connector boot handle, status codes, state mapper); CLI toggles are process-local and the Host preference store owns persistence (scope field removed). Next in Phase 3: services client + Host relay, `/toolkit` composer command, tool-status UI, Core router. The new CLI test `tests/toolkit-protocol.test.ts` is not executed by the CI jobs (typecheck only) and cannot run locally without built workspace packages.

Position (2026-12-19): PRs #13 (planning), #14 (toggleable connectors, toolkit protocol schemas, v2.0 specs), #15 (board column derivation), #16 (token-logging gate), #17 (Swarm roster loader + Substrate attach decision) merged to main with all CI green, no review gate.

Environment finding: spawned subagents cannot edit in this environment (bash/eval/edit POLICY_DENIED; Realm tools only see the bound /workspace checkout), so units were implemented inline by the orchestrator.

Remaining (not started or partial): Q1 quality baseline (CLI TS2741 needs the CLI workspace deps installed to reproduce); U0c auth-kind discriminator; Phase 3 supervisor/toggle slash commands/Core router/desktop relay + ToolStatus UI; Phase 4 provider slices S1–S4 + completeness check; Phase 5 onboarding record v3 + UI; Phase 6 Phoenix supervision, SessionStart hook, steering; Phase 7 board view, task window, two-way issue source; Phase 8 hardening.

## Dual-Harness Wave 3 (Realm plugin) — 2026-12-20

- DONE (PR #47 open, CI green, unmerged): `@kanbanos/realm-client` graduated to the Dual-Harness plugin contract v1 — manifest (`packages/realm-client/plugin-manifest.json`), generic contract machinery + Realm wrapper/held labelled MCP transport (`packages/realm-client/src/plugin/`), startup/session wiring in CLI bootstrap, 94 package tests. STEP 0 report + conformance C-01…C-16 + live UR-8 proof (positive 5/5, negative SCHEMA_INVALID, blocked edit, gate refusal, host-side cleanup) filed under `.planning/phases/02-dual-harness/`. UR-8 closed client-side; UR-6 and UR-9 remain open upstream.
