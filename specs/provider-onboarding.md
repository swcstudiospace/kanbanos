# Provider onboarding (first boot and re-entry)

Status: specification, 2026-12-19 (milestone v2.0 phases 4–5). Owner rulings: import every live oh-my-pi provider, all enabled; no extra consent screen for Tier-D login flows.

## Product rules

- On first boot a user with no usable provider reaches a skippable provider step through the `Other providers` step of `WelcomeScreen` (`ProviderOnboardingForm`). Users who already have a usable provider never see it (v2 record migration marks them completed).
- The step lists a curated group first (official templates and the main sign-in providers; hidden while searching), then all providers behind search, including a custom OpenAI-compatible endpoint (name, base URL, API key, model ID, API format). Focus moves to the new step on select, back and login phase changes. Each provider is configured by an auth-kind sub-form: `api-key`, `oauth-code` (authorization URL + loopback callback bound to the initiating window, manual paste fallback), `device-code` (user code + verification URL + cancellable polling), `cloud-credential` (multi-field), `custom` (multi-field), `local` (endpoint, optional key).
- A successful key save or sign-in closes the step. The record becomes `completed` only when a usable provider exists, otherwise `partial`. A sign-in that leaves no usable provider records `partial`, returns to the list with a message naming the provider, and keeps the step open. A failed or cancelled sign-in stays on the sign-in form. A sign-in provider without a built-in template is not listed in the curated group (`github-copilot` today).
- Skip is always available. A skipped or partially configured onboarding resumes from Settings → Models (`ModelProviderSection` / `ProviderTemplatePicker`), which opens the same sub-forms; the resume banner re-reads the record after a Settings save writes it. The blocking provider gate (`useProviderAvailabilityLoginEntryGuard` → `WelcomeScreen`) is unchanged.
- Credentials are validated through `provider/validate` before being persisted (and before a field-entry login starts). A rejected or incomplete credential blocks saving; a transport failure or an unverifiable credential offers Retry or Save anyway, with an offline hint. Secret fields are masked. Credentials are stored only in the existing credential store (per-provider multi-field records). They never appear in results, events, logs, screenshots or the onboarding record.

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

The provider step state is one additive, optional field on the existing onboarding record file: `providers: { status: pending|completed|skipped|partial, updatedAt }`. It is device-level (credentials are device-level), not per user. The file `version` stays 2: older builds ignore the field when reading and drop it when rewriting, which only makes the renderer derive it again, so there is no migration step and a downgrade cannot corrupt the record. An absent field means "not decided yet": the renderer derives it from provider availability (a usable provider means `completed` and the step is never shown; none means `pending`) and persists the result through `IOnboardingRecordService.setProvidersStatus`. Once a usable provider exists, a `pending`, `skipped` or `partial` status is reconciled to `completed`. Creating or saving a provider in Settings that leaves no usable provider (including a login abandoned afterwards) records `partial`. While no provider is usable and the status is `pending`, `skipped` or `partial`, Settings → Models shows a "finish connecting a provider" banner that opens the provider picker. The record stores no provider ids or credentials.

## States and quality bar

Loading (catalog), empty (search), validating, success, invalid credential, network failure, offline, partially configured, cancelled device code, expired code, `slow_down`. Keyboard navigable, labelled inputs, focus management on step change, visible focus, contrast per DESIGN.md, reduced-motion safe, themed, all strings stay under the `login.*` namespace (en-US and zh-CN; other locales fall back to en-US).

## Acceptance (CUA / browser scenarios)

fresh → configure valid key → completed; skip → resume from Settings; invalid key shows error and stays; offline shows retry; device-code cancel leaves no stored credential; v2 migration shows no step; re-entry from Settings. No unit tests for App business logic (retired); engineering checks: catalog completeness (every live oh-my-pi provider present or excluded with a reason), no token logging gate.
