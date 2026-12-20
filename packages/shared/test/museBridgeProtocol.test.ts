import { describe, expect, it } from "vitest";
import {
  KANBANOS_TOOLKIT_METHODS,
  kanbanosMuseBridgeConnectParamsSchema,
  kanbanosMuseBridgeConnectResultSchema,
  kanbanosMuseBridgeStatusSchema,
  kanbanosProtocolMethods,
  kanbanosProtocolSessionMethodContracts,
} from "../src/kanbanos-protocol/index.js";
import { kanbanosTailscaleStatusSchema } from "../src/tailscale.js";

describe("Muse AI bridge protocol validators", () => {
  it("registers museBridge methods and their contracts", () => {
    expect(kanbanosProtocolMethods.museBridgeStatus).toBe(
      KANBANOS_TOOLKIT_METHODS.museBridgeStatus,
    );
    expect(kanbanosProtocolMethods.museBridgeConnect).toBe(
      KANBANOS_TOOLKIT_METHODS.museBridgeConnect,
    );
    expect(kanbanosProtocolMethods.museBridgeVerify).toBe(
      KANBANOS_TOOLKIT_METHODS.museBridgeVerify,
    );
    expect(kanbanosProtocolMethods.museBridgeDisconnect).toBe(
      KANBANOS_TOOLKIT_METHODS.museBridgeDisconnect,
    );
    for (const method of [
      kanbanosProtocolMethods.museBridgeStatus,
      kanbanosProtocolMethods.museBridgeConnect,
      kanbanosProtocolMethods.museBridgeVerify,
      kanbanosProtocolMethods.museBridgeDisconnect,
    ]) {
      expect(kanbanosProtocolSessionMethodContracts).toHaveProperty(method);
    }
  });

  it("accepts a status without a token and rejects token leakage", () => {
    expect(
      kanbanosMuseBridgeStatusSchema.parse({
        connected: true,
        endpoint: "https://muse.example.ts.net/bridge",
        verifiedAt: "2026-12-20T20:00:00.000Z",
      }),
    ).toEqual({
      connected: true,
      endpoint: "https://muse.example.ts.net/bridge",
      verifiedAt: "2026-12-20T20:00:00.000Z",
    });
    expect(kanbanosMuseBridgeStatusSchema.safeParse({ connected: false }).success).toBe(true);
    expect(
      kanbanosMuseBridgeStatusSchema.safeParse({ connected: false, token: "leaked" }).success,
    ).toBe(false);
  });

  it("requires a non-empty token on connect and refuses empty strings", () => {
    expect(kanbanosMuseBridgeConnectParamsSchema.parse({ token: "bridge-token" })).toEqual({
      token: "bridge-token",
    });
    expect(kanbanosMuseBridgeConnectParamsSchema.safeParse({ token: "   " }).success).toBe(false);
    expect(kanbanosMuseBridgeConnectParamsSchema.safeParse({ token: "" }).success).toBe(false);
  });

  it("accepts success and typed failure connect results without a token", () => {
    expect(
      kanbanosMuseBridgeConnectResultSchema.safeParse({
        ok: true,
        status: { connected: true, verifiedAt: "t" },
      }).success,
    ).toBe(true);
    expect(
      kanbanosMuseBridgeConnectResultSchema.safeParse({
        ok: false,
        reason: "token_rejected",
        detail: "HTTP 401",
      }).success,
    ).toBe(true);
    expect(
      kanbanosMuseBridgeConnectResultSchema.safeParse({ ok: false, reason: "nope" }).success,
    ).toBe(false);
    expect(
      kanbanosMuseBridgeConnectResultSchema.safeParse({
        ok: true,
        status: { connected: true },
        token: "leaked",
      }).success,
    ).toBe(false);
  });

  it("validates every Tailscale status variant and rejects unknown ones", () => {
    for (const value of [
      { status: "connected", peer: "muse" },
      { status: "peer_offline", peer: "muse" },
      { status: "peer_not_found", peer: "muse" },
      { status: "starting" },
      { status: "not_authorized" },
      { status: "tailnet_down" },
      { status: "not_installed" },
      { status: "daemon_down" },
      { status: "unsupported" },
      { status: "error", detail: "probe failed" },
    ]) {
      expect(kanbanosTailscaleStatusSchema.safeParse(value).success).toBe(true);
    }
    expect(kanbanosTailscaleStatusSchema.safeParse({ status: "connected" }).success).toBe(false);
    expect(kanbanosTailscaleStatusSchema.safeParse({ status: "mystery" }).success).toBe(false);
    expect(
      kanbanosTailscaleStatusSchema.safeParse({
        status: "connected",
        peer: "muse",
        ip: "100.64.0.1",
      }).success,
    ).toBe(false);
  });
});
