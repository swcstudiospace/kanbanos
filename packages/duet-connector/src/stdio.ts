import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { createDuetServer } from "./server.js";
import type { Catalog } from "./tools/catalog.js";

/** Serves the catalog over the process's stdin and stdout. Logs must go to stderr only. */
export function startStdio(catalog: Catalog): Promise<StdioServerHandle> {
  return Promise.resolve(serveStdio(() => createDuetServer(catalog)));
}
