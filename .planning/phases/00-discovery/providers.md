<!-- Discovery output (providers), captured from subagent transcript; write access to the repo was denied inside the agent sandbox so the parent persisted it. Claims cite file:line read by the agent; verify before relying. -->

Now read key files in detail: resolver.ts, provider-data-schema.ts.Now model-selection-config.ts (initial selection) and effective-model-selection.Now facades.ts around 520-570, runtime-config.ts around 200-240, and provider-provisioning.ts.Let me get provider rule ids in the builtin, and the top of the file.Check providerRuntime.ts and providerFacadeServices.ts, accountProviderConnectionResolver.ts, and providerAdapter (OAuth).I could not write `.planning/phases/00-discovery/providers.md`, and I could not call `yield`. At the start only `_bash`, `_exec` and `_write` were denied (POLICY_DENIED). Partway through, `_read`, `_list`, `_edit`, `_status` and `_checkpoint_list` were denied too, and `_yield` was withdrawn. I worked through `_grep`/`_glob` only. The full report is below so Main can save it as that file (about 190 lines). Nothing was run or typechecked.

Both items depend on this missing file, so neither can be reported as complete.

---

# Discovery: PROVIDER PORT SEAM

Evidence is `file:line` from grep output. OMP = `/root/src/repos/oh-my-pi`, KOS = `/root/src/repos/kanbanos`. Large files (`anthropic.ts`, `models.json`, the builtin JSON) were sampled by pattern, not read whole. UNKNOWN = not read.

## 1. oh-my-pi provider inventory

**Layout and licence**

