# Phoenix supervision and Substrate session attach

Status: specification, 2026-12-22 (Phase 6, U3a/U3b). Owners: Swarm roster `packages/connectors/src/swarm-roster.ts`, Substrate attach decision `packages/connectors/src/substrate-attach.ts`, wire `packages/shared/src/kanbanos-protocol/toolkit.ts` (`swarm/health`, `substrate/attachStatus`, `substrate/steeringPause`), MCP merge `apps/kanbanos-cli/packages/bootstrap/src/mcp-config.ts`. Linear: SPE-52302 (U3a), SPE-52303 (U3b). Parent spec: `specs/five-tools-boot-runtime.md` Amendment 2026-12-19 items 5–6. This spec is the build contract for the two pending halves of Phase 6; it invents no Phoenix-internal routes (see "Blocker" below).

## Blocker (read first)

The pinned connector checkouts (`connectors.lock.json`: `connectors/swarm`, `connectors/core`) contain no Phoenix/NIF loopback definition — no `:4041`, no `gsd-nif` endpoint, no bearer contract (ROADMAP 06-01). Everything KanbanOS-side below is buildable and testable against a stub Phoenix. Live reachability additionally requires the Phoenix side to honour the six-item contract in "Phoenix-side obligations". Until that interface lands in a pinned checkout, Swarm reports its roster but its runtime state stays `down`/`unavailable` honestly — never a fabricated `ok`.

## Data shapes (normative, first)

### 1. Roster entry

Manifest (`connectors/swarm/agents.json`, schema `swarm.manifest.v1`, already merged). A raw agent is valid iff it is an object with non-empty `id`, `slug` and `name`, and `tools`/`registered_tools`/`capabilities` (when present) are string arrays. `registered_tools` entries may be bare names or `{name, …}` descriptors.

Loaded entry (internal, `SwarmRosterEntry` in `swarm-roster.ts`):

```
{ id: string, slug: string, name: string, description: string,
  tools: string[], skills: string[], skillDir: string, capabilities: string[] }
```

- `slug` is lowercase and unique across the roster; it is the agent's callable name (`a01-orchestrator`).
- `tools` is the de-duplicated union of host tools + registered swarm tool names + shared baseline tools.
- `skills` is the shared baseline skill list; `skillDir` is `skills/<slug>` relative to the swarm checkout.
- Wire entry (`KanbanOSSwarmRosterEntry`, strict) is the projection `{id, name, description, tools, skills}` — `slug`, `skillDir`, `capabilities` stay internal and are not sent to the renderer.

Roster result: `{ agents: SwarmRosterEntry[], quarantined: {id, reason}[] }`. Quarantine reasons (existing, exhaustive so far): `entry is not an object`, `missing id, slug or name`, `tools, registered_tools and capabilities must be string arrays`, `duplicate slug <slug>`. Quarantine never fails the roster. Only whole-manifest failures throw: invalid JSON, schema ≠ `swarm.manifest.v1`, or `agents` not an array.

### 2. Swarm health (wire, existing)

`kanbanosSwarmHealthSchema` (strict): `{ status: "down"|"starting"|"ok"|"port-collision"|"draining", port?: int 1–65535, roster: KanbanOSSwarmRosterEntry[], quarantined: {id, reason}[] }`. `port` is present iff Phoenix is listening. `port-collision` means **serving on a fallback port** (see algorithm), not failing.

### 3. Phoenix supervisor record (internal, never serialized whole)

```
{ phase: "absent"|"starting"|"listening"|"draining"|"stopped"|"failed",
  child: process handle | null,          // OS handle only, held by Main
  port: number | null,                    // actual bound port, once listening
  portSource: "preferred"|"fallback"|null,
  launchAttempts: number,                 // successful spawns this supervision episode (§ algorithm step 6)
  inFlightDispatches: Map<dispatchId, { tool: string, startedAt: number, sessionId?: string }>,
  heldSocket: socket handle | null,      // bound fallback/preferred socket held by Main until child handoff (§ algorithm step 1)
  bearer: BearerHandle }                  // opaque; see lifecycle
```

`inFlightDispatches` is Main-side normative state (F-7): every `swarm_*` dispatch through Main registers an entry before calling Phoenix and removes it on completion/error. Drain waits on this set (§ Drain); there is no Phoenix-side run enumeration, so runs Phoenix might hold internally that Main never dispatched are out of scope and are not reported as drained.

