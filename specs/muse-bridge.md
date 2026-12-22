# Muse AI bridge connection

Status: specification, 2026-12-20 (Dual-Harness Muse AI provider). Owners: UI `packages/ui/src/settings/MuseAiBridgeSection.tsx`, protocol `packages/shared/src/kanbanos-protocol/muse-bridge.ts`, CLI port `apps/kanbanos-cli/packages/bootstrap/src/muse-bridge-port.ts`, desktop probe `packages/desktop/src/main/tailscaleStatus.ts`.

## Product rules

- The Muse AI bridge is a first-class connection surface shared by Settings → **Muse AI bridge** and the first-boot provider onboarding step. Both mount the same `MuseAiBridgeSection` component.
- KanbanOS accepts an opaque bridge token issued by the Muse AI app. The user pastes it into a masked, paste-friendly input (`type=password` with a show/hide toggle); the value is never echoed in errors, logs, telemetry, or results.
- Connect is an **active verification**: the CLI issues an authenticated request to the bridge endpoint and only saves the token after the endpoint accepts it. A cached/optimistic "connected" state is never shown.
- A Tailscale status block runs a real platform probe and renders the result explicitly. It never displays "connected" without a positive probe result, and it never blocks the token flow: on platforms where Tailscale cannot be probed, the UI says so honestly and connecting still works.
- The connection status is live (`aria-live="polite"`): Connected (with the last verification time) or Not connected. Connected exposes **Verify connection** (re-runs the active probe with the saved token) and **Disconnect** (clears the saved credential and returns to Not connected).
- Disconnecting removes the stored token, endpoint override and verification timestamp. Reconnecting is the same Connect flow.

## State

Token lifecycle (backend): `absent → supplied (request) → validating → valid | token_rejected | unreachable | timeout | unexpected_response`; persisted state is **connected** only after a successful active verification. A later verification returning 401/403 clears the saved token (`not_connected`); a later network/timeout failure keeps the saved state unchanged and reports the failure without tearing down the connection.

Bridge status (`museBridge/status`, `disconnect`): `{ connected: boolean, endpoint?: string, verifiedAt?: string }` — strict; no token field.

## Verification contract

- Endpoint resolution order: connect request `endpoint` → previously saved endpoint → host environment `KANBANOS_MUSE_BRIDGE_URL`.
- If no endpoint resolves: `{ ok: false, reason: "not_configured" }`.
- Endpoints must be `http:`/`https:` (REST bridge) or `ws:`/`wss:` (WebSocket bridge) URLs without embedded userinfo; otherwise `{ ok: false, reason: "invalid_endpoint" }`.
- Probe: `GET <endpoint>` with headers `Authorization: Bearer <token>` and `Accept: application/json`, `redirect: "error"`, 10 s timeout.
  - 2xx → valid.
  - 401/403 → `token_rejected`.
  - any other HTTP status → `unexpected_response` (detail `HTTP <status>`).
  - timeout → `timeout`; network/TLS failure → `unreachable`.
- WebSocket probe (`ws:`/`wss:` endpoints, e.g. the OpenClaw gateway): open the socket, answer the server's `connect.challenge` event with a `connect` request carrying `auth.token` (role `operator`, protocols 3–4, client `gateway-client`); `hello-ok` ⇒ valid, `AUTH_TOKEN_MISMATCH` ⇒ `token_rejected`, other error responses ⇒ `unexpected_response`, transport failure ⇒ `unreachable`, no answer within 10 s ⇒ `timeout`. A bare 101 upgrade is **not** proof of token validity — this gateway upgrades unauthenticated handshakes too, so the challenge handshake is mandatory.
- On success: write `muse-bridge:token`, `muse-bridge:endpoint`, `muse-bridge:verified_at` to the shared KanbanOS credential store (`createSharedKanbanOSCredentialStore`, the same store the provider login chain uses). The provider login chain materialization (`materializeLoginProvider`) is invoked for `muse` templates when present; absence of a template is not an error.
- `museBridge/verify` re-probes with the stored token; `museBridge/disconnect` clears `muse-bridge:token`, `muse-bridge:endpoint` and `muse-bridge:verified_at`.

