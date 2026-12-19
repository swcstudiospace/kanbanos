/**
 * Maps connector health to the toolkit tool states shown to the user (specs/five-tools-boot-runtime.md).
 * The result is structurally the `KanbanOSToolkitToolEntry` wire type in `@kanbanos/shared`; this package stays
 * dependency-free, so the host validates the shape with the shared schema before it goes on the wire.
 *
 * The five toolkit tools are exactly the five built-in connectors (`core`, `swarm`, `substrate`, `ultrathink`,
 * `realm`), so the connector id is the tool id.
 */
import { CONNECTOR_IDS, type ConnectorId, type ConnectorSnapshot, type ConnectorSnapshotEntry, type ConnectorStatus } from "./contract.js";

export type ToolkitUnavailableReason =
  | "not-bundled"
  | "missing-prerequisite"
  | "credentials-missing"
  | "platform-unsupported"
  | "daemon-unreachable";

export type ToolkitToolState =
  | { readonly state: "idle" }
  | { readonly state: "starting" }
  | { readonly state: "ready" }
  | { readonly state: "unavailable"; readonly reason: ToolkitUnavailableReason; readonly prerequisite?: string }
  | { readonly state: "failed"; readonly reason: string; readonly retryable: boolean }
  | { readonly state: "disabled"; readonly source: string };

export interface ToolkitToolEntry {
  readonly id: ConnectorId;
  readonly status: ToolkitToolState;
  readonly version?: string;
  readonly checkedAt: string;
  readonly toggleable: boolean;
}

function firstReason(status: ConnectorStatus, fallback: string): string {
  return status.reasons[0] ?? fallback;
}

/**
 * `degraded` (some runtimes present, some missing) is reported as a missing prerequisite: the next step for the
 * user is the same install, and the connector's own health gating already limits what it exposes.
 * An `unavailable` status without a code is a probe that did not finish, so it is a retryable failure.
 */
export function toolkitStateFromConnectorStatus(status: ConnectorStatus): ToolkitToolState {
  switch (status.state) {
    case "ready":
      return { state: "ready" };
    case "starting":
      return { state: "starting" };
    case "disabled":
      return { state: "disabled", source: status.toggleSource ?? "default" };
    case "version_mismatch":
      return { state: "unavailable", reason: "not-bundled" };
    case "degraded":
      return { state: "unavailable", reason: "missing-prerequisite", prerequisite: firstReason(status, "runtime prerequisite") };
    case "unavailable":
      switch (status.code) {
        case "not-checked-out":
        case "incomplete-checkout":
        case "pin-mismatch":
          return { state: "unavailable", reason: "not-bundled" };
        case "prerequisite-missing":
        case "prerequisite-partial":
          return { state: "unavailable", reason: "missing-prerequisite", prerequisite: firstReason(status, "runtime prerequisite") };
        default:
          return { state: "failed", reason: firstReason(status, "connector probe failed"), retryable: true };
      }
  }
}

export function toolkitEntryFromConnector(entry: ConnectorSnapshotEntry): ToolkitToolEntry {
  return {
    id: entry.manifest.id,
    status: toolkitStateFromConnectorStatus(entry.status),
    ...(entry.status.version === undefined ? {} : { version: entry.status.version }),
    checkedAt: entry.status.checkedAt,
    toggleable: entry.manifest.userToggleable,
  };
}

/**
 * All five entries keyed by tool id. With no snapshot (the connectors root could not be resolved, e.g. a packaged
 * build without the `connectors/` tree) every tool is `unavailable: not-bundled`, never an error.
 */
export function toolkitEntriesFromSnapshot(
  snapshot: ConnectorSnapshot | undefined,
  now: Date,
): Record<ConnectorId, ToolkitToolEntry> {
  const checkedAt = now.toISOString();
  return Object.fromEntries(
    CONNECTOR_IDS.map((id) => [
      id,
      snapshot === undefined
        ? ({ id, status: { state: "unavailable", reason: "not-bundled" }, checkedAt, toggleable: true } satisfies ToolkitToolEntry)
        : toolkitEntryFromConnector(snapshot[id]),
    ]),
  ) as Record<ConnectorId, ToolkitToolEntry>;
}
