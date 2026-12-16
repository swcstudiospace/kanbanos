# STATE Addendum W3i — OpenRouter continuity: attribution renamed + draft client

Append to tmp-STATE.md + W3\* addenda.

- APPLIED: packages/shared/src/openrouter-attribution.ts title `ZCode` → `Autonogrammer` (sha 6382c69a… → 719dd4a8…, occurrence asserted 1, expected-hash verified pre-write). Categories header unchanged. No consumers found under packages/ by grep (definition only) — host verify apps/ consumers before PR.
- DRAFT (unverified, unregistered): packages/provider-node/src/openrouter-client.ts (sha 57d7d0c8…, 6893 B). OpenRouterClient: required apiKey (no default/no silent provider), GET /models, POST /chat/completions stream:false, https-only baseUrl (default https://openrouter.ai/api/v1), extraHeaders injection point for attribution helper, status→code mapping, timeout/caller abort, key never logged. Grounded: oh-my-pi api-registry.ts:22 kind, openrouter-generation.ts:10,12,26 headers passthrough.
- Existing-path note: packages/provider/src contains NO openrouter handling (grep empty) — live continuity path lives elsewhere (shared attribution + apps); host regression must locate it and run BEFORE adopting draft client. Do not replace live path on draft evidence.
- Runtime/type verification: NOT run (exec EACCES on write-tool files; no pnpm). Host checklist: typecheck, architecture adopt, credential-security bound-store wiring, mocked tests (models/chat success, 401/429/5xx, timeout, malformed, empty key), regression vs live path, then register.
