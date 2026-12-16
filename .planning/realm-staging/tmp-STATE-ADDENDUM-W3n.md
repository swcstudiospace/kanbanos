# STATE Addendum W3n — native tool registry draft; gitlab/devin/kiro grounded-blocked

Append to tmp-STATE.md + W3\* addenda.

- NEW apps/zcode-cli/packages/core/src/tool/native-tool-registry.ts (DRAFT, unverified): defineNativeTool + registerNativeTools + safety gate (destructive ⇒ approval in metadata AND contract permission, else throw). Aligned verbatim to ToolRegistry (registry.ts), ToolEntry (types.ts:419), ToolContractDeclaration (contracts/src/tools/contract.ts:186-205), WEBSEARCH_TOOL_CONTRACT shape (websearch.ts:120-160). Handler typed as ToolEntry["handler"] (no invented signature). Per-tool USSR definitions (42 S1 + swarm S2) + handlers + tests remain HOST work — framework only this turn.
- gitlab-duo: exchange grounded — POST {gitlab.com}/api/v4/ai/third_party_agents/direct_access Bearer PAT (gitlab-duo.ts:38-41), gateway cloud.gitlab.com (:13-14); chat payload/path NOT read → no client written (would invent). Host reads duo chat transport first.
- devin: base URL from @oh-my-pi/pi-catalog/wire/devin (devin.ts:32,77); literal value + session payload not read → no client. Host reads wire/devin + devin/ subdir.
- kiro-api: fetch-based confirmed (kiro/stream.ts:425 POST, :390 apiKey required, :395 transformKiroRequest, :418 kiroCliServiceHeaders credential.token, :78 KiroApiError); URL + header construction not read → no client. Host reads stream.ts:383-435 fully + transform.ts.
- Draft provider count unchanged 10/18; blocked now precisely: codex, kiro, cursor, factory, gitlab, devin, antigravity, apple (8).
- Verification: grep read-back pending below; no typecheck/runtime in realm (EACCES/no pnpm). Native-tool file must pass host typecheck (ToolContractDeclaration import path @zcode/contracts per types.ts:56) before registration in composition root.
