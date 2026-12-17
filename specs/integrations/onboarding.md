# Integration onboarding: Notion, Linear and Code Review

Owner module (planned): `packages/integrations` (`@kanbanos/integrations`). Related: `specs/connectors/connectors-contract.md`, `packages/auth/src/CONTRACT.md`.

> **Status: design spec — not yet implemented.** Amended 2026-12-17 under Ove's ruling ("Amend the spec to match the code, then gate PR #4 normally") to correct the verbatim Omp record it was extracted from. Verified against the repo on 2026-12-17: `packages/integrations` does **not** exist (neither on this branch nor on `main`), and neither does `.planning/phases/00-discovery/onboarding.md` (the `00-discovery` directory contains only `auth-zai-coupling.md`, `connectors.md`, `providers.md` and `realm-design.md`). Every module, function and test named as part of `@kanbanos/integrations` — `state-machine.ts`/`TRANSITIONS`, `deriveConnectionState`, `decidePrompt`, `PromptMemory`, `createIntegrationCredentials`, `validateConnectivity`, and the whole of `packages/integrations/test` — is **planned design, not existing code**, and is written below as the intended design. References to code outside that package were verified individually and are marked as existing where they hold: `packages/auth/src/CONTRACT.md` exists (landed on `main` in PR #5), as do `McpServerConfig` (`packages/shared/src/mcp.ts`), `resolveAuthorizationCodeOAuthConfig` and the localhost callback listener (`apps/kanbanos-cli/packages/adapters/src/mcp/index.ts`, `apps/kanbanos-cli/packages/adapters/src/auth/localhost-callback.ts`).

## Product rules

1. Three optional integrations are offered: Notion, Linear and Code Review (Greptile, CodeRabbit, Muse or none). They are external services, not connectors. Unlike the five built-in connectors they can be skipped and disconnected.
2. Every prompt is skippable and can be raised again later. Answers are remembered per profile.
3. Headless, CI and non-TTY runs never prompt and never wait. They read configuration from the environment and print instructions only when the user explicitly asks.
4. If a future provider's API key is saved by the package, it lives only in the `@kanbanos/auth` CredentialStore (under `integration:<provider>` / `<profileId>`); no currently offered provider uses that path (see "Credentials and disconnect"). MCP OAuth tokens are **not** routed to `@kanbanos/auth`: they are held by the adapters' `SharedKanbanOSCredentialStore` (see "Credentials and disconnect"). The package never persists, logs or returns a secret.
5. Only remote HTTP MCP servers are registered (no stdio, no process spawner). Realm mode unregisters model-triggered host spawners and therefore does not affect these integrations.
6. No state is a dead end: each has a message and a recovery action. An unreachable or rate-limited service never asks the user to sign in again.
7. `KANBANOS_INTEGRATIONS_*` variables are read on every run and never persisted.

## State owners

| Fact                 | Owner                                                                                                                                                                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection state     | Derived, never stored. MCP runtime snapshot (`status`, `failureKind`, `authorization`) for MCP providers; the Ultrathink connector's credential-store presence for CodeRabbit (with the `CODERABBIT_API_KEY` environment variable as fallback when no key is stored); host facts for Muse |
| Skip, dismiss, defer | `PromptMemory` (planned; pure `recordPromptOutcome`), persisted by the host                                                                                                                                                                                                               |
| Saved API keys       | `@kanbanos/auth` CredentialStore — reserved; no currently offered provider stores a key there                                                                                                                                                                                             |
| MCP OAuth tokens     | Adapters' `SharedKanbanOSCredentialStore` (`apps/kanbanos-cli/packages/adapters/src/auth/shared-credentials.ts`), key `authorization_credentials`; NOT `@kanbanos/auth`                                                                                                                   |
| MCP server entry     | KanbanOS MCP config, user scope, through the existing write path (`IPlatformService.saveMcpToUserDirectory`); no second writer                                                                                                                                                            |
| Reviewer selection   | Ultrathink `ship.reviewer` (connector-owned config)                                                                                                                                                                                                                                       |

## Connection states (planned)

Events: `begin_connect`, `connect_succeeded`, `auth_rejected`, `permission_denied`, `unreachable_detected`, `revalidate`, `cancel`, `skip`, `reconsider`, `disconnect`. The table lives in `state-machine.ts` (`TRANSITIONS`); a pair that is not listed throws.

| State                     | Message (summary)                        | Recovery                                    |
| ------------------------- | ---------------------------------------- | ------------------------------------------- |
| `not_connected`           | not connected                            | connect                                     |
| `connecting`              | finish authorization in the browser      | wait                                        |
| `connected`               | connected                                | none                                        |
| `auth_failed`             | saved sign-in rejected                   | reconnect                                   |
| `permission_insufficient` | connected without the needed access      | grant_access (reconnect and approve scopes) |
| `unreachable`             | cannot be reached; no new sign-in needed | retry                                       |
| `skipped`                 | skipped, connect any time                | reconsider                                  |