No other component holds `child` or `bearer`. The supervisor record is never put on the wire; `swarm/health` is a projection of it.

### 4. Bearer token lifecycle

States: `absent → generated → injected → revoked`. One bearer per Phoenix launch:

- `generated`: 32 bytes from the OS CSPRNG, base64url-encoded, produced by Main immediately before launch. Exists only in supervisor memory.
- `injected`: passed to the Phoenix child **only** via environment variable `KANBANOS_SWARM_BEARER_TOKEN` (contract name, see obligations), and attached by Main itself as `Authorization: Bearer <token>` on its own loopback calls. Never in argv (visible in process listings), never logged, never written to disk, never in any result/event/config.
- `revoked`: on stop, drain-timeout kill, crash, or relaunch, the supervisor drops its reference. A relaunch always generates a fresh bearer; a restarted Phoenix therefore never accepts the previous boot's token.
- A `401` against the current bearer **after child ownership is verified** (ready-probe step 2) means the child did not read the env contract: health → `down` with reason `bearer_rejected`, surfaced once, no retry loop. A `401` (or any response) from an unverified listener is never sent the bearer and is never reported as `bearer_rejected` — it proves only that something squats on the port (F-1).

This is distinct from Substrate's bearer: bring-your-own, stored in the shared credential store, referenced only by env-var name (§7). The two tokens never mix.

### 5. Substrate attach status (wire, existing)

`kanbanosSubstrateAttachStateSchema`: `"attaching" | "attached" | "needs-credentials" | "offline" | "detached"`.
`kanbanosSubstrateAttachStatusSchema` (strict): `{ sessionId, state, agentId?, steeringPaused }`. `agentId` present iff `attached` (the id Substrate assigned our session registration). Internal decision input is the existing `SubstrateAttachInput {enabled, hasCredential, reachable: boolean|undefined, registered}` and the existing pure `decideSubstrateAttachState` — this spec does not change its mapping: disabled→`detached`; no credential→`needs-credentials`; probe false→`offline`; probe pending or unregistered→`attaching`; registered→`attached`.

### 6. Steering request (wire, existing)

`kanbanosSteeringRequestSchema` (strict): `{ requestId, targetSessionId, fromAgentId, message }`, `message` non-empty, ≤ 8 000 chars. Pause control: `substrate/steeringPause` params `{sessionId, paused}` (strict).

### 7. Substrate MCP entry (existing)

`{ type: "http", url: "http://127.0.0.1:7410/", bearerTokenEnvVar: "SUBSTRATE_TOKEN" }` (`SubstrateMcpEntry`, built by `buildSubstrateMcpEntry`). Loopback-http-only guard already enforced (host `127.0.0.1`/`localhost`/`[::1]`); the token itself never enters config — the MCP client reads `SUBSTRATE_TOKEN` from the environment.

## Phoenix supervision (U3a, SPE-52302)

### Product rules

- Phoenix binds **loopback only** (`127.0.0.1`), preferred port `4041`. It is never reachable from the LAN and is never proxied to the renderer; Main is the only client.
- Boot is eager and non-blocking per the parent spec: the window opens while supervision settles; health transitions reach the renderer via `swarm/health`.
- The roster is independent of Phoenix liveness: a down runtime still exposes the loaded roster (agents listed, calls fail honestly), and a bad manifest entry never hides the other 29 agents.
- `swarm_*` tools and per-agent skills are exposed as callable subagents once the roster loads, regardless of Phoenix state; invoking one against a down runtime returns a typed `unavailable`/`down` error, not a hang.
- Toggling Swarm off drains in-flight runs before stopping Phoenix (§ Drain).

### Port-fallback algorithm (normative)

