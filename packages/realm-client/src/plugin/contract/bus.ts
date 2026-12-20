import { randomUUID } from "node:crypto";

import type {
  PluginEventClass,
  PluginEventEnvelope,
  PluginLogger,
  PluginReceipt,
  PluginSink,
} from "./types.js";

export interface PluginBusOptions {
  readonly pluginId: string;
  readonly logger?: PluginLogger;
  readonly sink?: PluginSink;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly getLastRefreshAt?: () => string | null;
}

function callerLabel(receipt: PluginReceipt): string {
  return receipt.caller.identity === undefined
    ? receipt.caller.harness
    : `${receipt.caller.harness}:${receipt.caller.identity}`;
}

/**
 * Receipt + event writer. Receipts and events land on the host logger (event records
 * `kanbanos.plugin.receipt` / `kanbanos.plugin.event`) and, when the host supplies one, a
 * sink callback — no parallel state store (L2/D7). Events carry `event_id` (dedupe key)
 * and the plugin's `last_refresh_at` freshness stamp; delivery is at-least-once.
 */
export class PluginBus {
  readonly #pluginId: string;
  readonly #logger?: PluginLogger;
  readonly #sink?: PluginSink;
  readonly #now: () => Date;
  readonly #newId: () => string;
  readonly #getLastRefreshAt: () => string | null;

  constructor(options: PluginBusOptions) {
    this.#pluginId = options.pluginId;
    this.#logger = options.logger;
    this.#sink = options.sink;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? (() => randomUUID());
    this.#getLastRefreshAt = options.getLastRefreshAt ?? (() => null);
  }

  emitEvent(
    cls: PluginEventClass,
    payload: Readonly<Record<string, unknown>>,
    correlationId?: string,
  ): PluginEventEnvelope {
    const envelope: PluginEventEnvelope = {
      event_id: this.#newId(),
      plugin_id: this.#pluginId,
      class: cls,
      ...(correlationId === undefined ? {} : { correlation_id: correlationId }),
      emitted_at: this.#now().toISOString(),
      last_refresh_at: this.#getLastRefreshAt(),
      payload,
    };
    try {
      this.#sink?.event?.(envelope);
    } catch {
      // a throwing host sink must never break plugin behaviour
    }
    try {
      this.#logger?.info("Plugin event", {
        event: "kanbanos.plugin.event",
        plugin_id: envelope.plugin_id,
        class: envelope.class,
        event_id: envelope.event_id,
        ...(envelope.correlation_id === undefined
          ? {}
          : { correlation_id: envelope.correlation_id }),
        emitted_at: envelope.emitted_at,
        last_refresh_at: envelope.last_refresh_at,
        payload: envelope.payload,
      });
    } catch {
      // logging must never break plugin behaviour
    }
    return envelope;
  }

  emitReceipt(receipt: PluginReceipt): void {
    try {
      this.#sink?.receipt?.(receipt);
    } catch {
      // a throwing host sink must never break plugin behaviour
    }
    const fields = {
      event: "kanbanos.plugin.receipt",
      plugin_id: receipt.plugin_id,
      correlation_id: receipt.correlation_id,
      caller: callerLabel(receipt),
      tool: receipt.tool,
      outcome: receipt.outcome,
      duration_ms: receipt.duration_ms,
      error_code: receipt.error_code,
      detail: receipt.detail,
    };
    try {
      if (receipt.outcome === "ok") this.#logger?.info("Plugin invocation receipt", fields);
      else this.#logger?.warn("Plugin invocation receipt", fields);
      if (receipt.error_code === "BLOCKED_SURFACE_ATTEMPT") {
        this.#logger?.warn("Plugin blocked-surface attempt", {
          event: "kanbanos.plugin.security.blocked_surface_attempt",
          plugin_id: receipt.plugin_id,
          correlation_id: receipt.correlation_id,
          tool: receipt.tool,
          code: receipt.error_code,
          detail: receipt.detail,
        });
      }
    } catch {
      // logging must never break plugin behaviour
    }
    this.emitEvent("invocation.receipt", { receipt }, receipt.correlation_id);
  }
}
