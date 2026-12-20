import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  admittedMajors,
  defaultRealmManifestPath,
  negotiateContractVersion,
  parseSemver,
  validatePluginManifest,
} from "../src/plugin/index.js";

const rawManifest = JSON.parse(readFileSync(defaultRealmManifestPath(), "utf8")) as Record<
  string,
  unknown
>;

describe("plugin manifest (copy-exact §3.2)", () => {
  it("validates with zero errors", () => {
    const result = validatePluginManifest(rawManifest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.id).toBe("realm");
    expect(result.manifest.version).toBe("0.1.0");
    expect(result.manifest.contract.version_range).toBe("^1.0.0");
    expect(result.manifest.contract.fingerprint_algorithm).toBe("sha256-canon-v1");
    expect(result.manifest.surface.identity.host_label).toBe("muse-ssh");
    expect(result.manifest.capabilities.ttl_seconds).toBe(900);
    expect(result.manifest.capabilities.on_drift).toBe("refuse-and-rediscover");
    expect(result.manifest.capabilities.pinned_tools).toEqual([
      "exec",
      "read",
      "write",
      "list",
      "status",
      "retry",
      "git",
    ]);
    expect(result.manifest.blocked_surfaces).toHaveLength(16);
    expect(result.manifest.blocked_surfaces.map((entry) => entry.tool)).toContain("edit");
    expect(result.manifest.health.session_required).toBe(true);
    expect(result.manifest.health.degraded_modes).toEqual([]);
    expect(result.manifest.async_jobs.supported).toBe(false);
    expect(result.manifest.events.emits).toEqual([
      "health.changed",
      "capability.drift",
      "invocation.receipt",
      "lifecycle.attempt",
    ]);
  });

  it("rejects invalid manifests with named errors", () => {
    const badAlgorithm = structuredClone(rawManifest) as {
      contract: { fingerprint_algorithm: string };
    };
    badAlgorithm.contract.fingerprint_algorithm = "md5-v0";
    expect(validatePluginManifest(badAlgorithm).ok).toBe(false);

    const badTtl = structuredClone(rawManifest) as { capabilities: { ttl_seconds: number } };
    badTtl.capabilities.ttl_seconds = 5;
    expect(validatePluginManifest(badTtl).ok).toBe(false);

    const unknownEvent = structuredClone(rawManifest) as { events: { emits: string[] } };
    unknownEvent.events.emits.push("job.stage");
    const unknownResult = validatePluginManifest(unknownEvent);
    expect(unknownResult.ok).toBe(false);
    if (!unknownResult.ok) expect(unknownResult.errors.join(" ")).toContain('"job.stage"');

    const duplicateBlocked = structuredClone(rawManifest) as {
      blocked_surfaces: { tool: string; reason: string; source: string; enforcement: string }[];
    };
    duplicateBlocked.blocked_surfaces.push({ ...duplicateBlocked.blocked_surfaces[0]! });
    expect(validatePluginManifest(duplicateBlocked).ok).toBe(false);

    const missingReceiptField = structuredClone(rawManifest) as { receipts: { fields: string[] } };
    missingReceiptField.receipts.fields = missingReceiptField.receipts.fields.filter(
      (field) => field !== "outcome",
    );
    expect(validatePluginManifest(missingReceiptField).ok).toBe(false);

    const unknownKey = {
      ...(structuredClone(rawManifest) as Record<string, unknown>),
      extra: true,
    };
    expect(validatePluginManifest(unknownKey).ok).toBe(false);
    expect(validatePluginManifest(null).ok).toBe(false);
  });
});

describe("contract version negotiation", () => {
  it("accepts a common major", () => {
    const result = negotiateContractVersion("^1.0.0", { version: "1.0.0", supportedMajors: [1] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.hostMajor).toBe(1);
  });

  it("disables on no common major with both sides named", () => {
    const result = negotiateContractVersion("^1.0.0", { version: "2.0.0", supportedMajors: [2] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("VERSION_MISMATCH");
    expect(result.reason).toContain("^1.0.0");
    expect(result.reason).toContain("2.0.0");
    expect(result.hostSupportedMajors).toEqual([2]);
  });

  it("parses semver and admitted majors", () => {
    expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver("v1.2.3")).toBeUndefined();
    expect(admittedMajors("^1.0.0")?.has(1)).toBe(true);
    expect(admittedMajors("^1.0.0")?.has(2)).toBe(false);
    expect(admittedMajors("2.x")?.has(2)).toBe(true);
    expect(admittedMajors("not-a-range")).toBeUndefined();
  });
});