## Tailscale status

- Platform method: `IPlatformService.getTailscaleStatus?(): Promise<KanbanOSTailscaleStatus>` (optional; absent hosts are treated as `unsupported`).
- Desktop main runs `tailscale status --json` (fixed argv, 5 s timeout, 4 MiB output cap, no shell) and maps to one of:
  `connected` (BackendState Running and the target peer Online), `peer_offline`, `peer_not_found` (BackendState Running), `starting`, `not_authorized` (NeedsLogin/NeedsMachineAuth), `tailnet_down` (Stopped/NoState or self offline), `not_installed` (ENOENT), `daemon_down` (timeout/daemon errors), `error` (unparseable/unexpected), `unsupported` (browser/mobile/absent platform method).
- Target peer defaults to `muse`; host env `KANBANOS_MUSE_TAILSCALE_PEER` overrides it. Peer matching compares `HostName` and the first `DNSName` label case-insensitively.
- The status object carries only the status kind and peer name (plus a short error detail for `error`); IPs, DNS names, auth URLs and Tailscale keys never leave the main process.
- Web/mobile: `createWebPlatform` returns `{ status: "unsupported" }`; the UI renders "Tailscale status is unavailable on this platform. You can still connect with a token." and the token flow remains fully functional.

## Wire protocol

| Method                  | Params                                 | Result                                                     |
| ----------------------- | -------------------------------------- | ---------------------------------------------------------- |
| `museBridge/status`     | `{}`                                   | `KanbanOSMuseBridgeStatus`                                 |
| `museBridge/connect`    | `{ token: string, endpoint?: string }` | `{ ok: true, status }` \| `{ ok: false, reason, detail? }` |
| `museBridge/verify`     | `{}`                                   | same union as connect                                      |
| `museBridge/disconnect` | `{}`                                   | `KanbanOSMuseBridgeStatus`                                 |

Failure reasons: `token_rejected`, `unreachable`, `timeout`, `not_configured`, `not_connected`, `invalid_endpoint`, `unexpected_response`.

## Live hello-world (2026-12-21)

Real endpoint: `wss://vps.hedgehog-mooneye.ts.net:8443/bridge/v1` (OpenClaw gateway `2026.7.1-2`, reached via Tailscale Serve to `127.0.0.1:18789` on the VPS). Evidence, token never printed or persisted by the test:

