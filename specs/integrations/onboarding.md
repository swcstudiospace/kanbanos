# Integration onboarding: Notion, Linear and Code Review

Owner module: `packages/integrations` (`@kanbanos/integrations`). Discovery: `.planning/phases/00-discovery/onboarding.md`. Related: `specs/connectors/connectors-contract.md`, `packages/auth/src/CONTRACT.md`.

## Product rules

1. Three optional integrations are offered: Notion, Linear and Code Review (Greptile, CodeRabbit, Muse or none). They are external services, not connectors. Unlike the five built-in connectors they can be skipped and disconnected.
2. Every prompt is skippable and can be raised again later. Answers are remembered per profile.
3. Headless, CI and non-TTY runs never prompt and never wait. They read configuration from the environment and print instructions only when the user explicitly asks.
4. Tokens and keys live only in the `@kanbanos/auth` CredentialStore (`integration:<provider>` / `<profileId>`). The package never persists, logs or returns a secret.
5. Only remote HTTP MCP servers are registered (no stdio, no process spawner). Realm mode unregisters model-triggered host spawners and therefore does not affect these integrations.
6. No state is a dead end: each has a message and a recovery action. An unreachable or rate-limited service never asks the user to sign in again.
7. `KANBANOS_INTEGRATIONS_*` variables are read on every run and never persisted.

## State owners

| Fact                 | Owner                                                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection state     | Derived, never stored. MCP runtime snapshot (`status`, `failureKind`, `authorization`) for MCP providers; CredentialStore presence for CodeRabbit; host facts for Muse |
| Skip, dismiss, defer | `PromptMemory` (pure `recordPromptOutcome`), persisted by the host                                                                                                     |
| Tokens and keys      | `@kanbanos/auth` CredentialStore                                                                                                                                       |
| MCP server entry     | KanbanOS MCP config, user scope, through the existing write path (`IPlatformService.saveMcpToUserDirectory`); no second writer                                         |
| Reviewer selection   | Ultrathink `ship.reviewer` (connector-owned config)                                                                                                                    |

## Connection states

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

Derivation order (`deriveConnectionState`): connect in flight, then a fresher validation result, then the runtime snapshot, then credential presence, then the remembered answer. `permission_insufficient` has no runtime equivalent. It comes from validation (403 or missing tools) or from credential scopes (`missingScopes`). The runtime `failureKind` maps through `FAILURE_KIND_STATE`; a drift test compares the vocabulary with `packages/shared/src/kanbanos-protocol/index.ts`.

## Prompt policy (`decidePrompt`)

Triggers: `first_run` (brand-new profile only), `app_start`, `settings_open`, `feature_needs_it`, `explicit`.

1. Not interactive (`detectInteractivity`: headless surface, CI markers, no TTY, `TERM=dumb`, `KANBANOS_INTEGRATIONS_PROMPT=never`): `explicit` gets `instructions`, everything else `none`. No prompt, no wait.
2. `KANBANOS_INTEGRATIONS_SKIP` silences automatic triggers only; settings and explicit requests are unaffected.
3. `connected`: no prompt (inline card in settings). `connecting` and `unreachable`: inline only. `auth_failed` and `permission_insufficient`: repair hint (1 day cooldown at start, always on feature need).
4. Unconnected, no answer yet: `first_run` asks once (onboarding step); `app_start` stays silent so existing users are never interrupted; `feature_needs_it` asks in context; settings shows the card.
5. Remembered `skipped` or previously `connected`: automatic triggers stay silent; a feature need re-asks after 7 days, at most twice. `dismissed`: never automatic. `deferred` (shown but unanswered): re-asked at start after 1 day, at most 3 times.
   Prompts carry a `timeoutMs` (default 120 s) so a host never waits indefinitely. Unreadable memory is treated as empty and never escalates to a modal: only a new profile can open the onboarding step. These defaults are product choices, not evidence.

Environment (never persisted): `KANBANOS_INTEGRATIONS_PROMPT` (`auto`|`never`), `KANBANOS_INTEGRATIONS_SKIP` (ids), `KANBANOS_INTEGRATIONS_CODE_REVIEW` (`greptile`|`coderabbit`|`muse`|`none`). `CODERABBIT_API_KEY` is the connector's own variable. Invalid values are reported by variable name only.

## Catalog

| Provider   | Integration | MCP target and config                                                                 | Credential                                                                                                                       | Scopes                                                                                                 |
| ---------- | ----------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| notion     | notion      | `https://mcp.notion.com/mcp`, URL-only entry                                          | OAuth authorization code (inferred by the runtime)                                                                               | `default`                                                                                              |
| linear     | linear      | `https://mcp.linear.app/mcp`, `oauth.scope = "read write"`                            | OAuth                                                                                                                            | read, write                                                                                            |
| greptile   | code-review | `https://api.greptile.com/mcp` (not `mcp.greptile.com`), `oauth.scope = "read write"` | OAuth                                                                                                                            | read, write                                                                                            |
| coderabbit | code-review | none (API key only, not MCP)                                                          | API key in CredentialStore; the connector reads `CODERABBIT_API_KEY`                                                             | none                                                                                                   |
| muse       | code-review | none                                                                                  | login held by the Muse CLI (`muse exec`) or `MUSE_OAUTH_TOKEN`; never stored by KanbanOS. Needs Ultrathink `ready` or `degraded` | none                                                                                                   |
| none       | code-review | none                                                                                  | none                                                                                                                             | default; CI checks still gate merges and Ultrathink records an explicit waiver (`ship.reviewer: none`) |

