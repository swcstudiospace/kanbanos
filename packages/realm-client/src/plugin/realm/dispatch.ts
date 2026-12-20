import type { RealmCliClient, RealmToolCall } from "../../client.js";
import { isRealmRefusal } from "../../errors.js";
import { mapClientRefusal, mapSurfaceRefusal, type RefusalMapping } from "./taxonomy.js";
import { RealmTransportError, type RealmPluginTransport } from "./transport.js";

export interface DispatchContext {
  readonly transport: RealmPluginTransport;
  readonly client: RealmCliClient;
  readonly hostLabel: string;
}

export type DispatchResult =
  | { readonly outcome: "ok"; readonly value: unknown }
  | { readonly outcome: "refused"; readonly mapping: RefusalMapping };

export function mapThrown(ctx: DispatchContext, error: unknown): RefusalMapping {
  if (isRealmRefusal(error)) {
    if (error.code === "realm_unavailable" && error.cause instanceof RealmTransportError) {
      const cause = error.cause;
      return {
        code: "SURFACE_UNREACHABLE",
        health: "SURFACE_DOWN",
        detail: `realm_unavailable: ${cause.code}: ${cause.detail}`,
      };
    }
    return mapClientRefusal({
      code: error.code,
      ...(error.upstreamCode === undefined ? {} : { upstreamCode: error.upstreamCode }),
      message: error.message,
    });
  }
  if (error instanceof RealmTransportError) {
    if (error.kind === "binding") {
      return mapSurfaceRefusal({
        code: error.code,
        reason: error.detail,
        phase: "boot",
        hostLabel: ctx.hostLabel,
      });
    }
    return {
      code: "SURFACE_UNREACHABLE",
      health: "SURFACE_DOWN",
      detail: `${error.code}: ${error.detail}`,
    };
  }
  return {
    code: "UPSTREAM_ERROR",
    health: null,
    detail: error instanceof Error ? error.message : String(error),
  };
}

export async function dispatchRaw(
  ctx: DispatchContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<DispatchResult> {
  let outcome;
  try {
    outcome = await ctx.transport.callRaw(tool, args);
  } catch (error) {
    return { outcome: "refused", mapping: mapThrown(ctx, error) };
  }
  switch (outcome.outcome) {
    case "done":
      return { outcome: "ok", value: outcome.value };
    case "refused":
      return {
        outcome: "refused",
        mapping: mapSurfaceRefusal({
          code: outcome.code,
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
          phase: "invoke",
          hostLabel: ctx.hostLabel,
        }),
      };
    case "malformed":
      return {
        outcome: "refused",
        mapping: { code: "MALFORMED_RESULT", health: null, detail: outcome.detail },
      };
    case "parked":
      return {
        outcome: "refused",
        mapping: {
          code: "MALFORMED_RESULT",
          health: null,
          detail: outcome.detail ?? "unrecognised outcome shape (Realm v1 has no parked outcome)",
        },
      };
  }
}

export async function dispatchClientTool(
  ctx: DispatchContext,
  call: RealmToolCall,
): Promise<DispatchResult> {
  try {
    const outcome = await ctx.client.callTool(call);
    if (outcome.outcome === "done") return { outcome: "ok", value: outcome.value };
    const mapping =
      outcome.code === "malformed_tool_result"
        ? mapClientRefusal({ code: "malformed_tool_result", message: outcome.reason })
        : mapClientRefusal({
            code: "upstream_refused",
            upstreamCode: outcome.code,
            message: outcome.reason,
          });
    return { outcome: "refused", mapping };
  } catch (error) {
    return { outcome: "refused", mapping: mapThrown(ctx, error) };
  }
}