- Raw WebSocket client: `connect.challenge` → `connect` (auth token, protocols 3–4) → `hello-ok` (`protocol: 4`, role `operator`); a follow-up `health` request returned `ok: true`.
- Shipped port code (`createMuseBridgePort(...).connect(...)` against the same endpoint): gateway-configured token ⇒ `{ ok: true, status: { connected: true, … } }`; the separately supplied bridge token ⇒ `{ ok: false, reason: "token_rejected", detail: "AUTH_TOKEN_MISMATCH" }`, nothing persisted.
- `oves-mac-mini.hedgehog-mooneye.ts.net:443` (EmbedStandby) is the listener the Muse-side link bridge (`run/bridge-token`, subprotocol `kanbanos-bridge.v1`, token in first `link.hello` frame) dials into. On 2026-12-21 it answered `401 {"error":"unauthorized"}` on the WebSocket upgrade for every tried presentation of the supplied token (none, Bearer/raw/Bridge Authorization, `X-Bridge-Token`, `X-Api-Key`, Basic, `?token=`/`?access_token=`, subprotocol slot — with and without `kanbanos-bridge.v1`), so its expected upgrade credential/format is configured differently on the Mac side. **Decision (Option A, 2026-12-21, Omega Prime): keep the spec — the KanbanOS-side endpoint accepts the WebSocket upgrade without a credential and validates the token in the first frame (`link.hello`)**; the current 401-at-upgrade behavior is the non-conformant side and must be fixed in the EmbedStandby listener (accept upgrade, then check `link.hello`), not by adding upgrade credentials to the dialer. Token comparison strips surrounding whitespace on both sides (the dialer re-reads `run/bridge-token` per attempt). This matches the KanbanOS port's own probe model for WS gateways (open handshake, auth in the connect frame). It is not the endpoint the KanbanOS port dials. **Update 2026-12-21 (deployed):** Option A implemented in `connectors/substrate/infra/vps/embed-standby/standby.py` (Mac fork reconciled into repo; stdlib WS framing, `--bridge-only` mode, `BRIDGE_KILL_SWITCH=1` refuses all hellos) and live on both endpoints — Mac (`oves-mac-mini:443` via Serve → standby `:18081`; `.bearer` rotated to the handed-over token, both launchd instances restarted) and the VPS dev endpoint (`wss://vps.hedgehog-mooneye.ts.net:443/bridge/v1` via Serve `--set-path=/bridge` → `127.0.0.1:3458`, systemd user unit `substrate-embed-bridge`; Serve strips the prefix so the listener also accepts the stripped `/v1` form when `BRIDGE_STRIP_PREFIX=/bridge`). Verified live on both: wrong-token hello → close `1008`; correct hello → `link.hello.ack`; ping/pong and forced-drop reconnect OK. VPS TEI caller configs (`SUBSTRATE_TEI_TAILNET_API_KEY`, `tei-remote.bearer`) rotated to the same token in lockstep (backups kept); Mac TEI `/health` accepts it. Muse-side §8 joint acceptance (their step-0 probe and link-UP sighting) is run from their side. **Link UP (2026-12-21T02:59:03Z):** after the frame-logging deploy, the VPS dev listener journal recorded `bridge hello accepted` from the Muse bridge, a `link.sync` frame, then `link.ping` keepalives (~26 s cadence) — the link is UP via the VPS dev endpoint (rotation holds one live link; Mac held none at check time). Post-hello frames beyond hello/ack/ping are acked `link.received` by the listener; dispatch/prompt frame semantics over this link remain defined only in Muse's endpoint spec (undefined in-repo). **Hello World prompt via the OpenClaw gateway path is scope-blocked:** connect succeeds (hello-ok, protocol 4) but token-only connect is granted `auth.scopes: []` (grants derive from device-auth pairing), so `chat.send` and `agent` both refuse with `missing scope: operator.write` — verbatim gateway replies, no assistant text. Tracked as a gateway device-scope grant follow-up. **Clean path correction (2026-12-21):** the OpenClaw gateway probe above was a detour (installed ≠ intended) and is **not** part of the design; the clean KanbanOS↔Omega Prime path is this EmbedStandby link only (gateway scope issue closed as not on critical path). The listener now also exposes a loopback-only `POST /bridge/dispatch` injector (bearer-gated; sends `link.dispatch` to the greeted socket, correlates replies by `id`, 503 no-live / 504 timeout). Live Hello World attempts (flat and payload-wrapped dispatch frames) received **no reply within 30 s and the Muse bridge disconnected at ~+30 s both times**, then redialed and resumed (hello + `link.sync` + `link.ping` keepalives). The dispatch/result frame schema lives in Muse's §8 spec (not in this repo); publishing it is tracked as SPE-53033. Injector machinery itself is proven against a fake bridge (40/40 unit tests (incl. Muse-review hardening rounds)). **Post-upgrade retest (2026-12-21 ~08:03Z, Omega Prime upgraded):** link UP with short rotating sessions (~36–95 s, alternating endpoints; hello + `link.sync` + `link.ping` each session). Hello World dispatch attempts: (1) instant-on-live flat frame → sent, **no reply frame at all**, 504 at 30 s, disconnect ~+2 s later; (2) post-sync timed attempt → `503 no live bridge` registry race (session socket established/alive, dispatch registry empty in the bot-hardened listener). No assistant reply received on either. The flat frame we send is `{"type":"link.dispatch","id":"<uuid>","prompt":"Hello World"}` and the listener only accepts correlated `link.dispatch.result` replies — if the upgraded bridge answers with a different result type/shape, that (or the request shape) is the mismatch. Schema publish still requested (SPE-53033). **Topology v2 — robust cross-machine mechanism (2026-12-21, SPE-53310):** Muse's Omega Prime space bridge is outbound-only (`muse.hedgehog-mooneye.ts.net` listens on nothing — verified refused :443 post-upgrade) and dials KanbanOS listeners over the tailnet. KanbanOS runs the stable endpoint per machine: VPS dev (systemd `:3458` behind Serve `:443/bridge`), Mac mini prod (launchd standby `:18081` via Serve, or bridge-only installer `:18082`), XPS 15 Windows prod (scheduled-task installer `:3458` + optional Serve; SSH unreachable from VPS — installer is run manually there). Token contract: file named by `LINK_TOKEN_FILE` (preferred; `BEARER_TOKEN_FILE` legacy fallback) containing the 43-char pairing token, whitespace-stripped, owner-only perms. Liveness: bearer-gated `GET /bridge/health` → `{status, live_bridge, uptime_s, version}` (verified live VPS+Mac). Dev = VPS listener; prod = desktop installs. Muse dial-list addition for XPS endpoint is Muse-side config. **Retry after Omega Prime model-config change (ember→wonder in their expected-response config; model itself is plan-dictated — Free=Spark, Paid=Wonder — not selectable by KanbanOS), 2026-12-21 ~08:25Z:** link UP on Mac endpoint (hello+sync); dispatch sent immediately into the live session (`{"type":"link.dispatch","id":"<uuid>","prompt":"Hello World"}`) — again **no reply frame**, session dropped at +19 s and the waiter returned `503 no live bridge` (failed path, not timeout). Model config does not affect the wire schema on our side; still awaiting Muse's dispatch/result frame definition (SPE-53033). **Further retries (2026-12-21 ~14:52Z):** flat `link.dispatch` into a live Mac session again produced no reply frame (only Muse `link.ping`), session dropped at +21s → `503` failed-path. Blind KanbanOS-sync injection is deliberately not attempted: sync semantics (full-state vs delta) are unknown and a fabricated sync could clobber Muse's 28-item dispatch queue. Schema confirmation remains the blocker (SPE-53033). **Retry + sync-schema discovery (2026-12-21 ~11:20Z):** dispatch of the flat frame into a live session again got no reply (session dropped +19s, 503 failed-path). Listener-side sync diagnostics (keys only, never values) then revealed Muse's `link.sync` shape: `{type, owner, generated_at, dispatches}` where `dispatches` held **28 items** with keys `{claimed_by, dispatch_id, stage, status, tier, updated_at, version}` — a programme dispatch **queue state sync**, with no prompt/message field on items. So over this link, KanbanOS-invoked dispatch most plausibly means claiming/advancing queue items via KanbanOS's own sync frames, not chat prompts; the exact create/claim/advance semantics (which fields KanbanOS sets, when, ack shapes) are Muse-side §8 and still requested (SPE-53033).

