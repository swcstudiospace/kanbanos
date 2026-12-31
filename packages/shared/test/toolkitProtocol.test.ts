import { describe, expect, it } from "vitest";
import {
  KANBANOS_TOOLKIT_METHODS,
  kanbanosBoardSnapshotResultSchema,
  kanbanosProtocolMethods,
  kanbanosProtocolSessionMethodContracts,
  kanbanosProviderLoginBeginResultSchema,
  kanbanosProviderLoginCatalogResultSchema,
  kanbanosProviderLoginPollResultSchema,
  kanbanosProviderValidateResultSchema,
  kanbanosSteeringPauseParamsSchema,
  kanbanosSteeringPauseResultSchema,
  kanbanosSteeringRequestSchema,
  kanbanosSubstrateAttachStatusParamsSchema,
  kanbanosSubstrateAttachStatusResultSchema,
  kanbanosSwarmHealthSchema,
  kanbanosToolkitSnapshotSchema,
  kanbanosToolkitToggleParamsSchema,
  kanbanosToolkitToolStateSchema,
} from "../src/kanbanos-protocol/index.js";

const entry = (id: string, status: unknown) => ({
  id,
  status,
  checkedAt: "2026-12-19T00:00:00Z",
  toggleable: true,
});

describe("toolkit protocol validators", () => {
  it("accepts a full six-tool snapshot", () => {
    const snapshot = {
      generatedAt: "2026-12-19T00:00:00Z",
      tools: {
        core: entry("core", { state: "ready" }),
        ultrathink: entry("ultrathink", { state: "ready" }),
        substrate: entry("substrate", { state: "unavailable", reason: "credentials-missing" }),
        swarm: entry("swarm", { state: "failed", reason: "port in use", retryable: true }),
        realm: entry("realm", { state: "disabled", source: "slash:/realm-off" }),
        cosmo: entry("cosmo", { state: "ready" }),
      },
    };
    expect(kanbanosToolkitSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it("rejects a snapshot missing a tool, an unknown tool id, or an unknown unavailable reason", () => {
    const tools = { core: entry("core", { state: "ready" }) };
    expect(kanbanosToolkitSnapshotSchema.safeParse({ generatedAt: "t", tools }).success).toBe(
      false,
    );
    expect(
      kanbanosToolkitToggleParamsSchema.safeParse({
        tool: "poteto",
        enabled: false,
        source: "ui",
      }).success,
    ).toBe(false);
    expect(
      kanbanosToolkitToolStateSchema.safeParse({ state: "unavailable", reason: "because" }).success,
    ).toBe(false);
  });

  it("registers the provider login methods and their param/result contracts", () => {
    expect(kanbanosProtocolMethods.providerLoginBegin).toBe(
      KANBANOS_TOOLKIT_METHODS.providerLoginBegin,
    );
    expect(kanbanosProtocolMethods.providerLoginPoll).toBe(
      KANBANOS_TOOLKIT_METHODS.providerLoginPoll,
    );
    expect(kanbanosProtocolMethods.providerLoginCancel).toBe(
      KANBANOS_TOOLKIT_METHODS.providerLoginCancel,
    );
    expect(kanbanosProtocolMethods.providerValidate).toBe(
      KANBANOS_TOOLKIT_METHODS.providerValidate,
    );
    for (const method of [
      kanbanosProtocolMethods.providerLoginBegin,
      kanbanosProtocolMethods.providerLoginPoll,
      kanbanosProtocolMethods.providerLoginCancel,
      kanbanosProtocolMethods.providerValidate,
    ] as const) {
      expect(kanbanosProtocolSessionMethodContracts[method]).toBeDefined();
    }
    expect(
      kanbanosProviderLoginBeginResultSchema.safeParse({
        loginId: "login-1",
        verificationUri: "https://idp.test/activate",
        userCode: "WDJB-MJHT",
        intervalSeconds: 5,
        expiresAt: "2026-12-20T00:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(kanbanosProviderLoginPollResultSchema.safeParse({ status: "pending" }).success).toBe(
      true,
    );
    expect(
      kanbanosProviderLoginPollResultSchema.safeParse({ status: "complete", accessToken: "sk-x" })
        .success,
    ).toBe(false);
  });

  it("validates the provider login catalog entries and rejects credentials", () => {
    expect(
      kanbanosProviderLoginCatalogResultSchema.safeParse({
        providers: [
          {
            id: "gitlab-duo-agent",
            name: "GitLab Duo Agent",
            authKind: "oauth-code",
            supported: true,
          },
          {
            id: "muse-code",
            name: "Muse Code",
            authKind: "device-code",
            supported: false,
            reason: "Provider muse-code login needs hooks: muse-code-key",
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      kanbanosProviderLoginCatalogResultSchema.safeParse({
        providers: [
          { id: "p", name: "P", authKind: "custom", supported: false, accessToken: "sk-x" },
        ],
      }).success,
    ).toBe(false);
    expect(
      kanbanosProviderLoginCatalogResultSchema.safeParse({
        providers: [{ id: "p", name: "P", authKind: "not-a-kind", supported: true }],
      }).success,
    ).toBe(false);
  });

  it("rejects extra keys so a credential can never ride along in a result", () => {
    expect(
      kanbanosProviderValidateResultSchema.safeParse({ status: "configured", apiKey: "sk-x" })
        .success,
    ).toBe(false);
    expect(
      kanbanosProviderValidateResultSchema.safeParse({ status: "partial", missingFields: [] })
        .success,
    ).toBe(false);
  });

  it("bounds steering messages and validates swarm health ports", () => {
    expect(
      kanbanosSteeringRequestSchema.safeParse({
        requestId: "r",
        targetSessionId: "s",
        fromAgentId: "a",
        message: "x".repeat(8_001),
        signature: "c2ln",
        expiresAt: "2026-12-28T00:00:00Z",
      }).success,
    ).toBe(false);
    expect(
      kanbanosSwarmHealthSchema.safeParse({
        status: "ok",
        port: 70_000,
        generation: 1,
        roster: [],
        quarantined: [],
      }).success,
    ).toBe(false);
    expect(
      kanbanosSwarmHealthSchema.safeParse({
        status: "port-collision",
        generation: 1,
        roster: [],
        quarantined: [{ id: "a07", reason: "bad manifest entry" }],
      }).success,
    ).toBe(true);
  });

  it("registers substrate attach/pause methods with strict snapshot contracts", () => {
    expect(kanbanosProtocolMethods.substrateAttachStatus).toBe(
      KANBANOS_TOOLKIT_METHODS.substrateAttachStatus,
    );
    expect(kanbanosProtocolMethods.substrateSteeringPause).toBe(
      KANBANOS_TOOLKIT_METHODS.substrateSteeringPause,
    );
    expect(
      kanbanosProtocolSessionMethodContracts[kanbanosProtocolMethods.substrateAttachStatus],
    ).toBeDefined();
    expect(
      kanbanosProtocolSessionMethodContracts[kanbanosProtocolMethods.substrateSteeringPause],
    ).toBeDefined();
    // 全量快照与单会话查询都合法；多余键与空 sessionId 被严格拒绝。
    expect(kanbanosSubstrateAttachStatusParamsSchema.safeParse({}).success).toBe(true);
    expect(kanbanosSubstrateAttachStatusParamsSchema.safeParse({ sessionId: "s1" }).success).toBe(
      true,
    );
    expect(kanbanosSubstrateAttachStatusParamsSchema.safeParse({ sessionId: " " }).success).toBe(
      false,
    );
    expect(
      kanbanosSubstrateAttachStatusParamsSchema.safeParse({ sessionId: "s1", all: true }).success,
    ).toBe(false);
    expect(
      kanbanosSubstrateAttachStatusResultSchema.safeParse({
        sessions: [
          { sessionId: "s1", state: "attached", agentId: "a1", steeringPaused: true },
          {
            sessionId: "s2",
            state: "needs-credentials",
            subreason: "missing",
            steeringPaused: false,
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      kanbanosSubstrateAttachStatusResultSchema.safeParse({
        sessions: [
          {
            sessionId: "s1",
            state: "attached",
            agentId: "a1",
            steeringPaused: false,
            token: "sk-x",
          },
        ],
      }).success,
    ).toBe(false);
    // subreason 与 needs-credentials 成对出现（specs/phoenix-supervision.md §5）。
    expect(
      kanbanosSubstrateAttachStatusResultSchema.safeParse({
        sessions: [{ sessionId: "s1", state: "needs-credentials", steeringPaused: false }],
      }).success,
    ).toBe(false);
    expect(
      kanbanosSteeringPauseParamsSchema.safeParse({ sessionId: "s1", paused: true }).success,
    ).toBe(true);
    expect(
      kanbanosSteeringPauseResultSchema.safeParse({
        sessionId: "s1",
        state: "offline",
        steeringPaused: true,
      }).success,
    ).toBe(true);
  });

  it("accepts steering only in the signed shape", () => {
    const signed = {
      requestId: "r",
      targetSessionId: "s",
      fromAgentId: "a",
      message: "hi",
      signature: "c2ln",
      expiresAt: "2026-12-28T00:00:00Z",
    };
    expect(kanbanosSteeringRequestSchema.safeParse(signed).success).toBe(true);
    const { signature: _signature, ...unsigned } = signed;
    expect(kanbanosSteeringRequestSchema.safeParse(unsigned).success).toBe(false);
    expect(
      kanbanosSteeringRequestSchema.safeParse({ ...signed, fromAgentToken: "t" }).success,
    ).toBe(false);
  });

  it("only allows the derived board columns", () => {
    expect(
      kanbanosBoardSnapshotResultSchema.safeParse({
        columns: [{ column: "review", taskIds: [] }],
        staleTaskIds: [],
        generatedAt: "t",
      }).success,
    ).toBe(false);
    expect(
      kanbanosBoardSnapshotResultSchema.safeParse({
        columns: [{ column: "unclassified", taskIds: ["t1"] }],
        staleTaskIds: ["t1"],
        generatedAt: "t",
      }).success,
    ).toBe(true);
  });
});
