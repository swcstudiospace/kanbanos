# Provider onboarding (first boot and re-entry)

Status: specification, 2026-12-19 (milestone v2.0 phases 4–5). Owner rulings: import every live oh-my-pi provider, all enabled; no extra consent screen for Tier-D login flows.

## Product rules

- On first boot a user with no usable provider sees a skippable provider step as a second layer inside `OnboardingDialog` (after the occupation step). Users who already have a usable provider never see it (v2 record migration marks them completed).
- The step lists the curated providers first, then all providers behind search. Each provider is configured by an auth-kind sub-form: `api-key`, `oauth-code` (authorization URL + loopback callback bound to the initiating window, manual paste fallback), `device-code` (user code + verification URL + cancellable polling), `cloud-credential` (multi-field), `custom` (multi-field), `local` (endpoint, optional key).
- Skip is always available. A skipped or partially configured onboarding resumes from Settings → Models (`ModelProviderSection` / `ProviderTemplatePicker`), which opens the same sub-forms. The blocking provider gate (`useProviderAvailabilityLoginEntryGuard` → `WelcomeScreen`) is unchanged.
- Credentials are validated through `provider/validate` before being persisted; they are stored only in the existing credential store (per-provider multi-field records). They never appear in results, events, logs, screenshots or the onboarding record.

## Login persistence

- A completed login is finished only after the credential is stored and the Personal Provider is materialized. If either step fails, the next `provider/loginPoll` for the same login retries it. `provider/loginCancel` discards a login only while its session is still live.
- Signing in again updates the API key (and endpoint) of the Personal Provider that the same login created earlier. Providers the user created are never overwritten. The templateId -> providerId record lives beside the login credential.
- Expiring login tokens are refreshed at request time (Snowflake, ChatGPT Codex, xAI, Kimi Code, GitLab Duo). On templates that also accept a hand-typed API key, refresh applies only while the configured key is the one the login issued.
- Every login request is bounded by one deadline covering the response body, with a response size cap.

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
