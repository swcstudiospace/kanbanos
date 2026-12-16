<!-- Discovery output (auth-zai-coupling), captured from subagent transcript; write access to the repo was denied inside the agent sandbox so the parent persisted it. Claims cite file:line read by the agent; verify before relying. -->

The output file `.planning/phases/00-discovery/auth-zai-coupling.md` was **not written**. Every write path was refused with `POLICY_DENIED`: `write`, `edit`, `bash` and `exec`. `eval` and `yield` were withdrawn partway through, so I also couldn't submit the workpool item. The investigation itself is done, using `grep` and `glob`, which stayed available. The full report is below, written to be saved verbatim as that file (about 200 lines).

---

# Auth + Z.AI coupling inventory (discovery-2)

Read-only. Every claim cites a `file:line` read this session. UNKNOWN means not verified. Paths are relative to `/root/src/repos/kanbanos`; `omp:` means `/root/src/repos/oh-my-pi`.

## 1. Summary

- **Login is brokered by the ZCode backend.** Both the Z.AI and BigModel adapters POST the auth code to `https://zcode.z.ai/api/v1/oauth/token` (`packages/services/src/oauth/providers/zaiProviderConfig.ts:23`, `bigmodelProviderConfig.ts:19`). It returns a ZCode JWT (`kanbanosjwttoken`) plus business tokens (`zaiProviderAdapter.ts:335-368`, `bigmodelProviderAdapter.ts:176-203`). There is no standards-based PKCE client in the repo.
- **The ZCode JWT is the bearer for nearly every non-model feature:** client config, update manifest, billing, off-peak, highspeed, MCP quota, feedback, relay.
- **Hidden coupling:** the CLI rewrites direct model calls. `api.z.ai` and `open.bigmodel.cn` `/api/anthropic/v1/messages` get sent to the `zcode.z.ai/api/v1/ultra*` gateway (`apps/kanbanos-cli/packages/adapters/src/model/official-coding-plan-gateway.ts:8-11,33`, wired by `apps/kanbanos-cli/packages/bootstrap/src/provider-endpoint-routing.ts:47,75`). This must go, or the optional Z.AI provider will not work.
- **Already in the repo and reusable:**
  - an AES-256-GCM cipher backed by the OS keyring (`@napi-rs/keyring`);
  - a cross-process file lock;
  - a single-flight refresh pattern for MCP OAuth.
- **Already opt-in at build time:** telemetry, ARMS RUM and auto-update default to off (`scripts/build-time-config.mjs:42-46`, `packages/shared/src/env.ts:59-64`). The update provider still hardcodes the ZCode origin (row 8).

## 2. Inventory and classification

Classes: REMOVE (pure ZCode backend), REPLACE (own auth or own service), KEEP (optional Z.AI model provider using plain endpoints), RELOCATE (move host).

