// Phase 8 / H1（SPE-52305）场景证据：onboarding endpoint 保存、toolkit 开关快照、看板列移动的 Linear 状态意图。
// 本包是 Computer Use 占位包，没有 onboarding 表单 / 设置页 / 看板的 UI 表面；以下场景对准这些表面背后的
// 既有接缝（与现有 toolkit-protocol / muse-bridge-port 测试同款 fake 端口与 stub fetch），
// cua-placeholder 项目不在 PR CI 的 test job 内（ci.yml test 只跑 architecture+engineering），
// 故本文件与 bootstrap-dist-exports.test.ts 是本地/聚合运行覆盖，而非 CI 门禁覆盖；
// dist 导出断言在 PR CI 中不执行，缺失/损坏的 dist 靠本地运行发现。
import { describe, expect, it } from "vitest";
import { classifyProviderLoginRule } from "@kanbanos/shared/providerLoginRules";
import {
  createMuseBridgePort,
  MUSE_BRIDGE_ENDPOINT_KEY,
  MUSE_BRIDGE_TOKEN_KEY,
  MUSE_BRIDGE_VERIFIED_AT_KEY,
  type MuseBridgeCredentialStore,
  type MuseBridgeFetch,
} from "@kanbanos/bootstrap/muse-bridge-port";
import {
  getToolkitSnapshot,
  toggleToolkitTool,
} from "@kanbanos/bootstrap/kanbanos-protocol/toolkit";
import type {
  KanbanOSProtocolAgentServerContext,
  KanbanOSProtocolToolkitPort,
} from "@kanbanos/bootstrap/kanbanos-protocol/server-types";
import {
  CONNECTOR_IDS,
  type ConnectorId,
  type ConnectorManifest,
  type ConnectorSnapshot,
  type ConnectorSnapshotEntry,
  type ConnectorStatus,
} from "@kanbanos/connectors";
import { moveLinkedLinearIssues } from "@kanbanos/ui/board/linearIssueMove";
import { moveLinkedTaskIssues } from "@kanbanos/ui/board/notionIssueMove";

// ── (a) onboarding：本地 keyless 供应商无需凭据，endpoint 字段保存 ─────────────────────

