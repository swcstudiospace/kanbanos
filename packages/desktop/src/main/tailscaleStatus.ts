// 本机 Tailscale 探测（Muse AI 桥接连接 UI 的 Desktop 平台实现）。
// 规格：specs/muse-bridge.md「Tailscale status」。只运行固定 argv（`tailscale status --json`），
// 不拼接用户输入；输出只映射到共享的四类+错误状态，不转发原始 JSON、IP、DNS 名或 auth URL。
import { execFile } from "node:child_process";
import type { KanbanOSTailscaleStatus } from "@kanbanos/shared";
import {
  KANBANOS_MUSE_TAILSCALE_PEER_DEFAULT,
  KANBANOS_MUSE_TAILSCALE_PEER_ENV,
} from "@kanbanos/shared";

const TAILSCALE_STATUS_TIMEOUT_MS = 5000;
const TAILSCALE_STATUS_MAX_BUFFER = 4 * 1024 * 1024;

interface TailscalePeerRecord {
  HostName?: unknown;
  DNSName?: unknown;
  Online?: unknown;
}

interface TailscaleStatusRecord {
  BackendState?: unknown;
  Self?: { Online?: unknown } | null;
  Peer?: Record<string, TailscalePeerRecord> | null;
}

export interface TailscaleCommandResult {
  readonly stdout: string;
  readonly stderr?: string;
}

export type TailscaleCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<TailscaleCommandResult>;

/** 对端名来自宿主 env（默认 muse）；空串/空白回退默认值。 */
export function resolveTailscalePeer(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env[KANBANOS_MUSE_TAILSCALE_PEER_ENV]?.trim();
  return configured && configured.length > 0 ? configured : KANBANOS_MUSE_TAILSCALE_PEER_DEFAULT;
}

function normalizePeerName(raw: string): string {
  const first = raw.trim().replace(/\.$/, "").split(".")[0] ?? "";
  return first.toLocaleLowerCase();
}

function findPeer(
  status: TailscaleStatusRecord,
  peerName: string,
): TailscalePeerRecord | undefined {
  const wanted = normalizePeerName(peerName);
  const peers =
    status.Peer !== null && typeof status.Peer === "object" ? Object.values(status.Peer) : [];
  return peers.find((peer) => {
    if (peer === null || typeof peer !== "object") return false;
    const host = typeof peer.HostName === "string" ? normalizePeerName(peer.HostName) : "";
    const dns = typeof peer.DNSName === "string" ? normalizePeerName(peer.DNSName) : "";
    return host === wanted || dns === wanted;
  });
}

/** 纯解析：`tailscale status --json` 的输出 → 公开状态分类。 */
export function parseTailscaleStatus(output: string, peerName: string): KanbanOSTailscaleStatus {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return { status: "error", detail: "tailscale status output is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object") {
    return { status: "error", detail: "tailscale status returned an unexpected payload" };
  }
  const status = parsed as TailscaleStatusRecord;
  const backend = typeof status.BackendState === "string" ? status.BackendState : "";
  if (backend === "NeedsLogin" || backend === "NeedsMachineAuth")
    return { status: "not_authorized" };
  if (backend === "Starting") return { status: "starting" };
  if (backend === "Stopped" || backend === "NoState") return { status: "tailnet_down" };
  if (backend !== "Running") {
    return {
      status: "error",
      detail: "unexpected tailscale backend state",
    };
  }
  if (status.Self && status.Self.Online === false) return { status: "tailnet_down" };
  const peerLabel = peerName.trim();
  const peer = findPeer(status, peerLabel);
  if (peer === undefined) return { status: "peer_not_found", peer: peerLabel };
  if (peer.Online === true) return { status: "connected", peer: peerLabel };
  return { status: "peer_offline", peer: peerLabel };
}

const defaultRunner: TailscaleCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: TAILSCALE_STATUS_TIMEOUT_MS,
        maxBuffer: TAILSCALE_STATUS_MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            Object.assign(error, { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
          );
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });

/** 真实探测；测试注入 run。任何异常都收敛为明确的非 connected 状态。 */
export async function probeTailscaleStatus(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly run?: TailscaleCommandRunner;
  } = {},
): Promise<KanbanOSTailscaleStatus> {
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRunner;
  const peerName = resolveTailscalePeer(env);
  try {
    const result = await run("tailscale", ["status", "--json"]);
    return parseTailscaleStatus(result.stdout, peerName);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & {
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    if (failure?.code === "ENOENT") return { status: "not_installed" };
    if (failure?.killed === true) return { status: "daemon_down" };
    const stderr = typeof failure?.stderr === "string" ? failure.stderr : "";
    if (/tailscaled|daemon|not running|failed to connect/i.test(stderr)) {
      return { status: "daemon_down" };
    }
    if (typeof failure?.stdout === "string" && failure.stdout.trim().length > 0) {
      const parsed = parseTailscaleStatus(failure.stdout, peerName);
      if (parsed.status !== "error") return parsed;
    }
    return { status: "error", detail: "tailscale status command failed" };
  }
}
