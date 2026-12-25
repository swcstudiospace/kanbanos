import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/**
 * Upstream client for substrate-mcp. It connects lazily, drops a broken connection so the next call
 * reconnects, and bounds every call with a timeout. The bearer token is attached here and nowhere else.
 */
export interface UpstreamTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface SubstrateUpstream {
  listTools(): Promise<UpstreamTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export interface SubstrateUpstreamOptions {
  readonly url: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly clientVersion: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function createSubstrateUpstream(options: SubstrateUpstreamOptions): SubstrateUpstream {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let client: Client | undefined;
  let connecting: Promise<Client> | undefined;

  const connect = (): Promise<Client> => {
    if (client !== undefined) return Promise.resolve(client);
    connecting ??= (async () => {
      const transport = new StreamableHTTPClientTransport(new URL(options.url), {
        requestInit: { headers: { Authorization: `Bearer ${options.token}` } },
      });
      const next = new Client({ name: "kanbanos-duet-connector", version: options.clientVersion });
      await withTimeout(next.connect(transport), timeoutMs, "substrate-mcp connect");
      client = next;
      return next;
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  };

  const drop = async (): Promise<void> => {
    const current = client;
    client = undefined;
    if (current !== undefined) {
      await current.close().catch(() => undefined);
    }
  };

  const guarded = async <T>(label: string, call: (c: Client) => Promise<T>): Promise<T> => {
    try {
      const current = await connect();
      return await withTimeout(call(current), timeoutMs, label);
    } catch (error) {
      await drop();
      throw error;
    }
  };

  return {
    async listTools() {
      const result = await guarded("substrate-mcp tools/list", (c) => c.listTools());
      return result.tools.map((tool) => ({
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<
          string,
          unknown
        >,
      }));
    },
    async callTool(name, args) {
      return guarded(`substrate-mcp tools/call ${name}`, (c) =>
        c.callTool({ name, arguments: args }),
      );
    },
    async close() {
      await drop();
    },
  };
}