## Bridge-53033 dispatch evidence (2026-12-22, Lane E)

**Verdict: one listener timeout defect evidenced at pin `15b0b2b7e2ae00c5a35e3dfb8b7a3f15439d2e35`; this PR advances the `connectors/substrate` pin to `5b24dd717522044d318aeccc6e1366d02c6011dd`, and `connectors/connectors.lock.json` is updated in this PR to match — no candidate pin's code was checked out here or its test suite run, so the `15b0b2b` evidence below does not transfer to the new pin and its timeout behaviour is unestablished + schema still Muse-side (§8 unpublished). Zero `link.sync` queue mutation: no sync frame was ever sent by KanbanOS.**

### What was tried (all live Hello World, no reply ever received)

| Attempt                                          | Frame sent                                                                      | Outcome                                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1 (flat)                                         | `{"type":"link.dispatch","id":"<uuid>","prompt":"Hello World"}` instant-on-live | No reply frame; waiter `504` at 30 s; Muse disconnect ~+32 s, then redial                                  |
| 2 (payload-wrapped shape)                        | nested-payload variant (exact JSON not recorded in-repo)                        | No reply within 30 s; disconnect ~+30 s both shapes, then redial                                           |
| 3 (post-sync timed)                              | flat, after `link.sync`                                                         | `503 no live bridge` registry race (bot-hardened listener), never sent                                     |
| 4–6 (retries 2026-12-21 ~08:25Z/~11:20Z/~14:52Z) | flat, instant-on-live (VPS + Mac endpoints)                                     | No reply frame (only `link.ping`); session dropped +19 s / +19 s / +21 s → `503` failed-path (not timeout) |

