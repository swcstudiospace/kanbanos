import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("applies defaults when nothing is set", () => {
    const config = loadConfig({});
    expect(config.port).toBe(7450);
    expect(config.host).toBe("127.0.0.1");
    expect(config.substrateUrl).toBe("http://127.0.0.1:7410/mcp");
    expect(config.python).toBe("python3");
    expect(config.repoRoots).toEqual([]);
    expect(config.bearerToken).toBeUndefined();
  });

  it("splits DUET_REPO_ROOTS and trims blank entries", () => {
    const config = loadConfig({ DUET_REPO_ROOTS: "/srv/a: /srv/b ::" });
    expect(config.repoRoots).toEqual(["/srv/a", "/srv/b"]);
  });

  it("refuses a relative repository root", () => {
    expect(() => loadConfig({ DUET_REPO_ROOTS: "relative/path" })).toThrow(ConfigError);
  });

  it("refuses a port outside 1 to 65535", () => {
    expect(() => loadConfig({ DUET_MCP_PORT: "70000" })).toThrow(ConfigError);
    expect(() => loadConfig({ DUET_MCP_PORT: "abc" })).toThrow(ConfigError);
  });

  it("refuses an invalid substrate URL", () => {
    expect(() => loadConfig({ SUBSTRATE_MCP_URL: "not a url" })).toThrow(ConfigError);
  });

  it("treats blank values as unset", () => {
    const config = loadConfig({ SUBSTRATE_TOKEN: "   ", SWARM_ROOT: "" });
    expect(config.substrateToken).toBeUndefined();
    expect(config.swarmRoot).toBeUndefined();
  });
});
