import type { Event, IDisposable } from "@kanbanos/rpc";
import type { KanbanOSProtocolMessage } from "@kanbanos/shared";

export type KanbanOSProtocolTransportKind = "stdio" | "websocket" | "memory";

export interface KanbanOSProtocolTransportClosedEvent {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  reason?: string;
}

export interface KanbanOSProtocolTransport extends IDisposable {
  readonly kind: KanbanOSProtocolTransportKind;
  readonly onMessage: Event<KanbanOSProtocolMessage>;
  readonly onClose: Event<KanbanOSProtocolTransportClosedEvent>;
  send(message: KanbanOSProtocolMessage): Promise<void>;
  disposeAndWait?(options?: { deadlineAtMs?: number }): Promise<void>;
}
