# Provider onboarding (first boot and re-entry)

Status: specification, 2026-12-19 (milestone v2.0 phases 4–5). Owner rulings: import every live oh-my-pi provider, all enabled; no extra consent screen for Tier-D login flows.

## Product rules

- On first boot a user with no usable provider sees a skippable provider step as a second layer inside `OnboardingDialog` (after the occupation step). Users who already have a usable provider never see it (v2 record migration marks them completed).
- The step lists the curated providers first, then all providers behind search. Each provider is configured by an auth-kind sub-form: `api-key`, `oauth-code` (authorization URL + loopback callback bound to the initiating window, manual paste fallback), `device-code` (user code + verification URL + cancellable polling), `cloud-credential` (multi-field), `custom` (multi-field), `local` (endpoint, optional key).
- Skip is always available. A skipped or partially configured onboarding resumes from Settings → Models (`ModelProviderSection` / `ProviderTemplatePicker`), which opens the same sub-forms. The blocking provider gate (`useProviderAvailabilityLoginEntryGuard` → `WelcomeScreen`) is unchanged.
- `provider/validate` contacts the provider with a read-only authenticated request: the built-in template's endpoint for a catalog `providerId`, or `baseUrl` + `apiFormat` for `providerId: "custom"`. Loopback endpoints use the local provider policy. When a proxy applies, a built-in template's fixed https origin is contacted through it; every other probe uses the public SSRF-safe egress (DNS validated and pinned). `unsupported` means the probe could not run; it is not a rejection of the credential. 401/403 is `rejected`; timeout, connection failure or 5xx is `network`; no probe route (or a blocked destination) is `unsupported`.
- An `oauth-code` rule with an http loopback `redirectUri` is received by the engine on that host and port. A busy port moves to the rule's `fallbackPort`, then to an ephemeral port when `portFallback` is set. Starting a login again replaces the previous pending one for that provider.
- GitLab Duo templates (agent and non-agent) exchange the GitLab token for a Duo direct-access token on every request.
- Credentials are validated through `provider/validate` before being persisted; they are stored only in the existing credential store (per-provider multi-field records). They never appear in results, events, logs, screenshots or the onboarding record.

## Login persistence

- A completed login is finished only after the credential is stored and the Personal Provider is materialized. If either step fails, the next `provider/loginPoll` for the same login retries it. `provider/loginCancel` discards a login only while its session is still live.
- Signing in again updates the API key (and endpoint, unless the user edited it) of the Personal Provider that the same login created earlier. Providers the user created are never overwritten. The templateId -> providerId record lives beside the login credential, with a SHA-256 of the key the login wrote; a provider whose key no longer matches is left alone and a new one is created.
- Expiring login tokens are refreshed at request time (Snowflake, ChatGPT Codex, xAI, Kimi Code, GitLab Duo). Concurrent requests share one refresh per login provider; cancelling a request does not cancel it. On templates that also accept a hand-typed API key, refresh applies only while the configured key is the one the login issued.
- Every login request is bounded by one deadline covering the response body, with a response size cap.

## Login rule mapping (first version, 2026-12-21)

The generated rules (`config/provider/omp-provider-login.generated.json`) map to the engine flow only when the rule is declarative (`device-code` or `oauth-code`, or a native custom hook: `github-copilot`, `kilo`, `mistral-vibe-sign-in`, `snowflake`) and every endpoint and client id resolves from the rule itself.

- `{base}` and `{auth}` placeholders expand from the rule's `baseUrl` and `authUrl` values. The environment overrides (`*_OAUTH_HOST`, `STENCIL_*`) are not read in this mapping. An endpoint that still holds a placeholder is `missing-field`, never a literal URL.
- A `headersHook` (kimi-fingerprint on `kimi-code` and `kimi-code-global`) adds request headers that a rule cannot express, so it is a hook dependency and the provider is refused with that hook named.
- A login that completes with no matching built-in template creates no personal provider. The shared `providerLogin` port logs a warning. Coverage is pinned by `provider-login.test.ts`: `github-copilot`, `gitlab-duo-agent`, `openai-codex` and `stencil` have no template yet (guess: they need template entries from oh-my-pi, not in this checkout).
- Not yet covered (open): `openrouter` (oauth-code without a client id, JSON token exchange returning `key`), the hook-dependent providers (`devin`, `cursor`, `antigravity-cli`, `google-ai-ultra`, `cloudflare-*`, `kimi-*`), the cloud-credential providers (`amazon-bedrock`, `google-vertex`), and the runtime access type for OAuth tokens (refresh and expiry; today a login token is stored as `access.apiKey`).

## State machine

```mermaid
stateDiagram-v2
    [*] --> pending: fresh profile, no usable provider
    [*] --> completed: v2 profile with a usable provider
    pending --> inProgress: open step
    inProgress --> validating: submit / poll
    validating --> configured: ok
    validating --> invalid: rejected | network
    invalid --> inProgress: edit and retry
    inProgress --> skipped: Skip
    configured --> completed: Continue
    configured --> partial: some providers incomplete
    skipped --> pending: re-entry from Settings
    partial --> inProgress: re-entry from Settings
```

## Record

The provider step state is one additive, optional field on the existing onboarding record file: `providers: { status: pending|completed|skipped|partial, updatedAt }`. It is device-level (credentials are device-level), not per user. The file `version` stays 2: older builds ignore the field when reading and drop it when rewriting, which only makes the renderer derive it again, so there is no migration step and a downgrade cannot corrupt the record. An absent field means "not decided yet": the renderer derives it from provider availability (a usable provider means `completed` and the step is never shown; none means `pending`) and persists the result through `IOnboardingRecordService.setProvidersStatus`. The record stores no provider ids or credentials.

## States and quality bar

Loading (catalog), empty (search), validating, success, invalid credential, network failure, offline, partially configured, cancelled device code, expired code, `slow_down`. Keyboard navigable, labelled inputs, focus management on step change, visible focus, contrast per DESIGN.md, reduced-motion safe, themed, all strings under `onboarding.providers.*` in every locale.

## Acceptance (CUA / browser scenarios)

fresh → configure valid key → completed; skip → resume from Settings; invalid key shows error and stays; offline shows retry; device-code cancel leaves no stored credential; v2 migration shows no step; re-entry from Settings. No unit tests for App business logic (retired); engineering checks: catalog completeness (every live oh-my-pi provider present or excluded with a reason), no token logging gate.
