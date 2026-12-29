# Five-tool runtime boot

Status: specification, 2026-12-15; amended 2026-12-19 (milestone v2.0 owner rulings, see "Amendment 2026-12-19"). Implementation is host work after Waves 5–6 port the tools into this repository. Decisions: HITL answer 2026-12-15, boot activation `eager`. Tool set: Core, Ultrathink, Substrate, Swarm, Realm (the fifth tool is Core, replacing the Poteto name; Poteto is Core's autonomous runner).

## Product rules

- The five native tools start at desktop app boot. Boot is eager, not first use.
- Boot never blocks the main window. The window opens without awaiting any tool. Each tool's state reaches the renderer when it settles.
- Each tool has one state: `idle`, `starting`, `ready`, `unavailable(reason)`, or `failed(reason, retryable)`. `unavailable` means a prerequisite is missing. It is not retried in a loop; it is re-probed on user action or when the prerequisite changes.
- Reasons are machine-readable: `not-bundled`, `missing-prerequisite:<name>`, `credentials-missing`, `platform-unsupported`, `daemon-unreachable`. Each reason maps to a user-facing next step.
- Boot performs no model call, creates no sandbox, and writes nothing to a remote service.
- Realm: boot ensures the control daemon only, with `daemon/ensure` semantics (start once, only when the socket is absent). Sandboxes are created per session. Quit closes the client and never sends `down`; the sandbox lasts until `realm down` (agent-realm runtime contract).
- Realm is verified on Linux only (agent-realm). Other platforms report `unavailable(platform-unsupported)`.
- Substrate uses bring-your-own credentials (Q7). No KanbanOS-issued tokens. A missing credential gives `unavailable(credentials-missing)`. Reconnect uses bounded backoff (Q6), shows offline honestly, and never overwrites local pairing data.
- Ultrathink, Swarm and Core register at boot. Core keeps manual `/gsd-poteto` (Q8). Swarm and Ultrathink create their runs on demand, not at boot.

## Ownership and boundaries

| Tool       | Business-state owner                      | Main's job at boot                      | Boot prerequisite probe                                     |
| ---------- | ----------------------------------------- | --------------------------------------- | ----------------------------------------------------------- |
| Realm      | Realm daemon (agent-realm)                | ensure the daemon; track its handle     | rootless Podman 5.x, OpenShell gateway, digest-pinned image |
| Substrate  | Substrate service in `packages/services`  | start the connection supervisor         | credential present; pairing record readable                 |
| Ultrathink | Ultrathink service in `packages/services` | register the uplift handler             | none at boot (see open question 1)                          |
| Swarm      | Swarm service in `packages/services`      | load the agent roster                   | prerequisites of the selected engine                        |
| Core       | Core service in `packages/services`       | register the workflow and `/gsd-poteto` | GSD tooling present in the workspace                        |

Rules (OmegaCode AGENTS.md):

- Main owns windows, native operations, process supervision and message forwarding. The supervisor keeps process handles and per-tool state only. It holds no task or session state.
- Services receive each tool through an injected port. A Service never imports a Runtime implementation directly.
- The renderer reads tool states through `packages/ui` hooks and `IPlatformService`. It never calls `window.kanbanos`.
- Boot takes no lease and writes no owner record. Realm's owner/lease and Swarm's stale-run guards are unchanged.
- Logging: services use `createServiceLogger(scope)`. Lifecycle events are `info`. A recoverable failure is `warn`. A non-recoverable one, such as a handshake failure, is `error`.

## State and boot order

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> starting: app ready
    starting --> ready: probe passed
    starting --> unavailable: prerequisite missing
    starting --> failed: start error
    failed --> starting: bounded backoff
    unavailable --> starting: user re-probe
    ready --> failed: connection lost
    ready --> idle: app quit, no down sent
```

Re-probe cadence (CLI connector boot, `packages/connectors/src/probe-schedule.ts`): a healthy toolkit is re-checked every 30 s. While any tool is `failed` with `retryable: true` (the probe threw or timed out), the next round runs after 2 s and the delay doubles on each further failing round until it reaches the 30 s cadence; the streak resets as soon as no tool is retryably failing. `unavailable` (not bundled, missing prerequisite) and `disabled` never shorten the cadence, because a retry cannot fix them. Rounds never overlap: the next one is scheduled when the previous settles, and `close()` cancels it.

```mermaid
sequenceDiagram
    participant App as local Window Host
    participant Sup as boot supervisor
    participant Tool as each tool service
    participant UI as renderer
    App->>UI: expose services (not awaited)
    App->>Sup: startFiveTools() after services are registered
    Sup->>Tool: probe and start, each under withTimeout
    Tool-->>Sup: ready, unavailable(reason), or failed(reason)
    Sup-->>UI: tool state event per tool
```

Hook point: `startFiveTools()` (`packages/desktop/src/host/startFiveTools.ts`) is called without `await` from the local Window Host once its services are registered; the Host is spawned from the main process `app.whenReady()` block, and only the Host holds the agent service. It reads the persisted `toolkitDisabledTools`, hands it to the agent service and requests a toolkit snapshot, which boots the management CLI. Failures are logged only. It does nothing when `KANBANOS_E2E_RUN_ID` is set. Window creation never waits for it.

## Acceptance

1. Given all prerequisites are present, when the app starts, then the window is visible before any tool is `ready`, and all five reach `ready`.
2. Given Podman is absent, when boot runs, then Realm reports `unavailable(missing-prerequisite:podman)`, the other four start normally, and no retry timer runs for Realm.
3. Given no Substrate credential, then Substrate reports `unavailable(credentials-missing)`. Saving a credential and re-probing moves it to `starting`.
4. Given the Substrate endpoint is unreachable, then reconnect attempts are bounded with jitter, the UI shows offline, and local pairing data is unchanged.
5. Given Swarm or Core code is not bundled, then that tool reports `unavailable(not-bundled)` and the window still opens.
6. Given the app quits, then Realm receives no `down`, the client closes, and sandboxes keep running until `realm down`.
7. Given an E2E run (`KANBANOS_E2E_RUN_ID` set), then boot opens no listeners and starts no pairing. This mirrors the existing guard at `packages/desktop/src/main/index.ts:1369`.

## Validation (host)

- `pnpm typecheck`, `pnpm lint` (React hooks rules where hooks change), `pnpm architecture:check --changed`, `pnpm verify:pre-push`.
- Engineering and E2E tests only. App business unit tests are retired (AGENTS.md). Scenarios 1, 2, 3 and 6 run as desktop E2E, or as a scripted boot against a real Podman and a real Substrate endpoint, with the observed state table recorded in the PR body.
- Greptile 5/5 with green CI before merge (Q2).

## Sequencing

The five tools are not in this repository yet. No integration code for Ultrathink, Core, Substrate, Swarm or Realm exists under `packages/` or `apps/`. The only hits for those names are unrelated: a JS VM "realm" in `packages/core` and the design term "Substrate" in `packages/design-plugin` skills. Waves 5–6 port them first. The supervisor and the state contract land first, with `not-bundled` as the honest state for each tool. Each tool moves to `ready` when its port lands, so every intermediate build stays truthful.

## Open questions (host)

1. Ultrathink with no provider key: `ready-degraded` or `unavailable(credentials-missing)`? Proposed default: `unavailable`.
2. Boot budget per tool for `withTimeout`. The host sets the constant and records the measured value.
3. Realm daemon location and supervision in packaged builds on macOS and Windows. Unverified; Linux only today.

## Naming

`KANBANOS_E2E_RUN_ID` and other `KANBANOS_*` names stay readable until the Wave 3 rename (Step 3 of `tmp-REBRAND-EXECUTION.md`).

## Amendment 2026-12-19 (milestone v2.0)

Owner rulings (HITL 2026-12-19) that supersede conflicting text above:

1. **Fifth tool is Core** (gsd-pstack, display name "Core"). `Poteto` in the tables above reads "Core"; `/gsd-poteto` remains Core's autonomous runner and a manual alias.
2. **All five tools are user-toggleable** from Settings, and each connector keeps the slash commands it already ships: Realm's `realm-on|off` start and stop the Realm runtime (mapped to `KANBANOS_REALM=on|read_only|off`) and Ultrathink's `ultrathink-on|off|skip|quick` control the planner. Those are different from enabling the connector, so KanbanOS adds no `/<tool>-on|off` aliases and no composer `/toolkit` command; connector-level on/off is the Settings switch (and the `toolkit/toggle` method behind it). Toggling writes the connector override (`registry.setEnabled`, `specs/connectors/boot-wiring.md`); a disabled tool reports state `disabled(source)` and is never probed. A toggle never widens Realm policy. The CLI applies toggles to its own process only. Persistence belongs to the app setting `toolkitDisabledTools` (default empty = all five enabled). It travels the existing runtime-preference path (settings, `syncAppRuntimePreferences`, every active CLI, replay on client activation) and the Host turns it into `toolkit/toggle` requests with `source: "host:preferences"`, sending only the difference per CLI. Settings shows one switch per tool with its live state; a tool turned off by an env var or flag cannot be switched on there. There is no per-project scope because one window-scoped Host serves every local workspace.
3. **Defaults.** All five start enabled at boot (eager, non-blocking, per-tool degradation as above). Ultrathink is enabled by default.
4. **Core routes every prompt without a slash command.** An internal `UserPromptSubmit` hook (`core-prompt-router.ts`, injected through `AgentRuntimeDeps.internalHooks`) classifies each non-slash prompt with Core's deterministic router (`suite_route.py --explain`). Only a clear winner or an explicitly named entry injects that entry's context (`additionalContext`: entry, mode, rationale, the human-gate reminder); ties, low scores, slash commands, a disabled or not-ready Core and any failure leave the prompt untouched. The router runs with the same Python candidates as the health probe (`python3`, then `python`), so a host that only has `python` (the usual Windows install) still routes. The hook declares itself client visible, so every eligible prompt leaves a visible "Core router" hook row in the timeline (internal hooks are projected only when they declare `clientVisible`). Disabling Core turns routing off. Routing never calls a model and never blocks the prompt. It does not run a workflow that needs a human gate without that gate.
5. **Swarm.** The roster loads all agents in `connectors/swarm/agents.json`; a malformed entry is quarantined (reported in `quarantined`) and never fails the roster. `swarm_*` tools and per-agent skills are exposed as callable subagents. The Rust/Elixir runtime is the Phoenix/NIF server on `127.0.0.1:4041` (loopback only): a per-boot bearer token generated by Main, never logged, never written to disk; a port collision falls back to a free loopback port and is reported as `port-collision` health. Exactly one app instance supervises Phoenix (singleton lock before any port probe; a second instance reports `down`/`already-running` and spawns nothing; health also carries `reason` and terminal `stopped` per `specs/phoenix-supervision.md` §2). Toggling Swarm off drains Main-tracked in-flight dispatches before stopping the server.
   **Wiring.** Electron Main is the single Phoenix owner: one `createSwarmSupervision` (`packages/connectors/src/swarm-supervision.ts`) per app. The window Host sends it the desired Swarm state over the Host→Main `parentPort` (the persisted preference at boot, then every toggle) and asks it for health; `IKanbanOSAgentService.getSwarmHealth` uses that injected port, and assemblies without it (web server, remote) report `down` (Settings shows no agent count for an empty roster). Packaged builds never look for `connectors/` above the install (`resources`), so a lock or `swarm/bin/phoenix` planted in a parent directory is never adopted. Main never starts Phoenix before the first preference arrives, supervises `connectors/swarm/bin/phoenix` only while the swarm checkout probes `ready`/`degraded` (never `version_mismatch`; re-probed every 30 s, leaving that set drains), honours the connector disable env vars, does nothing in E2E runs, and drains on toggle-off and app quit (absent binary stays `down`). The CLI never spawns Phoenix: `bootstrap/src/swarm-runtime.ts` reads the roster after the first connector round, exposes each agent as a subagent profile (instructions from `.claude/agents/<slug>.md`, while Swarm is enabled and `ready`/`degraded`) and registers the eight `swarm_*` session tools while Swarm is enabled (inherited by subagents). Until a Phoenix request wire contract is pinned, a `swarm_*` call returns a typed unavailable failure (`no-wire-contract`). A Substrate connector that is `ready` but has no credential is reported as `unavailable(credentials-missing)`. The Core router and Substrate hooks are assembled into each session's `internalHooks` in one place (`createSessionHookAssembler`).
6. **Substrate.** Every session attaches idempotently from a non-blocking `SessionStart` hook and registers as an Agent in the memory fabric (HTTP MCP `127.0.0.1:7410`, bring-your-own bearer, sent only after pinned-key server-identity attestation per `specs/phoenix-supervision.md` §7 — unattested 7410 receives no bearer and yields `needs-credentials`/`server-unverified` (the wire `state` is shared with missing/rejected, so the renderer **must** branch on `subreason` (**pending qualifier, inline — per item 7: `subreason`, `substrate/trustedSteeringSenders`, and the steering `signature`/`expiresAt` shapes named in this item are proposed amendments; no sender may emit and no consumer may expect them until the `toolkit.ts` amendment lands atomically with every consumer**): `server-unverified` means "verify the server / provision the pinned fingerprint", never "supply a credential" — a present credential with an absent fingerprint is not a missing token, §5 of `specs/phoenix-supervision.md`), which re-attests on the registry's capped-interval backoff — and immediately when the pinned fingerprint is provisioned — until a fresh attestation succeeds (an unreachable 7410 with no fingerprint is still `server-unverified` — absent-fingerprint wins over the probe outcome in §5, deterministically across pending/unreachable/reachable); **Target-only (read first): until `specs/phoenix-supervision.md` Status (b) lands atomically, there is no conforming model-initiated Substrate MCP path — do not implement this item against the merged code.** Target: model-initiated MCP calls will go only through Main's loopback MCP proxy per-call attested transport (amended target per `specs/phoenix-supervision.md` §7 Status (b): the session entry will point at Main's proxy, never directly at 7410, which is only the proxy's Main-internal upstream, and will carry no `bearerTokenEnvVar`/direct-send credential — a holder of an exfiltrated proxy secret who is not the peer-bound recorded Main-spawned client pid is rejected — the proxy is a local-socket (Unix-domain/named-pipe) peer-credential-bound transport, and sole-factor-over-TCP is non-conforming (`specs/phoenix-supervision.md` §7)). The currently merged `{type: "http", url, bearerTokenEnvVar}` entry pointing directly at `127.0.0.1:7410` is the current merged protocol until (b) lands, but it is **non-conforming to this target** (the MCP client reads `SUBSTRATE_TOKEN` and sends it itself, with no attestation, same-connection binding, or keep-open) and must not be claimed to satisfy this item; conversely the proxy URL/shape must not be shipped before (b) and the Status (a) `toolkit.ts` amendment land atomically, since strict PR #17 schemas reject it. Until then, no conforming way exists to make a model-initiated call under §7's keep-open + same-connection bearer rule, and that gap is the pending (b) work, not a licence to keep the direct-send entry as conforming.). Missing credentials give `needs-credentials`; an unreachable server gives `offline` and the session proceeds unattached, with registry re-probes continuing indefinitely at a capped interval until recovery. **Live Session Steering will apply automatically** (owner ruling; **target-only, not current protocol — per item 7, the `signature`/`expiresAt`/`subreason` shapes and `substrate/trustedSteeringSenders` method named in this item are proposed amendments: no sender may emit and no consumer may expect them until the `toolkit.ts` amendment lands atomically with every consumer, so until then no allowlist can be populated and every sender drops as `unverified-sender` — the current protocol carries no `signature`/`expiresAt`, so the §6 verifier rule (missing field ⇒ `unverified-sender`) fails before allowlist membership (`untrusted-sender`) is ever reached**) **to verified, allowlisted senders only** — target signature-bound `fromAgentId` (§6) checked in Main against a default-empty per-session allowlist store populated only by explicit Settings action via the proposed `substrate/trustedSteeringSenders` wire method (§6, `kanbanosTrustedSteeringSendersParamsSchema`); a self-asserted `fromAgentId` never suffices (see `specs/phoenix-supervision.md` Steering rules 1 and 6); a per-session `steeringPaused` control stops automatic application at any time. Applied steering must leave a visible attributed timeline entry (`steering-applied`), not model-facing context alone; see `specs/phoenix-supervision.md`.
7. **Protocol.** Wire formats are in `packages/shared/src/kanbanos-protocol/toolkit.ts` (`toolkit/snapshot`, `toolkit/toggle`, `substrate/attachStatus`, `substrate/steeringPause`, `substrate/trustedSteeringSenders` — last named pending, see below). The shapes merged in PR #17 are the **current** wire protocol. The amendments in `specs/phoenix-supervision.md` §§2, 5, 6 and 7 (incl. `substrate/trustedSteeringSenders`, `subreason`, steering `signature`/`expiresAt`) are **proposed, pending tracked follow-ups** (that spec's Status) — **not** current protocol: no sender may emit and no consumer may expect `substrate/trustedSteeringSenders` or `subreason` until the `toolkit.ts` amendment lands, since strict PR #17 schemas reject unknown methods/fields. The amendments land atomically in one `toolkit.ts` change together with every consumer (item 6's renderer branching and Settings population included) before any use; until then the steering allowlist cannot be populated and every sender drops as `unverified-sender` (missing `signature`/`expiresAt` under the current protocol fails the §6 verifier rule before allowlist membership — `untrusted-sender` — is checked), stated honestly rather than via an unimplemented method. Credentials never appear in results or logs.
8. **Acceptance.** (a) With one tool failing, the other four reach `ready` and the window opens; (b) toggle round trip: off then on restores `ready`; connector-native code commands stay listed while off, while markdown commands of a disabled connector are intentionally not offered (the Settings switch re-enables it); (c) an ambiguous prompt triggers no Core route; (d) swarm-down, port-collision and malformed-manifest fixtures pass; (e) substrate-down leaves a session usable and re-attaches on recovery.
9. **Phase 6 (U3a/U3b) build spec.** `specs/phoenix-supervision.md` is the normative contract for items 5–6 above: roster/boot shapes, per-launch bearer lifecycle, the 4041 port-fallback algorithm, drain-on-off, the idempotent non-blocking `SessionStart` hook, the merged `127.0.0.1:7410` MCP entry (merged shape; loopback-proxy replacement pending per phoenix-supervision Status (b)), and the auto-steering consumer. Status 2026-12-22: roster loader, initial attach decision and initial toolkit wire schemas merged (PR #17) in their initial shapes only; the `toolkit.ts` amendments (§§2, 5, 6), removal of the `bearerTokenEnvVar` direct-send MCP entry in favour of Main's proxy entry (§7), Phoenix supervision + `swarm_*` exposure are pending tracked follow-ups listed in `specs/phoenix-supervision.md` Status (merged shapes remain the current protocol until those land) — blocked on the Phoenix/NIF loopback definition landing in a pinned checkout (SPE-52302, no 4041/bearer contract there yet); SessionStart hook + steering consumer pending (SPE-52303).
10. **Renderer surfaces (Swarm health, Substrate session).** Settings → toolkit shows the Swarm health status, port, roster size and quarantined count on the Swarm row (hidden while Swarm is turned off), and renders `unavailable(credentials-missing)` as its own message. The composer toolbar shows the current session's attach state (`attaching`, `attached`, `needs-credentials`, `offline`, `detached`; no registry record reads as `detached`) with a steering pause toggle bound to `steeringPaused`; the toggle is disabled without a record. On desktop the attach registry lives in Electron Main (2026-12-28, `specs/phoenix-supervision.md` §7; Windows reports Substrate `unavailable(platform-unsupported)`); other assemblies keep it in the workspace CLI. `substrate/attachStatus` and `substrate/steeringPause` are routed by the Host for that workspace's running runtime (never spawning one); with no runtime the control is hidden. There is no status notification, so the renderer re-reads every 5 s while visible.
