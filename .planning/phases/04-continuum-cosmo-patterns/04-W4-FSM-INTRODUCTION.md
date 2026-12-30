# 04-W4 — FSM introduction (login chain, session lifecycle, bridge link, dispatch lifecycle)

Status: PR #148 OPEN — built and locally proven; merge BLOCKED on the estate-wide GitHub runner provisioning failure (every CI job failed in seconds with no runner assigned, the same outage holding PR #436). Merge, canonical reconcile and the remaining write-backs are owed on runner recovery, in the order recorded in the programme W4 continuation result.

## What landed

Four typed machines join the W2 kernel in `packages/continuum`, each with a
full state×event legality sweep and an end-to-end exercise of its real
workflow:

1. **login-chain** (`src/login-chain.ts`) — the OAuth login chain as one
   machine: `idle`, `credential_entry`, `device_code_pending`,
   `authorization_code_pending`, `following_authorization`, `validating`,
   and terminals `materialized` / `failed` / `expired` / `denied` /
   `cancelled`. `slow_down` widens the poll interval in machine data
   (RFC 8628 §3.5). Consumers wired onto it:
   - `packages/auth` `pollDeviceToken` (device flow polling),
   - adapters `followAuthorization` (interactive follower),
   - bootstrap `waitForOAuthAuthorizationSnapshot` (snapshot waiter),
   - UI `shouldApplyOAuthPollingFailure` (a projection of the machine's
     states — applies only while `following_authorization`).
     Credentials never ride in machine data (the kernel deep-clones data;
     drivers keep returning credentials directly).
     `credential-entry:174` stays reclassified (bounded chunked-read, no FSM).
2. **session-lifecycle** (`src/session-lifecycle.ts`) — the v4 SessionPhase
   vocabulary (`draft`, `prewarming`, `running`, `completed_success`,
   `completed_interrupted`, `error`); draft ephemerality is stated machine
   data (`persisted: false`, `memoryOnly: true`,
   `survivesCliRestart: false`).
3. **bridge-link** (`src/bridge-link.ts`) — census rule R3 second branch:
   the token lifecycle joined to the listener lifecycle; the kill switch is
   a guard on `hello_accepted`, not a state; no terminal state (a link is
   supervised, redial is a transition). No bridge/endpoint files changed.
4. **dispatch-lifecycle** (`src/dispatch-lifecycle.ts`) — the Session
   Provider vocabulary (`queued → claimed → running ⇄ waiting_hitl →
completed | cancelled`, `release → queued`); provider stage names and
   outcomes ride in data; the continuum alignment map
   (`DISPATCH_CONTINUUM_ALIGNMENT`, §3.4 `SESSION_CONTROL_ALIGNMENT`)
   ships as data.

Dependency law: `@kanbanos/continuum` added to auth, adapters, bootstrap
and ui (`workspace:*`); `architecture-policy.yaml` records
`auth requires: [shared, continuum]` and `packages/auth/src/module.ts`
matches it. `architecture:check` reports 0 violations.

## Proof

- `packages/continuum`: 80/80 tests (45 pre-existing + 35 new), typecheck
  clean.
- `packages/auth`: 143/143 tests (the full device suite against the
  machine-driven poller), typecheck clean.
- adapters: OAuth suites 57/57 incl. the cross-process e2e; typecheck clean.
- bootstrap: typecheck clean; `official-mcp-auth-port` green;
  `mcp-protocol.test.ts` carries 3 pre-existing 5 s-timeout failures under
  this host's load — baseline-compared at the unmodified base (identical
  3 failed / 7 passed), not caused by this change.
- `architecture:check` OK (0 violations); `test:architecture` green;
  oxlint 0/0 on changed files; oxfmt applied.
- `packages/web`'s local `vite build` fails at config load on this host
  (Node cannot load the shared package's `.ts` source from the vite
  config) — environmental, untouched by this change; CI is the arbiter.