| #   | Concern                                           | Evidence                                                                                                                                                                                                                                                                                                                  | Host / route                                                                     | Class                                                                                                                                |
| --- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Endpoint resolver, single choke point             | `packages/shared/src/kanbanosEndpoint.ts:3-14,384-391` (also builds `relayWsUrl` and `kanbanos-plan/*` URLs); `.env.example:2-8`                                                                                                                                                                                          | zcode.z.ai, chat.z.ai, api.z.ai, bigmodel.cn                                     | REMOVE the constants. KEEP only `resolveBigModelApiOrigin` and `DEFAULT_ZAI_BUSINESS_BASE_URL`.                                      |
| 2   | Desktop OAuth (`kanbanos://oauth/callback`, poll) | `zaiProviderConfig.ts:22-28`; `oauthService.ts:768,872`; `bigmodelProviderConfig.ts:18`; adapter seam `providers/providerAdapter.ts:19-39`                                                                                                                                                                                | chat.z.ai authorize; zcode `/api/v1/oauth/{token,profile,cli/init,cli/poll/:id}` | REPLACE. Z.AI has no refresh (`docs/analysis/credentials-json-code-audit.md:203`).                                                   |
| 3   | CLI `kanbanos login`                              | `adapters/src/auth/cli-oauth.ts:4,98,118`; `bootstrap/src/auth-login.ts:69-246` (`--no-browser` at `:115`)                                                                                                                                                                                                                | zcode `/api/v1/oauth/cli/{init,poll}`                                            | REPLACE. Keep the UX, swap in device-code.                                                                                           |
| 4   | Web login                                         | `packages/web/src/auth/webRegionalOAuth.ts:86-140`; `webZaiOAuthConfig.ts:30,56`; `packages/web/vite.config.ts:80,85`; tokens in `localStorage` (`browserOAuthCredentialRepo.ts:16-25,228,279`)                                                                                                                           | same                                                                             | REPLACE. Move tokens off `localStorage`.                                                                                             |
| 5   | Token stores                                      | `apps/kanbanos-cli/packages/adapters/src/auth/shared-credentials.ts:28-42,105,402-417`; `packages/services/src/oauth/repo/oauthCredentialRepo.ts:30,161-352`; `packages/services/src/credential/credentialService.ts:114-141`                                                                                             | local                                                                            | REPLACE (see §5)                                                                                                                     |
| 6   | JWT consumers                                     | `packages/services/src/node.ts:1683,3015,3026,3114`; `packages/desktop/src/main/index.ts:1149,1158,2838,3154`; `feedback/feedbackService.ts:30,100`; `coding-plan-subscription/bigmodelCodingPlanSubscriptionProvider.ts:104,281`; `apps/kanbanos-cli/packages/bootstrap/src/app/process-provider-registry-runtime.ts:81` | many                                                                             | REMOVE together with rows 7-17                                                                                                       |
| 7   | Builtin provider config sync                      | `packages/provider-node/src/kanbanos-builtin-download.ts:77,86,91,112`                                                                                                                                                                                                                                                    | zcode `/api/v1/client/configs`, then the CDN URL it returns                      | REPLACE. Ship the JSON in-tree.                                                                                                      |
| 7b  | Builtin catalog content                           | `config/provider/kanbanos-builtin.json:20,42,91,113,1183-1204` (api.z.ai and bigmodel); `:1225,1288,1310,1332,1354,1376` (`zcode.z.ai/api/v1/{zcode-plan,off-peak,highspeed}/anthropic`); ids `:1171-1297`; test twin `kanbanos-builtin.test.json`                                                                        | mixed                                                                            | KEEP the api.z.ai / bigmodel entries. REMOVE the zcode entries.                                                                      |
| 8   | Electron auto-update feed                         | `packages/desktop/src/main/autoUpdater.ts:1070-1076` (hardcoded `DEFAULT_KANBANOS_ENDPOINT_ORIGIN`); `manifestUpdateProvider.ts:23,88,225-237` (adds a Bearer JWT); `packages/desktop/electron-builder.config.js:1130-1138` (placeholder `http://localhost:8081`)                                                         | zcode `/api/v1/releases/electron/manifest`                                       | RELOCATE to GitHub Releases of `swcstudiospace/kanbanos`, no auth header.                                                            |
| 8b  | Force-update and client config                    | `forceUpdateGuard.ts:15`; `services/src/client-config/clientConfigService.ts:126-130`; `shared/src/helpAppConfig.ts:27`; `desktopContextPromptRollout.ts:101`; `services/src/providers/api/apiEndpoints.ts:5`                                                                                                             | zcode `/api/v1/client/{configs,scenes}`                                          | REMOVE. Replace flags with local defaults.                                                                                           |
| 9   | Remote-agent asset CDN                            | `packages/desktop/src/main/remoteCdn.ts:5-10` (override at `:47-49`); `.env.example:14`                                                                                                                                                                                                                                   | cdn.codegeex.cn, cdn-zcode.z.ai                                                  | RELOCATE                                                                                                                             |
| 10  | Preinstalled tools CDN                            | `packages/desktop/src/preinstalled-tools/catalog.ts:10-20`; `scripts/cdn-preload.sh:19`                                                                                                                                                                                                                                   | cdn-zcode.z.ai                                                                   | RELOCATE. Hash verification path UNKNOWN.                                                                                            |
| 11  | Plugin marketplace and icons                      | `packages/shared/src/plugin-marketplaces.ts:39-44`; `adapters/src/plugins/marketplace.ts:60-61,357`; `bootstrap/src/app/official-plugin-definitions.ts:69`                                                                                                                                                                | cdn-zcode.z.ai `/zcode/official-plugin/*`                                        | RELOCATE. Vendor the manifest and icons, keeping 1:1 with `defaultEnabled` plugins (`plugin-marketplaces.ts:35`).                    |
| 12  | Off-peak and highspeed                            | `services/src/session/offPeakServerClient.ts:168`; `services/src/node.ts:3238-3239`; `highspeed/highspeedCardService.ts:31,79`; `adapters/src/model/runner.ts:190`                                                                                                                                                        | zcode `/api/v1/{off-peak,highspeed}/*`                                           | REMOVE                                                                                                                               |
| 13  | Coding-plan, billing, PayPal                      | `bigmodelCodingPlanSubscriptionProvider.ts:98-100,283,351,1315`; `zaiCodingPlanSubscriptionProvider.ts`; `desktopMainIpcRemote.ts:121`; `desktopWindowChrome.ts:59`                                                                                                                                                       | zcode `/api/v1/kanbanos-plan/billing/*`; api.z.ai `/api/{pay,biz}`               | REMOVE. The quota read in `usage-stats/providers/bigmodelUsageQuotaProvider.ts:80-81,244-247` could stay as an optional Z.AI add-on. |
| 14  | ZCode-hosted MCP, sites, quota                    | `adapters/image-search-plugin/.mcp.json:5`; `kanbanos-site-plugin/.../kanbanos-site.mjs:150-166`; `src/server/routes.ts:46-85`; `usage-stats/providers/kanbanosMcpQuotaProvider.ts:24`; `bootstrap/src/official-command-endpoint/contract.ts:10`                                                                          | zcode `/api/v1/{mcp/server,sites,mcp/usage}`                                     | REMOVE                                                                                                                               |
| 15  | Remote-control relay                              | `shared/src/kanbanosEndpoint.ts:14,255,387`; `shared/src/web-remote-relay/contract.ts:119-124`; `desktop/src/main/webRemoteControlManager.ts:476`; `web-remote-relay/webRemoteControlV2Http.ts:69`; Android `packages/android/app/build.gradle.kts:24,30`, `RemoteControlUrlPolicy.kt:53,66`, `AndroidManifest.xml:57`    | `wss://zcode.z.ai/api/v1/remote/ws2`, `https://zcode.z.ai/remote`                | REMOVE the hosted default.                                                                                                           |
| 16  | Telemetry and RUM                                 | `services/src/telemetry/telemetryCore.ts:21,425,470`; `desktop/src/main/appARMSBootstrap.ts:35,241`                                                                                                                                                                                                                       | build-time endpoint, empty by default                                            | KEEP, gated off. `config/private/build-defaults.json` is not checked: UNKNOWN.                                                       |
| 17  | Feedback, marketing, ASR, rewards                 | `feedback/feedbackService.ts:30,65`; `marketing-touch/marketingTouchService.ts:53,74`; `voice-input/voiceInputService.ts:14,125`; `shared/src/rewardsEmbedded.ts:24,54`                                                                                                                                                   | zcode `/api/v1/*`                                                                | REMOVE                                                                                                                               |
| 18  | Conversation share web                            | `services/src/conversation-share/conversationShareService.ts:1044-1049`; `shared/src/gen-ui/contract.ts:30`; `packages/web/src/share/ConversationShareLandingPage.tsx:102`                                                                                                                                                | zcode.z.ai `/cn/share`                                                           | REMOVE, or RELOCATE if self-hosted. Deploy path UNKNOWN.                                                                             |
| 19  | Brand and links                                   | `packages/ui/src/WelcomeScreen.tsx:132-133`; `packages/ui/src/i18n/locales/*.ts`; `electron-builder.config.js:656,659,1075`; `desktopCommandHandlers.ts:468-469`                                                                                                                                                          | zcode.z.ai                                                                       | REPLACE with project URLs                                                                                                            |
| 20  | Dev and test fixtures                             | `packages/desktop/wdio.conf.ts` (many lines, e.g. `:485-531,1776`); `desktop/test/e2e/helpers/coding-plan-upgrade-mock-server.ts:1061-1106`; `scripts/dev-web-share-env.mjs:3`; `scripts/multimodal-tool-result-p0.mjs:8`; `test-model.mjs` (two)                                                                         | mixed                                                                            | Clean up with the owning feature                                                                                                     |
| 21  | Plain Z.AI / BigModel model access                | `adapters/src/auth/coding-plan-api-key.ts:19,105-114,181`; `legacyKanbanOSConfigProviderReader.ts:64`                                                                                                                                                                                                                     | api.z.ai, open.bigmodel.cn                                                       | KEEP with a manual API key. REMOVE `exchangeZaiBusinessToken` (`:105-114`, `api.z.ai/api/auth/z/login`).                             |

