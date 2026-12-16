# STATE Addendum W3j — anthropic + openai draft ports (UNVERIFIED, unregistered)

Append to tmp-STATE.md + W3\* addenda.

- NEW: packages/provider-node/src/openai-client.ts (sha 876f9c54…, 6313 B) — OpenAIClient: required apiKey, https-only (default https://api.openai.com/v1 per openai-completions.ts:2235), GET /models, POST /chat/completions (:1097-1098), status→code mapping, timeout/caller abort, key never logged.
- NEW: packages/provider-node/src/anthropic-client.ts (sha 1c513b8a…, 7572 B) — AnthropicClient: x-api-key + anthropic-version headers, POST /v1/messages (anthropic.ts:1822), GET /v1/models, system/max_tokens passthrough, text-block join, same error taxonomy. API-key path ONLY; OAuth beta/Copilot/OpenCode variants (:3347-3352) explicitly out of scope.
- HOST-VERIFY flags: (1) anthropicVersion literal default "2023-06-01" NOT read from source — verify against resolveAnthropicApiVersion (anthropic.ts:3157,3178) before enabling; (2) /v1/models list shape host-confirm; (3) typecheck vs tsconfig + RegistryProviderConfig alignment (same checklist as W3h/W3i); (4) mocked tests: success, 401/403, 429, 5xx, timeout, malformed, empty key/model.
- Verification this turn: grep read-back only (exec runtime smoke EACCES as before; no pnpm typecheck). No provider marked ported-complete until host CI green.
- Port pattern proven ×3 (ollama/openrouter/openai/anthropic drafts): source-grounded endpoints → adapted global-fetch client → provenance header → host checklist. Remaining kinds host-side per tmp-OMP-PROVIDER-MATRIX.md order.
