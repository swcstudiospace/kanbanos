import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createDuetServer } from "./server.js";
import type { Catalog } from "./tools/catalog.js";

/**
 * Streamable HTTP front. Every /mcp request must carry `Authorization: Bearer <token>`. The comparison
 * hashes both sides first, so its timing does not depend on how much of the token matched.
 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MCP_PATH = "/mcp";

export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (header === undefined) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (match === null || match[1] === undefined) return false;
  const given = createHash("sha256").update(match[1]).digest();
  const wanted = createHash("sha256").update(expected).digest();
  return timingSafeEqual(given, wanted);
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(chunks.length === 0 ? undefined : Buffer.concat(chunks)));
    req.once("error", reject);
  });
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export interface HttpAppOptions {
  readonly token: string;
  readonly catalog: Catalog;
}

export function createHttpApp(options: HttpAppOptions): HttpServer {
  const handler = createMcpHandler(() => createDuetServer(options.catalog));

  return createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET" && path === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (path !== MCP_PATH) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (!bearerMatches(req.headers.authorization, options.token)) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
      const request = new Request(new URL(req.url ?? MCP_PATH, "http://localhost"), {
        method,
        headers: headersOf(req),
        ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
      });
      const response = await handler.fetch(request);
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(response.status, outHeaders);
      if (response.body !== null) {
        for await (const chunk of response.body) {
          res.write(chunk);
        }
      }
      res.end();
    })().catch((error: unknown) => {
      process.stderr.write(
        `duet-connector: request failed: ${error instanceof Error ? error.message : "unknown"}\n`,
      );
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: "internal error" }));
    });
  });
}