- Bun/TS monorepo. `@oh-my-pi/pi-ai` depends on `pi-catalog`, `pi-natives` (Rust), `pi-utils`, `pi-wire` and `omptype` (`packages/ai/package.json:155-160`).
- `pi-natives` is imported only by `providers/apple-foundation-models.ts:13` and `registry/oauth/native-scheme-callback.ts:1`.
- Bun runtime APIs are used: `Bun.SHA256`/`hash`/`deepEquals`/`env` (`ai/src/stream.ts:238,1277`; `providers/anthropic.ts:471,496,2083,3049,5060`; `openai-completions.ts:2807`). Catalog scripts are Bun (`catalog/package.json:81-83`; `compile-compat.ts:11,14`). Copying into a Node/pnpm repo needs shims.
- MIT licence, (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs (`OMP/LICENSE:1-5`, `packages/ai/LICENSE:1-5`). `catalog`, `wire`, `utils`, `natives` and `omptype` omit the Zechner line (e.g. `catalog/LICENSE:1-4`). No per-file SPDX or copyright headers were found, so the licence is per package. The notice must be kept in any copy.
- Fork notice: the Google AI Ultra sign-in uses a Google OAuth client approved for omp alone (`ai/LICENSE:27-30`; the client id/secret are embedded at `registry/oauth/google-ai-ultra.ts:43-44`). Do not copy.
- First-party client ids are embedded: OpenAI Codex (`registry/oauth/openai-codex.ts:12`) and Anthropic Claude Pro/Max (`catalog/src/compat/rules/auth/anthropic.kdl:7-9`).
- Claude-Code impersonation helpers: `providers/claude-code-fingerprint.ts` exists; `anthropic-headers.ts:337` emits Claude Code CLI headers; `anthropic.ts:471,496` compute a fingerprint hash. This is a ToS/legal risk (D2).

**18 chat API kinds (`KnownApi`)**

- Defined at `catalog/src/types.ts:9-27`, mirrored in `ai/src/api-registry.ts:19-38` with a compile-time exhaustiveness check at `:40-44`.
- Dispatch is `switch(model.api)` in `ai/src/stream.ts:527/878` (cases at `:660-726` and `:1590-2093`). Custom APIs go through `registerCustomApi` (`api-registry.ts:81-93`); built-in names are reserved (`:72-76`).
- Streaming and tools are shared by every API (`StreamFunction` `types.ts:1068`, `Context.tools` `:2174`). Reasoning and vision are model-level, not API-level: `Model.reasoning` `catalog/types.ts:1822`, `Model.input` `:1829`.

| API kind                | Providers                                                                                                                                                                                                                                       | Source in `ai/src/providers/`                                                                                       | Auth                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| openai-completions      | aiand, alibaba-token-plan, coralbricks(+subscription), firepass, gmi-cloud, helmcode, inception, mistral, refuseless, sambanova, scaleway, stepfun, verda, xiaomi-token-plan-cn, yolo-auto, zhipu-coding-plan, plus the TS-descriptor providers | `openai-completions.ts`, `openai-shared.ts`, `openai-chat-wire.ts`                                                  | api-key                               |
| openai-responses        | abliteration, bedrock-mantle, github-copilot, meta, muse-code, openai, sakana, xai, xai-oauth                                                                                                                                                   | `openai-responses*.ts`                                                                                              | api-key / device / hook               |
| openrouter              | openrouter                                                                                                                                                                                                                                      | `openai-completions.ts` (`stream.ts:669-670`), `openrouter-generation.ts`                                           | api-key / oauth-code                  |
| openai-codex-responses  | openai-codex                                                                                                                                                                                                                                    | `openai-codex-responses.ts`, `openai-codex/`                                                                        | ChatGPT OAuth                         |
| azure-openai-responses  | azure                                                                                                                                                                                                                                           | `azure-openai-responses.ts`                                                                                         | api-key + endpoint                    |
| anthropic-messages      | anthropic, minimax(+cn, code, code-cn), cloudflare-ai-gateway, snowflake                                                                                                                                                                        | `anthropic.ts` (5000+ lines) and `anthropic-*.ts`                                                                   | api-key / OAuth / cloud hook          |
| bedrock-converse-stream | amazon-bedrock                                                                                                                                                                                                                                  | `amazon-bedrock.ts`, `aws-sigv4.ts`, `aws-eventstream.ts`, `aws-credentials.ts` (no AWS SDK, `amazon-bedrock.ts:8`) | cloud creds                           |
| google-generative-ai    | google                                                                                                                                                                                                                                          | `google.ts`, `google-shared.ts`                                                                                     | api-key                               |
| google-vertex           | google-vertex                                                                                                                                                                                                                                   | `google-vertex.ts`, `google-auth.ts`                                                                                | ADC hook (`auth/google-vertex.kdl:4`) |
| google-interactions     | google-ai-ultra                                                                                                                                                                                                                                 | `google-interactions.ts`                                                                                            | restricted OAuth                      |
| ollama-chat             | ollama, ollama-cloud                                                                                                                                                                                                                            | `ollama.ts`                                                                                                         | none / api-key                        |
| kiro-api                | kiro                                                                                                                                                                                                                                            | `kiro/`                                                                                                             | custom hook (`auth/kiro.kdl:8`)       |
| cursor-agent            | cursor                                                                                                                                                                                                                                          | `cursor/`                                                                                                           | custom hook                           |
| factory-droid-agent     | factory-droid                                                                                                                                                                                                                                   | `factory-droid/`                                                                                                    | device-code                           |
| gitlab-duo-agent        | gitlab-duo, gitlab-duo-agent                                                                                                                                                                                                                    | `gitlab-duo*.ts`                                                                                                    | oauth-code / PAT                      |
| devin-agent             | devin, devin-cli, devin-windsurf                                                                                                                                                                                                                | `devin/`                                                                                                            | oauth-code / custom                   |
| antigravity-acp         | antigravity-cli                                                                                                                                                                                                                                 | `antigravity-cli/` (spawns an external agent)                                                                       | custom                                |
| apple-foundation-models | apple                                                                                                                                                                                                                                           | `apple-foundation-models.ts` (needs `pi-natives`)                                                                   | none                                  |

- Non-chat runner APIs (judge, image, tts, stt, embedding, rerank, video, search) are listed at `catalog/types.ts:51-70`. They are not in `KnownApi` and are out of scope.
- Providers without a seed `api=` take their API from TS factories (`provider-models/openai-compat.ts:365,525,741,765,828,888,966,989,1025,1065`; `ollama.ts:179`). The per-id mapping is UNKNOWN.

**Provider ids by auth type** (104 provider KDLs, 116 auth KDLs under `catalog/src/compat/rules/`)

- **api-key:**
  - abliteration, aiand, arkanecloud, baseten, bifrost, cerebras, charm-hyper, chutes, cline-pass, commandcode, coralbricks(+subscription), coreweave, deepinfra, deepseek, firepass, fireworks, gmi-cloud, google, helmcode, huggingface, inception, liquid, litellm, llama.cpp, lm-studio
  - meta, minimax-code(+cn), modal, modular, moonshot, nace, nanogpt, novita, nvidia, ollama(+cloud), opencode-go/-zen, qianfan, qwen-portal, refuseless, sakana, sambanova, scaleway, siliconflow(+cn), singularityapi-dev/-tech, stepfun
  - synthetic, together, typesafe, umans, venice, vercel-ai-gateway, verda, vllm, wafer-serverless, xai, xiaomi-token-plan-\*, yolo-auto, zai, zenmux, zhipu-coding-plan
- **No login line found (UNKNOWN):** aimlapi, azure, groq, local, minimax, minimax-cn, apple, openai, web.
- **oauth-code:** anthropic, anthropic-long-lived, devin, gitlab-duo, gitlab-duo-agent, openai-codex, openrouter, stencil, zai-coding-plan.
- **device-code:** factory-droid, kimi-code(+global), muse-code, xai-oauth.
- **custom hook:** alibaba-coding-plan, alibaba-token-plan, antigravity-cli, cloudflare-ai-gateway, cloudflare-workers-ai, cursor, devin-cli, devin-windsurf, github-copilot, google-ai-ultra, kilo, kiro, mistral, openai-codex-device, otari, perplexity, snowflake, xiaomi.
- **cloud creds (`env hook`):** amazon-bedrock, bedrock-mantle, google-vertex, anthropic (foundry).
- **Non-model credentials:** exa, kagi, parallel, tavily, perplexity.

**Registry and catalog pipeline**

- `PROVIDER_REGISTRY` is derived from the compiled auth KDLs (`ai/src/registry/registry.ts:32-34`). TS transports exist only for amazon-bedrock, bedrock-mantle, cloudflare-ai-gateway, kiro, muse-code and snowflake (`:16-23`).
- Model-manager factories live in `catalog/provider-models/descriptors.ts:206`; the descriptor shape is `descriptor-types.ts:25-44`.
- KDL is compiled by `bun gen:compat` into `compat/rules.json` (`compile-compat.ts:3,11,14`). `bun gen:models` builds the bundled catalog (`catalog/package.json:81-82`). The upstream sources are UNKNOWN beyond a stencil.so reference in `providers/anthropic.kdl:26-31`.

## 2. KanbanOS current provider system

**Layers**

- `packages/provider` (pure, zod):
  - `resolver.ts` publishes only executable providers (`:270-276,300-301`).
  - `registry.ts:47` holds the registry; `facades.ts`, `effective-model-selection.ts` and `model-selection-config.ts` handle selection.
  - Exports are at `index.ts:1-14`.
- `packages/provider-node` (`package.json:13-17`):
  - Builtin and personal config sources, a remote synchronizer, and runtimes (`provider-config-runtime.ts:21-139`, `provider-registry-runtime.ts:76`).
  - `index.ts:1-14` exports none of the `*-client.ts` files.
- `packages/services/src/model-provider/`: `providerRuntime.ts:66,207,223`, account connection/credential services and `kanbanosBuiltinRemoteConfig.ts`. Assembled at `services/src/node.ts:262,534,1669,1779`.
- CLI bootstrap: `process-provider-registry-runtime.ts:18,24-26,159`, `runtime-config.ts`, `cli/src/provider-runtime-env.ts:18,68,150-151`.
- **Execution:** `adapters/src/model/runner.ts:95-161` creates a single `AiSdkModelExecution`.
  - `model-execution.ts:423-448` maps the five API types to the AI SDK kinds anthropic, openai, openai-compatible and google.
  - The `switch(kind)` factory is at `:339-389`, using `@ai-sdk/{anthropic,google,openai,openai-compatible}` and `ai@6.0.193` (`adapters/package.json:112-115,123`).
  - `ModelExecutor` (`model.ts:21-24`) has no other implementer.

**Schema constraints**

- `ProviderApiType` has 5 values: anthropic-messages, openai-chat-completions, openai-responses, google-interactions, google-generative-ai (`provider-data-schema.ts:4-11`).
- Access types are only `api-key`, `zhipu-coding-plan-api-key` and `zhipu-account` (`:35-67`; `resolver.ts:28-30`). There is no OAuth, device or cloud-credential type.
- The builtin release is `{schemaVersion, revision, config{providerConfigRules, modelConfigRules}}` (`kanbanos-builtin-release.ts:19-36`). `config/provider/kanbanos-builtin.json` is at revision 53. It holds about 40 templates (`:8-1142`) and 10 `account:*` Z.AI/BigModel providers (`:1171-1363`).
- It is also fetched from `https://zcode.z.ai` (`shared/src/kanbanosEndpoint.ts:3`). The exact download URL is UNKNOWN. The Z.AI OAuth origin and client id are hardcoded (`:8-13`).

**Z.AI coupling beyond the JSON** (grep)

- Shared constants and mappings: `shared/model-provider-types.ts:2-48`, `highspeed.ts:22`, `off-peak-types.ts:41`.
- Services and desktop: `services/oauth/providers/zai*` and `bigmodel*`, `coding-plan-subscription/*`, `usage-stats`, `desktopMainIpcRemote.ts:121`.
- CLI: `adapters/auth/coding-plan-api-key.ts:19`, `model/official-coding-plan-gateway.ts:10`, `core/runtime/methods/streaming-recovery.ts:19`, `target-completion-verification.ts:38`.
- UI and history: `ui/src/login/LoginApiKeyForm.helpers.ts:18`, and session migrations 0020-0022 (history, keep).

**The 13 unverified drafts** (`provider-node/src/`)

- Twelve `*-client.ts` files: anthropic, openai, openai-responses, azure-openai-responses, google, google-interactions, google-vertex, bedrock, ollama, openrouter, kiro, gitlab-duo. The thirteenth is `ollama-provider.ts`.
- Every header says "DRAFT PORT — UNVERIFIED, UNREGISTERED" (e.g. `anthropic-client.ts:2-5`). They are standalone fetch clients with their own error classes and no `pi-*` imports. They keep MIT provenance with OMP line cites (`anthropic-client.ts:7-14`; `bedrock-client.ts:10-17`; `kiro-client.ts:10-16`).
- Stated gaps: non-streaming (bedrock `:15`, vertex `:15`), no signer or credential chain (`bedrock-client.ts:6-8`; `google-vertex-client.ts:2-5`), kiro payload injected (`kiro-client.ts:2-8`), gitlab delegates to the anthropic/openai drafts (`gitlab-duo-client.ts:4-8`).
- The only importer is `ollama-provider.ts:22` (→ `ollama-client.ts`).
- They do not fit `AiSdkModelExecution`. Treat them as reference only.

**Default selection (where Z.AI wins today)**

1. `resolveInitialModelSelection` (`model-selection-config.ts:28-55`): a selectable configured default, else the first non-hidden provider's first model in registry order, else `{source:"none"}`.
2. Registry order is builtin ids first, then personal (`resolver.ts:395`). The builtin JSON lists zai first (`:8`).
3. Consumers:
   - `facades.ts:541-552`
   - `runtime-config.ts:201-229`
   - `session-facade.ts:665`, `create-app.ts:360,1231`, `kanbanos-protocol-entrypoint.ts:98-103,407`
   - `tui-prompt-handler.ts:149,172`, `prompt-command.ts:258`
   - persisted default: `model-selection-config-repository.ts:19-30`, `provider-config-file-codec.ts:29,81-83`
4. `effective-model-selection.ts:27-40` substitutes the current account plan (Z.AI-specific).

**"No provider configured" already exists**

- `source:"none"` (`model-selection-config.ts:12`).
- `selectionIssue:"selection-missing"` (`shared/model-selection.ts:22-28`).
- `runtime-config.ts:61-67` explicitly allows an unbound runtime.
- With no keyed or entitled providers the registry is empty (`resolver.ts:270-276`), so the state is `none`.
- Removing the default means shipping a builtin release without Z.AI providers and adding an empty-state UX. The UI empty state is UNKNOWN (only `en-US.ts:4794`, and a "no provider" branch at `prompt-input.tsx:322`).

## 3. Recommended architecture

- **Seam:** keep the AI SDK `LanguageModel` as the only executor. Replace the closed `switch` at `model-execution.ts:339` with a lookup in an adapter table, so retry, option maps, security, proxy and telemetry keep working. This avoids porting OMP's `stream()` stack, which is Bun-bound and has a 5k-line `anthropic.ts`. [INFERENCE] `@ai-sdk/provider` is only imported by one test; `@ai-sdk/amazon-bedrock`, `google-vertex` and `azure` versions in this repo are UNKNOWN.
- **Tiers:**
  - A, catalog-only: api-key providers on wires KOS already speaks. No adapter code.
  - B, new adapter kind: bedrock, bedrock-mantle, vertex, azure-openai-responses, ollama-chat, openrouter, cloudflare-ai-gateway, snowflake, typesafe.
  - C, login flows: needs new access types.
  - D, agent bridges and client impersonation: exclude by default.
- **Location:** new `packages/provider-adapters` (`@kanbanos/provider-adapters`, Node-only). It holds the descriptor `{apiType, accessTypes, createLanguageModel}`, an explicit static `ADAPTERS` table and an exhaustiveness check.
  - This mirrors OMP `api-registry.ts:19-44` and `registry.ts:16-23`.
  - There is no filesystem discovery, because the CLI ships as a SEA bundle (`sea-provider-config-assets.mjs:3`).
  - The new module must be registered with architecture governance (`docs/architecture/architecture-governance.md:103`). `@kanbanos/provider` stays schema-only.
- **Schema widening (single owner):** `provider-data-schema.ts:4-11` (api types), `:35-67` (access types: oauth, device-code, cloud-credentials as credential refs, never inline secrets), `rule-data-schema.ts`, `resolver.ts:25-35`, `toAiSdkProviderConfig`, `facades.ts:149-171`, and the credential store (`createSharedKanbanOSCredentialStore`, `process-provider-registry-runtime.ts:24-26`).
- **Catalog generation:** add `scripts/gen-provider-catalog.mjs`, modeled on `scripts/builtin-provider-config.mjs:42-50`, which already validates through `decodeKanbanOSBuiltinRelease`.
  - Input: OMP `rules.json` and the model catalog, or the KDL via `@bgotink/kdl` (`catalog/package.json:90`).
  - Output: a committed snapshot in `kanbanos-builtin.json` shape, plus `THIRD_PARTY/oh-my-pi/LICENSE` and the OMP commit as provenance.
  - Run OMP's Bun generators out-of-tree.
  - Disable the remote synchronizer (`provider-config-runtime.ts:24,67-71`) so the bundled file is the only source.
  - The mapping from OMP `compat`/`thinking` to KOS `optionSpecs.reasoningLevel.map` is UNKNOWN effort.

**File-disjoint batches** (after P0)

- **P0 foundation (serial):**
  - `provider/src/config/*`, `resolver.ts`
  - `adapters/src/model/{model-execution,runner}.ts`
  - `packages/provider-adapters` skeleton
  - `scripts/gen-provider-catalog.mjs`
  - `THIRD_PARTY/**`
- **P1 catalog-only, generated JSON, no code:** openai, anthropic, google, xai, openrouter, deepseek, moonshot, zai (api-key, non-default), minimax(+code, cn), mistral, groq, cerebras, together, fireworks, firepass, deepinfra, huggingface, nvidia, novita, nanogpt, stepfun, siliconflow(+cn), sambanova, scaleway, inception, venice, chutes, baseten, coreweave, gmi-cloud, helmcode, qianfan, synthetic, vercel-ai-gateway, zenmux, litellm, bifrost, opencode-go/-zen, wafer-serverless, verda, yolo-auto, aiand, abliteration, refuseless, sakana, coralbricks(+subscription), arkanecloud, charm-hyper, cline-pass, singularityapi-_, umans, zhipu-coding-plan, xiaomi(+token-plan-_), alibaba api-key variants. commandcode uses `typesafe`, so it moves to tier B.
- **P2 local/self-hosted (`provider-adapters/src/local/*`):** ollama, lm-studio, vllm, llama.cpp, tabbyapi, sglang, mlx-lm, koboldcpp, localai, lmdeploy, tensorrt-llm, xinference, mistral.rs, dynamo.
- **P3 cloud-credential adapters (one subdir each):**
  - `src/aws/*`: amazon-bedrock, bedrock-mantle
  - `src/google/*`: google-vertex
  - `src/azure/*`: azure
  - `src/cloudflare/*`: cloudflare-ai-gateway, cloudflare-workers-ai
  - `src/snowflake/*`: snowflake
- **P4 login flows (`provider-adapters/src/auth/*`, gated on D2):** github-copilot, xai-oauth, kimi-code(+global), muse-code, gitlab-duo, openrouter-oauth, mistral-vibe, kilo, otari, zai-coding-plan.
- **P5 excluded by default:** cursor, devin\*, factory-droid, antigravity-cli, kiro, openai-codex(+device), anthropic OAuth/long-lived, google-ai-ultra, apple, and `claude-code-fingerprint`.
- **P6 Z.AI de-defaulting** (separate lane): the `account:*` rules in the builtin JSON, `shared/model-provider-types.ts`, `kanbanosEndpoint.ts`, services `oauth/providers/zai*`/`bigmodel*`, `coding-plan-subscription`, `usage-stats`, and the desktop/UI Z.AI login.

## Decisions needed from the operator

1. **Execution seam:** AI SDK `LanguageModel` factories (recommended) vs. porting OMP `stream()` wholesale. Default: AI SDK seam.
2. **Subscription/OAuth providers reusing first-party client ids or impersonating clients** (Anthropic, Codex, Cursor, Devin, Kiro, Google AI Ultra). Default: exclude (P5); include only open flows in P4.
3. **Z.AI/BigModel:** keep as an api-key template only (default) vs. remove. In the default, drop account plans, OAuth and the `zcode.z.ai` remote config.
4. **Catalog source:** committed generated snapshot (default) vs. runtime import of `@oh-my-pi/pi-catalog`.
5. **Provider scope for the first release:** P1+P2+P3 (default) vs. all 104 vs. a curated top ~20.
6. **Draft `*-client.ts` files:** delete after P3 (default) vs. adopt.
7. **Non-chat runner APIs:** out of scope (default).
8. **First-run UX for `source:"none"`:** "Add provider" CTA in the UI and an error with a hint in the CLI. The CLI command name is UNKNOWN.

## Proposed file ownership for an implementation lane

- **PROV-0 (schema and seam, serial):**
  - `packages/provider/src/config/{provider-data-schema,provider-config,rule-data-schema,schema}.ts`
  - `packages/provider/src/resolver.ts`
  - `apps/kanbanos-cli/packages/adapters/src/model/{model-execution,runner}.ts`
  - `scripts/gen-provider-catalog.mjs`
  - `THIRD_PARTY/oh-my-pi/**`
- **PROV-1 (catalog data):** `config/provider/kanbanos-builtin*.json` (generated), `packages/provider-node/src/kanbanos-builtin-*.ts` (remote sync off), `scripts/builtin-provider-config.mjs`.
- **PROV-2 (adapter code, one subdir per batch):** `packages/provider-adapters/src/{aws,google,azure,cloudflare,snowflake,local,auth}/**`. Also deletes `provider-node/src/*-client.ts`, `ollama-provider.ts` and the `dist/` leftovers.
- **PROV-3 (defaulting and UX):** `shared/src/{model-provider-types,kanbanosEndpoint,highspeed,off-peak-types}.ts`, `services/src/{oauth/providers/zai*,bigmodel*,coding-plan-subscription/**,usage-stats/**}`, `ui/src/login/**`, the UI first-run empty state, `bootstrap/src/app/runtime-config.ts`.
- **PROV-4 (login flows, after D2):** `services/src/oauth/providers/**`, `adapters/src/auth/**`, `provider-adapters/src/auth/**`.

---

**5-line summary**

1. The report file was not written because all realm write tools are POLICY_DENIED and `_yield` is unavailable; the full content is above.
2. OMP has 18 chat API kinds, about 104 providers and 116 auth definitions, with api-key, oauth-code, device-code, custom-hook and cloud-credential flows. It is MIT-licensed but Bun-bound; Google AI Ultra's OAuth client is not usable in a fork, and the Claude/Codex/Cursor client impersonation is a ToS risk.
3. KOS executes everything through the AI SDK and supports only 5 API types and `api-key`/`zhipu-account` access. The 13 `*-client.ts` drafts are unregistered and do not fit that executor.
4. The default is Z.AI because registry order puts the builtin zai/account providers first (`model-selection-config.ts:44-51`). A "no provider" state already exists (`source:"none"`, `selection-missing`), so the work is stripping Z.AI/zcode.z.ai and adding an empty-state UX.
5. Recommended: a new `packages/provider-adapters` with a static adapter table behind the AI SDK seam, a generated catalog snapshot, and batches P0-P6 as above, with 8 operator decisions listed.I could not write `.planning/phases/00-discovery/providers.md` (confirmed absent), and I could not submit key 1 or 2 with `yield`. Realm `write`, `edit`, `exec`, `bash`, `read`, `list` and `status` returned POLICY_DENIED, and `_yield` was withdrawn mid-run. The full report is in my previous message; Main must save it as that file.

The report has been delivered as chat text. It is not on disk and not yielded, so both items are still open until Main saves it. Nothing was run or typechecked; all findings come from grep and glob over `/root/src/repos/oh-my-pi` and `/root/src/repos/kanbanos`.

**What it covers (Item 1 – Provider port seam)**

- **oh-my-pi:** 18 chat API kinds and about 104 providers, grouped by auth type (api-key, oauth-code, device-code, custom hook, cloud credentials). It is MIT-licensed but depends on Bun, and Google AI Ultra's OAuth client may not be forked (`ai/LICENSE:27-30`).
- **KanbanOS:** execution goes only through the AI SDK, and only 5 API types and `api-key`/`zhipu-account` access exist. The 13 `*-client.ts` drafts are unregistered and do not fit that executor.
- **Z.AI default:** it wins because the first non-hidden registry provider is picked, and the builtin JSON lists zai first. A "no provider configured" state already exists (`source:"none"`, `selection-missing`).
- **Recommended architecture:** a new `packages/provider-adapters` with a static adapter table behind the AI SDK, a committed generated catalog snapshot, and file-disjoint batches P0–P6.

Item 2 was an empty assignment slot; I treated the single provider topic as the whole job.

**Eight operator decisions, with defaults, are listed in the report.** The one most worth settling first is D2: subscription/OAuth providers that reuse first-party client ids or impersonate clients (Anthropic, Codex, Cursor, Devin, Kiro, Google AI Ultra). My default is to exclude them.I still can't write `.planning/phases/00-discovery/providers.md`, and I can't submit with `yield`. The file does not exist; the report is only in my earlier chat message, so Main needs to save it from there.

- **Write blocked:** every realm write route (`write`, `edit`, `exec`, `bash`) returned POLICY_DENIED on retry, including a one-line stub file.
- **Yield unavailable:** `_yield` was removed from my tools mid-run, so neither key 1 nor key 2 is submitted. The assignment had only the one provider topic (keys 1 and 2 are both open).
- **Nothing run:** no builds, tests or typechecks were run.
- **Main:** it is waiting on the user and has not replied.

The report covers the oh-my-pi provider inventory, KanbanOS's current provider system and the Z.AI default path, a recommended architecture with porting batches P0–P6, eight operator decisions with defaults, and proposed file ownership.I could not submit this item with `yield`, and `.planning/phases/00-discovery/providers.md` was not written. The full report is only in my earlier chat message, so Main has to save it from there. I did not call `yield` for key 1 because that tool was removed from my toolset mid-run, and every realm write route (`write`, `edit`, `exec`, `bash`) returned POLICY_DENIED on retry.

Findings in the report:

- **oh-my-pi:** 18 chat API kinds and about 104 providers, grouped by auth type. It is MIT-licensed but depends on Bun. The Google AI Ultra OAuth client may not be forked (`packages/ai/LICENSE:27-30`).
- **KanbanOS:** execution runs only through the AI SDK, with 5 API types and `api-key`/`zhipu-account` access. The 13 `*-client.ts` drafts are unregistered and do not fit that executor.
- **Z.AI default:** it wins because the builtin JSON lists zai first in registry order (`model-selection-config.ts:44-51`). A "no provider configured" state already exists (`source:"none"`, `selection-missing`).
- **Recommended architecture:** a new `packages/provider-adapters` with a static adapter table behind the AI SDK, a committed generated catalog snapshot, and porting batches P0–P6.
- **Open choices:** eight operator decisions with defaults and a proposed file ownership split by lane. The most urgent is whether to exclude the subscription/OAuth providers that reuse first-party client ids (Anthropic, Codex, Cursor, Devin, Kiro, Google AI Ultra); my default is to exclude them.

No builds, tests or typechecks were run.
