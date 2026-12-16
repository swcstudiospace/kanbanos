# STATE Addendum W3e — Wave 3 Step 1 docs pilots batch 2 applied

Append to tmp-STATE.md + W3/W3b/W3c/W3d addenda.

- docs/mcp-image-payload-test-server.md 9e600f6c… → 512afaca… (3 prose renamed; `zcode_image_payload_test` server name + `~/.zcode/cli/config.json` path kept Step 2/3; post total-i lines 3, capital-ZCode prose 0).
- docs/mcp-unreachable-test-server.md 63badc7c… → 593dfc36… (3 prose; `zcode-unreachable-*` test identifiers + bogus command name kept; total-i 4, prose 0).
- docs/ui/message-link-context-menu.md ec1359c5… → 52919221… (在 ZCode 中打开 ×2, Open in ZCode ×1 → Autonogrammer; total-i 0 fully clean). Caveat: doc UI strings now ahead of code — Step 2 renames code copy.
- Method per file: occurrences asserted via exec node, staged copy sha matched in-memory expected transform, conditional apply, post-count recount. Staged: tmp-mcp-image-STAGED.md, tmp-mcp-unreachable-STAGED.md, tmp-linkmenu-STAGED.md (delete after host PR).
- Coverage: 4 docs files prose-clean of 1276; E1 remains Blocked. Host continues per-file/scripted with recounts.
