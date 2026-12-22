import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ProviderCredentialEntryFlow } from "#auth/provider-login-credential-entry";

// Re-root homedir/tmpdir at throwaway dirs (siblings under the real tmpdir) so
// an ADC file in a third sibling dir is genuinely outside every containment
// root (home / cwd / tmp) the login validation checks.
const roots = vi.hoisted(() => ({ home: "", tmp: "" }));
vi.mock("node:os", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:os")>();
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  roots.home = await fs.mkdtemp(path.join(orig.tmpdir(), "kanbanos-auth-home-"));
  roots.tmp = await fs.mkdtemp(path.join(orig.tmpdir(), "kanbanos-auth-tmp-"));
  return { ...orig, homedir: () => roots.home, tmpdir: () => roots.tmp };
});

import { credentialEntryResult } from "#auth/provider-login-credential-entry";

const NOW_MS = 1_700_000_000_000;
const outsideDirs: string[] = [];

afterAll(async () => {
  for (const dir of [roots.home, roots.tmp, ...outsideDirs]) {
    if (dir.length > 0) await rm(dir, { recursive: true, force: true });
  }
});

const VALID_ADC = JSON.stringify({
  type: "authorized_user",
  client_id: "cid",
  client_secret: "cs-secret",
  refresh_token: "rt-1",
});

function vertexFlow(fields: Record<string, string>): ProviderCredentialEntryFlow {
  return { kind: "credential-entry", providerId: "google-vertex", fields };
}

function bedrockFlow(fields: Record<string, string>): ProviderCredentialEntryFlow {
  return { kind: "credential-entry", providerId: "amazon-bedrock", fields };
}

async function writeAdc(dir: string, name: string, contents: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, contents, "utf8");
  return file;
}

describe("credentialEntryResult — google-vertex ADC validation", () => {
  it("stores canonical realpath + SHA-256 fingerprint (never token material), with bound project/location", async () => {
    const adcPath = await writeAdc(roots.tmp, "adc.json", VALID_ADC);
    const result = await credentialEntryResult(
      vertexFlow({ adcPath, project: "my-project", location: "us-central1" }),
      NOW_MS,
    );
    const serialized = JSON.parse(result.apiKey.reveal()) as Record<string, string>;
    expect(serialized).toEqual({
      adcPath: await realpath(adcPath),
      adcSha256: createHash("sha256").update(VALID_ADC).digest("hex"),
      project: "my-project",
      location: "us-central1",
    });
    expect(result.apiKey.reveal()).not.toContain("cs-secret");
    expect(result.credential.accessToken.reveal()).toBe(result.apiKey.reveal());
    expect(JSON.parse(result.credential.endpoint)).toEqual({});
  });

  it("rejects an ADC file outside home/cwd/tmp roots", async () => {
    const outside = await mkdtemp(join(dirname(roots.tmp), "kanbanos-auth-outside-"));
    outsideDirs.push(outside);
    const adcPath = await writeAdc(outside, "adc.json", VALID_ADC);
    await expect(credentialEntryResult(vertexFlow({ adcPath }), NOW_MS)).rejects.toMatchObject({
      code: "invalid_credential",
    });
    await expect(credentialEntryResult(vertexFlow({ adcPath }), NOW_MS)).rejects.toThrow(
      /ADC credentials file is invalid/,
    );
  });

  it("rejects non-.json, oversized, malformed-JSON and wrong-type ADC files", async () => {
    const cases: Array<[string, string]> = [
      ["adc.txt", VALID_ADC],
      ["big.json", "x".repeat(1024 * 1024 + 1)],
      ["broken.json", "{not json"],
      ["wrong-type.json", JSON.stringify({ type: "external_account" })],
      [
        "missing-field.json",
        JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs" }),
      ],
      [
        "wrong-sa.json",
        JSON.stringify({ type: "service_account", client_email: "a@b.c" }),
      ],
    ];
    for (const [name, contents] of cases) {
      const adcPath = await writeAdc(roots.tmp, name, contents);
      await expect(credentialEntryResult(vertexFlow({ adcPath }), NOW_MS)).rejects.toMatchObject({
        code: "invalid_credential",
      });
    }
  });

  it("rejects invalid project/location even with a valid ADC file", async () => {
    const adcPath = await writeAdc(roots.tmp, "adc.json", VALID_ADC);
    await expect(
      credentialEntryResult(vertexFlow({ adcPath, project: "bad_project" }), NOW_MS),
    ).rejects.toThrow(/project is invalid/);
    await expect(
      credentialEntryResult(vertexFlow({ adcPath, location: "bad/location" }), NOW_MS),
    ).rejects.toThrow(/location is invalid/);
  });
});

describe("credentialEntryResult — amazon-bedrock validation", () => {
  const validFields = {
    accessKeyId: "AKIAEXAMPLE",
    secretAccessKey: "secretExample123",
    region: "us-east-1",
    sessionToken: "sessionToken123",
  };

  it("serializes access keys + region (endpoint carries region only)", async () => {
    const result = await credentialEntryResult(bedrockFlow(validFields), NOW_MS);
    expect(JSON.parse(result.apiKey.reveal())).toEqual({
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secretExample123",
      region: "us-east-1",
      sessionToken: "sessionToken123",
    });
    expect(result.credential.accessToken.reveal()).toBe(result.apiKey.reveal());
    expect(JSON.parse(result.credential.endpoint)).toEqual({ region: "us-east-1" });
  });

  it("accepts launched eu-central-2 and mex-central-1 regions", async () => {
    for (const region of ["eu-central-2", "mex-central-1"]) {
      const result = await credentialEntryResult(bedrockFlow({ ...validFields, region }), NOW_MS);
      expect(JSON.parse(result.apiKey.reveal())).toMatchObject({ region });
      expect(JSON.parse(result.credential.endpoint)).toEqual({ region });
    }
  });

  it("rejects an unknown (syntactically valid) AWS region", async () => {
    await expect(
      credentialEntryResult(bedrockFlow({ ...validFields, region: "xx-moon-1" }), NOW_MS),
    ).rejects.toMatchObject({ code: "invalid_credential" });
    await expect(
      credentialEntryResult(bedrockFlow({ ...validFields, region: "xx-moon-1" }), NOW_MS),
    ).rejects.toThrow(/region is invalid/);
  });

  it("rejects embedded whitespace in key material", async () => {
    await expect(
      credentialEntryResult(bedrockFlow({ ...validFields, accessKeyId: "AKIA EXAMPLE" }), NOW_MS),
    ).rejects.toThrow(/accessKeyId is invalid/);
    await expect(
      credentialEntryResult(bedrockFlow({ ...validFields, secretAccessKey: "sec ret" }), NOW_MS),
    ).rejects.toThrow(/secretAccessKey is invalid/);
    await expect(
      credentialEntryResult(bedrockFlow({ ...validFields, secretAccessKey: "sec\nret" }), NOW_MS),
    ).rejects.toThrow(/secretAccessKey is invalid/);
    await expect(
      credentialEntryResult(bedrockFlow({ ...validFields, sessionToken: "tok en" }), NOW_MS),
    ).rejects.toThrow(/sessionToken is invalid/);
  });
});
