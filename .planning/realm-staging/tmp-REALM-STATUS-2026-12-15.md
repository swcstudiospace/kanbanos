# Realm status and host runbook (2026-12-15)

Scope: continuation after Ultrathink `uplift-failed`. Work continued from the request as written and the HITL answers recorded in `tmp-HITL-DECISIONS.md` (AGPL-3.0-only, eager boot, host venue). This file is the handoff for the host session.

## Done in the realm (verified by read-back or grep)

- `LICENSE` program notice: `Copyright (C) 2026 Spectrum Web Co (@swcstudiospace)`, `AGPL-3.0-only` (`... Free Software Foundation, version 3.`). The FSF "How to Apply" appendix is unchanged.
- `NOTICE.md:73`: first-party license changed from Apache-2.0 to AGPL-3.0-only.
- `package.json` `license`: already `AGPL-3.0-only`, no edit.
- `specs/five-tools-boot-runtime.md`: eager boot contract for Realm, Ultrathink, Substrate, Swarm, Poteto. Hook point `packages/desktop/src/main/index.ts:2630`.
- HITL answers recorded in `tmp-HITL-DECISIONS.md` ("Answers 2026-12-15").

## Realm capability probe (2026-12-15)

| Capability               | Result                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exec identity            | uid 1001 `sandbox`                                                                                                                                                        |
| Write `/workspace`       | Denied for exec: `root:root 755`; `touch` fails in the root and `public/logo` directories.                                                                                |
| Write binary files       | Not tested. The realm write tool takes string content, so binary output is not expected to work. Exec cannot write the workspace at all, which is the binding constraint. |
| Read realm-written files | 20 files return EACCES to exec (not readable by others). Listed below.                                                                                                    |
| git                      | Binary present. `/workspace` has no `.git`; `git status` exits 128.                                                                                                       |
| pnpm                     | 10.33.2 present. `pnpm install` fails creating `/workspace/_tmp_*`.                                                                                                       |
| Network                  | `registry.npmjs.org` and `github.com` return HTTP 200.                                                                                                                    |
| gh                       | Absent.                                                                                                                                                                   |
| Scratch                  | `/tmp` 256 MB. `/sandbox` is a symlink to `/scratch/home` (46 GB free on `/scratch`). Writability not tested.                                                             |

Consequence: no typecheck, lint, test, architecture check, PR, CI run, or merge can be verified from the realm. Those run on the host.

## Icons

Source: `public/logo/autonogrammer-logo.svg` (1024 viewBox, tile `rect` at 32..992, rx 216). Originals were backed up to `/tmp/brand-backup` (ephemeral; the host git history is the durable copy).

Targets and current formats (from header probe):

| Target                                                                      | Current format                                                                            |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `public/logo/icons/{16,24,32,48,64,128,256,512,1024}x*.png`                 | RGBA PNG, 8-bit                                                                           |
| `packages/desktop/build/icons/{same 9 sizes}.png`                           | RGBA PNG, 8-bit                                                                           |
| `public/logo/icons/icon.ico` and `packages/desktop/build/icon.ico`          | ICO, 7 PNG entries (16 to 256)                                                            |
| `public/logo/icons/icon.icns` and `packages/desktop/build/icon.icns`        | ICNS, with an `info` chunk                                                                |
| `packages/desktop/build/icon.png`, `icon_windows.png`, `icon_installer.png` | 1024 PNG                                                                                  |
| `packages/desktop/build/icon_installer.ico`                                 | ICO, single 256 entry                                                                     |
| `packages/desktop/build/icon_installer.icns`                                | ICNS                                                                                      |
| `packages/web/public/favicon.ico`                                           | Same byte size as `public/logo/icons/icon.ico` (54,556 bytes); not compared byte for byte |
| `packages/desktop/build/dmg_background*.png`                                | Installer artwork, not an icon. Not regenerated. Needs design review.                     |

Host method (choose one; no new npm dependency without the justification AGENTS requires):

1. Rasterize the SVG with a host rasterizer (for example librsvg `rsvg-convert`) at the sizes above.
2. Write the ICO from the PNG payloads. Write the ICNS with `@fiahfy/icns`, already declared in `packages/desktop/package.json`, or with the iconutil type set (`icp4`, `icp5`, `icp6`, `ic07`–`ic14`).
3. Verify: 16 px and 32 px legibility, light and dark backgrounds, desktop build smoke. Visual QA is not done in the realm.

## Residual ZCode references (exact, readable text files)

Scan: 19,083 files; case-insensitive `zcode`; skips `node_modules`, `dist`, `coverage`, `out`, `.swarm`, and root `tmp-*.md`. Total: **80,130**. Files exec cannot read are not included (see the list at the end).

