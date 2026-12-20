import { describe, expect, it } from "vitest";
import {
  parseTailscaleStatus,
  probeTailscaleStatus,
  resolveTailscalePeer,
  type TailscaleCommandRunner,
} from "../src/main/tailscaleStatus.js";
import { KANBANOS_MUSE_TAILSCALE_PEER_ENV } from "@kanbanos/shared";

const baseStatus = (overrides: Record<string, unknown> = {}) => ({
  BackendState: "Running",
  Self: { Online: true, HostName: "vps" },
  Peer: {
    key1: { HostName: "muse", DNSName: "muse.hedgehog.ts.net.", Online: true },
  },
  ...overrides,
});

describe("tailscale status parsing", () => {
  it("reports connected when the target peer is online", () => {
    expect(parseTailscaleStatus(JSON.stringify(baseStatus()), "muse")).toEqual({
      status: "connected",
      peer: "muse",
    });
  });

  it("matches the peer by its DNS first label even when HostName differs", () => {
    const status = baseStatus({
      Peer: {
        key1: { HostName: "muse-host", DNSName: "muse.hedgehog.ts.net.", Online: true },
      },
    });
    expect(parseTailscaleStatus(JSON.stringify(status), "muse")).toEqual({
      status: "connected",
      peer: "muse",
    });
  });

  it("distinguishes peer_offline from peer_not_found", () => {
    const offline = baseStatus({
      Peer: { key1: { HostName: "muse", Online: false } },
    });
    expect(parseTailscaleStatus(JSON.stringify(offline), "muse")).toEqual({
      status: "peer_offline",
      peer: "muse",
    });
    const missing = baseStatus({ Peer: { key1: { HostName: "other", Online: true } } });
    expect(parseTailscaleStatus(JSON.stringify(missing), "muse")).toEqual({
      status: "peer_not_found",
      peer: "muse",
    });
  });

  it("maps backend states to not_authorized, starting and tailnet_down", () => {
    expect(
      parseTailscaleStatus(JSON.stringify(baseStatus({ BackendState: "NeedsLogin" })), "muse"),
    ).toEqual({ status: "not_authorized" });
    expect(
      parseTailscaleStatus(
        JSON.stringify(baseStatus({ BackendState: "NeedsMachineAuth" })),
        "muse",
      ),
    ).toEqual({ status: "not_authorized" });
    expect(
      parseTailscaleStatus(JSON.stringify(baseStatus({ BackendState: "Starting" })), "muse"),
    ).toEqual({ status: "starting" });
    expect(
      parseTailscaleStatus(JSON.stringify(baseStatus({ BackendState: "Stopped" })), "muse"),
    ).toEqual({ status: "tailnet_down" });
    expect(
      parseTailscaleStatus(JSON.stringify(baseStatus({ Self: { Online: false } })), "muse"),
    ).toEqual({ status: "tailnet_down" });
  });

  it("returns error for invalid JSON or unexpected payloads without leaking raw text", () => {
    expect(parseTailscaleStatus("not-json", "muse").status).toBe("error");
    const parsed = parseTailscaleStatus(JSON.stringify({ BackendState: "What" }), "muse");
    expect(parsed.status).toBe("error");
    expect(parsed).toEqual({ status: "error", detail: "unexpected tailscale backend state" });
  });
});

describe("tailscale probe classification", () => {
  it("uses the default peer muse and honours the env override", () => {
    expect(resolveTailscalePeer({})).toBe("muse");
    expect(resolveTailscalePeer({ [KANBANOS_MUSE_TAILSCALE_PEER_ENV]: "  other-peer " })).toBe(
      "other-peer",
    );
  });

  it("classifies a missing binary, a dead daemon and a timeout honestly", async () => {
    const notInstalled: TailscaleCommandRunner = async () => {
      throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
    };
    await expect(probeTailscaleStatus({ run: notInstalled, env: {} })).resolves.toEqual({
      status: "not_installed",
    });

    const daemonDown: TailscaleCommandRunner = async () => {
      throw Object.assign(new Error("failed"), {
        stderr: "failed to connect to local tailscaled; it may not be running",
      });
    };
    await expect(probeTailscaleStatus({ run: daemonDown, env: {} })).resolves.toEqual({
      status: "daemon_down",
    });

    const timedOut: TailscaleCommandRunner = async () => {
      throw Object.assign(new Error("timeout"), { killed: true });
    };
    await expect(probeTailscaleStatus({ run: timedOut, env: {} })).resolves.toEqual({
      status: "daemon_down",
    });
  });

  it("runs the fixed tailscale status --json command and parses stdout", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const run: TailscaleCommandRunner = async (command, args) => {
      calls.push({ command, args });
      return { stdout: JSON.stringify(baseStatus()) };
    };
    await expect(probeTailscaleStatus({ run, env: {} })).resolves.toEqual({
      status: "connected",
      peer: "muse",
    });
    expect(calls).toEqual([{ command: "tailscale", args: ["status", "--json"] }]);
  });
});
