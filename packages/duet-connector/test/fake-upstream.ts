import { createServer, type Server as HttpServer } from "node:http";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";

/**
 * A stand-in for substrate-mcp: a streamable HTTP MCP server that accepts one bearer token and offers a
 * single `echo` tool. It records every Authorization header it receives, so a test can check the token
 * is sent to the upstream and only there.
 */
export interface FakeUpstream {
  readonly url: string;
  readonly authorizations: string[];
  close(): Promise<void>;
}

function upstreamServer(): Server {
  const server = new Server(
    { name: "fake-substrate", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      {
        name: "echo",
        description: "Echo the text back.",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    ],
  }));
  server.setRequestHandler("tools/call", async (request) => {
    const args = (request.params.arguments ?? {}) as { text?: unknown };
    return { content: [{ type: "text", text: `echo:${String(args.text)}` }] };
  });
  return server;
}

export async function startFakeUpstream(token: string): Promise<FakeUpstream> {
  const handler = createMcpHandler(() => upstreamServer());
  const authorizations: string[] = [];
  const http: HttpServer = createServer((req, res) => {
    void (async () => {
      const auth = req.headers.authorization ?? "";
      authorizations.push(auth);
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
      }
      const body = chunks.length === 0 ? undefined : new Uint8Array(Buffer.concat(chunks));
      const response = await handler.fetch(
        new Request(new URL(req.url ?? "/", "http://127.0.0.1"), {
          method: req.method ?? "GET",
          headers,
          ...(body !== undefined ? { body } : {}),
        }),
      );
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(response.status, outHeaders);
      if (response.body !== null) {
        for await (const chunk of response.body) res.write(chunk);
      }
      res.end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  const address = http.address();
  if (address === null || typeof address === "string") throw new Error("fake upstream has no port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    authorizations,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}
