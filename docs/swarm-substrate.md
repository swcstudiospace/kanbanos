# Swarm and Substrate

What runs the Swarm server and connects sessions to Substrate, and what those two external services must provide. Specification: `specs/phoenix-supervision.md`. Both are owned by Electron Main; assemblies without Main (web server, remote workspaces, standalone CLI) do not supervise Phoenix and get no Substrate MCP entry.

**Neither integration works end to end until the external side meets the obligations below.**

## Swarm: Phoenix supervision

Main starts the Phoenix server only when Swarm is switched on and its checkout probes `ready` or `degraded`, and never in E2E runs. The binary is `bin/phoenix` inside `connectors/swarm`.

- One supervisor per user (lock file `~/.kanbanos/swarm-supervisor.lock`).
- Loopback only, port 4041, or another free port when 4041 is taken; the occupant is left alone.
- A fresh bearer per launch, passed to the child over a pipe, never in its environment or arguments. The child gets an allowlisted environment.
- Ready within 10 s, at most 3 launches per episode.
- Switching Swarm off, or quitting, drains for up to 15 s, then terminates the child.

Settings shows the server state, port and agent counts next to the Swarm switch. States: `down` (with a reason such as `not-bundled` or `runtime-exit`), `starting`, `ok`, `port-collision`, `draining`, `stopped`.

Sessions load the agent roster as subagents whether or not Phoenix is up. The `swarm_*` tools are registered but **always fail** with `swarm unavailable (no-wire-contract)`: no Phoenix dispatch contract is pinned yet.

### What the Phoenix server must do

No pinned checkout provides this yet.

1. On POSIX, serve on the listening socket inherited at `KANBANOS_SWARM_SOCKET_FD` without rebinding. When it is unset (Windows), bind `127.0.0.1:$KANBANOS_SWARM_PORT`.
2. Read the bearer as one line from the pipe at `KANBANOS_SWARM_BEARER_FD`, close it, keep it in memory only, never log it or pass it on.
3. Require `Authorization: Bearer <token>` on every route (without it: `401`) and answer an authenticated `GET /` with `2xx`.
4. When a request carries `x-kanbanos-phoenix-challenge: <nonce>`, answer the `401` and the `2xx` with `x-kanbanos-phoenix-proof` (hex `HMAC-SHA256(bearer, nonce)`) and `x-kanbanos-phoenix-pid` (the pid Main spawned).

## Substrate: session attach

macOS and Linux only; Windows support is tracked as SPE-53445 and shows "Unsupported on this platform".

Set the token and the server key fingerprint in Settings → Behavior and tools, or as `SUBSTRATE_TOKEN` and `SUBSTRATE_SERVER_KEY_FINGERPRINT` in the desktop app's environment. A value saved in Settings wins; it is kept in the encrypted credential store, and the token is never shown again. Saving or clearing re-attaches live sessions without a restart. Paired phone and web clients cannot read or set it. Neither value reaches a CLI process or an MCP config.

Each session attaches in the background and never waits for it. A tool call travels:

```
CLI session -> per-session client process (Unix socket)
            -> Main proxy (Unix socket)
            -> Substrate at http://127.0.0.1:7410/
```

Main and the client check the calling process. Before every call the proxy makes Substrate prove its identity, then adds the bearer. The session's `substrate` MCP entry appears only while attached; a user-defined server of the same name wins. One residual: the CLI does not check the listener on the client socket, so another process of the same user could read that session's tool calls and forge results.

The composer shows the attach state:

| State               | Meaning                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `attaching`         | Attach or retry in progress.                                                              |
| `attached`          | Registered; the MCP entry is present.                                                     |
| `needs-credentials` | `missing` token, `credentials-rejected` (401) or `server-unverified` (no identity proof). |
| `offline`           | Nothing answers on 7410.                                                                  |
| `detached`          | Switched off, or no entry can be offered here.                                            |

