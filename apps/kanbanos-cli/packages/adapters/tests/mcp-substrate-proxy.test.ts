import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createUnixSocketFetch } from "../src/mcp/network.js";

it.skipIf(process.platform === "win32")(
  "reaches a unix-socket MCP server without adding a credential",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "kbn-mcp-"));
    const socketPath = join(directory, "mcp.sock");
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const response = await createUnixSocketFetch(socketPath)(
        "http://localhost/substrate-mcp/id",
        { method: "POST", body: "{}" },
      );
      expect(await response.text()).toBe("ok");
      expect(seen).toEqual(["POST /substrate-mcp/id undefined"]);
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
