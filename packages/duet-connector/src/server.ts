import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import { redact } from "./redact.js";
import type { Catalog } from "./tools/catalog.js";
import { errorResult, type ToolResult } from "./tools/types.js";
import { validateInput, type ObjectSchema } from "./validate.js";

export const SERVER_NAME = "kanbanos-duet";
export const SERVER_VERSION = "0.1.0";

/** The schema shapes are checked when a tool is defined; the SDK wants its own nominal type. */
function asToolSchema(schema: Readonly<Record<string, unknown>>): Tool["inputSchema"] {
  return schema as unknown as Tool["inputSchema"];
}

function asCallResult(result: ToolResult): CallToolResult {
  return result as unknown as CallToolResult;
}

/**
 * Builds one MCP server over a catalog. The server is stateless: each request may build its own instance,
 * and every instance reads the same catalog.
 */
export function createDuetServer(catalog: Catalog): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", async () => {
    const listed = await catalog.list();
    const tools: Tool[] = listed.map(({ def, unavailable }) => ({
      name: def.name,
      description:
        unavailable === undefined
          ? def.description
          : `${def.description} Unavailable: ${unavailable}.`,
      inputSchema: asToolSchema(def.inputSchema),
      annotations: { readOnlyHint: def.readOnly, openWorldHint: false },
    }));
    return { tools };
  });

  server.setRequestHandler("tools/call", async (request) => {
    const name = request.params.name;
    const entry = await catalog.get(name);
    if (entry === undefined) {
      throw new ProtocolError(INVALID_PARAMS, `unknown tool: ${name}`);
    }
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    if (entry.unavailable !== undefined) {
      return asCallResult(errorResult(`${name} is unavailable: ${entry.unavailable}`));
    }
    if (entry.def.module !== "substrate") {
      const problem = validateInput(entry.def.inputSchema as ObjectSchema, args);
      if (problem !== undefined) return asCallResult(errorResult(problem));
    }
    try {
      return asCallResult(await entry.def.run(args, catalog.context));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const secrets = [catalog.context.config.substrateToken, catalog.context.config.bearerToken];
      return asCallResult(errorResult(`${name} failed: ${redact(message, secrets)}`));
    }
  });

  return server;
}
