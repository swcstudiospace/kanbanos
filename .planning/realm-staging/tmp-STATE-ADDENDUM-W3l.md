# STATE Addendum W3l — openai-responses + vertex + bedrock drafts (UNVERIFIED)

Append to tmp-STATE.md + W3\* addenda.

- NEW packages/provider-node/src/openai-responses-client.ts (sha 559045ae…, 6434 B): POST {base}/responses (openai-responses.ts:817-818), default https://api.openai.com/v1, Bearer (HOST-VERIFY header construction in source transport), output_text/output join. WebSocket preference (:154), resume (:273,:1390), store (:577) OUT OF SCOPE.
- NEW packages/provider-node/src/google-vertex-client.ts (sha 218be2f7…, 7344 B): injected accessTokenProvider (host google-auth; source :101,:107 Bearer), projects/{p}/locations/{l}/publishers/google/models/{id} path (:103), non-stream :generateContent (HOST-VERIFY; source streams ?alt=sse), API_VERSION default "v1" HOST-VERIFY, global host default (:86-90).
- NEW packages/provider-node/src/bedrock-client.ts (sha 3ebfe58a…, 7528 B): bedrock-runtime.{region}.amazonaws.com (:187), Converse POST /model/{id}/converse (HOST-VERIFY path/payload), injected SigV4 signer (source signRequest :57,:285) OR bearer key (:129); unsigned REFUSED in constructor. Streaming out of scope.
- Drafts now 9/18. Remaining 9 host-blocked (unchanged reasons): google-interactions (protocol verify), kiro-api (protocol verify), openai-codex-responses (OAuth+websocket+compaction), cursor-agent, factory-droid-agent, gitlab-duo-agent, devin-agent (agent protocols), antigravity-acp (ACP transport), apple-foundation-models (on-device/macOS).
- Verification: grep read-back only; no typecheck/runtime in realm (EACCES/no pnpm). Host checklist per W3h applies to all drafts.
