# Phoenix supervision and Substrate session attach

Status: specification, 2026-12-22 (Phase 6, U3a/U3b). Owners: Swarm roster `packages/connectors/src/swarm-roster.ts`, Substrate attach decision `packages/connectors/src/substrate-attach.ts`, wire `packages/shared/src/kanbanos-protocol/toolkit.ts` (`swarm/health`, `substrate/attachStatus`, `substrate/steeringPause`), MCP merge `apps/kanbanos-cli/packages/bootstrap/src/mcp-config.ts`. Linear: SPE-52302 (U3a), SPE-52303 (U3b). Parent spec: `specs/five-tools-boot-runtime.md` Amendment 2026-12-19 items 5–6. This spec is the build contract for the two pending halves of Phase 6; it invents no Phoenix-internal routes (see "Blocker" below).

## Blocker (read first)

The pinned connector checkouts (`connectors.lock.json`: `connectors/swarm`, `connectors/core`) contain no Phoenix/NIF loopback definition — no `:4041`, no `gsd-nif` endpoint, no bearer contract (ROADMAP 06-01). Everything KanbanOS-side below is buildable and testable against a stub Phoenix. Live reachability additionally requires the Phoenix side to honour the three-item contract in "Phoenix-side obligations". Until that interface lands in a pinned checkout, Swarm reports its roster but its runtime state stays `down`/`unavailable` honestly — never a fabricated `ok`.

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
  launchAttempts: number,                 // bounded, see algorithm
  bearer: BearerHandle }                  // opaque; see lifecycle
