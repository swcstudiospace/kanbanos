<!-- Discovery output (onboarding), captured from subagent transcript; write access to the repo was denied inside the agent sandbox so the parent persisted it. Claims cite file:line read by the agent; verify before relying. -->

Good, the line-slice grep works. Now OccupationOnboarding body.Rich OAuth support exists. Read shared mcp.ts key regions and oauth-interactive.Now settings navigation + plugin settings, and i18n/design.Absolute paths work. Find the ship reviewer type definition.I couldn't write `.planning/phases/00-discovery/onboarding.md`, and I couldn't call `yield` (the tool is no longer available to me). So neither item is yielded. Writes are denied by policy: `write`, `exec` and `bash` all returned `POLICY_DENIED`, including a probe file in the same directory, and so did my message to Main. I got no error output beyond `POLICY_DENIED`, so I don't know whether this is a path rule or a global write ban.

The discovery itself is done. The findings are below, and I can paste the full ~230-line document inline if you want it.

1. **Onboarding:** the real first-run flow is `OccupationOnboarding`, a 3-step full-screen page that never blocks (3 s release deadline, any failure means "do not onboard"). The unrelated `OnboardingDialog` is a migration wizard. There is no integrations or connectors settings section yet; the closest is the `mcp` section.
2. **Remote MCP and OAuth:** a URL-only HTTP MCP entry is silently given `authorization_code` OAuth (`adapters/src/mcp/index.ts:2873-2891`), so Notion and Linear need no extra config. Consent is never auto-opened; the UI polls for it (`McpSettingsSection.tsx:85-87`). The callback listener binds `127.0.0.1` on the agent host, so web, phone and remote workspaces can't complete OAuth.
3. **Code Review option:** kanbanos only has a local `code-review` preview, so this is greenfield. claude-ultrathink offers `greptile|coderabbit|muse|skip`; CodeRabbit is API-key only, not MCP. Its Greptile URL is `https://api.greptile.com/mcp`, not `mcp.greptile.com`. My proposed list is None, Greptile, CodeRabbit, and Muse only when the Ultrathink connector and subscription are present.
4. **State machine:** most states map onto the existing runtime (`classifyServer` plus `failureKind`). `permission_insufficient` has no runtime equivalent and must be derived from scope or missing tools; `skipped` is UI-owned and needs new storage.
5. **Placement and lanes:** I propose an inline step 3 in onboarding plus a new Settings → Integrations section and a `/integrations` slash command. Headless runs print the authorization URL and never prompt or open a browser; web and phone are read-only. The proposed file-disjoint lanes (L1–L7) are contract/spec, services/host, onboarding UI, settings UI, CLI/headless, code-review wiring, and E2E. `@kanbanos/auth` is consumed only through an injected port, since its API is UNKNOWN.

Please either grant write access to that path or tell me to return the document inline.I couldn't write `.planning/phases/00-discovery/onboarding.md`, and I couldn't submit either item. Every write route returned `POLICY_DENIED`, including a probe file at the repo root and a message to `agent://Main`. The `yield` tool was removed from my toolset, and `bash` and `exec` are denied too.

The discovery is finished. I put the full document in my previous message's write call and in the summary below. It needs a person or a write-enabled agent to save it.

1. **Onboarding:**
   - First run is `OccupationOnboarding`, a 3-step page (`packages/ui/src/onboarding/OccupationOnboarding.tsx:67`).
   - It never blocks: there is a 3 s release deadline and any failure means "do not onboard" (`useOnboardingTrigger.ts:52`).
   - `OnboardingDialog` is a migration wizard, not a connector flow.
   - There is no integrations settings section; the closest is `mcp`.
2. **Remote MCP and OAuth:**
   - A URL-only HTTP MCP entry is silently given `authorization_code` OAuth (`apps/kanbanos-cli/packages/adapters/src/mcp/index.ts:2873-2891`), so Notion and Linear need no extra config.
   - Consent is never auto-opened; the UI polls for it.
   - The OAuth callback listener binds `127.0.0.1` on the agent host, so web, phone and remote workspaces can't complete it.
