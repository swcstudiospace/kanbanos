import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  createSubstrateSupervision,
  SubstrateCredentialRejectedError,
  type SubstrateProxyBinding,
  type SubstrateSupervisionOptions,
} from "../src/index.js";
import { bearerSeen, call, cleanups, keys, substrate } from "./substrate-stubs.js";

const clientProcess = {
  entry: fileURLToPath(new URL("../src/substrate-client-entry.ts", import.meta.url)),
  execArgv: ["--import", "tsx"],
};

function supervise(options: Partial<SubstrateSupervisionOptions>) {
  const supervision = createSubstrateSupervision({
    env: async () => ({ SUBSTRATE_TOKEN: "substrate-token" }),
    probe: async () => true,
    register: async ({ sessionId }) => ({ agentId: `agent:${sessionId}` }),
    clientProcess,
    retryInitialMs: 60_000,
    ...options,
  });
  cleanups.push(() => supervision.dispose());
  supervision.setEnabled(true);
  return supervision;
}

/** This test process plays the CLI, so it is the one peer each session client accepts. */
async function attached(upstreamUrl: string, fingerprint: string) {
  const bindings = new Map<string, SubstrateProxyBinding | undefined>();
  const supervision = supervise({
    url: upstreamUrl,
    env: async () => ({
      SUBSTRATE_TOKEN: "substrate-token",
      SUBSTRATE_SERVER_KEY_FINGERPRINT: fingerprint,
    }),
  });
  const owner = {};
  for (const sessionId of ["s1", "s2"]) {
    supervision.sessionStart(sessionId, {
      owner,
      pid: process.pid,
      deliver: (binding) => bindings.set(sessionId, binding),
    });
  }
  await expect
    .poll(() => [bindings.get("s1"), bindings.get("s2")].every(Boolean), { timeout: 10_000 })
    .toBe(true);
  const of = (sessionId: string) => {
    const url = bindings.get(sessionId)!.url;
    const match = /^http:\/\/unix:(.*)\/substrate-mcp\/(.+)$/.exec(url)!;
    return { url, socketPath: match[1]!, proxyId: match[2]! };
  };
  return { supervision, bindings, of };
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "Main Substrate supervision",
  () => {
    it("relays through each session's own client and attests before the bearer", async () => {
      const { privateKey, fingerprint } = keys();
      const upstream = await substrate(privateKey);
      const { of } = await attached(upstream.url, fingerprint);
      const [s1, s2] = [of("s1"), of("s2")];
      expect(s1.socketPath).not.toBe(s2.socketPath);

      expect(await call(s1.socketPath, s1.proxyId, "none")).toBe(200);
      expect(await call(s1.socketPath, s2.proxyId, "none")).toBe(401);
      expect(bearerSeen(upstream.seen)).toEqual(["Bearer substrate-token"]);
    });

    it("forces a session out of attached when its per-call attestation fails", async () => {
      const squatter = await substrate(undefined);
      const { supervision, bindings, of } = await attached(squatter.url, keys().fingerprint);
      const s1 = of("s1");

      expect(await call(s1.socketPath, s1.proxyId, "none")).toBe(503);

      expect(bearerSeen(squatter.seen)).toEqual([]);
      expect(bindings.get("s1")).toBeUndefined();
      expect(supervision.status("s1")[0]).toMatchObject({
        state: "needs-credentials",
        subreason: "server-unverified",
      });
      expect(supervision.status("s2")[0]).toMatchObject({ state: "attached", agentId: "agent:s2" });
    });

    it("spawns a fresh client on rotation and stops the old one", async () => {
      const { privateKey, fingerprint } = keys();
      const upstream = await substrate(privateKey);
      const { supervision, bindings, of } = await attached(upstream.url, fingerprint);
      const before = of("s1");

      supervision.credentialsChanged();
      await expect
        .poll(() => bindings.get("s1")?.url.includes(before.socketPath), { timeout: 10_000 })
        .toBe(false);

      const after = of("s1");
      expect(await call(after.socketPath, after.proxyId, "none")).toBe(200);
      await expect
        .poll(() => call(before.socketPath, before.proxyId, "none").catch(() => "gone"), {
          timeout: 5_000,
        })
        .toBe("gone");
    });

    it("stops every session client when Substrate is toggled off", async () => {
      const { privateKey, fingerprint } = keys();
      const upstream = await substrate(privateKey);
      const { supervision, bindings, of } = await attached(upstream.url, fingerprint);
      const s1 = of("s1");

      supervision.setEnabled(false);

      expect([...bindings.values()]).toEqual([undefined, undefined]);
      await expect
        .poll(() => call(s1.socketPath, s1.proxyId, "none").catch(() => "gone"), { timeout: 5_000 })
        .toBe("gone");
      expect(upstream.seen).toEqual([]);
    });

    it("never retries a credential an attested server rejected", async () => {
      let registrations = 0;
      const supervision = supervise({
        env: async () => ({ SUBSTRATE_TOKEN: "bad", SUBSTRATE_SERVER_KEY_FINGERPRINT: "pin" }),
        register: async () => {
          registrations += 1;
          throw new SubstrateCredentialRejectedError();
        },
      });
      const cli = { owner: {}, pid: process.pid, deliver: () => {} };
      supervision.sessionStart("s1", cli);
      await expect.poll(() => supervision.status("s1")[0]?.subreason).toBe("credentials-rejected");

      supervision.sessionStart("s1", cli);
      supervision.credentialsChanged();
      supervision.setEnabled(false);
      supervision.setEnabled(true);
      await expect.poll(() => supervision.status("s1")[0]?.subreason).toBe("credentials-rejected");
      expect(registrations).toBe(1);
    });
  },
);