`.kanbanos/legacy-allowlist.json:5-9` (`id: zai-hosted-endpoint`) lists over 100 doc and test paths; I read the first 99 lines. Docs for removed features are deleted along with the feature.

## 3. Existing assets to reuse

- **Cipher:** `packages/shared/src/credential-security/systemCredentialCipher.ts:33-37` (AES-256-GCM, 32-byte key, keyring service name `"KanbanOS Credential Encryption"`).
  - The OS keyring is loaded lazily with `import("@napi-rs/keyring")` (`:251-263`).
  - A private-file key fallback exists (`:59`).
  - Envelope prefixes are `enc:v2:os:` and `enc:v2:env:` (`credentialFileState.ts:5-7`).
  - A legacy v1 reader exists (`:194`), plus `migrateCredentialRecord` (`module.ts:20`).
  - It is registered as architecture module `credential-security` (`architecture-policy.yaml:1913-1923`, owner `authentication`).
- **Keyring dependency:** `@napi-rs/keyring` 2.1.2 is in the desktop, server, server-cli, shared and cli `package.json` files. I found no jose or openid-client.
- **File lock:** `withFileLock` in `packages/shared/src/node/privateFilePersistence.ts:139-170` (in-process FIFO plus OS lock).
- **Store with compare-and-set:** `credentialService.ts:114-141,250-253,444-452` (`updateMany({expected})`, `deleteIfEquals`). The file path comes from `packages/services/src/paths.ts:109-110`; the CLI mirror is at `shared-credentials.ts:402-417`.
- **Single-flight refresh to generalize:** `adapters/src/mcp/oauth-refresh.ts:62-109`. It observes a generation, takes a lock, reuses the winner's result, and re-reads on lock timeout. The lock wait is 45 s (`:35`) and the lock file is `<dir>/<prefix>.refresh` (`:285-286`).
- **Port sources from oh-my-pi (MIT):**
  - PKCE S256 plus callback: `omp:packages/ai/src/registry/engine/oauth-code.ts:116,170-229`;
  - device-code: `engine/device-code.ts:36,76-89`;
  - refresh: `engine/refresh.ts:94,131`;
  - credential shapes: `omp:packages/ai/src/auth/types.ts:29-47` and `registry/oauth/types.ts:5-12`.
  - oh-my-pi's store is SQLite-backed (`omp:packages/ai/src/auth/store.ts:269`). Port the flows, not the store.
