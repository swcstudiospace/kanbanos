import { describe, expect, it, vi } from "vitest";
import { createExampleSessionAccess } from "../src/kanbanos-protocol/mcp-ui/contract.example.js";
import { createMcpUiHandlers } from "../src/kanbanos-protocol/mcp-ui/handlers.js";
import { KanbanOSProtocolAgentServer } from "../src/kanbanos-protocol/server.js";

describe("MCP revocation eviction", () => {
  it("aborts the evicted session's in-flight MCP-UI tool call", async () => {
    const params = {
      sessionId: "evicted",
      pluginId: "p",
      serverName: "plugin:example-plugin:widget",
      instance: { runtimeId: "agent", generation: 1, token: "token", appIdentity: "a".repeat(64) },
      callId: "running",
      toolName: "test",
    };
    let finish!: (value: { content: [] }) => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let signal: AbortSignal | undefined;
    const access = createExampleSessionAccess();
    access.getToolVisibility = async () => ["app"];
    access.callTool = (_server, _tool, _args, options) => {
      signal = options?.signal;
      entered();
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const pending = createMcpUiHandlers().callTool(access, params);
    const rejected = expect(pending).rejects.toThrow();
    await started;

    const close = vi.fn(async () => {});
    const server = {
      context: { sessions: new Map([[params.sessionId, { app: { close } }]]) },
    };
    await expect(
      KanbanOSProtocolAgentServer.prototype.evictSessionForFailedMcpRevocation.call(
        server as unknown as KanbanOSProtocolAgentServer,
        params.sessionId,
      ),
    ).resolves.toBe(true);

    expect(signal?.aborted).toBe(true);
    finish({ content: [] });
    await rejected;
  });
});