| Class                                                                                 | Occurrences | Migration note                                                               |
| ------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------- |
| prose `ZCode`                                                                         | 22,514      | Product name in UI, docs, comments. Keep changelog and upstream attribution. |
| `@zcode/*` package scope                                                              | 10,690      | Step 2: rename with lockfile regeneration.                                   |
| `ZCODE_*` env vars                                                                    | 7,832       | Step 3: `AUTONOGRAMMER_*` primary, `ZCODE_*` read fallback.                  |
| `.zcode` data dir                                                                     | 5,683       | Step 3: read-compat, never delete user data.                                 |
| lowercase residual (paths, identifiers such as `zcode-protocol`, `zcodeAgentService`) | 32,235      | Needs a per-identifier decision.                                             |
| `zcode:` protocol channels                                                            | 736         | Keep readable (Step 3).                                                      |
| `zcode-plugins-official` marketplace id                                               | 234         | Keep (persisted id).                                                         |
| `zcode-artifact://` scheme                                                            | 206         | Keep (Step 3).                                                               |

By top-level directory: `packages` 33,846; `apps` 20,494; `docs` 15,788; `scripts` 6,853; root 1,138; `third-party` 1,090; `.agents` 801; `config` 45; `specs` 45; `.vscode` 30.

Exclude from rename (generated or inventory): `scripts/architecture/upstream-snapshot.json` (6,088), `third-party/inventory.json` (1,009).

## Unverified drafts in the workspace (risk for the typecheck and CI)

All 15 files are root-owned and unreadable to exec (EACCES). Their headers reference realm staging docs, so they appear to be realm-authored in an earlier run (inference). `packages/provider-node/src/ollama-provider.ts` says "DRAFT PORT — UNVERIFIED, UNREGISTERED". `packages/provider-node/src/anthropic-client.ts` calls itself "this draft" and requires mocked-transport tests. I read only those two headers; confirm the rest on the host.

| Path                                                                                                                                                                                                                     | Status                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/provider-node/src/` (13 files: anthropic, azure-openai-responses, bedrock, gitlab-duo, google, google-interactions, google-vertex, kiro, ollama-client, ollama-provider, openai, openai-responses, openrouter) | Draft provider ports whose headers credit oh-my-pi (MIT). Not imported outside the package (grep of `packages/` and `apps/`). **`pnpm typecheck` compiles `packages/provider-node`**, so these can fail CI. |
| `apps/zcode-cli/packages/core/src/tool/native-tool-registry.ts`, `native-tools.ts`                                                                                                                                       | Draft native-tool registry. Not registered. Headers require handler tests and registration through the live composition root before enabling.                                                               |

Decision for the host before PR-A: finish each draft with the HOST-TYPEALIGN steps in its header and tests, or move the drafts out of the typecheck graph. Do not merge them unverified.

## Host runbook (ordered)

1. **Sync and permissions.** Make the 20 unreadable files readable (`chmod 644`): `ROADMAP.md`, `specs/five-tools-boot-runtime.md`, `specs/tmp-probe.md`, both logo SVGs, the 13 provider drafts, and the 2 core drafts. Move the root `tmp-*.md` staging files into `.planning/` on the host commit, per the ROADMAP merge rule.
2. **Baseline.** `pnpm install --frozen-lockfile`, then `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`, `pnpm fmt:check`, `pnpm verify:pre-push`. Record the real results. Do not report pre-existing failures as passing.
3. **PR-A (docs and license).** `LICENSE`, `NOTICE.md`, `specs/five-tools-boot-runtime.md`, `ROADMAP.md`, `tmp-HITL-DECISIONS.md`, this file. Greptile 5/5, green CI, then merge through the ship flow.
4. **PR-B (icons).** Regenerate the target set above from the logo SVG. Visual QA at 16, 32, and 256 px, in light and dark.
5. **PR-C onward (rename).** Follow `tmp-REBRAND-EXECUTION.md` Steps 1 to 3, using the inventory above as the checklist. Each step is its own PR with green CI and Greptile 5/5.
6. **Waves 5 and 6 (ports).** Ultrathink, Substrate, Realm, Swarm, Poteto, providers, and the USSR registry, per `ROADMAP.md`. The drafts above are Wave 6 candidates.
7. **Wave 7 (boot wiring).** Implement `specs/five-tools-boot-runtime.md` after the ports. Ship `not-bundled` as the honest state for each tool first.
8. **Wave 9 (tracker).** Sync Linear SPE-48372..48379 and sub-issues, and Notion, once the tracker tools are available.

## Not done in this run

- No code edits. Nothing can be typechecked or tested in the realm, so none were made.
- No binary icons. The realm cannot write the workspace from exec.
- No git, PR, CI, Greptile score, or merge.
- No Linear or Notion updates. The tracker tools are not in this session.
- No concrete scope for "State-of-the-Art code quality". The request names no target. Wave 4 (core foundation) is the closest match in `ROADMAP.md`. The host must define it.

## Unreadable to exec (20)

`ROADMAP.md`; `specs/five-tools-boot-runtime.md`; `specs/tmp-probe.md`; `public/logo/autonogrammer-logo.svg`; `public/logo/autonogrammer-banner.svg`; `packages/provider-node/src/{anthropic-client, azure-openai-responses-client, bedrock-client, gitlab-duo-client, google-client, google-interactions-client, google-vertex-client, kiro-client, ollama-client, ollama-provider, openai-client, openai-responses-client, openrouter-client}.ts`; `apps/zcode-cli/packages/core/src/tool/{native-tool-registry, native-tools}.ts`.
