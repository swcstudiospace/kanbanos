import { expect, it } from "vitest";
import { resolveEffectiveMcpConfiguration } from "../src/mcp-config.js";

const proxyUrl = "http://unix:/tmp/kbn/mcp.sock/substrate-mcp/abc";
const resolve = (
  substrateEnabled: boolean,
  servers: Parameters<typeof resolveEffectiveMcpConfiguration>[0]["servers"] = {},
) =>
  resolveEffectiveMcpConfiguration({
    enabled: true,
    servers,
    substrateEnabled,
    substrateProxyUrl: proxyUrl,
    substrateEnv: { SUBSTRATE_TOKEN: "substrate-token" },
  }).configuredServers;

it("merges Main's proxy entry once, without any credential, only while enabled", () => {
  expect(resolve(true)).toEqual({ substrate: { type: "http", url: proxyUrl } });
  expect(resolve(true, resolve(true))).toEqual({ substrate: { type: "http", url: proxyUrl } });
  expect(resolve(false)).toEqual({});
});

it("keeps a user-defined substrate server and still evicts a direct 7410 one", () => {
  const mine = { type: "stdio" as const, command: "my-substrate" };
  expect(resolve(true, { substrate: mine }).substrate).toEqual(mine);
  expect(
    resolve(true, { substrate: { type: "http", url: "http://127.0.0.1:7410/" } }).substrate,
  ).toEqual({ type: "http", url: proxyUrl });
});