Status is always shown as text (`label`) beside any icon, never by colour alone.

Derivation order (planned `deriveConnectionState`): connect in flight, then a fresher validation result, then the runtime snapshot, then credential presence, then the remembered answer. `permission_insufficient` has no runtime equivalent. It comes from validation (403 or missing tools) or from credential scopes (`missingScopes`). The runtime `failureKind` maps through `FAILURE_KIND_STATE`; a planned drift test will compare the vocabulary with `packages/shared/src/kanbanos-protocol/index.ts` (that protocol module exists; the drift test does not yet).

## Prompt policy (planned `decidePrompt`)

Triggers: `first_run` (brand-new profile only), `app_start`, `settings_open`, `feature_needs_it`, `explicit`.

1. Not interactive (`detectInteractivity`: headless surface, CI markers, no TTY, `TERM=dumb`, `KANBANOS_INTEGRATIONS_PROMPT=never`): `explicit` gets `instructions`, everything else `none`. No prompt, no wait.
2. `KANBANOS_INTEGRATIONS_SKIP` silences automatic triggers only; settings and explicit requests are unaffected.
3. `connected`: no prompt (inline card in settings). `connecting` and `unreachable`: inline only. `auth_failed` and `permission_insufficient`: repair hint (1 day cooldown at start, always on feature need).
4. Unconnected, no answer yet: `first_run` asks once (onboarding step); `app_start` stays silent so existing users are never interrupted; `feature_needs_it` asks in context; settings shows the card.
5. Remembered `skipped` or previously `connected`: automatic triggers stay silent; a feature need re-asks after 7 days, at most twice. `dismissed`: never automatic. `deferred` (shown but unanswered): re-asked at start after 1 day, at most 3 times.
   Prompts carry a `timeoutMs` (default 120 s) so a host never waits indefinitely. Unreadable memory is treated as empty and never escalates to a modal: only a new profile can open the onboarding step. These defaults are product choices, not evidence.

Environment (never persisted): `KANBANOS_INTEGRATIONS_PROMPT` (`auto`|`never`), `KANBANOS_INTEGRATIONS_SKIP` (ids), `KANBANOS_INTEGRATIONS_CODE_REVIEW` (`greptile`|`coderabbit`|`muse`|`none`). `CODERABBIT_API_KEY` is the connector's own variable. Invalid values are reported by variable name only.

## Catalog

| Provider   | Integration | MCP target and config                                                                 | Credential                                                                                                                                                                                                                                                                                                                         | Scopes                                                                                                 |
| ---------- | ----------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| notion     | notion      | `https://mcp.notion.com/mcp`, URL-only entry                                          | OAuth authorization code (inferred by the runtime)                                                                                                                                                                                                                                                                                 | `default`                                                                                              |
| linear     | linear      | `https://mcp.linear.app/mcp`, `oauth.scope = "read write"`                            | OAuth                                                                                                                                                                                                                                                                                                                              | read, write                                                                                            |
| greptile   | code-review | `https://api.greptile.com/mcp` (not `mcp.greptile.com`), `oauth.scope = "read write"` | OAuth                                                                                                                                                                                                                                                                                                                              | read, write                                                                                            |
| coderabbit | code-review | none (API key only, not MCP)                                                          | API key held in the Ultrathink connector's own credential store (set with `bin/ultrathink-mcp auth set-key coderabbit --stdin`; the provider definition is in `connectors/ultrathink/src/mcp/providers.ts`); the `CODERABBIT_API_KEY` environment variable supplies the key only when none is stored. NOT held in `@kanbanos/auth` | none                                                                                                   |
| muse       | code-review | none                                                                                  | login held by the Muse CLI (`muse exec`) or `MUSE_OAUTH_TOKEN`; never stored by KanbanOS. Needs Ultrathink `ready` or `degraded`                                                                                                                                                                                                   | none                                                                                                   |
| none       | code-review | none                                                                                  | none                                                                                                                                                                                                                                                                                                                               | default; CI checks still gate merges and Ultrathink records an explicit waiver (`ship.reviewer: none`) |

`claude`, `hierarchy` and `app` also exist as Ultrathink reviewers but are advanced and not offered in the first-run prompt. "GitHub Actions only" is not a distinct reviewer: Actions is the deterministic CI gate for every reviewer (`connectors/ultrathink/docs/roadmap/program-vii-plan.md`), so it is presented as `none`. Minimal scopes are the smallest set covering the tools the connector calls (`list_issues`/`save_issue`; `notion-query-data-sources`/`notion-create-pages`/`notion-update-page`; `list_code_reviews`, `get_code_review`, `list_merge_request_comments`, `trigger_code_review`).

