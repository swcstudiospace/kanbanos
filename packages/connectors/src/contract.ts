/**
 * Built-in connector contract.
 *
 * KanbanOS ships six connectors as git submodules under `connectors/`. They are registered at boot and
 * enabled by default, but each can be toggled by the user (slash command, env var, CLI flag or config):
 * a disabled connector stays registered, is never probed, and reports the `disabled` state with the source
 * of the toggle. Connectors are still not removable (they ship with the app). Health gates a connector's
 * capabilities, never application start.
 */

export const CONNECTOR_IDS = ["core", "swarm", "substrate", "ultrathink", "realm", "cosmo"] as const;
export type ConnectorId = (typeof CONNECTOR_IDS)[number];

/** Why a connector is not fully usable. `unavailable` and `degraded` always carry reasons. */
export type ConnectorState =
  | "starting"
  | "ready"
  | "degraded"
  | "unavailable"
  | "version_mismatch"
  | "disabled";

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
  /** Always false: connectors ship with the app and cannot be uninstalled (they can be toggled off). */
  readonly removable: false;
  /** Whether the connector starts enabled before any user override is applied. */
  readonly defaultEnabled: boolean;
  /** Whether the user may toggle the connector off. All six built-in connectors are toggleable. */
  readonly userToggleable: boolean;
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

/**
 * Machine-readable cause behind a non-ready state. `reasons` stays human text; consumers that must branch
 * (the toolkit protocol maps these to user-facing next steps) read `code` and never parse the text.
 */
export type ConnectorStatusCode =
  | "not-checked-out"
  | "incomplete-checkout"
  | "pin-mismatch"
  | "prerequisite-missing"
  | "prerequisite-partial"
  | "probe-failed"
  | "disabled";

export interface ConnectorStatus {
  readonly state: ConnectorState;
  /** Present on every non-ready, non-starting state. */
  readonly code?: ConnectorStatusCode;
  /** Who turned the connector off (`slash:/realm-off`, `env:...`); only on `disabled`. */
  readonly toggleSource?: string;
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
  | { readonly kind: "toggle_applied"; readonly id: ConnectorId; readonly enabled: boolean; readonly source: string }
  | { readonly kind: "toggle_refused"; readonly id: ConnectorId; readonly source: string }
  | { readonly kind: "unknown_connector_in_config"; readonly id: string; readonly source: string }
  | { readonly kind: "probe_failed"; readonly id: ConnectorId; readonly message: string }
  | { readonly kind: "probe_timeout"; readonly id: ConnectorId; readonly timeoutMs: number };

/** A user's persisted choice for one connector; absence means "use `defaultEnabled`". */
export interface ConnectorEnabledOverride {
  readonly enabled: boolean;
  /** Where the choice came from, e.g. `slash:/realm-off`, `env:KANBANOS_DISABLE_CONNECTORS`, `flag:--disable-connector`. */
  readonly source: string;
}

/** Effective enablement: a toggleable connector follows its override, otherwise `defaultEnabled`. */
export function resolveConnectorEnabled(
  manifest: Pick<ConnectorManifest, "defaultEnabled" | "userToggleable">,
  override: ConnectorEnabledOverride | undefined,
): boolean {
  if (override === undefined || !manifest.userToggleable) return manifest.defaultEnabled;
  return override.enabled;
}
