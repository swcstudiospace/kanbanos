# Provider onboarding (first boot and re-entry)

Status: specification, 2026-12-19 (milestone v2.0 phases 4–5). Owner rulings: import every live oh-my-pi provider, all enabled; no extra consent screen for Tier-D login flows.

## Product rules

- On first boot a user with no usable provider sees a skippable provider step as a second layer inside `OnboardingDialog` (after the occupation step). Users who already have a usable provider never see it (v2 record migration marks them completed).
- The step lists the curated providers first, then all providers behind search. Each provider is configured by an auth-kind sub-form: `api-key`, `oauth-code` (authorization URL + loopback callback bound to the initiating window, manual paste fallback), `device-code` (user code + verification URL + cancellable polling), `cloud-credential` (multi-field), `custom` (multi-field), `local` (endpoint, optional key).
- Skip is always available. A skipped or partially configured onboarding resumes from Settings → Models (`ModelProviderSection` / `ProviderTemplatePicker`), which opens the same sub-forms. The blocking provider gate (`useProviderAvailabilityLoginEntryGuard` → `WelcomeScreen`) is unchanged.
- Credentials are validated through `provider/validate` before being persisted; they are stored only in the existing credential store (per-provider multi-field records). They never appear in results, events, logs, screenshots or the onboarding record.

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

## Wire-kind completion (SPE-53329 U2e part 1, SPE-52297 partial)

Two oh-my-pi wire kinds become executable in this slice; the rest stay out of the UI until their slice lands.

| Wire kind (`providerApiTypeDataSchema`) | Execution                                                                                                            | Template source                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `azure-openai-responses`                | `createOpenAI().responses` with an Azure fetch shim (endpoint routing / option-map / business-error chain unchanged) | `omp-azure` via `scripts/gen-provider-catalog.mjs`                                                          |
| `ollama-chat`                           | `createOpenAICompatible` (chat completions)                                                                          | `omp-ollama-cloud` via the generator; local Ollama via a custom/local provider (no bundled models upstream) |
| `google-vertex`                         | `createGoogleGenerativeAI` with a Vertex fetch shim (ADC bearer, publisher-path rewrite; same transport chain)       | `omp-google-vertex` via the generator (global-endpoint placeholder host)                                    |
| `kiro-api`                              | `createOpenAICompatible` with a Kiro fetch shim (chat-completions <-> GenerateAssistantResponse event-stream)        | mapping only: `kiro` has no bundled models upstream and stays Tier-D excluded, so no template is generated  |
| `bedrock-converse-stream`               | `createOpenAICompatible` with a Bedrock fetch shim (chat-completions <-> ConverseStream, SigV4-signed)               | `omp-amazon-bedrock` via the generator (credential-entry login, region from entered credentials)            |

