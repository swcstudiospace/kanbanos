import type { DuetConfig } from "../config.js";
import type { ProcessRunner } from "../exec.js";
import type { SubstrateUpstream } from "../substrate.js";

export type Module = "substrate" | "swarm" | "core";

export interface TextContent {
  readonly type: "text";
  readonly text: string;
}

export interface ToolResult {
  readonly [key: string]: unknown;
  readonly content: TextContent[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface ToolContext {
  readonly config: DuetConfig;
  readonly run: ProcessRunner;
  readonly substrate: SubstrateUpstream | undefined;
}

export interface ToolDef {
  readonly name: string;
  readonly module: Module;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
  /** Returns a reason when the tool cannot run in this configuration, otherwise undefined. */
  readonly unavailableReason: (ctx: ToolContext) => string | undefined;
  readonly run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export function errorResult(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}
