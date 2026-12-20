// Tailscale 状态（Muse AI 桥接连接 UI 的平台探测结果）。
// 规格：specs/muse-bridge.md「Tailscale status」。只承载状态分类与对端名，不携带本机/对端 IP、
// MagicDNS 名称、auth URL 或任何令牌，避免状态对象被日志或遥测二次落盘时泄露拓扑信息。
import { z } from "zod";

/** 主进程可覆盖的目标对端名；缺省为 `muse`（Muse AI 应用 Space 的 tailnet 主机）。 */
export const KANBANOS_MUSE_TAILSCALE_PEER_ENV = "KANBANOS_MUSE_TAILSCALE_PEER";
export const KANBANOS_MUSE_TAILSCALE_PEER_DEFAULT = "muse";

const peerNameSchema = z.string().trim().min(1).max(128);

export const kanbanosTailscaleStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("connected"), peer: peerNameSchema }).strict(),
  z.object({ status: z.literal("peer_offline"), peer: peerNameSchema }).strict(),
  z.object({ status: z.literal("peer_not_found"), peer: peerNameSchema }).strict(),
  z.object({ status: z.literal("starting") }).strict(),
  z.object({ status: z.literal("not_authorized") }).strict(),
  z.object({ status: z.literal("tailnet_down") }).strict(),
  z.object({ status: z.literal("not_installed") }).strict(),
  z.object({ status: z.literal("daemon_down") }).strict(),
  z.object({ status: z.literal("unsupported") }).strict(),
  z.object({ status: z.literal("error"), detail: z.string().min(1).max(300) }).strict(),
]);
export type KanbanOSTailscaleStatus = z.infer<typeof kanbanosTailscaleStatusSchema>;
