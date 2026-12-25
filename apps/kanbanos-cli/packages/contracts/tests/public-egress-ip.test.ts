import { describe, expect, it } from "vitest";
import { getIpAddressVersion, getPublicEgressIpBlockReason } from "../src/index.js";

describe("public egress IP classifier", () => {
  it.each([
    ["127.0.0.1", "loopback IPv4 address"],
    ["169.254.169.254", "link-local IPv4 address"],
    ["::1", "loopback IPv6 address"],
    ["fe80::1", "link-local IPv6 address"],
    ["fec0::1", "site-local IPv6 address"],
    ["fed0::1", "site-local IPv6 address"],
    ["::ffff:7f00:1", "loopback IPv4 address"],
    ["::ffff:0177.0.0.1", "loopback IPv4 address"],
    ["::ffff:a9fe:a9fe", "link-local IPv4 address"],
    ["64:ff9b::a9fe:a9fe", "link-local IPv4 address"],
    // F-1: expanded spellings must hit the same range/embedded verdicts
    // without relying on BlockList accepting expanded text.
    ["64:ff9b:0:0:0:0:a9fe:a9fe", "link-local IPv4 address"],
    ["fe80:0:0:0:0:0:0:1", "link-local IPv6 address"],
    ["2001:db8:0:0:0:0:0:1", "documentation IPv6 address"],
    ["64:ff9b:1:a9fe:a9fe::", "link-local IPv4 address"],
    ["::ffff:0:a9fe:a9fe", "link-local IPv4 address"],
    ["2002:a9fe:a9fe::", "link-local IPv4 address"],
    ["2002:a9fe:a9fe:0:0:5efe:808:808", "link-local IPv4 address"],
    ["2002:808:808:0:0:5efe:a9fe:a9fe", "link-local IPv4 address"],
    // F-8: 2001::/32 Teredo prefix no longer blocks (global unicast).
    ["::ffff:0x7f.0.0.1", "loopback IPv4 address"],
    ["FE80::1", "link-local IPv6 address"],
    ["fe80::1%eth0", "link-local IPv6 address"],
    ["2606:4700:4700::1111:::1", "unparseable IPv6 address"],
    ["192.0.2.1", "documentation IPv4 address"],
    ["198.51.100.1", "documentation IPv4 address"],
    ["203.0.113.1", "documentation IPv4 address"],
    ["2001:db8::1", "documentation IPv6 address"],
    ["240.0.0.1", "reserved IPv4 address"],
    ["255.255.255.255", "reserved IPv4 address"],
  ])("blocks non-public address %s", (address, reason) => {
    expect(getPublicEgressIpBlockReason(address)).toMatchObject({ reason });
  });

  it("agrees on zone-id literals via the shared parse", () => {
    expect(getIpAddressVersion("fe80::1%eth0")).toBe(6);
    expect(getIpAddressVersion("fe80:::1%eth0")).toBe(0);
    expect(getPublicEgressIpBlockReason("fe80:::1%eth0")).toMatchObject({
      reason: "unparseable IPv6 address",
      version: 0,
    });
    expect(getIpAddressVersion("fe80:::1%eth0")).toBe(0);
  });

  it.each([
    "8.8.8.8",
    "2606:4700:4700::1111",
    "2606:4700:4700::AAAA",
    "::ffff:0808:0808",
    "64:ff9b:0:0:0:0:808:808",
    "2606:4700:4700:0:0:0:0:1111",
  ])(
    "allows public address %s",
    (address) => {
      expect(getPublicEgressIpBlockReason(address)).toBeUndefined();
    },
  );

  it("blocks IPv4 shorthand loopback forms (F-3)", () => {
    for (const address of ["0177.0.0.1", "0x7f.1", "127.1", "127.0.0.1."]) {
      expect(getIpAddressVersion(address), address).toBe(4);
      expect(getPublicEgressIpBlockReason(address), address).toMatchObject({
        reason: "loopback IPv4 address",
      });
    }
    // F-2: dotless numeric labels canonicalize (URL) to a quad, so they
    // report version 4 like config-service parseIpv4Groups — callers
    // keying on version===0 must not treat them as DNS names.
    expect(getIpAddressVersion("2130706433")).toBe(4);
    expect(getPublicEgressIpBlockReason("2130706433")).toMatchObject({
      reason: "loopback IPv4 address",
    });
    expect(getIpAddressVersion("12345")).toBe(4);
    expect(getIpAddressVersion("0x08080808")).toBe(4);
    expect(getPublicEgressIpBlockReason("0x08080808")).toBeUndefined();
    expect(getPublicEgressIpBlockReason("100.64.0.1")).toMatchObject({
      reason: "carrier-grade NAT IPv4 address",
    });
  });

  it("allows public IPv4 shorthand and trailing-dot forms (F-3/F-24)", () => {
    for (const address of ["8.8.8.8.", "0x08080808", "134744072"]) {
      expect(getPublicEgressIpBlockReason(address), address).toBeUndefined();
    }
  });

  it("blocks zone-id literals at this layer for every family (F-7)", () => {
    // F-2: blocked ranges win over the zone-id reason.
    expect(getPublicEgressIpBlockReason("127.0.0.1%eth0")).toMatchObject({ reason: "loopback IPv4 address", version: 4 });
    expect(getPublicEgressIpBlockReason("127.0.0.1%25eth0")).toMatchObject({ reason: "loopback IPv4 address" });
    expect(getPublicEgressIpBlockReason("8.8.8.8%eth0")).toMatchObject({ reason: "zone-id IP address" });
    expect(getPublicEgressIpBlockReason("2606:4700:4700::1111%eth0")).toMatchObject({ reason: "zone-id IP address" });
    expect(getPublicEgressIpBlockReason("fe80::1%25eth0")).toMatchObject({ reason: "link-local IPv6 address" });
    // Bare trailing % is still zone-id syntax (fail closed, F-2).
    expect(getPublicEgressIpBlockReason("8.8.8.8%")).toMatchObject({ reason: "zone-id IP address" });
    expect(getPublicEgressIpBlockReason("2606:4700:4700::1111%")).toMatchObject({ reason: "zone-id IP address" });
  });

  it("rejects :: compressing zero groups", () => {
    expect(getPublicEgressIpBlockReason("1:2:3:4:5:6:7:8::")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
    expect(getPublicEgressIpBlockReason("::1:2:3:4:5:6:7:8")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
  });

  it("keeps trailing dots on IPv6 literals and shorthand grammar strict (F-1/F-5)", () => {
    // F-1: `fe80::1.` must not canonicalize to fe80::1.
    expect(getPublicEgressIpBlockReason("fe80::1.")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
    expect(getIpAddressVersion("fe80::1.")).toBe(0);
    // F-5: plain hex words are DNS labels, not IPv4 shorthand candidates.
    expect(getIpAddressVersion("deadbeef")).toBe(0);
    expect(getIpAddressVersion("1e2")).toBe(0);
    expect(getIpAddressVersion("134744072")).toBe(4);
  });

  it("keeps embedded/unspecified and special-purpose ranges in agreement (F-6/F-7)", () => {
    expect(getPublicEgressIpBlockReason("::ffff:0:0")).toMatchObject({
      reason: "unspecified IPv4 address",
    });
    expect(getPublicEgressIpBlockReason("::a9fe:a9fe")).toMatchObject({
      reason: "link-local IPv4 address",
    });
    expect(getPublicEgressIpBlockReason("192.0.0.170")).toMatchObject({
      reason: "IETF protocol assignment IPv4 address",
    });
    expect(getPublicEgressIpBlockReason("198.19.0.1")).toMatchObject({
      reason: "benchmark IPv4 address",
    });
    expect(getPublicEgressIpBlockReason("224.0.0.1")).toMatchObject({
      reason: "multicast IPv4 address",
    });
    expect(getPublicEgressIpBlockReason("239.0.0.1")).toMatchObject({
      reason: "multicast IPv4 address",
    });
  });

  it("rejects dotted-tail misparses (F-4)", () => {
    expect(getPublicEgressIpBlockReason("1:2:3:4:5:6:1.2.3.4.5")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
    expect(getPublicEgressIpBlockReason("::ffff:999.1.1.1")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
    // F-2: fail-closed (not a canonicalized loopback) for hex-integer and
    // out-of-range dotted tails.
    expect(getPublicEgressIpBlockReason("::ffff:0x7f000001")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
    expect(getPublicEgressIpBlockReason("::ffff:0177.0.0.256")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
    // F-1: bare hex words are not a dotted quad (shorthand grammar only).
    expect(getPublicEgressIpBlockReason("::ffff:dead.beef.cafe.f00d")).toMatchObject({
      reason: "unparseable IPv6 address",
    });
  });
});