Injector machinery itself is proven against a fake bridge (12/12 dispatch tests; 40/40 listener suite at the earlier deploy): id-correlated `link.dispatch.result` replies, locked sends, 503/504 semantics (`test_bridge_endpoint.py`). Those counts are evidence only for that earlier deploy; no test count is claimed for any pin not checked out and run here.

### Listener code inspected

`connectors/substrate/infra/vps/embed-standby/standby.py` **as inspected at previous pin `15b0b2b`** (the only pin whose code was read for this evidence; this PR advances the pin to `5b24dd717522044d318aeccc6e1366d02c6011dd`, matching the updated `connectors/connectors.lock.json`, but no candidate pin was inspected or tested here, and nothing below about `15b0b2b` is asserted of the new pin — its behaviour, including timeout behaviour, is unestablished): at `15b0b2b`, `_bridge_dispatch` (sends flat frame, waits `BRIDGE_DISPATCH_TIMEOUT_S`, default 30 s, clamped ≤120 s), `_bridge_reply_valid` (fail-closed: keys ⊆ `{type,id,text,ok}`, non-empty `text`, boolean `ok`), reader loop in `_handle_bridge_ws` (acks every non-result frame `link.received`; correlates only well-typed `link.dispatch.result` on the originating connection).

### Defect found at `15b0b2b`: 30 s socket timeout == 30 s dispatch timeout

At pinned pin `15b0b2b`, the greeted connection's socket read timeout was hard-coded `settimeout(30)` in `_handle_bridge_ws` while the dispatch wait defaulted to 30 s. Consequences, either of which alone is a concrete KanbanOS-side defect at that pin:

- A bridge silent for >30 s while generating a reply (LLM latency, no interim frame) is reaped by the listener's own socket timeout (`socket.timeout` ⊂ `OSError` escapes the reader loop → pending dispatch failed `503`) before its reply can arrive — a >30 s reply was structurally impossible, not merely slow.
- Env-raised `BRIDGE_DISPATCH_TIMEOUT_S` up to 120 s was silently unreachable: the socket died at 30 s of silence regardless.

Observed disconnects (+19/+21/+32 s) are _consistent_ with 30 s-after-last-frame (dispatch sent 9–11 s after a ping/sync) but also with Muse-side session rotation (~36–95 s sessions), and `15b0b2b` logs cannot distinguish them (no close-receipt logging — that listener echoes closes silently).

**This defect is evidenced only at `15b0b2b` and no fix is verified here:** no candidate pin has been checked out in this repository with its listener test suite run and that evidence recorded, so this PR's advance of `connectors/substrate` to `5b24dd717522044d318aeccc6e1366d02c6011dd`, matching the updated `connectors/connectors.lock.json`, is a pin/lockfile alignment only — the `15b0b2b` evidence does not transfer to the new pin, and the new pin's timeout behaviour is unestablished. Until a pin is checked out at that pin in this repository and its listener test suite run there with that evidence recorded, no raised socket timeout, `socket.timeout` handling, or close-receipt logging is relied on, and the only verified statements in this section are about pin `15b0b2b`. **Even once such a fix is verified, it would not prove the disconnects were listener-caused; it would remove a structural ceiling and make the next attempt attributable.** Blind `link.sync` injection remains deliberately avoided: sync is a 28-item programme queue (`{dispatch_id,stage,status,tier,claimed_by,updated_at,version}`), full-vs-delta semantics unknown, a fabricated sync could clobber Muse's queue.

