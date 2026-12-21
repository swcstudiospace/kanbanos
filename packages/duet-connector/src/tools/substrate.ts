import { redact } from "../redact.js";
import type { UpstreamTool } from "../substrate.js";
import { errorResult, type ToolContext, type ToolDef, type ToolResult } from "./types.js";

/**
 * Substrate tools are proxied by name. Their schemas come from substrate-mcp's own tools/list, so this
 * file lists only which names Duet may reach and whether each one writes.
 */
export const SUBSTRATE_READ_TOOLS: readonly string[] = [
  "memory_brief",
  "memory_search",
  "memory_recall",
  "docs_search",
  "events_query",
  "events_verify",
  "graph_get",
  "graph_frontier",
  "graph_health",
  "coord_drift_scan",
  "coord_handoff_verify",
  "loop_health",
];

export const SUBSTRATE_WRITE_TOOLS: readonly string[] = [
  "events_emit",
  "graph_claim",
  "graph_heartbeat",
  "graph_release",
  "graph_complete",
  "coord_handoff",
  "memory_write",
  "htil_ask",
  "htil_answer",
];

const FALLBACK_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Passes substrate's result through, with secret values removed from every text block. */
function normalise(raw: unknown, secrets: readonly (string | undefined)[]): ToolResult {
  if (isRecord(raw) && Array.isArray(raw.content)) {
    const content = raw.content.map((item: unknown) =>
      isRecord(item) && typeof item.text === "string"
        ? { ...item, text: redact(item.text, secrets) }
        : item,
    );
    return { ...raw, content } as ToolResult;
  }
  return { content: [{ type: "text", text: redact(JSON.stringify(raw) ?? "null", secrets) }] };
}

/**
 * Builds one ToolDef per allowed substrate name. `upstream` is what substrate-mcp reported, or undefined
 * when it could not be reached; the tools stay listed either way and report the failure on call.
 */
export function substrateToolDefs(upstream: readonly UpstreamTool[] | undefined): ToolDef[] {
  const byName = new Map((upstream ?? []).map((tool) => [tool.name, tool] as const));
  const make = (name: string, readOnly: boolean): ToolDef => {
    const remote = byName.get(name);
    const kind = readOnly ? "Reads only." : "Write: changes shared substrate state.";
    return {
      name,
      module: "substrate",
      description: `${remote?.description ?? `Substrate tool ${name}.`} ${kind}`.trim(),
      inputSchema: remote?.inputSchema ?? FALLBACK_SCHEMA,
      readOnly,
      unavailableReason: (ctx: ToolContext) =>
        ctx.substrate === undefined ? "SUBSTRATE_TOKEN is not set" : undefined,
      run: async (input, ctx): Promise<ToolResult> => {
        if (ctx.substrate === undefined) return errorResult("SUBSTRATE_TOKEN is not set");
        const secrets = [ctx.config.substrateToken, ctx.config.bearerToken];
        try {
          return normalise(await ctx.substrate.callTool(name, input), secrets);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return errorResult(`substrate-mcp call failed: ${redact(message, secrets)}`);
        }
      },
    };
  };
  return [
    ...SUBSTRATE_READ_TOOLS.map((name) => make(name, true)),
    ...SUBSTRATE_WRITE_TOOLS.map((name) => make(name, false)),
  ];
}
