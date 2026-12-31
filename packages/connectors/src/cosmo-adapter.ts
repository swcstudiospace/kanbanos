/**
 * Cosmo connector adapter: the generic submodule adapter (checkout, pin and runtime probes) with
 * the surface replaced by the v1 exposed tool roster (cosmo-roster.ts). Cosmo's tools are served
 * by the remote host, not by files in the checkout, so — unlike the other connectors — its slash
 * surface is derived from the dispositioned roster in code rather than from lock `codeCommands`
 * or markdown command directories. Approval-gated tools are listed with their gate stated in the
 * description; the client (cosmo-client.ts) enforces the gate per call.
 */

import { createConnectorAdapter, type AdapterDeps } from "./adapter.js";
import type { ConnectorAdapter, ConnectorManifest, ConnectorSlashCommand } from "./contract.js";
import {
  COSMO_APPROVAL_GATED_TOOLS,
  COSMO_READ_FIRST_TOOLS,
} from "./cosmo-roster.js";

export function cosmoSlashCommands(): ConnectorSlashCommand[] {
  const readFirst: ConnectorSlashCommand[] = COSMO_READ_FIRST_TOOLS.map((name) => ({
    name,
    description: `Cosmo tool ${name} (read-first)`,
    source: "code",
  }));
  const approvalGated: ConnectorSlashCommand[] = COSMO_APPROVAL_GATED_TOOLS.map((name) => ({
    name,
    description: `Cosmo tool ${name} (approval-gated: an explicit in-app approval action is required per call)`,
    source: "code",
  }));
  return [...readFirst, ...approvalGated];
}

export function createCosmoConnectorAdapter(
  manifest: ConnectorManifest,
  deps: AdapterDeps,
): ConnectorAdapter {
  const base = createConnectorAdapter(manifest, deps);
  return {
    manifest,
    probe: (context) => base.probe(context),
    surface: async () => ({ slashCommands: cosmoSlashCommands() }),
  };
}