3. **Code Review option:**
   - kanbanos has only a local `code-review` preview, so this is greenfield.
   - claude-ultrathink offers `greptile|coderabbit|muse|skip`.
   - CodeRabbit is API-key only, not MCP.
   - The Greptile URL is `https://api.greptile.com/mcp`, not `mcp.greptile.com`.
   - Proposed list: None (default), Greptile, CodeRabbit, and Muse only when the Ultrathink connector and subscription are present.
4. **State machine:**
   - Most of the seven states map onto the existing `classifyServer` plus `failureKind`.
   - `permission_insufficient` has no runtime equivalent and must be derived from scope or missing tools.
   - `skipped` is UI-owned and needs new storage.
5. **Placement, entry points and lanes:**
   - Add an inline step 3 in onboarding, a new Settings → Integrations section, and a `/integrations` slash command.
   - Headless runs print the authorization URL and never prompt or open a browser.
   - Web and phone are read-only.
   - Seven file-disjoint lanes cover contract/spec, services/host, onboarding UI, settings UI, CLI/headless, code-review wiring and E2E.
   - `@kanbanos/auth` is consumed only through an injected port, since its API is UNKNOWN.

To unblock, either grant write access to `.planning/phases/00-discovery/onboarding.md` or have Main save the document from the first write attempt. Neither item is yielded.I did not produce the deliverable, and I can't submit item 1. The `yield` tool is no longer in my toolset, so I can't call it either.

Every write path is refused with `POLICY_DENIED`: `write`, `edit`, `exec` and `bash`. That covers `.planning/phases/00-discovery/onboarding.md`, a probe file in the same directory, and a probe at the repo root. A message to `agent://Main` was refused as well. The root cause of the denial is unknown to me; no error detail came back beyond the code.

The discovery itself is done. The full document is in the body of my second `write` attempt (the "Retry writing discovery doc" call), and the five-point summary is in my previous reply. Someone with write access needs to save it, or I can re-run the write once the path is allowed.I can't call `yield`, and I couldn't write the deliverable, so item 1 is not submitted. The `yield` tool is gone from my toolset. Every write route returned `POLICY_DENIED`, and so did the final `checkpoint_list` check. That covers `write`, `edit`, `exec` and `bash` on `.planning/phases/00-discovery/onboarding.md`, a probe file in the same directory, and a probe at the repo root. A message to `agent://Main` was refused too.

The investigation itself is complete (read-only tools worked). The full document, about 120 lines and within the 250-line cap, is in the content of my second `write` attempt (titled "Retry writing discovery doc"). A person or a write-enabled agent needs to save it.

Summary:

1. **Onboarding:** the first-run flow is the 3-step `OccupationOnboarding` (`packages/ui/src/onboarding/OccupationOnboarding.tsx`). It never blocks: there is a 3 s release deadline and any failure means "do not onboard". There is no integrations settings section yet; the closest is `mcp`.
2. **Remote MCP and OAuth:**
   - A URL-only HTTP MCP entry is silently given `authorization_code` OAuth (`apps/kanbanos-cli/packages/adapters/src/mcp/index.ts:2873-2891`), so Notion and Linear need no extra config.
   - Consent is never auto-opened.
   - The OAuth callback listener binds `127.0.0.1` on the agent host, so web, phone and remote workspaces can't complete it.
3. **Code Review option:**
   - kanbanos has only a local `code-review` preview, so this is greenfield.
   - The proposed list is None (default), Greptile (`https://api.greptile.com/mcp`, not the brief's `mcp.greptile.com`), CodeRabbit (API key, not MCP), and Muse only when the Ultrathink connector and subscription are present.
4. **State machine, placement and lanes:**
   - Most of the seven states map onto the existing `classifyServer` plus `failureKind`.
   - `permission_insufficient` has no runtime equivalent and must be derived from scope or missing tools.
   - `skipped` is UI-owned and needs new storage.
   - Proposed placement is an inline step 3 in onboarding, a new Settings → Integrations section, and a `/integrations` slash command.
   - Headless runs print the authorization URL and never prompt or open a browser; web and phone are read-only.
5. **Decisions and ownership:**
   - The document ends with nine operator decisions, each with a recommended default.
   - It also lists seven file-disjoint implementation lanes (L1–L7).
   - `@kanbanos/auth` is consumed only through an injected port, since its API is UNKNOWN.
