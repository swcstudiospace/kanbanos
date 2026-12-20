/**
 * Dual-Harness Plugin Contract v1 — Realm-agnostic vocabulary.
 *
 * This module (and its siblings under `contract/`) holds the generic wrapper machinery
 * (manifest validation, sha256-canon-v1 fingerprint, discovered-schema validation,
 * envelope, receipts, events) with no Realm-specific import: Wave 4 extracts it for the
 * other four plugins. The Realm wrapper lives under `../realm/`.
 */
export const PLUGIN_CONTRACT_VERSION = "1.0.0";

export const PLUGIN_ERROR_CODES = [
  "BINDING_REQUIRED",
  "SURFACE_UNREACHABLE",
  "GATE_REFUSAL",
  "CAPABILITY_DRIFT",
  "VERSION_MISMATCH",
  "UPSTREAM_ERROR",
  "MALFORMED_RESULT",
  "PARKED_HITL",
  "BLOCKED_SURFACE_ATTEMPT",
  "DISABLE_ATTEMPT",
] as const;
export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number];

export const PLUGIN_HEALTH_STATES = [
  "REGISTERED",
  "READY",
  "SESSION_REQUIRED",
  "SURFACE_DOWN",
  "DISABLED",
] as const;
export type PluginHealth = (typeof PLUGIN_HEALTH_STATES)[number];

export type PluginLifecycleState = "DECLARED" | "REGISTERED" | "DISABLED";

export const PLUGIN_EVENT_CLASSES = [
  "health.changed",
  "capability.drift",
  "invocation.receipt",
  "lifecycle.attempt",
] as const;
export type PluginEventClass = (typeof PLUGIN_EVENT_CLASSES)[number];

export type FingerprintAlgorithm = "sha256-canon-v1";

export interface PluginBlockedSurface {
  readonly tool: string;
  readonly reason: string;
  readonly source: string;
  readonly enforcement: string;
}

export interface PluginManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly contract: {
    readonly version_range: string;
    readonly fingerprint_algorithm: FingerprintAlgorithm;
  };
  readonly surface: {
    readonly kind: string;
    readonly reference: string;
    readonly transports: readonly string[];
    readonly identity: { readonly host_label: string };
  };
  readonly capabilities: {
    readonly mode: string;
    readonly ttl_seconds: number;
    readonly on_drift: string;
    readonly pinned_tools: readonly string[];
  };
  readonly blocked_surfaces: readonly PluginBlockedSurface[];
  readonly health: {
    readonly session_required: boolean;
    readonly session_kind: string;
    readonly degraded_modes: readonly string[];
  };
  readonly events: {
    readonly emits: readonly string[];
    readonly subscribes: readonly string[];
  };
  readonly async_jobs: { readonly supported: boolean };
  readonly receipts: { readonly required: boolean; readonly fields: readonly string[] };
  readonly ownership: { readonly owned_record_classes: readonly string[] };
  readonly conformance: { readonly checklist: string; readonly last_run: string | null };
}

export interface DiscoveredTool {
  readonly name: string;
  readonly inputSchema: Record<string, unknown>;
  readonly title?: string;
  readonly description?: string;
}

export interface SurfaceCatalogue {
  readonly name: string;
  readonly version: string;
  readonly tools: readonly DiscoveredTool[];
}

export interface InvocationCaller {
  readonly harness: string;
  /** Caller-side identity recorded on the receipt only; never sent to the surface. */
  readonly identity?: string;
}

export interface InvocationRequest {
  readonly contract_version?: string;
  readonly plugin_id?: string;
  readonly correlation_id: string;
  readonly idempotency_key: string;
  readonly caller: InvocationCaller;
  readonly tool: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly deadline_ms?: number;
}

export type ReceiptOutcome = "ok" | "refused" | "parked";

export interface PluginReceipt {
  readonly correlation_id: string;
  readonly caller: InvocationCaller;
  readonly plugin_id: string;
  readonly tool: string;
  readonly outcome: ReceiptOutcome;
  readonly duration_ms: number;
  readonly error_code: PluginErrorCode | null;
  readonly detail: string | null;
}

export type PluginInvocationResult =
  | {
      readonly outcome: "ok";
      readonly tool: string;
      readonly value: unknown;
      readonly receipt: PluginReceipt;
    }
  | {
      readonly outcome: "refused";
      readonly tool: string;
      readonly code: PluginErrorCode;
      readonly detail?: string;
      readonly receipt: PluginReceipt;
    }
  | {
      readonly outcome: "parked";
      readonly tool: string;
      readonly code: "PARKED_HITL";
      readonly detail?: string;
      readonly receipt: PluginReceipt;
    };

export interface PluginEventEnvelope {
  readonly event_id: string;
  readonly plugin_id: string;
  readonly class: PluginEventClass;
  readonly correlation_id?: string;
  readonly emitted_at: string;
  /** Freshness stamp: the plugin's last refresh time. Consumers render stale past their bound. */
  readonly last_refresh_at: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface PluginSink {
  event?(event: PluginEventEnvelope): void;
  receipt?(receipt: PluginReceipt): void;
}

export interface PluginLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface HostContractDeclaration {
  readonly version: string;
  readonly supportedMajors: readonly number[];
}

export interface PluginHealthDetail {
  readonly health: PluginHealth;
  readonly reason: string;
  readonly fingerprint: string | null;
  readonly last_refresh_at: string | null;
}

export interface PluginDiscoveryRecord {
  readonly catalogue: SurfaceCatalogue;
  readonly fingerprint: string;
  readonly discoveredAt: string;
  readonly invocable: readonly string[];
  readonly blockedDiscovered: readonly string[];
  readonly unpinnedDiscovered: readonly string[];
  readonly missingPinned: readonly string[];
}
