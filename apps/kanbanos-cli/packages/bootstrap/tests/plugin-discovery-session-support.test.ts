import { describe, expect, it, vi } from "vitest";
import { PLUGIN_DISCOVERY_INPUT } from "@kanbanos/contracts";
import type { CommandEnvelope } from "@kanbanos/shared/kanbanos-protocol-v4";
import {
  inputIntentMetadata,
  inputIntentMetadataFromCanonical,
} from "../src/kanbanos-protocol-v4/commands/input-intent.js";

describe("plugin discovery input admission", () => {
  it.each(["createSession", "sendText"] as const)(
    "keeps %s support on the initiating input only",
    (type) => {
      const command: CommandEnvelope = {
        type,
        commandId: "cmd",
        sessionId: type === "createSession" ? null : "s",
        issuedAt: 0,
        clientId: "app",
        payload: {},
      };
      const options = { text: "mail", requestedDelivery: "startNow" as const };
      // 根因：无 admission 的信封每次取 Date.now()，两次调用跨过 1ms 时 admittedAt 不同，负载下偶发失败。
      const clock = vi.spyOn(Date, "now").mockReturnValue(1);
      const supported = inputIntentMetadata({ ...command, pluginDiscoveryUi: true }, options);
      const legacy = inputIntentMetadata(command, options);
      clock.mockRestore();
      expect(supported[PLUGIN_DISCOVERY_INPUT]).toBe(true);
      expect(legacy[PLUGIN_DISCOVERY_INPUT]).toBeUndefined();
      expect(JSON.parse(JSON.stringify(supported))).toEqual(JSON.parse(JSON.stringify(legacy)));
      expect(
        inputIntentMetadataFromCanonical(command, {
          ...supported,
          text: "retry",
          kind: "sendText",
        })[PLUGIN_DISCOVERY_INPUT],
      ).toBeUndefined();
    },
  );
});
