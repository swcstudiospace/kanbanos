# Contract Traces (W2 remainder) — credential store, tool registry, prompt pipeline

Date: 2026-12-14. Grep-traced in workspace; corrects earlier "credential storage Not Found".

## Credential storage — TRACED (protected, existing pattern to reuse for W5 auth)

- `packages/shared/src/credential-security/contract.ts` (CredentialStoreResetEvent), `module.ts`, `systemCredentialCipher.ts` (system cipher + resetBoundCredentialStore, file-lock `${filePath}.keyring` in boundStoreReset.ts:62).
- `ICredentialStore` exported at packages/shared/src/index.ts:143.
- `packages/services/src/model-provider/accountProviderCredentialStore.ts` — createAccountProviderCredentialStore (line 18); wired in services/node.ts:1466; consumed by oauth/oauthService.ts (withCurrentCredentialStore) + oauthProviderLogout.ts deleteApiKey.
- UI recovery: packages/ui/src/WelcomeScreen.tsx CredentialStoreRecovery + hooks/useCredentials (login.credentialStore.\* strings).
- No Electron safeStorage/keytar usage found — the sanctioned pattern is this cipher+bound-store. W5 auth must reuse it; pairing/Bot credentials need separate bound stores (namespaces), never reuse provider store.

## Tool registry — TRACED (USSR W5 seam)

- `apps/zcode-cli/packages/core/src/tool/registry.ts`: createToolRegistry, ToolRegistry, ToolRegistryImpl (exported core/index.ts:20).
- Runtime owner: runtime/agent-runtime.ts:399 (`deps.toolRegistry ?? createToolRegistry()`), getToolRegistry() surface; MCP tools registered via registerMcpTools into same registry (runtime/methods/mcp.ts:409).
- USSR tools register here by default with permission metadata; side-effecting tools gated per existing tool-safety patterns (NOTICE.md hooks/tools risk table).

## Prompt pipeline — TRACED (Ultrathink W5 seam)

- Native hook: runUserPromptSubmitHooks (runtime/methods/hooks.ts:62), invoked in turn.ts:599-610 (skippable via skipUserPromptSubmitHooks, types.ts:591); hook output mapping hooks/output.ts:137, runner input hooks/configured-runner-input.ts:57.
- Ultrathink uplift = native transform stage before agent consumption around this point (per n2 session pipeline: Realm→uplift→Swarm→Poteto), preserving verbatim original + visible fallback. Workspace-hook-only uplift would be invisible/non-default — rejected by spec design (n4).

## Still Not Found

Substrate resource set/installer (Q5), pairing protocol (Q6), Realm/Swarm/Core/Ultrathink authoritative specs (Q8), Omp providers (Q3), USSR inventory (Q4), CI checks (.github absent), Autonogrammer holder (Q1), 5/5 rubric (Q2).