`offline` and `server-unverified` are retried with a delay that doubles up to 30 s. A rejected token is not retried.

### Live steering

Another agent can send a message into an attached session. It is applied at the next turn boundary (when a prompt is submitted), never in the middle of a tool call.

- **Trust is opt-in.** Settings → Behavior and tools → "Trusted steering senders" lists the registered agents per attached session. All are off by default, and choices end with the session.
- **Main verifies.** The request must be signed by the sender's registered Ed25519 key, expire within 5 minutes (60 s clock skew), come from another, trusted agent, and be new to the session. Anything else is dropped with a reason; nothing is queued across a pause or detach.
- **Pause.** The composer control pauses automatic application for the session.
- **Visible.** Each applied request writes a "Steering from … applied" timeline entry first; only then is the message added to the model context, labelled as untrusted data. If the entry cannot be written, nothing is injected. The marker is left out of public conversation shares.
- **Once only.** Main stores hashes of applied ids in `substrate-steering-ids.json` under its user-data directory before handing a message over, so a crash loses it rather than replaying it. At most 16 requests wait per session.

### What Substrate must do

None of this is implemented by any server KanbanOS pins, and the register route is KanbanOS's assumption, not a published Substrate contract.

**Attestation.** Listen on exactly `127.0.0.1:7410`. A request with `x-kanbanos-substrate-challenge: <nonce>` (no bearer) is answered `2xx` or `401`, without `Connection: close`, with these headers:

| Header                                 | Value                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `x-kanbanos-substrate`                 | `kanbanos-substrate`                                                                                 |
| `x-kanbanos-substrate-actual-endpoint` | `127.0.0.1:7410` (the socket's real address; a wildcard bind fails)                                  |
| `x-kanbanos-substrate-proof`           | base64url Ed25519 signature, see below                                                               |
| `x-kanbanos-substrate-public-key`      | the signing public key; needed when the pin is a SHA-256 hash (`sha256:<hex>` or bare 64-hex digits) |

The signed bytes are these four fields, each encoded `<utf8-byte-length>:<value>` and concatenated: `kanbanos-substrate-attestation/v1`, the nonce, `127.0.0.1:7410`, the actual endpoint. The pin may also be the key itself (`raw:`, `spki:` or PEM).

**Register.** `POST /` with the bearer and `{"sessionId": string}` answers `2xx {"agentId": string}` with `x-kanbanos-substrate: kanbanos-substrate`, on the same connection as the challenges before and after it. `401` rejects the token.

**MCP.** Serve MCP over HTTP at `/` for the forwarded calls.

**Agent registry.** After a challenge, on the same connection, `GET /agents` with the bearer answers `200 {"agents": [{"agentId": string, "name"?: string, "publicKey": string}]}`, at most 64 KiB. `publicKey` is the agent's Ed25519 steering key (raw 32 bytes as hex or base64url, SPKI DER or PEM). Main reads it per request, so a removed or rotated key must disappear at once; a duplicate `agentId` verifies nothing.

**Steering delivery.** A request `{requestId, targetSessionId, fromAgentId, message, signature, expiresAt}` (message up to 8000 characters) must reach Main's intake. **No transport for this exists yet**; defining it is a Substrate-side item, so live steering is inert until then. `signature` is base64url Ed25519 over the same length-prefixed encoding of `kanbanos-substrate-steering/v1`, `requestId`, `targetSessionId`, `fromAgentId`, `message`, `expiresAt`. KanbanOS drops as `invalid-content` any request where `requestId` does not match `[A-Za-z0-9][A-Za-z0-9:._-]{0,127}` (so no base64 `+/=`), `fromAgentId` exceeds 256 characters, `expiresAt` is not a UTC ISO-8601 timestamp ending in `Z` (no `+00:00` offsets), or `message` or `fromAgentId` contains control, format or tag characters (tab, newlines, ZWNJ and ZWJ are allowed).
