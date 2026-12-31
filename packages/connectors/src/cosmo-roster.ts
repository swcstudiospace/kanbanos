/**
 * Cosmo connector roster: the disposition of every tool the Cosmo host serves (134 names, roster of
 * record: the custom.cosmo connector doc, 2026-12-31) for the KanbanOS Cosmo connector
 * (.planning/phases/04-continuum-cosmo-patterns/04-CENSUS.md §5.3, re-derived against the current
 * roster at Wave 5 build time).
 *
 * Dispositions:
 * - `read-first`: exposed in v1; read-only or shadow/quarantine-bounded, callable directly.
 * - `approval-gated`: exposed in v1 only behind an explicit in-app approval action for that call
 *   (the host's 40 approval-required tools — the stricter current count wins over the census's 26).
 *   The connector never originates `approved: true`; it only forwards a caller-supplied approval
 *   confirmation (see cosmo-client.ts).
 * - `second-tranche`: named for a later tranche; not callable in v1.
 * - `degraded`: callable surface exists but the host refuses until a provider is configured; the
 *   connector surfaces the degraded state and never fakes a result.
 * - `deferred`: not exposed in v1. The client fails closed: there is no generic proxy-through, so a
 *   deferred or unknown name can never reach the transport.
 *
 * Never exposed, by standing owner rulings: `omega_command` and `qua_greptile_review` (refused at
 * the connector; not reimplemented). Archived Python-host names are not part of the served roster
 * and are not surfaced at all.
 */

export type CosmoToolDisposition =
  | "read-first"
  | "approval-gated"
  | "second-tranche"
  | "degraded"
  | "deferred";

/** 58 read-first tools, including `dispatch` (exposed as a command, not a chat surface). */
export const COSMO_READ_FIRST_TOOLS: readonly string[] = [
  "qua_gates_run",
  "qua_secret_scan",
  "qua_supply_chain_check",
  "lead_roster_status",
  "lead_doctor",
  "lead_brief",
  "lead_receipt_check",
  "lead_docs_search",
  "lead_ownership_resolve",
  "qua_contract_ack_status",
  "omega_capacity",
  "durable_status",
  "cron_jobs_list",
  "infra_db_health",
  "ult_status",
  "ult_ship_assess",
  "ult_sessions_list",
  "ult_session_get",
  "lsp_status",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_symbols",
  "ast_grep",
  "mob_artifact_size_delta",
  "mob_lint_baseline_diff",
  "mob_entitlements_diff",
  "mob_review_risk_check",
  "substrate_solana_anchor_verify",
  "book_title_get",
  "book_asset_list",
  "book_profile_list",
  "book_preflight_get",
  "book_order_get",
  "book_status",
  "book_render_personalised",
  "book_render_catalogue",
  "store_candidate_list",
  "store_candidate_get",
  "store_margin_get",
  "store_provenance_get",
  "store_gate_check",
  "store_compliance_check",
  "store_listing_validate",
  "store_tags_query",
  "store_upsell_get",
  "store_keepa_get",
  "store_fees_estimate",
  "store_status",
  "agentos_fs_list",
  "agentos_fs_read",
  "agentos_fs_stat",
  "web_fetch",
  "web_extract",
  "skill_read",
  "forge_run",
  "dispatch",
];

/** 40 approval-required tools on the current roster; each call needs its own approval action. */
export const COSMO_APPROVAL_GATED_TOOLS: readonly string[] = [
  "lead_event_emit",
  "lead_intake_next",
  "lead_intake_ack",
  "lead_graph_register",
  "lead_graph_state",
  "lead_bus_start",
  "sys_cache",
  "sys_contract_propose",
  "qua_receipt_approve",
  "qua_contract_ack",
  "cron_job_create",
  "cron_job_remove",
  "ult_track_complete",
  "ult_session_mark",
  "substrate_graph_claim",
  "substrate_graph_release",
  "substrate_graph_complete",
  "checkpoint",
  "book_fulfil_submit",
  "store_listing_submit",
  "agentos_fs_write",
  "agentos_fs_move",
  "agentos_fs_remove",
  "agentos_exec",
  "mcp_call",
  "dap_stop",
  "mcp_tools",
  "a2a_send",
  "web_vercel_promote",
  "web_vercel_rollback",
  "infra_railway_redeploy",
  "skill_manage",
  "manage_skill",
  "harness_upsert",
  "harness_delete",
  "harness_refine",
  "harness_rollback",
  "app_tools_load",
  "actor_state_put",
  "actor_state_delete",
];

