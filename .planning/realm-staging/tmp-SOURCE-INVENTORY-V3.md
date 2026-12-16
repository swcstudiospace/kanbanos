# Source Inventory V3 — direct verification 2026-12-14 (supersedes absence/v2 claims where noted)

Access: grep/glob routes reach all roots; exec direct (`ls /root/src/repos`) = Permission denied (structural sandbox, not missing access). User stated access provided for the 5 native repos; verification below is by direct grep/glob reads this turn.

## oh-my-pi (Omp source) — VERIFIED

- LICENSE:1 MIT; :3 Copyright (c) 2025 Mario Zechner; :4 (c) 2025-2026 Can Bölük; :5 (c) 2026 Stencil Labs, Inc. Port with notices retained.
- packages/ai/src/api-registry.ts:20-37 — 18 kinds exactly: openai-completions, openai-responses, openrouter, openai-codex-responses, azure-openai-responses, anthropic-messages, bedrock-converse-stream, google-generative-ai, google-vertex, google-interactions, kiro-api, ollama-chat, cursor-agent, factory-droid-agent, gitlab-duo-agent, devin-agent, antigravity-acp, apple-foundation-models. Matches tmp-OMP-PROVIDER-MATRIX.md rows 1–18.
- packages/ai/src/providers/ glob-reachable (xai-base-url.ts, synthetic.ts, \*-server.ts, responses-websocket-connection.ts, …).

## agent-swarm (Swarm) — VERIFIED

- LICENSE:1 GNU AFFERO GENERAL PUBLIC LICENSE (full AGPL text).
- swarm/tools/: a01*tools.py … a30_tools.py + shared_handover/shared_runtime/shared_pool/support.py + batch*\*.py + orch_registry_ping.py (glob this turn).

## agent-realm (Realm) — VERIFIED

- package.json:2 name `agent-realm`, :3 version `0.13.0`, :5 license `AGPL-3.0-only`.

## agent-substrate (Substrate) — VERIFIED

- package.json:2 name `agent-substrate`, :3 version `0.1.0`, :4 `"private": true`. (Licence via repo LICENSE not re-read this turn — host verify before any port.)

## claude-ultrathink (Ultrathink) — VERIFIED (glob)

- bin/: ultrathink, ultrathink-mcp, ultrathink-ship, ultrathink-init, ultrathink-kb, ultrathink-review, ultrathink-adapter, ultrathink-connector, ultrathink-runtime-install, ultrathink-grokbot, run-bun (11 entries). Skills read via grep prior turns (kickoff fail-open rules applied).

## gsd-pstack (Core / USSR Toolkit) — VERIFIED

- omp-plugin/registry/tools.json:14 `ralph-milestone`, :39 `ralph-exec` (matches tmp-USSR-MATRIX.md line refs).
- README.md:9: "Core … USSR Toolkit component by Spectrum Web Co (@swcstudiospace), licensed under GNU AGPL-3.0-only … Copyright (C) 2026 Spectrum Web Co (@swcstudiospace)." — holder evidence for q1 assumption (still user-unconfirmed for Autonogrammer LICENSE).

## Integration implication (unchanged, honest)

Grep-reachable ≠ importable: native ports into Autonogrammer need host exec/git/pnpm to vendor/port code with provenance into this repo (Wave 4/5 specs, tmp-WAVE45-EXECUTION.md). No ported code landed in realm; inventories + matrices remain the connection blueprint. Exec-126 ship/kickoff denials unchanged.