### Mapping to KanbanOS remote MCP and OAuth (existing code, verified 2026-12-17, except where marked planned)

- Config is a `McpServerConfig` (`packages/shared/src/mcp.ts`): `{ type: "http", url }`, plus `oauth: { type: "authorization_code", scope }` for Linear and Greptile. `convertToKanbanOSAgentMcpServer` turns it into the agent DTO.
- The runtime gives a URL-only HTTP entry (no Authorization header, no `oauth` block) authorization-code OAuth automatically (`apps/kanbanos-cli/packages/adapters/src/mcp/index.ts`, `resolveAuthorizationCodeOAuthConfig`). The consent URL appears as `authorization.authorizationUrl` in the status snapshot and is opened with `platform.openExternal`.
- Linear and Greptile also accept API keys, but a key in `headers` would persist in plain MCP config and switch OAuth inference off, so only OAuth is offered. Inference checks only `config.headers`: `resolveAuthorizationCodeOAuthConfig` never inspects the legacy `http_headers` field, which `getMcpServerRequestHeaders` (`packages/shared/src/mcp.ts`) still merges at request time. A server entry reused by URL that carries an API key in `http_headers` therefore keeps the plaintext key AND still infers OAuth — double authentication. Planned registration must inspect both fields and refuse or report such an entry instead of reusing it.
- The callback listener binds `127.0.0.1` on the agent host (`adapters/src/auth/localhost-callback.ts`). Web, phone and remote workspaces cannot finish OAuth: the planned `planConnection` reports `oauth_needs_local_browser`.
- Server identity (planned): the URL, not the name: an existing server with the same URL is reused; a taken name falls back to `<name>-kanbanos`; otherwise `mcp_name_conflict`. Neither the fallback nor `mcp_name_conflict` exists in the repo today; both are planned behaviour of the package, not existing code.

## Credentials and disconnect (planned)

`createIntegrationCredentials` will expose `inspect` (kind, expiry, scopes; never a secret), `saveApiKey` (trims, stores an `api_key` credential) and `disconnect`. Disconnect reads, revokes through the injected `RevokePort`, then deletes, and always attempts the delete. The `DisconnectReport` lists `revocation`, `deletion` and failing steps; `complete` is true only when nothing failed and the provider side was revoked or had nothing to revoke. `unsupported` revocation is incomplete by design (the user must revoke at the provider).

**MCP OAuth limitation (existing code, verified 2026-12-17):** the disconnect design above covers only credentials this package itself saved to `@kanbanos/auth`. MCP OAuth tokens for remote MCP servers live in the adapters' `SharedKanbanOSCredentialStore` (`apps/kanbanos-cli/packages/adapters/src/auth/shared-credentials.ts`; the MCP OAuth code reads and writes them under the `authorization_credentials` key in `apps/kanbanos-cli/packages/adapters/src/mcp/oauth-credentials.ts`). No operation on `IPlatformService` or in the KanbanOS protocol exposes a delete or revoke for those tokens to this package or to the UI, so disconnecting an MCP provider cannot delete or revoke its OAuth tokens until seam B3 (below) is built; for MCP providers the planned `DisconnectReport` therefore reports token deletion as `unsupported` and `complete` as false. (The adapters' store has internal delete primitives — `delete`, `deleteManyIfValue` — used by the adapters' own OAuth code; no path exposes them to the integrations layer.) CodeRabbit's key lives in the Ultrathink connector's credential store, not in `@kanbanos/auth`: disconnecting CodeRabbit means deleting that stored key through the connector's auth surface (and removing `CODERABBIT_API_KEY` from the environment if it was set there). Removing the environment variable alone does NOT disconnect CodeRabbit — a previously stored key persists in the connector's store and remains usable.

**Scope of the `@kanbanos/auth` flow (verified 2026-12-17):** no currently offered provider uses `saveApiKey` — Notion, Linear and Greptile are OAuth-only, CodeRabbit's key lives in the Ultrathink connector's credential store, and Claude/none store nothing. The read → revoke → delete flow above therefore covers none of the offered integrations today; it is the contract for a future API-key provider whose key this package actually saves to `@kanbanos/auth`, and for no other credential.