- **Server bearer:** `packages/server/src/http.ts:251-252` compares with plain `===`, while `packages/kanbanos-server-cli/src/server-core/http.ts:270-279` uses `timingSafeEqual`. The new module should provide one constant-time helper.

## 4. Proposed `@kanbanos/auth` (`packages/auth`)

Register it in `architecture-policy.yaml` like `credential-security` (`:1913`): `module.ts` and `contract.ts` as entrypoints, layer `adapters`, `requires: [shared]`. Wire workspace deps in `desktop`, `services` and the CLI, plus the `tsup.config.ts` external lists (precedent: `provider-node` at `desktop/tsup.config.ts:291,382,413`). Wrap the existing `credential-security` cipher; do not duplicate it.

```ts
type ProfileId = string;
interface Secret { reveal(): string; toString(): "[REDACTED]"; toJSON(): "[REDACTED]"; /* + util.inspect.custom */ }
type Credential =
  | { kind: "api_key"; key: Secret; header?: string }
  | { kind: "oauth"; access: Secret; refresh?: Secret; expiresAt?: number; scopes?: string[];
      account?: { id?: string; email?: string }; issuer: string; clientId: string }  // mirrors omp OAuthCredentials
  | { kind: "bearer_static"; token: Secret }
  | { kind: "aws_sdk" | "gcp_adc" | "none" }
  | { kind: "cli_delegated"; tool: string };
interface CredentialRef { provider: string; profile: ProfileId; id: string }
interface CredentialStore {            // backends: keychain | encrypted-file | memory
  get(ref): Promise<Credential | null>;
  put(ref, c, o?: { expectedRevision?: string }): Promise<{ revision: string }>;   // compare-and-set
  delete(ref, o?): Promise<void>;
  list(provider?): Promise<CredentialRef[]>;
  subscribe(fn): Disposable;
}
interface OAuthFlow { pkce(o): Promise<Credential>; deviceCode(o, onPrompt): Promise<Credential>; refresh(c): Promise<Credential> }
type AuthState = "signed_out"|"signing_in"|"signed_in"|"refreshing"|"refresh_failed"|"reauth_required"|"revoked"|"offline"|"rate_limited";
interface AuthManager { state(ref): AuthState; resolve(ref, {signal}): Promise<Secret>; signIn(...); signOut(ref); useProfile(p, id); events: AsyncIterable<AuthEvent> }
```

