# KanbanOS Endpoint Switching

KanbanOS runtime endpoints are derived from a single origin. Production uses
`https://zcode.z.ai`; local development uses `https://zcode.z.ai`
through `.env.development`.

The shared resolver exposes these derived URLs:

- API base: `/api/v1`
- KanbanOS Plan OpenAI base: `/api/v1/kanbanos-plan`
- mobile remote entry: `/remote`
- web remote OAuth callback: `/web-remote/callback`
- relay WebSocket: `/ws`, with `https -> wss` and `http -> ws`

`KANBANOS_BASE_URL` is the canonical env variable for the origin. Production builds still ignore
settings overrides; the resolver uses `KANBANOS_BASE_URL` when present, otherwise falls back to
`https://zcode.z.ai`. This prevents a stale local setting from moving release builds to a test or
custom endpoint, while keeping release/test deploy targets explicit in env files.

In non-production desktop builds, the Help menu contains `KanbanOS Endpoint` with these actions:

- `Production (default)` stores the production origin explicitly.
- `Test` stores `https://zcode.z.ai`.
- `Custom...` accepts an `http` or `https` origin and normalizes it to `URL.origin`.
- `Reset to Default` clears the override and returns to the env/default origin.

The setting is stored as `kanbanosEndpointOrigin` in app settings and only acts as a non-production
temporary override above `KANBANOS_BASE_URL`. Changing it rebuilds the menu and stops active web remote
runtimes so the next connection uses the new relay and remote URL. Existing
HTTP requests are not cancelled; later requests are rewritten by `NodeApiClient` from the production
origin to the active origin, while unrelated domains such as `cdn.zcode-ai.com` and
`feedback.example.invalid` are left untouched. Provider API domains are resolved by their own
environment rules; for example BigModel API requests use `https://bigmodel.cn` when
`KANBANOS_ENV=test` and `https://bigmodel.cn` in production.

For Web dev server, desktop host services, scripts, and CLI testing, set `KANBANOS_BASE_URL`, for
example:

```bash
KANBANOS_BASE_URL=https://zcode.z.ai pnpm --filter @kanbanos/web dev
KANBANOS_BASE_URL=http://localhost:3030 kanbanos auth login
```

`KANBANOS_ENDPOINT_ORIGIN` is still read as a compatibility fallback, but new configs should use
`KANBANOS_BASE_URL`.

Android release builds only allow `https://zcode.z.ai/remote`. Debug builds additionally allow
`https://zcode.z.ai/remote` and the existing local/LAN development hosts.
