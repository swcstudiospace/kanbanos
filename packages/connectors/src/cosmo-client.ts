/**
 * Cosmo connector client: calls the Cosmo host's served tools under the Wave 5 dispositions
 * (cosmo-roster.ts; .planning/phases/04-continuum-cosmo-patterns/04-CENSUS.md §5).
 *
 * Boundary rules, all enforced here and covered by cosmo-client.test.ts:
 * - Allowlist only. A name that is deferred, second-tranche, never-exposed or not on the served
 *   roster is refused before the transport is touched — there is no generic proxy-through.
 * - Approvals are never pre-asserted. An approval-gated tool can only be called with an explicit
 *   per-call approval confirmation supplied by the caller (the in-app approval action); only then
 *   is `approved: true` forwarded to the host. Without it the call is refused and the transport
 *   is never reached.
 * - Host refusals (including paper-mode refusals and `actors_not_configured`) surface as
 *   `degraded` with the host's reason; transport failures surface as `unavailable`. Neither is
 *   retried around or hidden.
 * - The host binds the estate server's loopback only and its bearer token lives on the server;
 *   no credential is stored in the app, a settings file or a log by this module. The HTTP
 *   transport takes its token from the caller at runtime (e.g. over an SSH tunnel to the server),
 *   and the default transport is honestly unavailable until one is wired.
 */

import {
  classifyCosmoTool,
  cosmoExposedTools,
  type CosmoToolDisposition,
} from "./cosmo-roster.js";

export interface CosmoTransportResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

/** One call across the transport boundary. Implementations speak the host's MCP tools/call. */
export interface CosmoTransport {
  call(tool: string, args: Readonly<Record<string, unknown>>): Promise<CosmoTransportResult>;
}

/**
 * An explicit in-app approval action for exactly one approval-gated call. The connector cannot
 * mint this; only the approval UI flow supplies it, per call.
 */
export interface CosmoApprovalConfirmation {
  readonly confirmed: true;
  /** Where the approval came from (e.g. the approval card/action id), recorded for the audit trail. */
  readonly source: string;
}

export interface CosmoCallOptions {
  readonly approval?: CosmoApprovalConfirmation;
}

export type CosmoCallOutcome =
  | { readonly state: "ok"; readonly tool: string; readonly value: unknown }
  | { readonly state: "degraded" | "unavailable"; readonly tool: string; readonly reason: string };

/** A policy refusal: the call was never sent. Distinct from a host-side degraded/unavailable. */
export class CosmoToolRefusedError extends Error {
  readonly tool: string;
  readonly disposition: CosmoToolDisposition | "never-exposed" | "unknown" | "approval-required";
  constructor(
    tool: string,
    disposition: CosmoToolRefusedError["disposition"],
    message: string,
  ) {
    super(message);
    this.name = "CosmoToolRefusedError";
    this.tool = tool;
    this.disposition = disposition;
  }
}

export interface CosmoClient {
  /** Tools exposed in v1 (read-first + approval-gated). */
  listExposedTools(): readonly string[];
  callTool(
    tool: string,
    args?: Readonly<Record<string, unknown>>,
    options?: CosmoCallOptions,
  ): Promise<CosmoCallOutcome>;
}

export function createCosmoClient(deps: { readonly transport: CosmoTransport }): CosmoClient {
  const { transport } = deps;
  return {
    listExposedTools: () => cosmoExposedTools(),
    async callTool(tool, args = {}, options = {}) {
      const disposition = classifyCosmoTool(tool);
      switch (disposition) {
        case "never-exposed":
          throw new CosmoToolRefusedError(
            tool,
            disposition,
            `cosmo tool "${tool}" is never exposed (standing owner ruling)`,
          );
        case "unknown":
          throw new CosmoToolRefusedError(
            tool,
            disposition,
            `cosmo tool "${tool}" is not on the served roster; failing closed`,
          );
        case "deferred":
          throw new CosmoToolRefusedError(
            tool,
            disposition,
            `cosmo tool "${tool}" is deferred in v1; failing closed`,
          );
        case "second-tranche":
          throw new CosmoToolRefusedError(
            tool,
            disposition,
            `cosmo tool "${tool}" is second-tranche; not exposed in v1`,
          );
        case "degraded":
          // web_search: no search provider is configured host-side. Surface the degraded state;
          // never send the call and never fabricate results.
          return {
            state: "degraded",
            tool,
            reason: "no search provider is configured on the Cosmo host",
          };
        case "approval-gated": {
          if (options.approval?.confirmed !== true) {
            throw new CosmoToolRefusedError(
              tool,
              "approval-required",
              `cosmo tool "${tool}" requires an explicit in-app approval action for this call`,
            );
          }
          // The approval flag is forwarded from the caller's per-call confirmation only; the
          // connector never asserts it on its own.
          return send(transport, tool, { ...args, approved: true });
        }
        case "read-first":
          return send(transport, tool, args);
      }
    },
  };
}

async function send(
  transport: CosmoTransport,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): Promise<CosmoCallOutcome> {
  let result: CosmoTransportResult;
  try {
    result = await transport.call(tool, args);
  } catch (error) {
    return {
      state: "unavailable",
      tool,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!result.ok) {
    // A host refusal (paper mode, not-configured backends, auth) renders as degraded with the
    // host's reason — never retried around.
    return { state: "degraded", tool, reason: result.error ?? "cosmo host refused the call" };
  }
  return { state: "ok", tool, value: result.value };
}

/** Default transport: no boundary wired yet, so every call is honestly unavailable. */
export function createUnavailableCosmoTransport(
  reason = "cosmo transport is not configured in this build",
): CosmoTransport {
  return {
    async call() {
      return { ok: false, error: reason };
    },
  };
}

export interface HttpCosmoTransportDeps {
  /** Loopback or tunnel endpoint of the Cosmo host, e.g. http://127.0.0.1:4000. */
  readonly baseUrl: string;
  /** Bearer token, supplied at runtime by the caller; never persisted by this module. */
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * MCP-over-HTTP transport for the Cosmo host (`POST /mcp`, JSON-RPC `tools/call`). The host binds
 * the estate server's loopback only, so reaching it is the caller's concern (e.g. an SSH tunnel);
 * this transport just speaks the protocol and forwards the caller-supplied token per request.
 */
export function createHttpCosmoTransport(deps: HttpCosmoTransportDeps): CosmoTransport {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const baseUrl = deps.baseUrl.replace(/\/$/, "");
  let nextId = 1;
  return {
    async call(tool, args) {
      const response = await fetchImpl(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${deps.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
      });
      if (!response.ok) {
        return { ok: false, error: `cosmo host HTTP ${response.status}` };
      }
      const payload = (await response.json()) as {
        result?: { content?: { type: string; text?: string }[]; isError?: boolean };
        error?: { message?: string };
      };
      if (payload.error !== undefined) {
        return { ok: false, error: payload.error.message ?? "cosmo host returned an error" };
      }
      const result = payload.result ?? {};
      const text = (result.content ?? [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("\n");
      if (result.isError === true) return { ok: false, error: text || "cosmo host refused the call" };
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch {
        return { ok: true, value: text };
      }
    },
  };
}