- **Backends**, in order of preference:
  1. OS keychain through the existing `@napi-rs/keyring`. It holds the master key as today (`systemCredentialCipher.ts:263`). Per-secret entries are UNKNOWN because of Windows size limits.
  2. AES-256-GCM encrypted file in the unchanged `enc:v2:` envelope. The `credential-source` marker (`credentialFileState.ts:9-10`) records which backend is in use.
  3. Memory, for tests and headless runs.
  - Keep the `KANBANOS_CREDENTIALS_FILE` override (`credentialFile.ts:15`).
- **Redaction:** use the `Secret` wrapper in memory and register JWT/secret patterns with the existing `LogRedactor` (`adapters/src/logging/serialize.ts:78`). Secrets cross IPC only through the existing cipher bridge (`credential-security/bridge.ts:22,95`).
- **OAuth:**
  - PKCE S256 with a loopback redirect (ephemeral port, state and nonce, one-shot server);
  - the existing `kanbanos://oauth/callback` scheme for desktop;
  - RFC 8628 device-code for CLI and headless use;
  - providers expressed as declarative descriptors ported from `omp:.../registry/engine/*`.
- **Refresh:**
  - Run it under `withFileLock(<dir>/<provider>.<profile>.refresh)` with the `oauth-refresh.ts:72-109` semantics: observe the revision, lock, re-read, reuse the winner's result, re-read on timeout.
  - Refresh at `expiresAt` minus 60 s.
  - `invalid_grant` goes to `reauth_required` and is not retried.
  - A 401 gets one forced refresh, then the error surfaces.
  - A 429 goes to `rate_limited` with jittered backoff.
  - A network failure goes to `offline`, keeping the stale token.
- **State machine:**
  - One per `(provider, profile)`, emitting events that UI and CLI subscribe to.
  - Only terminal facts (`revoked`, `reauth_required`) are persisted, using a revision compare-and-set so other processes agree.
  - Cross-process notification follows the `credentialChangeListeners` pattern (`shared-credentials.ts:26,467`).
- **Multi-profile:** `ref.profile` plus `activeProfile[provider]` replaces the single global `oauth:active_provider` (`shared-credentials.ts:29`). Account routing policy is out of scope for v1.
- **Server auth:** a constant-time `verifyBearer` used by `packages/server/src/http.ts:251`.
- **Module hygiene:** cross-package imports go through the public entry only (AGENTS.md:50). Add `CONTRACT.md` and `contract.example.ts` per the `credential-security/` template.

## 5. Migration of existing stores

`credentials.json` is a `Record<string,string>` with a per-value `enc:v1/v2` envelope (`credentialFileState.ts:5-7`; `docs/analysis/credentials-json-code-audit.md:85-92`). The audit doc describes v1 with a SHA-256-derived key; the code is newer, so trust the code.