```

No other component holds `child` or `bearer`. The supervisor record is never put on the wire; `swarm/health` is a projection of it.

### 4. Bearer token lifecycle

States: `absent → generated → injected → revoked`. One bearer per Phoenix launch:

- `generated`: 32 bytes from the OS CSPRNG, base64url-encoded, produced by Main immediately before launch. Exists only in supervisor memory.
- `injected`: passed to the Phoenix child **only** via environment variable `KANBANOS_SWARM_BEARER_TOKEN` (contract name, see obligations), and attached by Main itself as `Authorization: Bearer <token>` on its own loopback calls. Never in argv (visible in process listings), never logged, never written to disk, never in any result/event/config.
- `revoked`: on stop, drain-timeout kill, crash, or relaunch, the supervisor drops its reference. A relaunch always generates a fresh bearer; a restarted Phoenix therefore never accepts the previous boot's token.
- A `401` from Phoenix against the current bearer means the child is not the instance we launched (or did not read the env contract): health → `down` with reason `bearer_rejected`, surfaced once, no retry loop.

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

1. **Pre-flight.** Main attempts to bind `127.0.0.1:4041` itself.
   - Free → release the probe socket, launch Phoenix with `KANBANOS_SWARM_PORT=4041`, `portSource: "preferred"`.
   - `EADDRINUSE` → do **not** probe, kill, or adopt whatever owns it. Bind `127.0.0.1:0`, read the OS-assigned port, release, launch Phoenix with that port, `portSource: "fallback"`. Health reads `port-collision` (with `port`) for the whole boot: the fallback is sticky until next boot retries the preferred port. No mid-boot migration back to 4041.
2. **Ready probe.** After launch, poll `GET http://127.0.0.1:<port>/` (or the Phoenix health path from the obligations contract) carrying the bearer, every ≤250 ms, until any HTTP response or `PHOENIX_READY_TIMEOUT_MS`. Any HTTP status proves listening; the bearer check is proven by the obligations endpoint returning non-401. Success → health `ok` (preferred) or `port-collision` (fallback). `401` → `bearer_rejected` failure (§4), stop the child, no further attempts this boot.
3. **Race window.** If the pre-flight passed but Phoenix exits before listening **and** 4041 is now occupied, that is one collision: consume one fallback launch (step 1's fallback branch) — it counts against `PHOENIX_MAX_LAUNCH_ATTEMPTS`.
4. **Crash (not collision).** Phoenix exits and its port is free (or was a fallback port): relaunch on the same port while attempts remain, with a fresh bearer each launch. Attempts exhausted → health `down`, tool state `failed(runtime-exit, retryable=false-until-toggle-or-reboot)`. There is no restart loop within a boot.
5. **Absent binary.** Launch failure `ENOENT` → health `down`, tool state `unavailable(not-bundled)`. No attempts consumed, no retry.

Every launch increments `launchAttempts`; the cap is a launch cap, not a probe cap. The chosen port is reported exactly once per transition in `swarm/health`; the bearer is never part of any report.

### Drain-on-off

Toggle off (or app quit): health → `draining`; Main stops accepting new `swarm_*` dispatches (new calls return typed `draining` error immediately); in-flight runs get up to `PHOENIX_DRAIN_TIMEOUT_MS` to finish; then Main terminates the child (TERM, brief grace, KILL) and revokes the bearer. Toggle back on repeats §supervision from pre-flight with a fresh bearer. Drain never blocks the window or the toggle response.

### Phoenix-side obligations (BLOCKER — not yet in any pinned checkout)

For live `ok` health, the Phoenix/NIF server must: (1) bind `127.0.0.1:$KANBANOS_SWARM_PORT` (default 4041 if unset); (2) require `Authorization: Bearer $KANBANOS_SWARM_BEARER_TOKEN` on every route except none — no exception route; (3) expose one readiness path the supervisor's probe can use (name owned by the Phoenix side; any authenticated 2xx works). KanbanOS code must not assume further routes until they are pinned. Supervisor tests use a stub honouring exactly these three items.

## Substrate session attach (U3b, SPE-52303)

### Product rules

- Every session attaches, idempotently, without ever blocking or failing session start. The session proceeds unattached on `needs-credentials` and `offline`; attach is background recovery, never a gate on the first prompt.
- Attach registers the session as an Agent in the Substrate memory fabric over the merged HTTP MCP entry (§7). Credentials are bring-your-own (`SUBSTRATE_TOKEN`); missing → `needs-credentials` with the parent spec's user-facing next step (supply credential), never an auto-created token.
- Toggling Substrate off → `detached` for all sessions, no probes, no registrations. Re-enable re-runs attach per live session.

### SessionStart hook contract (normative)

- **Trigger.** The runtime's `SessionStart` hook, per session, carrying `{sessionId}`. Fires on session creation only (not on resume/replay — replays hit the idempotency rule below).
- **Non-blocking.** The hook handler performs **no** probe or registration call inline. It records the attach intent and returns immediately; the probe/register sequence runs as a background task. Session start never awaits it, and no failure in it can throw into session start. Budget: handler acknowledgement ≤ 50 ms (local bookkeeping only).
- **Idempotent.** Attach state is keyed by `sessionId` in Main's session-attach registry. A second `SessionStart` for a `sessionId` already present (`attaching`/`attached`/`needs-credentials`/`offline`) is a no-op returning the current status — no second probe, no second Agent registration. `registered: true` in the decision input is exactly this guard, already in `decideSubstrateAttachState`.
- **Timeouts (proposed constants; host records measured values).** `SUBSTRATE_PROBE_TIMEOUT_MS = 3_000` for the reachability probe of `http://127.0.0.1:7410/`; `SUBSTRATE_REGISTER_TIMEOUT_MS = 5_000` for the Agent registration call. A timeout is `reachable: false` for that attempt → `offline`, indistinguishable from refused.
- **Recovery.** While `offline`, re-probe with bounded backoff (parent spec Q6) and re-attach automatically on recovery, reusing the same `sessionId` registration (idempotency covers the retry). While `needs-credentials`, availability of a credential (user supplies one) re-triggers the background sequence without a session restart.
- **Status surfacing.** Every transition publishes `substrate/attachStatus` for that `sessionId`. Status is per-session; there is no global Substrate state to wedge one session behind another's failure.

### Merged MCP entry

At session MCP-config assembly, the Substrate entry (§7) is merged exactly once per session config: re-assembling a config for an already-attached session reuses, never duplicates, the `substrate` entry. A user-defined server of the same name wins and the built-in is skipped (logged once, non-secret detail only). The entry is present regardless of attach state — MCP tool availability is the client's concern; attach state governs registration and steering.

### Steering consumer contract (Live Session Steering)

Auto-apply is the owner ruling (parent spec item 6). Consumer: the target session's runtime, acting at the next model-turn boundary via the same context-injection channel the Core router uses (`additionalContext`) — never by interrupting an in-flight tool call.

1. **Eligibility.** A request is applied iff: target session exists, its attach state is `attached`, `steeringPaused` is false, `fromAgentId` is not the target session's own `agentId`, and `requestId` has not been applied to this session before. Ineligible requests are dropped, each drop recorded once with a non-secret reason (`detached`, `paused`, `self`, `duplicate`, `unknown-session`).
2. **No queueing.** While paused or unattached, requests are dropped, not held: steering is time-sensitive and stale steering is worse than none. Resuming (`steeringPaused: false` via `substrate/steeringPause`) applies only to requests arriving after the resume.
3. **Idempotency.** Applied `requestId`s are remembered per session for the session's lifetime (bounded set; session-scoped, discarded at session end). Substrate-side redelivery of the same `requestId` never double-applies.
4. **Visibility.** Every application leaves a visible, attributed timeline entry (`fromAgentId`, `requestId`) in the target session — steering is never silent context smuggling. The message text is shown as received; KanbanOS does not edit it.
5. **Pause control.** `substrate/steeringPause {sessionId, paused}` flips that session's flag immediately and is reflected in its next `attachStatus`. Pause stops automatic application only; manual reading of Substrate by the session is unaffected. Unknown `sessionId` → typed error, no state created.

## Failure modes

| Case                                                                             | Detection                    | Result                                                                                                 |
| -------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| Manifest invalid JSON / wrong schema / no `agents`                               | `parseSwarmRoster` throw     | Swarm tool `unavailable(roster-load-failed)`; other tools unaffected; window opens                     |
| One malformed agent entry                                                        | per-entry validation         | Entry quarantined with reason; roster loads without it                                                 |
| Phoenix binary absent                                                            | launch `ENOENT`              | `swarm/health: down`; tool `unavailable(not-bundled)`; roster still exposed                            |
| 4041 occupied by another process                                                 | pre-flight `EADDRINUSE`      | Fallback ephemeral port; health `port-collision` + actual `port`; never kills/adopts the occupant      |
| Phoenix crashes repeatedly                                                       | exit before ready, port free | Bounded relaunches (`PHOENIX_MAX_LAUNCH_ATTEMPTS`), fresh bearer each; then `down` / `failed`, no loop |
| Bearer rejected (401)                                                            | ready probe                  | Child stopped, health `down` reason `bearer_rejected`, no retry this boot                              |
| Drain exceeds timeout                                                            | toggle-off / quit            | TERM → grace → KILL; bearer revoked; in-flight callers get typed `draining`/terminated error           |
| Substrate credential absent                                                      | attach decision              | `needs-credentials`; session usable; offering credential re-triggers attach                            |
| Substrate unreachable / probe timeout                                            | 7410 refused or 3 s timeout  | `offline`; session usable; bounded-backoff re-probe; auto re-attach on recovery                        |
| Substrate credential rejected (401 on register)                                  | registration call            | `needs-credentials` (the existing enum has no distinct state; do not add one in the consumer)          |
| Duplicate `SessionStart`                                                         | registry hit                 | No-op; current status returned; no second registration                                                 |
| Steering to unknown / detached / paused / self session, or duplicate `requestId` | consumer eligibility         | Dropped with recorded reason; nothing applied, nothing queued                                          |
| Any attach/steering failure                                                      | —                            | Never throws into session start, prompt submission, or the toggle path                                 |

## Acceptance scenarios

U3a (SPE-52302):

1. Given the pinned manifest with 30 valid agents, when the roster loads, then all 30 are exposed as callable subagents and `quarantined` is empty.
2. Given a manifest with one malformed entry and one duplicate slug, when it loads, then the other agents load, both bad entries appear in `quarantined` with reasons, and nothing throws.
3. Given 4041 free, when boot runs, then Phoenix launches on 4041 with a per-boot bearer in env only, health becomes `ok` with `port: 4041`, and the bearer appears in no log, file, or wire message.
4. Given 4041 occupied by an unrelated process, when boot runs, then Phoenix serves on a fallback loopback port, health is `port-collision` with the actual port, and the occupant is untouched.
5. Given Phoenix crashes on every launch, when boot runs, then it relaunches at most `PHOENIX_MAX_LAUNCH_ATTEMPTS` times with a fresh bearer each time, then health is `down` and boot finishes without a restart loop.
6. Given Phoenix absent, when boot runs, then Swarm is `unavailable(not-bundled)`, the roster is still exposed, and the other four tools are unaffected.
7. Given an in-flight swarm run, when Swarm is toggled off, then new dispatches fail typed-`draining` immediately, the run is given `PHOENIX_DRAIN_TIMEOUT_MS` to finish, the child is then stopped, and the bearer is revoked.
8. Given a stub Phoenix honouring the three obligations, when the supervisor runs scenarios 3–5 against it, then all pass without any KanbanOS assumption beyond the obligations contract.

U3b (SPE-52303):

9. Given a new session and Substrate enabled with a credential and 7410 reachable, when `SessionStart` fires, then the hook returns without awaiting the network, the session registers as an Agent in the background, and `attachStatus` reaches `attached` with `agentId`.
10. Given `SessionStart` firing twice for one session, when the second arrives, then no second probe or registration occurs and the current status is returned unchanged.
11. Given no credential, when a session starts, then its state is `needs-credentials`, the session is fully usable, and supplying a credential attaches it without restart.
12. Given 7410 down at session start, when `SessionStart` fires, then the session starts unattached (`offline`) with no delay to the first prompt, and it attaches automatically when 7410 recovers.
13. Given Substrate toggled off, when any session starts or is running, then attach is `detached`, no probe or registration happens, and re-enabling re-attaches live sessions.
14. Given an `attached`, unpaused session, when a steering request from another Agent arrives, then it is applied once at the next turn boundary as visible attributed context, and redelivery of the same `requestId` is dropped as `duplicate`.
15. Given `steeringPaused: true` for a session, when steering arrives, then nothing is applied or queued; after resume, only newly arriving requests apply.
16. Given a session's MCP config assembled twice, when Substrate is enabled, then exactly one `substrate` http entry for `127.0.0.1:7410` with `bearerTokenEnvVar: "SUBSTRATE_TOKEN"` is present and no token value appears in the config.

## Security

- Both bearers: Phoenix's is generated per launch, memory-only, env-to-child and loopback-header only. Substrate's is bring-your-own, referenced by env-var name in config, value only in the shared credential store / process env. Neither value appears in logs, results, events, fixtures, or screenshots; errors carry reason codes only.
- Loopback is a hard boundary, enforced in code (`buildSubstrateMcpEntry` guard; Phoenix pre-flight binds `127.0.0.1` explicitly). A non-loopback URL is rejected, never downgraded silently.
- The supervisor terminates only the child it launched (tracked handle), and the port fallback never touches the process occupying 4041.
- Steering messages are data from another Agent, applied as attributed context; they carry no KanbanOS tool authority beyond what the target session already has, and KanbanOS adds none.

## Status (2026-12-22)

- Merged (PR #17): roster loader + quarantine, attach decision + MCP entry builder, toolkit wire schemas.
- Pending build against this spec: Phoenix supervision + `swarm_*` exposure (06-01, blocked on the Phoenix-side obligations landing in a pinned checkout), SessionStart hook + steering consumer (06-02).
