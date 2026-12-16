# USSR S2 Enumeration Addendum — agent-swarm handlers (sampled 2026-12-14)

Method: grep `^def [a-z]` over /root/src/repos/agent-swarm/swarm/tools/ (38 files, 2 pages; middle files a07–a17 enumberated in completion pass below). Pattern: `def <tool>(payload) -> ...` per agent file aNN_tools.py. Authoritative registry remains agents.json registered_tools — host completes exact name list from there.

Sampled handlers (first ≤10/file shown by grep cap):

- a01: dag_blocked, gate_coverage, rework_bound, dispatch_batch, budget_guard
- a02: invest_score, ambiguity_scan, story_duplicates, wsjf_rank, criteria_testability, traceability_coverage, change_impact, nfr_coverage, pii_scan, clarification_window
- a03: semver_bump, field_breaks, layer_violations, cycle_check, c4_fanout, adr_transition, nfr_budget, nfr_allocation, breaking_readiness, adr_supersession
- a04: token_name_check, target_size_check, scale_monotonic_check, spacing_scale_check, state_coverage_check, focus_contrast_check, motion_duration_check, breakpoint_order_check, token_semver_impact, spec_completeness_check
- a05: openapi_path_params, route_collision, method_status_check, semver_range_class, license_allowlist_check, coverage_delta, acceptance_coverage, perf_regression, dependency_class, route_auth_coverage
- a06: fe*heading_sequence_check, fe_alt_text_check, fe*\* (elided)
- a18: sbom_diff, slsa_level, provenance_match, signature_policy, vex_apply, pin_audit, license_policy
- a19: schema_compat, cloudevents_check, asyncapi_lint, partition_plan, lag_assessment, retry_schedule, dlq_coverage, idempotency_window, ordering_check, function_sizing
- a20: unit_cost, rightsize, commitment_coverage, budget_burn, spend_anomaly, tag_coverage, idle_resources, storage_tiering, egress_cost, spot_suitability
- a21: version_skew, deprecated_api_scan, nodepool_capacity, upgrade_plan, drain_feasibility, etcd_health, autoscaler_sanity, cert_expiry, quota_fit, addon_compatibility
- a22: kustomize_check, helm_values_drift, app_sync_policy, appset_check, sync_wave_check, prune_risk, rollout_check, canary_verdict, promotion_gate, drift_classify
- a23: authz_lint, mtls_coverage, traffic_split, destination_policy, gateway_api_check, netpol_coverage, netpol_reachability, retry_amplification, timeout_hierarchy, dns_ndots
- a24: pss_check, rbac_risk_scan, rbac_effective_access, admission_policy_lint, cis_score, secret_exposure_check, sa_token_audit, image_admission_check, runtime_rule_lint, tenant_isolation_check
- a25: pdb_check, spread_check, probe_check, backup_coverage, restore_rto, chaos_spec_check, fmea_rpn, chaos_budget_gate, shutdown_check
- shared_handover.py: handover_write, handover_read, handover_validate, handover_bundle, handover_verify, handover_receipt, artifact_digest, artifact_check, dod_check, open_findings
- shared_pool.py: verdict, toolchain, check_plan, git_head
- shared_runtime.py: status_report, scratchpad_put, scratchpad_get, escalate, escalation_owner, cancel_check, log_emit, route_check
- support.py: infrastructure helpers only (respond, invoke_bounded, caller_scope...) — not tools.

Completion pass (a07–a17):

- a07: data_destructive_ddl_scan, data_not_null_default_check, data_index_name_check, data_fk_cycle_check, data_pii_tag_coverage, data_contract_field_compat, data_row_count_reconcile, data_migration_version_order, data_reversible_pair_check, data_lock_risk_scan
- a08: flaky_classify, criteria_coverage, mutation_gate, runtime_p95, skip_ratio, defect_escape_rate, retry_budget, name_convention, tier_plan, finding_shape_check
- a09: sensitive_paths, auto_approve_check, review_latency_p95, severity_histogram, false_approve_rate, comment_density, test_pairing, unresolved_threads, risk_tier, verdict_shape
- a10: credential_scan, cvss_band, dependency_age, license_risk, tls_min_version, header_presence, kev_match_count, sbom_summary, finding_dedup, allowlist_check
- a11: env_tier, change_gate, drift_count, cost_overrun, image_tag_check, freeze_window, provenance_gate, deploy_gate (+truncated)
- a12/a13/a14: elided in grep output — host completes from agents.json
- a15: docs_conventional_groups, docs_api_endpoint_coverage, docs_flesch_grade, docs_stale_doc_age, docs_runbook_verified_ratio, docs_adr_render_coverage, docs_runbook_schema_check
- a16: twelve_factor_audit, composite_availability, dr_feasibility, data_residency, landing_zone_lint, wellarch_scorecard, blast_radius, cell_capacity, cidr_plan, managed_vs_self_hosted
- a17: catalog_lint, template_params_check, composition_diff, claim_validate, maturity_scorecard, dora_bands, catalog_graph, ephemeral_env_policy, quota_fit, golden_path_coverage

WRITE-tier tools exist in agents.json (7+ sampled at lines 619..4287; full WRITE set pinned by tests per agent-swarm AGENTS.md EXPECTED_SHARED_WRITE) — deny-by-default at registration (Wave 5 framework).

Also located: claude-ultrathink/bin/{ultrathink, ultrathink-ship, ultrathink-init, ultrathink-mcp, ultrathink-adapter, ultrathink-connector, ultrathink-kb, ultrathink-review, ultrathink-grokbot, ultrathink-runtime-install, run-bun} (host-executable only); oh-my-pi packages/catalog/src/{models.json, discovery/, provider-models/, model-manager.ts} = model-discovery port source.