`claude`, `hierarchy` and `app` also exist as Ultrathink reviewers but are advanced and not offered in the first-run prompt. "GitHub Actions only" is not a distinct reviewer: Actions is the deterministic CI gate for every reviewer (`connectors/ultrathink/docs/roadmap/program-vii-plan.md`), so it is presented as `none`. Minimal scopes are the smallest set covering the tools the connector calls (`list_issues`/`save_issue`; `notion-query-data-sources`/`notion-create-pages`/`notion-update-page`; `list_code_reviews`, `get_code_review`, `list_merge_request_comments`, `trigger_code_review`).

### Mapping to KanbanOS remote MCP and OAuth

- Config is a `McpServerConfig` (`packages/shared/src/mcp.ts`): `{ type: "http", url }`, plus `oauth: { type: "authorization_code", scope }` for Linear and Greptile. `convertToKanbanOSAgentMcpServer` turns it into the agent DTO.
- The runtime gives a URL-only HTTP entry (no Authorization header, no `oauth` block) authorization-code OAuth automatically (`apps/kanbanos-cli/packages/adapters/src/mcp/index.ts`, `resolveAuthorizationCodeOAuthConfig`). The consent URL appears as `authorization.authorizationUrl` in the status snapshot and is opened with `platform.openExternal`.
- Linear and Greptile also accept API keys, but a key in `headers` would persist in plain MCP config and switch OAuth inference off, so only OAuth is offered.
- The callback listener binds `127.0.0.1` on the agent host (`adapters/src/auth/localhost-callback.ts`). Web, phone and remote workspaces cannot finish OAuth: `planConnection` reports `oauth_needs_local_browser`.
- Server identity is the URL, not the name: an existing server with the same URL is reused; a taken name falls back to `<name>-kanbanos`; otherwise `mcp_name_conflict`.

## Credentials and disconnect

`createIntegrationCredentials` exposes `inspect` (kind, expiry, scopes; never a secret), `saveApiKey` (trims, stores an `api_key` credential) and `disconnect`. Disconnect reads, revokes through the injected `RevokePort`, then deletes, and always attempts the delete. The `DisconnectReport` lists `revocation`, `deletion` and failing steps; `complete` is true only when nothing failed and the provider side was revoked or had nothing to revoke. `unsupported` revocation is incomplete by design (the user must revoke at the provider).

## Validation (`validateConnectivity`)

Bounded: at most 5 attempts (default 3), 500 ms base delay doubling to 8 s, 10 s per attempt, 30 s overall, no jitter. 401 and 403 are never retried. Rate limits honour `retryAfterMs` up to the cap, otherwise report it. `tls` and `protocol` are not retried. A thrown probe counts as a transient network failure. Success checks the tools a capability needs (`write` implies `read`); names are compared after normalizing prefixes and separators.

## Acceptance scenarios (`packages/integrations/test`)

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

- B1 Build graph. `packages/ui` and `packages/services` are `tsc -b` composite projects with explicit `references` (`packages/ui/tsconfig.json`, base `composite: true`). `@kanbanos/auth`, `@kanbanos/connectors` and `@kanbanos/integrations` are standalone `noEmit` packages, so importing them from the UI fails (TS6307/TS6059). They must become composite, be referenced and be declared as dependencies first.
- B2 Workspace-bound status. Server status and `authorization.authorizationUrl` arrive only through workspace-scoped `mcp/list` (`IMcpSyncService.listWorkspaceMcpServerStatuses`, `McpSettingsSection.tsx`), and `handleSave` returns without an active workspace. A workspace-free write exists (`IPlatformService.saveMcpToUserDirectory`, `packages/shared/src/platform.ts`, desktop `mcpUserDirectory/index.ts`) but no workspace-free status or consent seam, so first-run onboarding can register a server but cannot complete OAuth.
- B3 No revoke or credential-delete operation. MCP OAuth tokens live in `SharedKanbanOSCredentialStore` (`adapters/src/auth/shared-credentials.ts`), not in `@kanbanos/auth`, and neither `IPlatformService` nor the protocol can clear or revoke them.
- B4 Registration touches hot files: `SettingsSectionId` and `isSettingsSectionId` (`lib/settingsNavigation.ts`), `settingsPageConfig.ts`, the ternary chain in `SettingsPage.tsx`, and `en-US.ts`/`zh-CN.ts`.

Wiring plan once unblocked: hook `useIntegrationConnections` in `packages/ui/src/hooks/` (reads `useMcpStore`, writes through the platform, derives with this package, logs through `@/logger`); card in `packages/ui/src/settings/` with text status labels, a live region on state change, keyboard-operable Connect, Skip and Disconnect buttons, and focus return to the trigger; i18n keys `integrations.state.<state>.label|message`, `integrations.<id>.title|description` and action labels in `en-US` and `zh-CN` (other locales fall back to `en-US`); E2E scenarios 7-10 above in the desktop settings page.

## Out of scope

OAuth consent, MCP config writes, connector config writes, token refresh and UI. They consume this contract.