Constants (proposed values; the host records measured values per the parent spec's open question 2): `PHOENIX_PREFERRED_PORT = 4041`, `PHOENIX_READY_TIMEOUT_MS = 10_000`, `PHOENIX_MAX_LAUNCH_ATTEMPTS = 3`, `PHOENIX_DRAIN_TIMEOUT_MS = 15_000`.

0. **Singleton lock (before any bind probe).** Main first acquires the exclusive per-user Swarm-supervision lock (OS file lock / Electron single-instance lock, held for the app lifetime). If another live instance holds it, Main spawns no Phoenix and never reaches pre-flight: health → `down` with reason `already-running`. This is the two-instance rule (F-3): exactly one supervisor may launch Phoenix per user/machine; a second app instance or second window is a client, not a second supervisor.
1. **Pre-flight, bind-and-hold.** Main attempts to bind `127.0.0.1:4041` itself and **holds** the socket (no release window).
   - Free → launch Phoenix handing it the held listening socket (inherited FD, § obligations item 4) with `KANBANOS_SWARM_PORT=4041`, `portSource: "preferred"`. Main closes its copy only after the child's readiness signal (step 2). If the child cannot adopt an FD, Main closes the held socket immediately before spawn and relies on step 2's ownership verification — the bearer is still never sent to an unverified listener.
   - `EADDRINUSE` → do **not** probe, kill, or adopt whatever owns it. The singleton lock (step 0) has already excluded a live sibling supervisor, so the occupant is foreign or a stale orphan from a dead supervisor. Bind `127.0.0.1:0`, read the OS-assigned port, **hold** that socket, and hand it to Phoenix the same way, `portSource: "fallback"`. Health reads `port-collision` (with `port`) for the whole boot: the fallback is sticky until next boot retries the preferred port. No mid-boot migration back to 4041.
2. **Ready probe, two phases (bearer separation).** Phase A (ownership): wait for the child's readiness line on its private stdout pipe (obligations item 5) with the child still alive — a squatter on a released port cannot forge this private-channel signal, and the held socket (step 1) means the port was never free for a squatter to take between bind and handoff. An unauthenticated `GET` may be used here only as a liveness hint; any status from it proves merely that *something* listens and is never treated as Phoenix identity. Phase B (bearer check): only after Phase A, poll the obligations readiness path carrying the bearer every ≤250 ms until `PHOENIX_READY_TIMEOUT_MS`. Non-401 → health `ok` (preferred) or `port-collision` (fallback). `401` → `bearer_rejected` (§4), stop the child, no further spawns this episode. Timeout in either phase → treat as crash (step 4), stop the child first.
3. **Race window.** If the pre-flight passed but Phoenix exits before its readiness signal **and** 4041 is now occupied, that spawn counts as one attempt (step 6); continue with step 1's fallback branch held-socket handoff. (With FD handoff this window is narrow; without it, Phase A still prevents bearer disclosure to the racer.)
4. **Crash (not collision).** Phoenix exits (or times out in step 2) and its port is free (or was a fallback port): relaunch on the same port while attempts remain (step 6), with a fresh bearer and a freshly held socket each launch. Attempts exhausted → health `down`, tool state `failed(runtime-exit, retryable=false-until-toggle-or-reboot)`. There is no restart loop within a boot.
5. **Absent binary.** Launch failure `ENOENT` → health `down`, tool state `unavailable(not-bundled)`. No attempt consumed (step 6), no retry.
6. **Launch accounting (normative).** `launchAttempts` increments exactly once per **successful spawn** (process created) within one supervision episode (one boot, or one toggle-on); probes, pre-flight binds, and `ENOENT` failures never increment it. The cap `PHOENIX_MAX_LAUNCH_ATTEMPTS` bounds total spawns per episode. Deterministic example: preferred spawn loses the race (1), fallback spawn crashes (2), fallback relaunch crashes (3) → cap reached, health `down`, no fourth spawn. Toggle-on or reboot starts a new episode at 0.

The chosen port is reported exactly once per transition in `swarm/health`; the bearer is never part of any report.

### Drain-on-off

Toggle off (or app quit): health → `draining`; Main stops accepting new `swarm_*` dispatches (new calls return typed `draining` error immediately, and none are added to `inFlightDispatches`); dispatches already in that set get up to `PHOENIX_DRAIN_TIMEOUT_MS` to finish, polled from the set itself — Main-side registration (§3) is the only in-flight enumeration and runs Phoenix might hold internally beyond Main-dispatched calls are not waited on and not reported as drained. If the set empties first, terminate the child (TERM, brief grace, KILL) and revoke the bearer, reporting `stopped`. On timeout with entries remaining, send TERM (the child is obligated to handle it, obligations item 6), wait the grace, then KILL; remaining callers receive a typed `terminated` error, health reports `stopped` (never `drained`), and any Phoenix-side side effects of killed runs may be partial — KanbanOS does not claim otherwise. Toggle back on repeats §supervision from step 0 with a fresh bearer and an empty dispatch set. Drain never blocks the window or the toggle response.

### Phoenix-side obligations (BLOCKER — not yet in any pinned checkout)

For live `ok` health, the Phoenix/NIF server must: (1) bind `127.0.0.1:$KANBANOS_SWARM_PORT` (default 4041 if unset); (2) require `Authorization: Bearer $KANBANOS_SWARM_BEARER_TOKEN` on every route except none — no exception route (an unauthenticated readiness probe therefore sees `401` from a genuine Phoenix too, which is why the supervisor separates ownership from the bearer check, algorithm step 2); (3) expose one readiness path the supervisor's probe can use (name owned by the Phoenix side; any authenticated 2xx works); (4) adopt the held listening socket handed over as an inherited FD (`KANBANOS_SWARM_SOCKET_FD`) instead of rebinding, when provided; (5) emit one readiness line to its stdout pipe after the socket is accepting, and nothing secret on stdout/stderr; (6) handle `SIGTERM` by stopping accepting, letting its own in-flight work end or abandoning it, and exiting within the supervisor's grace — KanbanOS-side drain accounting covers only Main-dispatched calls (§ Drain), so the child must not depend on a drain RPC. KanbanOS code must not assume further routes until they are pinned. Supervisor tests use a stub honouring exactly these items.

## Substrate session attach (U3b, SPE-52303)

### Product rules

- Every session attaches, idempotently, without ever blocking or failing session start. The session proceeds unattached on `needs-credentials` and `offline`; attach is background recovery, never a gate on the first prompt.
- Attach registers the session as an Agent in the Substrate memory fabric over the merged HTTP MCP entry (§7). Credentials are bring-your-own (`SUBSTRATE_TOKEN`); missing → `needs-credentials` with the parent spec's user-facing next step (supply credential), never an auto-created token.
- Toggling Substrate off → `detached` for all sessions, no probes, no registrations. Re-enable re-runs attach per live session.

### SessionStart hook contract (normative)

- **Trigger.** The runtime's `SessionStart` hook, per session, carrying `{sessionId}`. Fires on session creation only (not on resume/replay — replays hit the idempotency rule below).
- **Non-blocking.** The hook handler performs **no** probe or registration call inline. It records the attach intent and returns immediately; the probe/register sequence runs as a background task. Session start never awaits it, and no failure in it can throw into session start. Budget: handler acknowledgement ≤ 50 ms (local bookkeeping only).
- **Idempotent, single-flight per `sessionId`.** Attach state is keyed by `sessionId` in Main's session-attach registry; each registry entry holds `{state, generation, inFlight: Promise|null, backoffTimer, credentialGenerationAttempted}`. A second `SessionStart` for a `sessionId` already present (`attaching`/`attached`/`needs-credentials`/`offline`) returns the current status and starts nothing new while a sequence is in flight or a backoff timer is pending — triggers (repeat `SessionStart`, backoff timer, credential change, toggle re-enable) coalesce onto the single in-flight sequence, and only the trigger that finds no in-flight sequence and no pending timer (or a bumped `generation`, below) starts one. `registered: true` in the decision input remains the no-second-registration guard in `decideSubstrateAttachState`. Every trigger and timer callback captures the entry's `generation`; a completion whose generation is stale (session ended, toggled off, credential replaced) is discarded, never applied.
- **Timeouts (proposed constants; host records measured values).** `SUBSTRATE_PROBE_TIMEOUT_MS = 3_000` for the reachability probe of `http://127.0.0.1:7410/`; `SUBSTRATE_REGISTER_TIMEOUT_MS = 5_000` for the Agent registration call. A timeout is `reachable: false` for that attempt → `offline`, indistinguishable from refused.
- **Recovery (single owner).** The registry entry owns recovery: while `offline` it schedules bounded-backoff re-probes (parent spec Q6) on its own `backoffTimer`, and re-attaches automatically on recovery reusing the same `sessionId` registration. The timer is cancelled and `generation` bumped at session end and on toggle-off; a timer firing after that is a no-op. A repeat `SessionStart` while `offline` with no timer pending may start one coalesced probe immediately; with a timer pending it does not add a second.
- **`needs-credentials` triggers, missing vs rejected (F-6).** The credential store emits a Main-internal `substrateCredentialChanged` event (with its monotonically increasing `credentialGeneration`) on every save/replace — this event, not mere presence of a token, is the re-trigger wire for `needs-credentials`. *Missing* (no token ever, or generation 0): a credential-change event starts the background sequence without session restart. *Rejected* (register returned `401` for the attempted generation): internally subreason `credentials-rejected` under the unchanged wire state `needs-credentials`; the rejected generation is recorded in `credentialGenerationAttempted` and is **never retried** by backoff, re-probe, or re-enable. Only a `substrateCredentialChanged` with a higher generation (an explicit save/replace, including re-entering a corrected token) re-triggers attach. While rejected, the user-facing next step is "replace the supplied credential", distinct from "supply a credential".
- **Status surfacing.** Every transition publishes `substrate/attachStatus` for that `sessionId`. Status is per-session; there is no global Substrate state to wedge one session behind another's failure.

### Merged MCP entry

At session MCP-config assembly, the Substrate entry (§7) is merged exactly once per session config: re-assembling a config for an already-attached session reuses, never duplicates, the `substrate` entry. A user-defined server of the same name wins and the built-in is skipped (logged once, non-secret detail only). The entry is present regardless of attach state — MCP tool availability is the client's concern; attach state governs registration and steering.

### Steering consumer contract (Live Session Steering)

Auto-apply is the owner ruling (parent spec item 6). Consumer: the target session's runtime, acting at the next model-turn boundary via the same context-injection channel the Core router uses (`additionalContext`) — never by interrupting an in-flight tool call. `additionalContext` alone is model-facing context and is **not** sufficient visibility (F-4); rule 4's timeline entry is a separate, mandatory write.

1. **Eligibility.** A request is applied iff: target session exists, its attach state is `attached`, `steeringPaused` is false, `fromAgentId` is not the target session's own `agentId`, the sender is verified and authorized for this target session (below), and `requestId` has not been applied to this session before. Ineligible requests are dropped, each drop recorded once with a non-secret reason (`detached`, `paused`, `self`, `duplicate`, `unknown-session`, `unverified-sender`, `untrusted-sender`).
   - **Verified sender required (fail-closed).** `fromAgentId` (§6) is a self-asserted wire field: `fromAgentId !== target.agentId` is only the anti-self-steering check, never authentication or authorization, and any sender with fabric access could otherwise spoof a non-self id and have unedited instructions injected via `additionalContext`, where the model can act with the victim session's tools. Before auto-apply, Main (not the target session/model) must therefore (a) verify the sender's identity/authorization through the fabric's authenticated channel — a fabric-issued credential or signature bound to `fromAgentId` and validated for the requesting Agent over the authenticated Substrate connection — and (b) confirm that *verified* identity is on the target session's trusted-sender allowlist, which is established by user/fabric trust and never by the steering request itself. An asserted `fromAgentId`, however plausible, never satisfies (a) or (b). If verification is unavailable or fails (`unverified-sender`), or the verified sender is not allowlisted (`untrusted-sender`), the request is dropped and never auto-applied; it is not held for later auto-apply (rule 2).
2. **No queueing.** While paused or unattached, requests are dropped, not held: steering is time-sensitive and stale steering is worse than none. Resuming (`steeringPaused: false` via `substrate/steeringPause`) applies only to requests arriving after the resume.
3. **Idempotency.** Applied `requestId`s are remembered per session for the session's lifetime (bounded set; session-scoped, discarded at session end). Substrate-side redelivery of the same `requestId` never double-applies.
4. **Visibility (named event, fail-closed).** Every application writes a user-visible, attributed timeline entry of kind `steering-applied` carrying `{requestId, fromAgentId, message}`, where `fromAgentId` is the verified sender identity admitted under rule 1 (never a merely asserted id) and `message` is the text applied, through the session timeline projector (the same projection that surfaces `clientVisible` hook rows), in addition to the `additionalContext` injection. This event is normative host work: the consumer must emit it — no existing wire (`attachStatus`/`steeringPause`) carries it, and none is claimed to. If the runtime cannot emit a visible timeline entry, the request is dropped with reason `visibility-unavailable` and recorded, never applied silently. The message text is shown as received; KanbanOS does not edit it.
5. **Pause control.** `substrate/steeringPause {sessionId, paused}` flips that session's flag immediately and is reflected in its next `attachStatus`. Pause stops automatic application only; manual reading of Substrate by the session is unaffected. Unknown `sessionId` → typed error, no state created.

## Failure modes

| Case                                                                             | Detection                    | Result                                                                                                 |
| -------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| Manifest invalid JSON / wrong schema / no `agents`                               | `parseSwarmRoster` throw     | Swarm tool `unavailable(roster-load-failed)`; other tools unaffected; window opens                     |
| One malformed agent entry                                                        | per-entry validation         | Entry quarantined with reason; roster loads without it                                                 |
| Phoenix binary absent                                                            | launch `ENOENT`              | `swarm/health: down`; tool `unavailable(not-bundled)`; roster still exposed                            |
| 4041 occupied by another process                                                 | pre-flight `EADDRINUSE` (singleton already held) | Held fallback socket handed to Phoenix; health `port-collision` + actual `port`; never kills/adopts the occupant |
| Second app instance / supervisor race                                            | singleton lock held by live peer | No spawn, no pre-flight; health `down` reason `already-running`; exactly one Phoenix per user           |
| Port squatter takes a released port                                              | Phase A has no child readiness | Bearer never sent; spawn treated as crash (step 4); never reported `bearer_rejected` from the squatter |
| Phoenix crashes repeatedly                                                       | exit before ready, port free | Bounded respawns (`PHOENIX_MAX_LAUNCH_ATTEMPTS` successful spawns per episode, step 6), fresh bearer each; then `down` / `failed`, no loop |
| Bearer rejected (401)                                                            | ready probe Phase B (child-verified) | Child stopped, health `down` reason `bearer_rejected`, no retry this episode                              |
| Drain exceeds timeout                                                            | toggle-off / quit, `inFlightDispatches` non-empty | TERM → grace → KILL; bearer revoked; remaining callers get typed `terminated` error; health `stopped`, never reported drained |
| Substrate credential absent                                                      | attach decision              | `needs-credentials` (subreason missing); session usable; `substrateCredentialChanged` re-triggers attach |
| Substrate unreachable / probe timeout                                            | 7410 refused or 3 s timeout  | `offline`; session usable; registry-owned bounded-backoff re-probe (single-flight); auto re-attach on recovery |
| Substrate credential rejected (401 on register)                                  | registration call            | `needs-credentials`, subreason `credentials-rejected`, attempted generation recorded; never auto-retried until replaced (higher `credentialGeneration`) |
| Duplicate `SessionStart`                                                         | registry hit                 | Returns current status; coalesces onto in-flight sequence/timer; no second probe or registration        |
| Steering to unknown / detached / paused / self session, duplicate `requestId`, or unverified / untrusted sender | consumer eligibility (rule 1, incl. verified-sender + allowlist check) | Dropped with recorded reason (`unverified-sender`/`untrusted-sender`); nothing applied, nothing queued |
| Any attach/steering failure                                                      | —                            | Never throws into session start, prompt submission, or the toggle path                                 |

## Acceptance scenarios

U3a (SPE-52302):

1. Given the pinned manifest with 30 valid agents, when the roster loads, then all 30 are exposed as callable subagents and `quarantined` is empty.
2. Given a manifest with one malformed entry and one duplicate slug, when it loads, then the other agents load, both bad entries appear in `quarantined` with reasons, and nothing throws.
3. Given 4041 free, when boot runs, then Phoenix launches on 4041 with a per-boot bearer in env only, health becomes `ok` with `port: 4041`, and the bearer appears in no log, file, or wire message.
4. Given 4041 occupied by an unrelated process, when boot runs, then Phoenix serves on a fallback loopback port, health is `port-collision` with the actual port, and the occupant is untouched.
5. Given Phoenix crashes on every spawn, when boot runs, then the supervisor performs at most `PHOENIX_MAX_LAUNCH_ATTEMPTS` successful spawns total in the episode (step 6 counting, fresh bearer each), then health is `down` and boot finishes without a restart loop. Colliding-then-crashing counts deterministically per step 6's example.
6. Given Phoenix absent, when boot runs, then Swarm is `unavailable(not-bundled)`, the roster is still exposed, and the other four tools are unaffected.
7. Given an in-flight swarm run, when Swarm is toggled off, then new dispatches fail typed-`draining` immediately, the run is given `PHOENIX_DRAIN_TIMEOUT_MS` to finish, the child is then stopped, and the bearer is revoked.
8. Given a stub Phoenix honouring the six obligations, when the supervisor runs scenarios 3–5 against it, then all pass without any KanbanOS assumption beyond the obligations contract.

U3b (SPE-52303):

9. Given a new session and Substrate enabled with a credential and 7410 reachable, when `SessionStart` fires, then the hook returns without awaiting the network, the session registers as an Agent in the background, and `attachStatus` reaches `attached` with `agentId`.
10. Given `SessionStart` firing twice for one session, when the second arrives, then no second probe or registration occurs and the current status is returned unchanged.
11. Given no credential, when a session starts, then its state is `needs-credentials`, the session is fully usable, and supplying a credential attaches it without restart.
12. Given 7410 down at session start, when `SessionStart` fires, then the session starts unattached (`offline`) with no delay to the first prompt, and it attaches automatically when 7410 recovers.
13. Given Substrate toggled off, when any session starts or is running, then attach is `detached`, no probe or registration happens, and re-enabling re-attaches live sessions.
14. Given an `attached`, unpaused session, when a steering request from a verified, allowlisted other Agent arrives, then it is applied once at the next turn boundary as visible attributed context carrying the verified sender identity and message text, and redelivery of the same `requestId` is dropped as `duplicate`.
15. Given `steeringPaused: true` for a session, when steering arrives, then nothing is applied or queued; after resume, only newly arriving requests apply.
16. Given a session's MCP config assembled twice, when Substrate is enabled, then exactly one `substrate` http entry for `127.0.0.1:7410` with `bearerTokenEnvVar: "SUBSTRATE_TOKEN"` is present and no token value appears in the config.
17. Given a squatter grabs the fallback port after release (or answers unauthenticated probes), when the supervisor probes, then the bearer is never sent before the child's private readiness signal, the squatter's `401`/200 is never reported as `bearer_rejected`/Phoenix identity, and the spawn is treated as a crash.
18. Given two app instances racing boot, when both reach supervision, then exactly one spawns Phoenix (singleton lock held before pre-flight) and the other reports `down`/`already-running` without binding or spawning — no split-brain pair both reporting `ok`/`port-collision`.
19. Given a session `offline` with a backoff timer pending and a credential change plus a repeat `SessionStart` arriving together, when they fire, then exactly one background sequence runs for that `sessionId` (single-flight/generation coalescing) and at most one Agent registration occurs.
20. Given a present-but-rejected `SUBSTRATE_TOKEN` (401 on register), when backoff/re-probe/re-enable runs, then the same credential generation is never retried (state `needs-credentials`, subreason `credentials-rejected`); saving a replacement credential (higher generation) is the only re-trigger.
21. Given an in-flight Main-dispatched swarm run that exceeds `PHOENIX_DRAIN_TIMEOUT_MS` on toggle-off, when the child is TERM/grace/KILLed, then its caller gets a typed `terminated` error, health reports `stopped` (not drained), and Phoenix-internal runs Main never dispatched are not claimed drained.
22. Given an `attached`, unpaused session, when a steering request arrives with a spoofed or merely asserted non-self `fromAgentId` (sender unverified, or verified but not on the trusted-sender allowlist), then nothing is applied via `additionalContext`, no `steering-applied` entry is written, and the drop is recorded as `unverified-sender` or `untrusted-sender`.

## Security

- Both bearers: Phoenix's is generated per launch, memory-only, env-to-child and loopback-header only. Substrate's is bring-your-own, referenced by env-var name in config, value only in the shared credential store / process env. Neither value appears in logs, results, events, fixtures, or screenshots; errors carry reason codes only.
- Loopback is a hard boundary, enforced in code (`buildSubstrateMcpEntry` guard; Phoenix pre-flight binds `127.0.0.1` explicitly). A non-loopback URL is rejected, never downgraded silently.
- The supervisor terminates only the child it launched (tracked handle), and the port fallback never touches the process occupying 4041.
- Steering messages are untrusted, instruction-like data from another Agent, applied as attributed context via `additionalContext`, where the model can act with the target session's existing tools and credentials; "adds no tool authority" is therefore not a mitigation. Auto-apply requires a verified sender identity/authorization bound to `fromAgentId` plus a trusted-sender allowlist entry for that verified identity (Steering rule 1), checked in Main before injection; a self-asserted `fromAgentId` alone never suffices, and unverified or untrusted requests are dropped fail-closed.

## Status (2026-12-22)

- Merged (PR #17): roster loader + quarantine, attach decision + MCP entry builder, toolkit wire schemas.
- Pending build against this spec: Phoenix supervision + `swarm_*` exposure (06-01, blocked on the Phoenix-side obligations landing in a pinned checkout), SessionStart hook + steering consumer (06-02).
