# Wave 7 — Integration, workflow proof & closeout: result

Status: landed by PR (see the programme state file for the PR number and merge commit).
Gate law for this commission: PRs skip Muse Code Actions; merge on all-green CI; no review
score claimed.

## The integration fix (this wave's build)

The FLIP-PROOF exercise found the defect it existed to catch. Measured live against the
flipped Cosmo host (release `8f0f97babd3f`, `http://127.0.0.1:4000`, `/health` 200):

- `POST /mcp` (JSON-RPC `tools/call`) — the protocol the Wave 5 `createHttpCosmoTransport`
  was built against — answers **404**: the host serves no MCP endpoint.
- The host's actual tool surface is `POST /connector/tools/run` with `{tool, args}` and the
  bearer token: success is HTTP 200 `{ok: true, result}`; a refusal (approval gate,
  not-configured backend, unknown tool) is HTTP 422 `{ok: false, error}` where `error` is the
  host's own reason.

`createHttpCosmoTransport` now speaks the connector surface, and surfaces the host's refusal
text verbatim (the old code would have collapsed a 422 to `cosmo host HTTP 422`, and against
`/mcp` every call degraded with `cosmo host HTTP 404`). The `CosmoTransport` interface, the
roster dispositions and every client-side boundary rule are unchanged. The unit tests that
pinned the `/mcp` shape were rewritten to the measured protocol, plus a no-refusal-body
fallback case. Local verification (Node 24.22.1 / pnpm 10.33.2): connectors suite **203
passed / 21 skipped** (skips are the pre-existing submodule-checkout-gated cases), typecheck
clean, repo `fmt:check` clean.

## FLIP-PROOF — the Wave 5 connector, live (all rows run 2026-12-31 by the W7 seat)

Exercised through the shipped client code (`createCosmoClient` + the fixed
`createHttpCosmoTransport`) against the live host, token read at runtime from the
server-local file and never printed. Harness archived in the programme folder
(`W7-FLIP-PROOF-HARNESS.ts`); it is deliberately not a CI test — it needs the live host.

| #   | Row (per 04-W5-RESULT.md)                                                          | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Read-first round-trip (`lead_roster_status`)                                       | **ok** — 5 supervised connections; continuum 187 graphs / 9,311 receipts at call time                                                                                                                                                                                                                                                                                                                                                                                            |
| 2   | Approval-gated call refused without a confirmation (`checkpoint`)                  | **Refused client-side** (`CosmoToolRefusedError`, disposition `approval-required`); transport never invoked (call-counted)                                                                                                                                                                                                                                                                                                                                                       |
| 3   | Approval-gated call completed with a confirmation (`checkpoint`, `action: "list"`) | **ok** — `{action: "list", count: 0, labels: []}`; the client forwarded `approved: true` from the per-call confirmation only                                                                                                                                                                                                                                                                                                                                                     |
| 4   | Host refusal rendered as degraded (`skill_read` with an unknown id)                | **degraded** with the host's verbatim reason: `no carried skill/prompt file named "w7/flip-proof-nonexistent"`                                                                                                                                                                                                                                                                                                                                                                   |
| 5   | Settings toggle round-trip for the Cosmo tool                                      | **ready -> disabled -> ready**: `ConnectorRegistry.setEnabled("cosmo", false, "ui:settings")` produced the toolkit entry `{state: "disabled", source: "ui:settings"}` (the exact wire shape the Settings surface renders, via `toolkitEntryFromConnector`); re-enable + refresh returned cosmo to `ready`. Exercised at the registry layer the Settings toggle drives, with the real Cosmo adapter and manifest; the other five adapters were the test helpers' generic adapters |
| 6   | (extra) `web_search` degraded disposition                                          | **degraded** client-side (`no search provider is configured on the Cosmo host`); never sent                                                                                                                                                                                                                                                                                                                                                                                      |
| 7   | (extra) Deferred fail-closed (`web_vercel_deployments`)                            | **Refused client-side** (disposition `deferred`); never sent. The host's own refusal for this name (`Vercel is not configured on this host`) was measured separately by direct probe                                                                                                                                                                                                                                                                                             |

Host-side probes taken before the fix, for the record: `checkpoint` without `approved`
answers `approval_required: checkpoint requires approval — re-run with "approved" => true
once the operator has approved; nothing was done` (HTTP 422) — the host gate holds
independently of the client.

## Regression bar (scratch clone at `c6a70722` + this wave's change, Node 24.22.1)

- `@kanbanos/connectors`: 203 passed / 21 skipped; typecheck clean.
- `@kanbanos/bootstrap`: connectors-boot 12/12, toolkit-protocol 22/22 (34 total).
- `@kanbanos/continuum`: 83/83.
- `@kanbanos/shared` toolkitProtocol: 9/9.
- Repo `fmt:check`: clean.
- Session Provider seam: not re-run by this wave; the bridge (v1.4.1, READY) was re-verified
  live today by the dual-harness lane, and the boot surfaces this programme owns are covered
  by the suites above. No live behaviour beyond the rows above is claimed.

## PR #93 disposition

PR #93 (`chore/bump-connectors`, bot-authored 2026-12-21, updated 2026-12-28) is **closed as
superseded** with the evidence on the PR: its proposed pins are a 2026-12-28 snapshot — e.g.
the proposed core pin `eea697b9` is an ancestor of gsd-pstack main `dcd5041` (2026-12-31) —
and its lock predates the cosmo connector entry Wave 5 added. Refreshing pins is a fresh
`scripts/bump-connectors.mjs` run by the owning lane, not a merge of the stale snapshot.

## Closeout

Registry #w7 and the parent land with this record as evidence; tracked W7 item and the
parent goal complete; Plane KANBANOS-32 Done; Space task 164 closing logupdate filed;
canonical reconciled to the merge commit. The programme is complete: 7 of 7 waves landed.