- **Keep the path and the envelope.** Do not rewrite on read. `@kanbanos/auth` adds a namespace `auth:v1:<provider>:<profile>:<id>` holding an encrypted `Credential` JSON. A one-shot idempotent importer runs under `withFileLock`, with a `.bak` first.
- **Legacy keys to drop** after Z.AI removal (`audit:189-199`): `kanbanosjwttoken`, `oauth:*:user_info`, `oauth:active_provider`, `oauth:login_attribution`, `auth_token`, `refresh_token`.
- **`oauth:zai:access_token` and `oauth:bigmodel:access_token`** are ZCode-issued business tokens. Whether the string works as a plain `api.z.ai` API key is UNKNOWN; assume it does not. Import them only if the user opts into the Z.AI provider, otherwise drop them and prompt for re-login.
- **Keys that stay:** MCP OAuth keys `mcp:oauth:<hash>*` (`mcp/oauth.ts:576`) and the lock files `oauth-lease.ts:37` and `oauth-refresh.ts:286`. Port them onto the new store interface later without changing key names.
- **Provider API keys:** `credentialService.save(` callers were not inventoried, so key naming is UNKNOWN. The store-cutover lane must inventory them before cutover.
- **Cutover:**
  1. Make `createSharedKanbanOSCredentialStore` (`shared-credentials.ts:105`) a thin adapter over `@kanbanos/auth`, with no behavior change.
  2. Then delete the Z.AI-specific members: `saveZaiLoginCredentials` (`:173`), `clearZaiLoginCredentials` (`:76`) and `ZaiLoginCredentialPayload` (`:58`).
  - The store has about 179 references, mostly in `tests/auth.test.ts`, `credential-*.test.ts` and `mcp-oauth-*`.
- **Web:** wipe the `localStorage` keys (`browserOAuthCredentialRepo.ts:16-25`) by bumping the session epoch (`:383`); no import.
- **Recovery:** keep `boundStoreReset.ts:24-62` and `credentialService.ts:187-200` working by delegating to them, not reimplementing.

## 6. Risks

1. `GATEWAY_PATH_BY_ENDPOINT` (`official-coding-plan-gateway.ts:8-11`) silently reroutes direct Z.AI calls through ZCode. Leaving it in breaks the KEEP path.
2. `DEFAULT_KANBANOS_ENDPOINT_ORIGIN` is used as the update feed (`autoUpdater.ts:1076`) and in `desktopContextPromptRollout.ts:101`, and is widely imported. Use `pnpm dep:refs --list-exports packages/shared/src/kanbanosEndpoint.ts` (AGENTS.md:25) before removing it.
3. `electron-builder.config.js:1130` must become the `github` provider. Whether the repo is public is UNKNOWN. A private repo would need an embedded token, so prefer public releases.
4. The web dev proxy targets (`packages/web/vite.config.ts:80,85`) were not read.
5. The e2e/wdio fixtures encode ZCode flows (`wdio.conf.ts:106,1747,4007,5318`). Delete tests tied to removed features rather than re-pinning them.
6. `.kanbanos/legacy-allowlist.json` must shrink as paths are cleaned. Which script enforces it is UNKNOWN.
7. The non-constant-time bearer compare at `packages/server/src/http.ts:251-252` (see §3).
8. If ZCode used a different keyring service name before the rebrand, existing keys may be orphaned. UNKNOWN; check `git log -S "Credential Encryption"` before shipping.

## 7. Decisions needed from the operator (recommended default)

