import { describe, expect, it } from "vitest";
import { getPublicEgressIpBlockReason } from "../src/index.js";

describe("public egress IP classifier", () => {
  it.each([
    ["127.0.0.1", "loopback IPv4 address"],
    ["169.254.169.254", "link-local IPv4 address"],
    ["::1", "loopback IPv6 address"],
    ["fe80::1", "link-local IPv6 address"],
    ["fec0::1", "site-local IPv6 address"],
    ["fed0::1", "site-local IPv6 address"],
    ["::ffff:7f00:1", "loopback IPv4 address"],
    ["::ffff:a9fe:a9fe", "link-local IPv4 address"],
    ["64:ff9b::a9fe:a9fe", "link-local IPv4 address"],
    ["64:ff9b:1:a9fe:a9fe::", "link-local IPv4 address"],
    ["::ffff:0:a9fe:a9fe", "link-local IPv4 address"],
    ["2002:a9fe:a9fe::", "link-local IPv4 address"],
    ["2002:a9fe:a9fe:0:0:5efe:808:808", "link-local IPv4 address"],
    ["2002:808:808:0:0:5efe:a9fe:a9fe", "link-local IPv4 address"],
    ["2001:0:a9fe:a9fe::", "link-local IPv4 address"],
    ["2001:0:808:808:0:0:5601:5601", "link-local IPv4 address"],
    ["FE80::1", "link-local IPv6 address"],
    ["fe80::1%eth0", "link-local IPv6 address"],
    ["2606:4700:4700::1111:::1", "unparseable IPv6 address"],
    ["240.0.0.1", "reserved IPv4 address"],
    ["255.255.255.255", "reserved IPv4 address"],
  ])("blocks non-public address %s", (address, reason) => {
    expect(getPublicEgressIpBlockReason(address)).toMatchObject({ reason });
  });

  it.each([
    "8.8.8.8",
    "2606:4700:4700::1111",
    "2606:4700:4700::AAAA",
    "::ffff:0808:0808",
    "2001:0:808:808:0:0:f7f7:f7f7",
  ])(
    "allows public address %s",
    (address) => {
      expect(getPublicEgressIpBlockReason(address)).toBeUndefined();
    },
  );
});
