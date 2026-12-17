/**
 * Built-in connector contract.
 *
 * KanbanOS ships five connectors as git submodules under `connectors/`. They are registered at boot and
 * cannot be disabled: the registry exposes no disable/unregister API, and configuration that tries to
 * disable one is ignored with a logged warning. "Non-disableable" is a product-integrity policy, not a
 * security boundary. Health gates a connector's capabilities, never application start.
 */

export const CONNECTOR_IDS = ["core", "swarm", "substrate", "ultrathink", "realm"] as const;
export type ConnectorId = (typeof CONNECTOR_IDS)[number];

/** Why a connector is not fully usable. `unavailable` and `degraded` always carry reasons. */
export type ConnectorState =
  | "starting"
  | "ready"
  | "degraded"
  | "unavailable"
  | "version_mismatch";

export type ConnectorRuntime = "python" | "bun" | "node";

/** Static facts about a pinned connector, loaded from `connectors/connectors.lock.json`. */
export interface ConnectorManifest {
  readonly id: ConnectorId;
  readonly displayName: string;
  /** Repo-relative submodule path, e.g. `connectors/core`. */
  readonly submodulePath: string;
  readonly url: string;
  /** Pinned gitlink commit. */
  readonly pinnedSha: string;
  readonly license: string;
  readonly runtimes: readonly ConnectorRuntime[];
  /** Per-runtime minimum versions (`"3.12"`); a runtime without an entry uses the global default. */
  readonly runtimeMinimums: Readonly<Partial<Record<ConnectorRuntime, string>>>;
  /** Always true: connectors are built in. */
  readonly builtin: true;
  /** Always false: connectors cannot be removed or disabled. */
  readonly removable: false;
  /** Path (relative to the submodule) whose presence proves the checkout is populated. */
  readonly checkoutMarker: string;
  /** Further paths (e.g. nested submodule content) that must exist for the checkout to count as complete. */
  readonly requiredPaths: readonly string[];
  /** Slash commands the connector registers in code, with the source file that proves each one. */
  readonly codeCommands: readonly CodeCommand[];
  /** Directories (relative to the submodule) of markdown slash commands (`<name>.md`). */
  readonly commandDirs: readonly string[];
}

export interface CodeCommand {
  readonly name: string;
  /** Path relative to the submodule containing the registration (checked by tests when present). */
  readonly source: string;
}

export interface ConnectorStatus {
  readonly state: ConnectorState;
  readonly version?: string;
  /** Human-readable causes, e.g. "python >= 3.11 not found". Empty only when `ready`. */
  readonly reasons: readonly string[];
  readonly remediation?: string;
  readonly checkedAt: string;
}

export interface ConnectorSlashCommand {
  readonly name: string;
  readonly description?: string;
  /** Origin of the surface entry: a manifest code command, or a markdown file in a command dir. */
  readonly source?: "code" | "markdown";
}

/** What a connector contributes to the host. Discovered from the checkout, not hand-maintained. */
export interface ConnectorSurface {
  readonly slashCommands: readonly ConnectorSlashCommand[];
}

export interface ProbeContext {
  /** Absolute repo root that contains the `connectors/` directory. */
  readonly repoRoot: string;
  readonly signal: AbortSignal;
}

export interface ConnectorAdapter {
  readonly manifest: ConnectorManifest;
  /** Must not throw for expected failures; the registry also isolates unexpected throws. */
  probe(ctx: ProbeContext): Promise<ConnectorStatus>;
  surface(ctx: ProbeContext): Promise<ConnectorSurface>;
}

export interface ConnectorSnapshotEntry {
  readonly manifest: ConnectorManifest;
  readonly status: ConnectorStatus;
  readonly surface: ConnectorSurface;
}

export type ConnectorSnapshot = Readonly<Record<ConnectorId, ConnectorSnapshotEntry>>;

export type ConnectorWarning =
  | { readonly kind: "disable_attempt_ignored"; readonly id: ConnectorId; readonly source: string }
  | { readonly kind: "unknown_connector_in_config"; readonly id: string; readonly source: string }
  | { readonly kind: "probe_failed"; readonly id: ConnectorId; readonly message: string }
  | { readonly kind: "probe_timeout"; readonly id: ConnectorId; readonly timeoutMs: number };