/** Second tranche: writes into host state that v1 does not expose. */
export const COSMO_SECOND_TRANCHE_TOOLS: readonly string[] = [
  "ast_edit",
  "substrate_solana_anchor_construct",
];

/** Degraded until a provider is configured host-side; never fake results. */
export const COSMO_DEGRADED_TOOLS: readonly string[] = ["web_search"];

/** Deferred in v1: no client, no panel, fail-closed at the client. */
export const COSMO_DEFERRED_TOOLS: readonly string[] = [
  "a2a_discover",
  "a2a_task",
  "actor_state_get",
  "actor_state_list",
  "book_asset_ingest",
  "book_catalogue_sync",
  "book_colouring_assemble",
  "book_fulfil_plan",
  "book_order_intake",
  "book_title_register",
  "harness_get",
  "harness_list",
  "infra_railway_logs",
  "infra_railway_status",
  "infra_railway_variable_names",
  "infra_tailscale_status",
  "infra_vps_units",
  "lead_bus_wait",
  "lead_render_prompt",
  "skill_view",
  "store_candidate_add",
  "store_listing_draft",
  "store_margin_evaluate",
  "store_provenance_record",
  "store_tags_set",
  "store_upsell_plan",
  "substrate_graph_heartbeat",
  "sys_design_artifact_get",
  "sys_events_query",
  "sys_index_query",
  "sys_lsp_diagnostics",
  "web_preview_check",
  "web_vercel_deployments",
];

/** Refused by standing owner rulings; never exposed and never reimplemented. */
export const COSMO_NEVER_EXPOSED_TOOLS: readonly string[] = ["omega_command", "qua_greptile_review"];

/** Total served roster the dispositions above classify exhaustively. */
export const COSMO_SERVED_TOOL_COUNT = 134;

const DISPOSITIONS = new Map<string, CosmoToolDisposition>();
for (const name of COSMO_READ_FIRST_TOOLS) DISPOSITIONS.set(name, "read-first");
for (const name of COSMO_APPROVAL_GATED_TOOLS) DISPOSITIONS.set(name, "approval-gated");
for (const name of COSMO_SECOND_TRANCHE_TOOLS) DISPOSITIONS.set(name, "second-tranche");
for (const name of COSMO_DEGRADED_TOOLS) DISPOSITIONS.set(name, "degraded");
for (const name of COSMO_DEFERRED_TOOLS) DISPOSITIONS.set(name, "deferred");

/** Every served tool name with a disposition (134 entries). */
export const COSMO_TOOL_DISPOSITIONS: ReadonlyMap<string, CosmoToolDisposition> = DISPOSITIONS;

export type CosmoToolClassification = CosmoToolDisposition | "never-exposed" | "unknown";

/** Classify a tool name. Anything not on the served roster is `unknown` and fails closed. */
export function classifyCosmoTool(name: string): CosmoToolClassification {
  if (COSMO_NEVER_EXPOSED_TOOLS.includes(name)) return "never-exposed";
  return DISPOSITIONS.get(name) ?? "unknown";
}

/** The v1 exposed surface: read-first tools plus approval-gated tools (behind approval). */
export function cosmoExposedTools(): readonly string[] {
  return [...COSMO_READ_FIRST_TOOLS, ...COSMO_APPROVAL_GATED_TOOLS];
}
