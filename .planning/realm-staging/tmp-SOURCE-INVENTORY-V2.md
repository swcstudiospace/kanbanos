# Source Inventory v2 — supersedes tmp-source-inventory.md (absence version)

Date: 2026-12-14. Sources added to session as workspace roots; inventoried via glob/grep (exec sandbox still cannot read these paths).

## oh-my-pi (Omp) — /root/src/repos/oh-my-pi

- Licence: MIT. Copyright (c) 2025 Mario Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc. (LICENSE:1-5). Porting permitted with notice retention; MIT→AGPL distribution compatible. Q3 RESOLVED.
- API kinds (packages/ai/src/api-registry.ts:20-37, 18): openai-completions, openai-responses, openrouter, openai-codex-responses, azure-openai-responses, anthropic-messages, bedrock-converse-stream, google-generative-ai, google-vertex, google-interactions, kiro-api, ollama-chat, cursor-agent, factory-droid-agent, gitlab-duo-agent, devin-agent, antigravity-acp, apple-foundation-models.
- Provider modules (packages/ai/src/providers/, 95 entries incl. subdirs openai-codex/ kiro/ factory-droid/ devin/ cursor/ antigravity-cli/): anthropic*, openai-*, openrouter-generation, google*/google-vertex/google-interactions, azure-openai-responses, amazon-bedrock/bedrock-*, ollama, kimi, xai-base-url, gitlab-duo*, github-copilot-*, cursor*, devin, factory-droid, synthetic, mock, apple-foundation-models, claude-code-*, pi-native-\*.
- Registry: providers/register-builtins.ts (ProviderStream<kind> wrappers); model catalog in packages/catalog.

## agent-swarm — /root/src/repos/agent-swarm

- Licence: GNU AGPL (LICENSE header). AGPL-compatible with Autonogrammer.
- Tools: swarm/tools/a01*tools.py..a30_tools.py + shared_handover/shared_runtime/shared_pool/support + batch*\*.py; registry agents.json (30 agents, each registered_tools 10-15; capability_policy in manifest per AGENTS.md context).
- Agents A01-A30 specs in context (repo-rules AGENTS.md).

## gsd-pstack (Core) — /root/src/repos/gsd-pstack

- Licence: GNU AGPL-3.0-only. Copyright (C) 2026 Spectrum Web Co (@swcstudiospace) (README.md:9). Holder evidence for Autonogrammer LICENSE header (Q1): use this exact form; user to confirm legal entity name before release.
- omp-plugin/registry/tools.json: 42 suite tools — ralph-milestone, ralph-exec, verify-uat, execute-wave, ci-ship, quick-fanout, review-fix, ralph-debug, lifecycle, plan-forge, workbook-select, audit-sweep, secure-gate, docs-verify, resume-pickup, spec-sharpen, learn-close, code-review-deep, eval-audit, phase-undo, compat-pass, spike-prototype, ui-contract, ui-review-loop, statechart-verify, verify-forge, plugin-forge, plugin-review, planning-health, roadmap-crud, uat-test-plan, ai-spec-check, capture-queue, graphify-lite, discuss-forge, cursor-sdk-scan, harness-drift, cli-agent-lint, teamkit-gates, advisor-consult, thermo-review, canvas-packet.
- gsd-core/ workflows + plugins/ are the remaining USSR surface (inventory at W6 from registries below).

## agent-realm / agent-substrate / claude-ultrathink

- /root/src/repos/agent-realm (AGENTS.md in context: compute driver, libpod, OpenShell gateway).
- /root/src/repos/agent-substrate (AGENTS.md in context: memory/index services).
- /root/src/repos/claude-ultrathink (Ultrathink planner + kickoff/ship CLIs; exec still permission-denied from sandbox user — glob/grep readable).

## USSR Toolkit inventory definition (Q4 RESOLVED as sources)

Authoritative registries to union + dedupe by tool name at W6: (1) gsd-pstack omp-plugin/registry/tools.json (42), (2) agent-swarm agents.json registered_tools (30 agents), (3) implementations swarm/tools/aNN_tools.py + gsd-pstack plugins/core_app. Licences AGPL (swarm/pstack) — redistribution cleared under AGPL terms; MIT notices retained for omp-derived code.
