import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { bearerMatches, createHttpApp } from "../src/http.js";
import { createCatalog } from "../src/tools/catalog.js";
import { fakeRun, textOf } from "./fixture.js";
import type { Server as HttpServer } from "node:http";

const TOKEN = "bearer-token-value";

describe("bearerMatches", () => {
  it("accepts the exact token in a Bearer header", () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  it("accepts the scheme in any case and trailing spaces", () => {
    expect(bearerMatches(`bearer ${TOKEN}  `, TOKEN)).toBe(true);
  });

  it("refuses a different token, a missing header and other shapes", () => {
    expect(bearerMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(bearerMatches(undefined, TOKEN)).toBe(false);
    expect(bearerMatches(`Basic ${TOKEN}`, TOKEN)).toBe(false);
    expect(bearerMatches("Bearer", TOKEN)).toBe(false);
    expect(bearerMatches(`Bearer ${TOKEN} extra`, TOKEN)).toBe(false);
  });
});

describe("HTTP front", () => {
  let http: HttpServer;
  let base: string;

  beforeEach(async () => {
    const catalog = createCatalog({ config: loadConfig({}), run: fakeRun(), substrate: undefined });
    http = createHttpApp({ token: TOKEN, catalog });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    const address = http.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  it("answers the health probe without a token", async () => {
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("returns 404 for any path other than /mcp", async () => {
    const response = await fetch(`${base}/elsewhere`);
    expect(response.status).toBe(404);
  });

  it("refuses /mcp without a bearer token", async () => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{}",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("refuses /mcp with a wrong bearer token", async () => {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer not-the-token",
      },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  it("serves a full MCP round trip to a client that holds the token", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(30);
      const result = await client.callTool({ name: "swarm_status", arguments: {} });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("unavailable");
    } finally {
      await client.close();
    }
  });

  it("refuses a client that presents the wrong token", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer not-the-token" } },
    });
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await expect(client.connect(transport)).rejects.toThrow();
    await client.close().catch(() => undefined);
  });
});