- **D1.** Keep Z.AI/BigModel as an optional provider with user-supplied API keys only. Default **yes**: keep the api.z.ai and open.bigmodel.cn entries, drop zcode entries, `account:*-plan` ids and the token exchange.
- **D2.** Auto-update source. Default: public GitHub Releases of `swcstudiospace/kanbanos` via electron-updater `github` provider, no auth header, off until a release exists (gate `KANBANOS_AUTO_UPDATE`).
- **D3.** Marketplace, preinstalled-tools and remote-asset CDNs. Default: vendor into the repo or GitHub Releases, drop the cdn-zcode and cdn.codegeex defaults, keep env overrides.
- **D4.** Own-account system. Default: v1 is local-only identity ("own auth" means provider credentials, server bearer, and optional OIDC for a self-hosted server). Defer hosted accounts.
- **D5.** Remote-control relay and Android. Default: remove the hosted default; keep the code only with a user-entered https/wss origin and no default.
- **D6.** Telemetry and RUM. Default: keep, off, no default endpoint (already the case). Delete only the `/event/report` doc references.
- **D7.** Web token storage. Default: move off `localStorage` to a server-side session (`KANBANOS_SERVER_AUTH_TOKEN`).
- **D8.** Billing, coding-plan purchase, PayPal, rewards, marketing, voice and feedback. Default: delete all, with no replacement.
- **D9.** Credential file. Default: keep the path and the `enc:v2` envelope, no format change.
- **D10.** Package placement. Default: separate `packages/auth` that wraps `shared/credential-security`.

## 8. Proposed file ownership for implementation lanes (file-disjoint)

- **L1 auth-core** (new): `packages/auth/**`, the `architecture-policy.yaml` module entry, workspace wiring and lockfile.
- **L2 oauth-ports:** `packages/auth/src/providers/**` only, ported from `omp:packages/ai/src/registry/{engine,oauth}/**`. Depends on the L1 contract.
- **L3 store cutover:**
  - `apps/kanbanos-cli/packages/adapters/src/auth/{shared-credentials,credential-cipher,index}.ts`
  - `packages/services/src/credential/**`
  - `packages/shared/src/credential-security/**`
  - `packages/services/src/paths.ts`
  - the importer
  - `apps/kanbanos-cli/packages/adapters/tests/{auth,credential-*,mcp-oauth-*}.test.ts`
- **L4 login surfaces:**
  - `packages/services/src/oauth/**`
  - `packages/web/src/auth/**`
  - `packages/web/vite.config.ts`
  - `adapters/src/auth/{cli-oauth,coding-plan-api-key}.ts`
  - `bootstrap/src/auth-login.ts`
  - `packages/ui/src/WelcomeScreen.tsx`
  - desktop deep-link handlers (exact file UNKNOWN)
- **L5 endpoint and backend removal:**
  - `packages/shared/src/kanbanosEndpoint.ts`
  - `.env.*`
  - `official-coding-plan-gateway.ts`
  - `bootstrap/src/provider-endpoint-routing*.ts`
  - `services/src/{client-config,highspeed,session/offPeak*,marketing-touch,voice-input,feedback,coding-plan-subscription}/**`
  - `usage-stats/providers/kanbanosMcpQuotaProvider.ts`
  - `services/src/node.ts` (one editor only)
  - `desktop/src/main/{forceUpdateGuard,desktopMainIpcRemote,desktopWindowChrome}.ts`
- **L6 update/CDN relocation:**
  - `desktop/src/main/{autoUpdater,manifestUpdateProvider,remoteCdn}.ts`
  - `desktop/src/preinstalled-tools/catalog.ts`
  - `electron-builder.config.js`
  - `scripts/cdn-preload.sh`
  - `shared/src/plugin-marketplaces.ts`
  - `adapters/src/plugins/marketplace.ts`
  - `official-plugin-definitions.ts`
  - `provider-node/src/kanbanos-builtin-download.ts`
  - `config/provider/*.json`
- **L7 relay, share and Android:**
  - `shared/src/web-remote-relay/**`
  - `desktop/src/main/{webRemoteControlManager.ts,web-remote-relay/**}`
  - `packages/android/**`
  - `services/src/conversation-share/**`
  - `packages/web/src/share/**`
  - `shared/src/{rewardsEmbedded,gen-ui/contract}.ts`
- **L8 docs, tests and allowlist sweep (last):** `docs/**` hits, `.kanbanos/legacy-allowlist.json`, `packages/desktop/{wdio.conf.ts,test/**}`, i18n locales, `scripts/{dev-web-share-env,multimodal-tool-result-p0}.mjs`, `**/test-model.mjs`.

