import { describe, expect, it, vi } from "vitest";

import {
  CosmoToolRefusedError,
  createCosmoClient,
  createHttpCosmoTransport,
  createUnavailableCosmoTransport,
  type CosmoTransport,
} from "../src/cosmo-client.js";

function fakeTransport(result: { ok: boolean; value?: unknown; error?: string } = { ok: true, value: { fine: true } }) {
  const call = vi.fn(async (_tool: string, _args: Readonly<Record<string, unknown>>) => result);
  const transport: CosmoTransport = { call };
  return { transport, call };
}

describe("cosmo client policy", () => {
  it("calls a read-first tool through the transport without adding an approval flag", async () => {
    const { transport, call } = fakeTransport();
    const client = createCosmoClient({ transport });
    await expect(client.callTool("qua_gates_run", { scope: "x" })).resolves.toEqual({
      state: "ok",
      tool: "qua_gates_run",
      value: { fine: true },
    });
    expect(call).toHaveBeenCalledWith("qua_gates_run", { scope: "x" });
  });

  it("refuses an approval-gated call without a per-call approval confirmation and never reaches the transport", async () => {
    const { transport, call } = fakeTransport();
    const client = createCosmoClient({ transport });
    await expect(client.callTool("checkpoint", {})).rejects.toBeInstanceOf(CosmoToolRefusedError);
    await expect(client.callTool("checkpoint", {})).rejects.toMatchObject({
      disposition: "approval-required",
    });
    expect(call).not.toHaveBeenCalled();
  });

  it("forwards approved:true only from the caller's approval confirmation", async () => {
    const { transport, call } = fakeTransport();
    const client = createCosmoClient({ transport });
    await client.callTool("checkpoint", { note: "n" }, { approval: { confirmed: true, source: "ui:approval-1" } });
    expect(call).toHaveBeenCalledWith("checkpoint", { note: "n", approved: true });
  });

  it("fails closed on deferred, second-tranche, never-exposed and unknown tools", async () => {
    const { transport, call } = fakeTransport();
    const client = createCosmoClient({ transport });
    for (const tool of ["sys_events_query", "ast_edit", "omega_command", "qua_greptile_review", "made_up_tool"]) {
      await expect(client.callTool(tool)).rejects.toBeInstanceOf(CosmoToolRefusedError);
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("surfaces web_search as degraded without sending it", async () => {
    const { transport, call } = fakeTransport();
    const client = createCosmoClient({ transport });
    const outcome = await client.callTool("web_search", { query: "x" });
    expect(outcome.state).toBe("degraded");
    expect(call).not.toHaveBeenCalled();
  });

  it("renders a host refusal as degraded with the host's reason", async () => {
    const { transport } = fakeTransport({ ok: false, error: "actors_not_configured" });
    const client = createCosmoClient({ transport });
    await expect(
      client.callTool("actor_state_put", {}, { approval: { confirmed: true, source: "ui:approval-2" } }),
    ).resolves.toEqual({ state: "degraded", tool: "actor_state_put", reason: "actors_not_configured" });
  });

  it("renders a transport failure as unavailable", async () => {
    const transport: CosmoTransport = {
      call: async () => {
        throw new Error("ssh tunnel closed");
      },
    };
    const client = createCosmoClient({ transport });
    await expect(client.callTool("lead_brief")).resolves.toEqual({
      state: "unavailable",
      tool: "lead_brief",
      reason: "ssh tunnel closed",
    });
  });

  it("the unavailable default transport reports honestly", async () => {
    const client = createCosmoClient({ transport: createUnavailableCosmoTransport() });
    const outcome = await client.callTool("lead_brief");
    expect(outcome.state).toBe("degraded");
  });
});

describe("cosmo HTTP transport", () => {
  it("speaks MCP tools/call with the caller-supplied bearer and parses the text content", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ result: { content: [{ type: "text", text: "{\"tools\":134}" }] } }),
    }));
    const transport = createHttpCosmoTransport({
      baseUrl: "http://127.0.0.1:4000/",
      token: "test-token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(transport.call("lead_roster_status", {})).resolves.toEqual({
      ok: true,
      value: { tools: 134 },
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe("http://127.0.0.1:4000/mcp");
    expect(init.headers.authorization).toBe("Bearer test-token");
    expect(JSON.parse(init.body)).toMatchObject({ method: "tools/call", params: { name: "lead_roster_status" } });
  });

  it("maps an MCP isError result to a refusal with the host's text", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: { isError: true, content: [{ type: "text", text: "paper mode" }] } }),
    }));
    const transport = createHttpCosmoTransport({
      baseUrl: "http://127.0.0.1:4000",
      token: "t",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(transport.call("book_fulfil_submit", { approved: true })).resolves.toEqual({
      ok: false,
      error: "paper mode",
    });
  });
});