describe("onboarding 本地 keyless：分类为 keyless，端点字段经连接端口保存", () => {
  it("login.kind=none 或 allowsMissingApiKey 的供应商归类 keyless（本地模型、无需密钥）", () => {
    expect(classifyProviderLoginRule({ login: { kind: "none" } })).toEqual({
      flow: "keyless",
      hooks: [],
    });
    expect(classifyProviderLoginRule({ login: null, allowsMissingApiKey: true })).toEqual({
      flow: "keyless",
      hooks: [],
    });
    // 反例：普通 api-key 供应商不归类 keyless，仍需凭据流程。
    expect(classifyProviderLoginRule({ login: { kind: "api-key" } }).flow).not.toBe("keyless");
  });

  it("onboarding 桥接表单的 endpoint 字段：trim 后校验通过即写入凭据库，status 读回已保存端点", async () => {
    const entries: Record<string, string | null> = {};
    const store: MuseBridgeCredentialStore = {
      async loadMany(keys) {
        const out: Record<string, string | null> = {};
        for (const key of keys) out[key] = entries[key] ?? null;
        return out;
      },
      async updateMany(next) {
        for (const [key, value] of Object.entries(next)) entries[key] = value;
      },
    };
    const seen: Array<{ url: string; authorization?: string }> = [];
    // 生产侧传普通对象 header；读取时同时兼容 Headers 实例与数组形式，避免断言被传参形态绑架。
    const authorizationOf = (headers: RequestInit["headers"]): string | undefined => {
      if (headers instanceof Headers) return headers.get("authorization") ?? undefined;
      if (Array.isArray(headers)) return headers.find(([name]) => name.toLowerCase() === "authorization")?.[1];
      return new Headers(headers).get("authorization") ?? undefined;
    };
    const fetchFn: MuseBridgeFetch = async (url, init) => {
      seen.push({ url, authorization: authorizationOf(init?.headers) });
      return new Response(null, { status: 200 });
    };
    const port = createMuseBridgePort({
      store,
      fetchFn,
      now: () => Date.parse("2026-12-22T00:00:00.000Z"),
    });

    const token = "local-bridge-token-for-test";
    const result = await port.connect({
      token: `  ${token}  `,
      endpoint: "  https://local.example.test/bridge  ",
    });

    expect(result.ok).toBe(true);
    // 端点字段已保存（trim 后），token 只落凭据库、不进结果文本。
    expect(entries[MUSE_BRIDGE_ENDPOINT_KEY]).toBe("https://local.example.test/bridge");
    expect(entries[MUSE_BRIDGE_TOKEN_KEY]).toBe(token);
    expect(entries[MUSE_BRIDGE_VERIFIED_AT_KEY]).toBe("2026-12-22T00:00:00.000Z");
    expect(JSON.stringify(result)).not.toContain(token);
    expect(seen).toEqual([
      { url: "https://local.example.test/bridge", authorization: `Bearer ${token}` },
    ]);
    // 再次打开表单时 status 读回已保存端点（endpoint 字段「保存」的用户可见面）。
    const status = await port.status();
    expect(status).toMatchObject({
      connected: true,
      endpoint: "https://local.example.test/bridge",
      verifiedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(JSON.stringify(status)).not.toContain(token);
  });

  it("含 userinfo 的 endpoint 被拒且不落库、不发请求", async () => {
    const entries: Record<string, string | null> = {};
    let fetchCalls = 0;
    const port = createMuseBridgePort({
      store: {
        async loadMany(keys) {
          const out: Record<string, string | null> = {};
          for (const key of keys) out[key] = entries[key] ?? null;
          return out;
        },
        async updateMany(next) {
          for (const [key, value] of Object.entries(next)) entries[key] = value;
        },
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      },
    });
    const result = await port.connect({
      token: "local-bridge-token-for-test",
      endpoint: "https://user:pass@local.example.test/bridge",
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid_endpoint" });
    expect(fetchCalls).toBe(0);
    expect(entries[MUSE_BRIDGE_ENDPOINT_KEY]).toBeUndefined();
    expect(entries[MUSE_BRIDGE_TOKEN_KEY]).toBeUndefined();
  });

  it("校验未通过不落库：非 200、网络失败、空 token、非 http(s)/ws(s) 端点都拒绝且 endpoint/token 不保存", async () => {
    const makePort = (fetchFn: MuseBridgeFetch) => {
      const entries: Record<string, string | null> = {};
      const port = createMuseBridgePort({
        store: {
          async loadMany(keys) {
            const out: Record<string, string | null> = {};
            for (const key of keys) out[key] = entries[key] ?? null;
            return out;
          },
          async updateMany(next) {
            for (const [key, value] of Object.entries(next)) entries[key] = value;
          },
        },
        fetchFn,
      });
      return { entries, port };
    };
    const endpoint = "https://local.example.test/bridge";
    // 非 200：401/403 → token_rejected，其余 → unexpected_response；先存 endpoint 再校验的回归会在此被抓到。
    for (const [status, reason] of [
      [401, "token_rejected"],
      [403, "token_rejected"],
      [500, "unexpected_response"],
    ] as const) {
      const { entries, port } = makePort(async () => new Response(null, { status }));
      await expect(port.connect({ token: "tok", endpoint })).resolves.toMatchObject({ ok: false, reason });
      expect(entries).toEqual({});
    }
    // 网络失败 → unreachable，不落库。
    const down = makePort(async () => {
      throw new Error("network down");
    });
    await expect(down.port.connect({ token: "tok", endpoint })).resolves.toMatchObject({
      ok: false,
      reason: "unreachable",
    });
    expect(down.entries).toEqual({});
    // 空 token 与非 http(s)/ws(s) 端点在发请求前拒绝。
    let fetchCalls = 0;
    const guarded = makePort(async () => {
      fetchCalls += 1;
      return new Response(null, { status: 200 });
    });
    await expect(guarded.port.connect({ token: "   ", endpoint })).resolves.toMatchObject({
      ok: false,
      reason: "token_rejected",
    });
    await expect(guarded.port.connect({ token: "tok", endpoint: "ftp://local.example.test/bridge" })).resolves.toMatchObject({
      ok: false,
      reason: "invalid_endpoint",
    });
    expect(fetchCalls).toBe(0);
    expect(guarded.entries).toEqual({});
  });
});

// ── (b) toolkit toggle：开关后 snapshot 反映新状态 ─────────────────────────────────────

const CHECKED_AT = "2026-12-22T00:00:00.000Z";

function connectorStatus(state: ConnectorStatus["state"], patch: Partial<ConnectorStatus> = {}): ConnectorStatus {
  return { state, reasons: [], checkedAt: CHECKED_AT, ...patch };
}

function connectorManifest(id: ConnectorId): ConnectorManifest {
  return {
    id,
    displayName: id,
    submodulePath: `connectors/${id}`,
    url: "",
    pinnedSha: "",
    license: "",
    runtimes: [],
    runtimeMinimums: {},
    builtin: true,
    removable: false,
    defaultEnabled: true,
    userToggleable: true,
    checkoutMarker: "",
    requiredPaths: [],
    codeCommands: [],
    commandDirs: [],
  };
}

describe("toolkit toggle snapshot reflects state", () => {
  it("关掉一个工具后 snapshot 立即报 disabled（带来源），再开启恢复 ready，其余工具不受影响", async () => {
    // 有状态的 fake toolkit 端口：与生产入口同一契约（toggle 后返回新快照）。
    // toggleSource 是 ConnectorStatus 的真实字段（packages/connectors contract），
    // 快照里的 source 是 ToolkitToolState 的真实字段（toolkit-state 的 disabled 映射）；
    // 这里存 toggle 收到的 source 参数本身而非写死，生产侧若不透传 source 则断言必失败。
    const enabled = new Map<ConnectorId, boolean>(CONNECTOR_IDS.map((id) => [id, true]));
    const toggleSources = new Map<ConnectorId, string>();
    const snapshotWith = (): ConnectorSnapshot => {
      const entries = CONNECTOR_IDS.map((id): [ConnectorId, ConnectorSnapshotEntry] => [
        id,
        {
          manifest: connectorManifest(id),
          status: enabled.get(id)
            ? connectorStatus("ready")
            : connectorStatus("disabled", { code: "disabled", toggleSource: toggleSources.get(id) }),
          surface: { slashCommands: [] },
        },
      ]);
      return Object.fromEntries(entries) as ConnectorSnapshot;
    };
    const port: KanbanOSProtocolToolkitPort = {
      snapshot: async () => snapshotWith(),
      toggle: async (id, next, source) => {
        enabled.set(id, next);
        if (next) toggleSources.delete(id);
        else toggleSources.set(id, source);
        return snapshotWith();
      },
    };
    const context = { toolkit: port } as KanbanOSProtocolAgentServerContext;

    const before = await getToolkitSnapshot(context, {});
    expect(before.tools.swarm.status).toEqual({ state: "ready" });

    const off = await toggleToolkitTool(context, { tool: "swarm", enabled: false, source: "ui:settings" });
    expect(off).toMatchObject({
      applied: true,
      entry: { id: "swarm", status: { state: "disabled", source: "ui:settings" } },
    });

    const afterOff = await getToolkitSnapshot(context, {});
    expect(afterOff.tools.swarm.status).toEqual({ state: "disabled", source: "ui:settings" });
    expect(afterOff.tools.core.status).toEqual({ state: "ready" });
    expect(afterOff.tools.realm.status).toEqual({ state: "ready" });

    const on = await toggleToolkitTool(context, { tool: "swarm", enabled: true, source: "ui:settings" });
    expect(on).toMatchObject({ applied: true, entry: { id: "swarm", status: { state: "ready" } } });
    const afterOn = await getToolkitSnapshot(context, {});
    expect(afterOn.tools.swarm.status).toEqual({ state: "ready" });
  });
});

// ── (c) board column move → mapped Linear state intent（stub fetch 于既有 fetchImpl 接缝）──

interface RecordedLinearCall {
  readonly kind: "state-query" | "issue-update";
  readonly operationName?: string;
  readonly variables: Record<string, unknown>;
  readonly authorization?: string;
}

function stubLinearFetch(states: Array<{ id: string; name: string }>): {
  calls: RecordedLinearCall[];
  fetchImpl: typeof fetch;
} {
  const calls: RecordedLinearCall[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      operationName?: string;
      variables?: Record<string, unknown>;
    };
    const authorization = new Headers(init?.headers).get("authorization") ?? undefined;
    const variables = body.variables ?? {};
    // 按操作类型 + variables 形状判别（stateId 只在 issueUpdate 出现），不按 query 正文子串：
    // 操作改名/fragment 改名不会被静默当成 update，未知形状直接抛错使断言响亮失败。
    const operation = /^\s*(query|mutation)\b\s*(\w+)?/.exec(String(body.query ?? ""));
    const operationName = body.operationName ?? operation?.[2];
    const isUpdate = operation?.[1] === "mutation" || "stateId" in variables;
    if (!isUpdate && operation?.[1] === "query" && "id" in variables && !("stateId" in variables)) {
      calls.push({ kind: "state-query", operationName, variables, authorization });
      return new Response(
        JSON.stringify({
          data: { issue: { id: "issue-1", team: { states: { nodes: states } } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (!isUpdate || typeof variables.stateId !== "string") {
      throw new Error(`Unexpected Linear request shape (operation=${operationName ?? "?"})`);
    }
    calls.push({ kind: "issue-update", operationName, variables, authorization });
    return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("board column move produces mapped Linear state intent", () => {
  const linearLink = [{ source: "linear" as const, id: "SPE-1", identifier: "SPE-1" }];
  const getToken = async () => "lin_api_test_token";

  it("移到 done 列时先解析 Done 状态 id，再发 issueUpdate(stateId=该 id)", async () => {
    const { calls, fetchImpl } = stubLinearFetch([
      { id: "s-todo", name: "Todo" },
      { id: "s-done", name: "Done" },
    ]);
    const result = await moveLinkedLinearIssues({
      column: "done",
      linkedIssues: linearLink,
      getToken,
      fetchImpl,
    });
    expect(result).toEqual({ status: "moved" });
    expect(calls.map((c) => c.kind)).toEqual(["state-query", "issue-update"]);
    expect(calls.map((c) => c.operationName)).toEqual(["IssueWorkflowState", "MoveIssue"]);
    expect(calls[1]?.variables).toEqual({ id: "issue-1", stateId: "s-done" });
    // token 只进 Authorization 头（传输层），不进结果。
    expect(calls[0]?.authorization).toBe("lin_api_test_token");
    expect(JSON.stringify(result)).not.toContain("lin_api_test_token");
  });

  it("unclassified 列与无 Linear 关联都是非法移动：拒绝且不发任何请求", async () => {
    const { calls, fetchImpl } = stubLinearFetch([{ id: "s-done", name: "Done" }]);
    expect(
      await moveLinkedLinearIssues({ column: "unclassified", linkedIssues: linearLink, getToken, fetchImpl }),
    ).toEqual({ status: "illegal", reason: "column-not-mappable" });
    expect(
      await moveLinkedLinearIssues({
        column: "done",
        linkedIssues: [{ source: "notion", id: "p1" }],
        getToken,
        fetchImpl,
      }),
    ).toEqual({ status: "illegal", reason: "no-linear-link" });
    expect(calls).toEqual([]);
  });

  it("目标状态在工作流中不存在时判非法移动：只查询、从不写回", async () => {
    const { calls, fetchImpl } = stubLinearFetch([{ id: "s-todo", name: "Todo" }]);
    expect(
      await moveLinkedLinearIssues({ column: "done", linkedIssues: linearLink, getToken, fetchImpl }),
    ).toEqual({ status: "illegal", reason: "state-not-available" });
    expect(calls.map((c) => c.kind)).toEqual(["state-query"]);
  });
});

function stubTrackerFetch(options: { notionOptions: readonly string[]; type?: "status" | "select" }) {
  const type = options.type ?? "status";
  const writes: { url: string; body: unknown }[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      variables?: { stateId?: string };
    };
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (init?.method === "PATCH" || body.query?.includes("issueUpdate")) {
      writes.push({ url, body });
      return json({ data: { issueUpdate: { success: true } } });
    }
    if (url.includes("/pages/"))
      return json({
        parent: { type: "database_id", database_id: "db1" },
        properties: { Status: { type, [type]: { name: "Not started" } } },
      });
    if (url.includes("/databases/"))
      return json({
        properties: {
          Status: { type, [type]: { options: options.notionOptions.map((name) => ({ name })) } },
        },
      });
    return json({
      data: { issue: { id: "issue-1", team: { states: { nodes: [{ id: "s-done", name: "Done" }] } } } },
    });
  }) as typeof fetch;
  return { writes, fetchImpl };
}

describe("board column move writes linked Notion pages", () => {
  const notion = { source: "notion" as const, id: "p1" };
  const linear = { source: "linear" as const, id: "SPE-1", identifier: "SPE-1" };
  const getToken = async () => "secret_test_token";

  it.each(["status", "select"] as const)("合法移动恰好一次 PATCH（%s 属性）", async (type) => {
    const { writes, fetchImpl } = stubTrackerFetch({ notionOptions: ["Done"], type });
    const result = await moveLinkedTaskIssues({
      column: "done",
      linkedIssues: [notion],
      getToken,
      fetchImpl,
    });
    expect(result).toEqual({ status: "moved" });
    expect(writes).toEqual([
      {
        url: "https://api.notion.com/v1/pages/p1",
        body: { properties: { Status: { [type]: { name: "Done" } } } },
      },
    ]);
  });

  it("Notion 没有目标选项时，同时关联的 Linear 也零写入", async () => {
    const { writes, fetchImpl } = stubTrackerFetch({ notionOptions: ["Not started"] });
    expect(
      await moveLinkedTaskIssues({
        column: "done",
        linkedIssues: [linear, notion],
        getToken,
        fetchImpl,
      }),
    ).toEqual({ status: "illegal", reason: "notion-state-not-available" });
    expect(writes).toEqual([]);
  });

  it("两类关联都合法时两边都写", async () => {
    const { writes, fetchImpl } = stubTrackerFetch({ notionOptions: ["Done"] });
    expect(
      await moveLinkedTaskIssues({
        column: "done",
        linkedIssues: [linear, notion],
        getToken,
        fetchImpl,
      }),
    ).toEqual({ status: "moved" });
    expect(writes.map((write) => write.url)).toEqual([
      "https://api.linear.app/graphql",
      "https://api.notion.com/v1/pages/p1",
    ]);
  });
});