Order: L1, then L2 and L3 in parallel, then L4, then L5, L6 and L7 in parallel, then L8. `services/src/node.ts` is touched only by L5.

---

**5-line summary**

1. All login goes through `zcode.z.ai`, with a ZCode JWT used as the bearer for about 20 hosted features. Most of them are REMOVE, a few are RELOCATE, and the rest are REPLACE.
2. A hidden gateway rewrites direct Z.AI model calls through ZCode (`official-coding-plan-gateway.ts:8-11`); it must be removed to keep the optional Z.AI provider working.
3. Existing keyring, AES-GCM, lock and MCP single-flight code is reusable; `@kanbanos/auth` should wrap it and take its OAuth flows from oh-my-pi.
4. Ten operator decisions are listed in §7, and eight file-disjoint lanes in §8.
5. The output file was not written and `yield` was unavailable; Main needs to save the report above.I could not save `.planning/phases/00-discovery/auth-zai-coupling.md`, and I could not submit the workpool item (key 1). Every write-capable tool (`write`, `edit`, `bash`, `exec`) was refused with `POLICY_DENIED` on each retry, including this turn. `yield` was withdrawn mid-session, and the `.planning/phases/00-discovery` directory does not exist, so nothing was written.

The complete report is in my previous message, laid out as the file would be. Main needs to save it to that path and record item 1 as done.

- **Z.AI coupling:** login goes through `zcode.z.ai`, and the ZCode JWT is the bearer for about 20 hosted features. Of the 21 inventory rows, most are REMOVE, a few are RELOCATE, and the login and token-store rows are REPLACE. KEEP is limited to plain `api.z.ai` and `open.bigmodel.cn` model access with user-supplied API keys.
- **Hidden coupling:** the CLI reroutes direct Z.AI model calls through the ZCode gateway (`official-coding-plan-gateway.ts:8-11`). It must be removed for the optional Z.AI provider to work.
- **`@kanbanos/auth` design:** a new `packages/auth` that wraps the existing credential-security cipher (keyring plus AES-256-GCM) and generalizes the MCP single-flight refresh. OAuth flows are ported from oh-my-pi.
- **Operator input:** ten decisions, each with a recommended default, are in §7 of the report.
- **Lanes:** eight file-disjoint implementation lanes, L1 to L8, are in §8, with the suggested order.I'm still blocked on the deliverable: `.planning/phases/00-discovery/auth-zai-coupling.md` was not written. `write` was refused with `POLICY_DENIED` again this turn, as were `edit`, `bash` and `exec` earlier. `yield` was withdrawn from my tools mid-session, so item 1 is not submitted, and the `.planning/phases/00-discovery` directory does not exist.

Main needs to save the report from my earlier message to that path and mark item 1 done.

The report covers:

- **Inventory:** 21 rows classifying every Z.AI/ZCode runtime dependency as REMOVE, REPLACE, KEEP-AS-OPTIONAL-ZAI-PROVIDER, or RELOCATE, with `file:line` evidence.
- **`@kanbanos/auth` design:** the credential union, secret redaction, store backends, PKCE and device-code OAuth, single-flight refresh, multi-profile and the state machine.
- **Migration:** how the existing `credentials.json` stores move over.
- **Decisions and lanes:** ten operator decisions with recommended defaults, and eight file-disjoint implementation lanes.I could not call `yield`: it was removed from my tool list partway through the session, and the system notice listed it as no longer available. Item 1 is therefore not submitted.

The output file `.planning/phases/00-discovery/auth-zai-coupling.md` was not written either. `write`, `edit`, `bash` and `exec` were all refused with `POLICY_DENIED` on every attempt, including this turn.

The full discovery report is in my earlier message, laid out as the file. Main needs to save it to that path and mark item 1 done. It contains:

- a 21-row Z.AI/ZCode coupling inventory, each row classified as REMOVE, REPLACE, KEEP-AS-OPTIONAL-ZAI-PROVIDER or RELOCATE with `file:line` evidence;
- the proposed `@kanbanos/auth` module design;
- the credential-store migration plan;
- ten operator decisions, each with a recommended default;
- eight file-disjoint implementation lanes.
