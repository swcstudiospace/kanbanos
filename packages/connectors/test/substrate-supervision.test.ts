import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  createSubstrateCredentialStore,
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

/** A real credential store over memory; `env` stands for Main's environment. */
function credentialStore(env: Record<string, string> = {}) {
  const values = new Map<string, string>();
  return createSubstrateCredentialStore({
    storage: {
      load: async (key) => values.get(key) ?? null,
      updateMany: async (changes) => {
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) values.delete(key);
          else values.set(key, value);
        }
        return true;
      },
    },
    env: async () => env,
  });
}

function supervise(options: Partial<SubstrateSupervisionOptions>) {
  const supervision = createSubstrateSupervision({
    credentials: credentialStore({ SUBSTRATE_TOKEN: "substrate-token" }),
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
async function attached(
  upstreamUrl: string,
  fingerprint: string,
  store = credentialStore({
    SUBSTRATE_TOKEN: "substrate-token",
    SUBSTRATE_SERVER_KEY_FINGERPRINT: fingerprint,
  }),
) {
  const bindings = new Map<string, SubstrateProxyBinding | undefined>();
  const supervision = supervise({
    url: upstreamUrl,
    credentials: store,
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

    it("revokes at once on a saved token and re-attaches with a fresh client", async () => {
      const { privateKey, fingerprint } = keys();
      const upstream = await substrate(privateKey);
      const store = credentialStore({ SUBSTRATE_SERVER_KEY_FINGERPRINT: fingerprint });
      await store.save({ token: "substrate-token" });
      const { supervision, bindings, of } = await attached(upstream.url, fingerprint, store);
      const before = of("s1");

      await store.save({ token: "rotated-token" });
      expect(supervision.status("s1")[0]?.state).toBe("attaching");
      await expect
        .poll(() => bindings.get("s1")?.url.includes(before.socketPath), { timeout: 10_000 })
        .toBe(false);

      await expect.poll(() => supervision.status("s1")[0]?.state).toBe("attached");
      const after = of("s1");
      expect(await call(after.socketPath, after.proxyId, "none")).toBe(200);
      expect(bearerSeen(upstream.seen)).toEqual(["Bearer rotated-token"]);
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

    it("retries a rejected credential only after the token is saved again", async () => {
      let registrations = 0;
      const store = credentialStore({ SUBSTRATE_TOKEN: "bad" });
      const supervision = supervise({
        credentials: store,
        register: async () => {
          registrations += 1;
          throw new SubstrateCredentialRejectedError();
        },
      });
      const cli = { owner: {}, pid: process.pid, deliver: () => {} };
      const subreason = () => supervision.status("s1")[0]?.subreason;
      await store.save({ serverKeyFingerprint: `sha256:${"a".repeat(64)}` });
      supervision.sessionStart("s1", cli);
      await expect.poll(subreason).toBe("credentials-rejected");

      supervision.sessionStart("s1", cli);
      await store.save({ serverKeyFingerprint: `sha256:${"b".repeat(64)}` });
      supervision.setEnabled(false);
      supervision.setEnabled(true);
      await expect.poll(subreason).toBe("credentials-rejected");
      expect(registrations).toBe(1);

      await store.save({ token: "bad" });
      await expect.poll(() => registrations).toBe(2);
    });

    it("attaches a waiting session when the missing values are saved, without restart", async () => {
      const store = credentialStore();
      const supervision = supervise({ credentials: store });
      supervision.sessionStart("s1", { owner: {}, pid: process.pid, deliver: () => {} });
      const status = () => supervision.status("s1")[0];
      await expect.poll(() => status()?.subreason).toBe("missing");

      await store.save({ token: "substrate-token" });
      await expect.poll(() => status()?.subreason).toBe("server-unverified");

      await store.save({ serverKeyFingerprint: `sha256:${"a".repeat(64)}` });
      await expect.poll(() => status()?.state, { timeout: 10_000 }).toBe("attached");

      await store.clear("token");
      await expect.poll(() => status()?.subreason).toBe("missing");
    });
  },
);