- **Azure** follows oh-my-pi `azure-openai-responses.ts` (`buildAzureResponsesRequest` / `resolveAzureConfig`, MIT): the configured `baseUrl` is the full resource endpoint including `/openai/v1` (e.g. `https://<resource>.openai.azure.com/openai/v1`); the request appends `/responses?api-version=v1` and authenticates with a single `api-key` header — never `Authorization: Bearer`. `/responses` is not deployment-scoped, so the request `model` is the deployment name (the model id). The generated template ships the placeholder host `your-resource`; the operator replaces it with their resource name in the editable endpoint before validation. No `@ai-sdk/azure` dependency is introduced.
- **Ollama** uses Ollama's OpenAI-compatible surface instead of oh-my-pi's native `/api/chat`: `baseUrl` carries `/v1` (local `http://localhost:11434/v1`; cloud template `https://ollama.com/v1`), and the SDK posts chat completions there. Keyless local endpoints are tolerated: when no key is configured the factory sends a dummy key so the SDK never blocks a keyless request; a configured key is used as-is.
- **Vertex** follows oh-my-pi `google-vertex.ts` + `google-auth.ts` (MIT): the Google Generative AI payload is kept; the fetch shim rewrites `/models/{id}:generateContent|:streamGenerateContent` to `/v1beta1/projects/{project}/locations/{location}/publishers/google/models/{id}:...` and authenticates with an ADC bearer token — never `x-goog-api-key`. Project/location come from provider config headers `x-kanbanos-vertex-project`/`x-kanbanos-vertex-location` (environment fallbacks `GOOGLE_CLOUD_PROJECT`/`GOOGLE_VERTEX_LOCATION`, location defaulting to `global`); the ADC path comes only from the login-validated materialized credential — no `x-kanbanos-vertex-adc-path` header, `GOOGLE_APPLICATION_CREDENTIALS`, or default-gcloud fallback at runtime (fail-closed); the configured `baseUrl` supplies the host, and the ADC bearer is sent only to `aiplatform.googleapis.com` or regional `*-aiplatform.googleapis.com` hosts. ADC sources: `authorized_user` refresh-token exchange against `oauth2.googleapis.com/token`, and `service_account` JWT-bearer exchange with an RS256 assertion signed by `node:crypto` from the credentials file. The native `google-vertex-adc` credential-entry hook (same pattern as bedrock-mantle) validates that the entered path exists, parses, and is `authorized_user|service_account`, and stores only the path reference — credential material from the file never enters KanbanOS config. The generated template ships the global placeholder host `https://aiplatform.googleapis.com`; the operator sets project/location (and a regional host if needed) in personal config headers before validation.
- **Kiro** follows oh-my-pi `providers/kiro/` + `wire/kiro-cli.ts` (MIT): the runtime is **Bearer-authenticated, not AWS SigV4** (`authorization: Bearer <token>`, `tokentype: API_KEY` for `ksk_` keys, `x-amz-target: AmazonCodeWhispererStreamingService.GenerateAssistantResponse`). The shim translates OpenAI chat-completions messages/tools into the `agentMode: "vibe"` `conversationState` request shape, decodes the AWS event-stream minimally (text deltas from `assistantResponseEvent`, usage from `metadataEvent.tokenUsage`), and translates back to `chat.completion` JSON or SSE chunks. Reasoning events are dropped; tool-use translation is included for both streaming and non-streaming responses (streamed arguments are buffered and emitted at end-of-stream so a complete-object input can replace earlier string fragments) (documented in `vertex-kiro-fetch.ts`); history `toolUses`/`toolResults` structure is preserved. The SSO token/`ksk_` key is the provider `apiKey`; an oh-my-pi-encoded credential JSON (`{token, profileArn}`) is also accepted. Event-stream CRC32 is unkeyed framing integrity only — the residual risk that a stream-rewriting party can forge valid-CRC `toolUse` frames is explicitly accepted (see `vertex-kiro-fetch.ts`); a stream ending without `metadataEvent` finishes soft with the received text/tool calls (usage omitted).
- **Bedrock** follows oh-my-pi `amazon-bedrock.ts` + `aws-sigv4.ts` (MIT): no `@ai-sdk/amazon-bedrock` dependency (workspace versions are pinned inline with no catalog and ai@6 peer risk), instead the fetch shim translates OpenAI chat-completions messages/tools into a ConverseStream request, signs it with SigV4 (node:crypto HMAC chain, `bedrock` service scope) and decodes the `application/vnd.amazon.eventstream` frames (text/toolUse deltas, `messageStop`, `metadata` usage) back into `chat.completion` JSON or SSE chunks. The endpoint is `/model/{modelId}/converse-stream` on the configured `bedrock-runtime.{region}.amazonaws.com` host (re-pointed to the signed region when the configured host is an AWS regional host). Login is the native credential-entry flow for the oh-my-pi `aws-bedrock` env hook: the operator enters `accessKeyId`/`secretAccessKey`/`region` (optional `sessionToken`); the auth layer serializes the keys into the credential store (bedrock-mantle sink pattern) and only the region rides endpoint metadata — keys never enter builtin template config. Reasoning-content deltas are not translated in this slice. Event-stream CRC32 is unkeyed framing integrity only — the residual risk that a stream-rewriting party can forge valid-CRC `toolUse` frames is explicitly accepted (see `bedrock-converse-fetch.ts`); unknown `stopReason` values fail soft to `stop` preserving received content.
- **Remaining exclusions (unchanged):** only the Tier-D first-party/no-model providers in `TIER_D_PROVIDER_IDS` (e.g. `google-ai-ultra`, `antigravity-cli`, `apple`, `kiro`) stay out; every other live catalog provider is generated or covered.
- **Excluded by HITL policy (Tier D, unchanged):** `factory-droid`, `antigravity` and `apple` stay excluded in the generator (`TIER_D_PROVIDER_IDS`) and never appear in the UI.