### Frame log format (existing discipline: types/keys/counts only, never values or tokens)

- `bridge frame type=<type>` / `bridge frame unparsed`
- `bridge sync keys=[...]`, `bridge sync dispatches=<n> item_keys=[...]` (first item only)
- `bridge dispatch reply id=<id>`, `bridge disconnect`, `bridge hello accepted` (at previous pin `15b0b2b`; no close-receipt log line has been observed at that pin)

Observed from Muse: `link.hello` → `link.sync` (`{type,owner,generated_at,dispatches}`, 28 items, keys above, no prompt field) → `link.ping` ~26 s cadence; listener acks `link.received`. **No `link.dispatch.result` (valid or invalid) has ever been observed**, so `_bridge_reply_valid` strictness has never been exercised live and there is no evidence it mismatches Muse's reply shape.

### Exact schema questions for Muse (SPE-53033)

1. **Dispatch request frame:** exact `type` string; flat fields vs nested payload; required/optional fields; correlation-id field name and format/entropy requirements?
2. **Is prompt dispatch a link frame at all?** If dispatch = create/claim/advance over `link.sync`: full-state or delta? Which fields does KanbanOS set (`claimed_by` value, `stage` transitions, `version` increment rule, `updated_at` clock/origin)? Conflict/merge rule against Muse's existing 28 items — what prevents clobber?
3. **Result/ack frame:** exact `type`; correlation field; success/failure field names (`text`/`ok` vs alternatives); does `link.received` suffice as ack for sync-originated dispatch, or is a distinct result required?
4. **Unknown/malformed frame handling:** on an unrecognised `type`, does the bridge drop silently, reply an error frame, or close? (Observed: no error frame in logs; connection drops ~19–32 s after dispatch — is that rotation or a reaction to the frame?)
5. **Session rotation:** expected session lifetime and redial cadence; close code/reason on rotation? (Needed to attribute disconnects in listener journals.)
6. **Keepalive during generation:** does the bridge send `link.ping` while a >30 s reply is being generated? (Determines the safe idle timeout; verified at pinned `15b0b2b`: 30 s of silence reaps the socket regardless of `BRIDGE_DISPATCH_TIMEOUT_S`.)
7. **Ordering/concurrency:** must dispatch wait for the session's `link.sync` first? Maximum in-flight dispatches per connection? Any post-hello greeting/scope frame required before dispatch is accepted?

## UI states and quality bar

- States: loading status/checking Tailscale; disconnected/idle; token supplied; verifying (buttons disabled, spinner, `aria-busy`); connected (verification time); failure (alert with reason-specific message); disconnecting.
- Reuse existing primitives (`Input`, `Button`, `Alert`, lucide icons, `useServices().kanbanosAgentService`, `usePlatform()`, `useKanbanOSIntl()`); no bespoke design system.
- Keyboard operable; labels bound to inputs; password toggle has `aria-label` + `aria-pressed`; status regions use `role="status"` + `aria-live="polite"`; errors use `role="alert"`; `min-h-11`-class touch targets via buttons; reduced-motion respected by the existing components.
- Strings live in `museBridge.*` (en-US, zh-CN) and `settings.museAiTitle`; other locales fall back to en-US.
- Test ids: `muse-bridge`, `muse-bridge-token-input`, `muse-bridge-endpoint-input`, `muse-bridge-connect`, `muse-bridge-verify`, `muse-bridge-disconnect`, `muse-bridge-status`, `muse-bridge-tailscale-status`, `muse-bridge-error`.

## Security

- Tokens never appear in logs, results, errors, telemetry, fixtures or screenshots; errors carry only a reason and a short non-secret detail (e.g. `HTTP 401`).
- Credential persistence uses the shared KanbanOS credential store; no token in settings files, `provider_config.json` or renderer state after connect.
- The desktop probe uses a fixed executable and fixed args (`tailscale status --json`), with timeout and output cap; no user input reaches the command line.