**Server-entry removal (existing write path, verified 2026-12-17):** disconnecting an MCP provider must also remove its registered server entry from the user's MCP config, through the same write path used to register it — `SaveCliMcpToUserDirectoryRequest` (`packages/shared/src/mcp.ts`) already carries `action: "delete"` alongside `"upsert"` and `"set-enabled"`. Without that step the URL-only entry remains and the runtime re-infers authorization-code OAuth on next use, so the provider is not disconnected in any meaningful sense. The planned `DisconnectReport` therefore lists a `server_entry` step for MCP providers; even with the entry removed, MCP token deletion stays `unsupported` (B3), so `complete` remains false for MCP providers until B3 is built.

## Validation (planned `validateConnectivity`)

Bounded: at most 5 attempts (default 3), 500 ms base delay doubling to 8 s, 10 s per attempt, 30 s overall, no jitter. 401 and 403 are never retried. Rate limits honour `retryAfterMs` up to the cap, otherwise report it. `tls` and `protocol` are not retried. A thrown probe counts as a transient network failure. Success checks the tools a capability needs (`write` implies `read`); names are compared after normalizing prefixes and separators.

## Planned acceptance scenarios (`packages/integrations/test` — does not exist yet; none of the tests below exist)

| #   | Scenario                                                                        | Test                    |
| --- | ------------------------------------------------------------------------------- | ----------------------- |
| 1   | Catalog facts match the pinned Ultrathink sources; configs carry no credentials | `catalog.test.ts`       |
| 2   | Notion URL-only; Linear and Greptile narrow `oauth.scope`                       | `catalog.test.ts`       |
| 3   | Registration reuses by URL, renames on conflict, reports conflicts              | `catalog.test.ts`       |
| 4   | OAuth blocked without loopback; Muse blocked without connector or login         | `catalog.test.ts`       |
| 5   | Transition table total, illegal pairs throw, no dead ends                       | `state-machine.test.ts` |
| 6   | Every failure kind maps; vocabulary equals the protocol                         | `state-machine.test.ts` |
| 7   | Headless, CI and non-TTY never prompt                                           | `prompt-policy.test.ts` |
| 8   | First run asks once; skip remembered per profile; capped contextual re-ask      | `prompt-policy.test.ts` |
| 9   | Damaged memory degrades to empty                                                | `prompt-policy.test.ts` |
| 10  | Disconnect revokes then deletes and reports partial failure without secrets     | `credentials.test.ts`   |
| 11  | No retry on 401/403; bounded backoff; Retry-After; deadline; abort              | `validation.test.ts`    |

## UI surface: not delivered (four blocking seams)

- B1 Build graph. `packages/ui` and `packages/services` are `tsc -b` composite projects with explicit `references` (`packages/ui/tsconfig.json`, base `composite: true`). `@kanbanos/auth` and `@kanbanos/connectors` are standalone `noEmit` packages, so importing them from the UI fails (TS6307/TS6059); they must become composite, be referenced and be declared as dependencies first. `@kanbanos/integrations` does not exist yet (see the status note): when it is created it must be created composite and referenced the same way, or the UI import stays blocked.
- B2 Workspace-bound status. Server status and `authorization.authorizationUrl` arrive only through workspace-scoped `mcp/list` (`IMcpSyncService.listWorkspaceMcpServerStatuses`, `McpSettingsSection.tsx`), and `handleSave` returns without an active workspace. A workspace-free write exists (`IPlatformService.saveMcpToUserDirectory`, `packages/shared/src/platform.ts`, desktop `mcpUserDirectory/index.ts`) but no workspace-free status or consent seam, so first-run onboarding can register a server but cannot complete OAuth.
- B3 No platform-exposed revoke or credential-delete operation. MCP OAuth tokens live in `SharedKanbanOSCredentialStore` (`adapters/src/auth/shared-credentials.ts`), not in `@kanbanos/auth`, and neither `IPlatformService` nor the protocol exposes a way to clear or revoke them (the store's internal delete primitives are reachable only from the adapters' own OAuth code).
- B4 Registration touches hot files: `SettingsSectionId` and `isSettingsSectionId` (`lib/settingsNavigation.ts`), `settingsPageConfig.ts`, the ternary chain in `SettingsPage.tsx`, and `en-US.ts`/`zh-CN.ts`.

Wiring plan once unblocked (all planned, none of it exists yet): hook `useIntegrationConnections` in `packages/ui/src/hooks/` (reads `useMcpStore`, writes through the platform, derives with this package, logs through `@/logger`); card in `packages/ui/src/settings/` with text status labels, a live region on state change, keyboard-operable Connect, Skip and Disconnect buttons, and focus return to the trigger; i18n keys `integrations.state.<state>.label|message`, `integrations.<id>.title|description` and action labels in `en-US` and `zh-CN` (other locales fall back to `en-US`); E2E scenarios 7-10 above in the desktop settings page.

## Out of scope

OAuth consent, MCP config writes, connector config writes, token refresh and UI. They consume this contract.
