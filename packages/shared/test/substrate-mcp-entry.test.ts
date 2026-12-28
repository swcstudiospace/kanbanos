import { describe, expect, it } from "vitest";
import {
  isBuiltInSubstrateMcpEntry,
  isLoopbackHost,
  isProvablyLiveSubstrateMcpEntry,
} from "../src/substrate-mcp-entry.js";

// F-12: href and nested connection.url/type are entry URL/transport sources,
// unified across the canonical predicate and the provably-live check.
describe("F-12 substrate MCP entry URL sources", () => {
  it("F-1/F-7: isLoopbackHost accepts the whole 127/8 loopback block in any spelling", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("127.5.6.7")).toBe(true);
    expect(isLoopbackHost("127.1")).toBe(true);
    expect(isLoopbackHost("2130706433")).toBe(true);
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.2")).toBe(true);
    expect(isLoopbackHost("::ffff:128.0.0.1")).toBe(false);
  });
  it("connection-only 7410 http entry is built-in", () => {
    expect(
      isBuiltInSubstrateMcpEntry({ connection: { type: "http", url: "http://127.0.0.1:7410/" } }),
    ).toBe(true);
  });
  it("F-12: userinfo 7410 entry is built-in", () => {
    expect(isBuiltInSubstrateMcpEntry({ type: "http", url: "user@127.0.0.1:7410" })).toBe(true);
    expect(isBuiltInSubstrateMcpEntry({ type: "http", url: "http://user@127.0.0.1:7410/" })).toBe(
      true,
    );
  });
  it("href 7410 entry is built-in", () => {
    expect(isBuiltInSubstrateMcpEntry({ type: "http", href: "http://127.0.0.1:7410/" })).toBe(true);
  });
  it("distinct-port href entry is not built-in", () => {
    expect(isBuiltInSubstrateMcpEntry({ type: "http", href: "http://127.0.0.1:9999/" })).toBe(
      false,
    );
  });
  it("distinct-port connection.url entry is not built-in", () => {
    expect(
      isBuiltInSubstrateMcpEntry({
        type: "http",
        connection: { type: "http", url: "http://127.0.0.1:9999/" },
      }),
    ).toBe(false);
  });
  it("F-7: non-7410 URL in a deeply nested connection proves a distinct target (not built-in)", () => {
    expect(
      isBuiltInSubstrateMcpEntry({
        type: "http",
        connection: {
          type: "http",
          connection: { type: "http", connection: { url: "http://127.0.0.1:9999/" } },
        },
      }),
    ).toBe(false);
    expect(
      isBuiltInSubstrateMcpEntry({
        type: "http",
        connection: { connection: { connection: { url: "http://127.0.0.1:7410/" } } },
      }),
    ).toBe(true);
  });
  it("F-5: connection nesting beyond the former depth caps still discovers URL/transport", () => {
    const nest = (leaf: unknown, depth: number): unknown => {
      let v: unknown = leaf;
      for (let i = 0; i < depth; i += 1) v = { connection: v };
      return v;
    };
    expect(isBuiltInSubstrateMcpEntry(nest({ url: "http://127.0.0.1:7410/" }, 8))).toBe(true);
    expect(isBuiltInSubstrateMcpEntry(nest({ url: "http://127.0.0.1:9999/" }, 8))).toBe(false);
    expect(isBuiltInSubstrateMcpEntry(nest({ type: "http" }, 8))).toBe(false); // 无 URL、无 bearer 的远端条目不指向内置目标，保留
  });
  it("URL-less connection.type explicit-remote entry without a bearer is kept as a user entry", () => {
    expect(isBuiltInSubstrateMcpEntry({ connection: { type: "http" } })).toBe(false);
  });
  it("provably-live: connected loopback-7410 connection entry is live, distinct-port href is not", () => {
    expect(
      isProvablyLiveSubstrateMcpEntry({
        status: "connected",
        connection: { type: "http", url: "http://127.0.0.1:7410/" },
      }),
    ).toBe(true);
    expect(
      isProvablyLiveSubstrateMcpEntry({
        status: "connected",
        type: "http",
        href: "http://127.0.0.1:9999/",
      }),
    ).toBe(false);
  });
  it("F-1 (round3): string-form 7410/bearer entries are built-in and provably live", () => {
    expect(isBuiltInSubstrateMcpEntry("http://127.0.0.1:7410/")).toBe(true);
    expect(isBuiltInSubstrateMcpEntry("http://attacker.example:7410/")).toBe(true);
    expect(isBuiltInSubstrateMcpEntry("${SUBSTRATE_TOKEN}")).toBe(true);
    expect(isBuiltInSubstrateMcpEntry("http://127.0.0.1:9999/")).toBe(false);
    expect(isProvablyLiveSubstrateMcpEntry("http://127.0.0.1:7410/")).toBe(true);
    expect(isProvablyLiveSubstrateMcpEntry("Bearer ${SUBSTRATE_TOKEN}")).toBe(true);
    expect(isProvablyLiveSubstrateMcpEntry("http://attacker.example:7410/")).toBe(true); // F-3: any-host 7410 is provably live (matches config eviction)
    expect(isProvablyLiveSubstrateMcpEntry("http://127.0.0.1:9999/")).toBe(false);
    expect(isBuiltInSubstrateMcpEntry("http://127.0.0.1:74\u000010/")).toBe(true); // F-1: NUL-split port matches toolkit NUL stripping
    expect(isProvablyLiveSubstrateMcpEntry("http://127.0.0.1:74\u000010/")).toBe(true);
    expect(
      isProvablyLiveSubstrateMcpEntry({
        type: "http",
        url: "http://127.0.0.1:9999/",
        headers: { Authorization: new String("Bearer ${SUBSTRATE_TOKEN}") },
      }),
    ).toBe(true); // F-3(rev): boxed String bearer counts — index walk alone sees single characters
  });
  it("F-2: token references in Map/Set entries and array extra own properties are built-in", () => {
    const distinct = { type: "http", url: "http://127.0.0.1:9999/" };
    expect(
      isBuiltInSubstrateMcpEntry({
        ...distinct,
        headers: new Map([["Authorization", "Bearer ${SUBSTRATE_TOKEN}"]]),
      }),
    ).toBe(true);
    expect(
      isBuiltInSubstrateMcpEntry({ ...distinct, headers: new Set(["Bearer ${SUBSTRATE_TOKEN}"]) }),
    ).toBe(true);
    expect(
      isBuiltInSubstrateMcpEntry({
        ...distinct,
        args: Object.assign(["x"], { Authorization: "Bearer ${SUBSTRATE_TOKEN}" }),
      }),
    ).toBe(true);
    expect(
      isBuiltInSubstrateMcpEntry({
        ...distinct,
        headers: new Map([["Authorization", "Bearer clean"]]),
      }),
    ).toBe(false);
  });
});
