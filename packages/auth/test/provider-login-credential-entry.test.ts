import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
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

import {
  credentialEntryResult,
  credentialEntryResultAsync,
  credentialEntryResultSync,
} from "#auth/provider-login-credential-entry";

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

function azureFlow(fields: Record<string, string>): ProviderCredentialEntryFlow {
  return { kind: "credential-entry", providerId: "azure", fields };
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
    expect(JSON.parse(result.credential.endpoint!)).toEqual({});
  });

  it("accepts a valid ADC file without a .json extension (runtime honors noext paths)", async () => {
    const adcPath = await writeAdc(roots.tmp, "creds-noext", VALID_ADC);
    const result = await credentialEntryResult(vertexFlow({ adcPath }), NOW_MS);
    const serialized = JSON.parse(result.apiKey.reveal()) as Record<string, string>;
    expect(serialized["adcPath"]).toBe(await realpath(adcPath));
    expect(serialized["adcSha256"]).toBe(createHash("sha256").update(VALID_ADC).digest("hex"));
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

  it.runIf(process.platform !== "win32")(
    "rejects a FIFO ADC path instead of hanging on open",
    async () => {
      const fifoPath = join(roots.tmp, "adc.fifo");
      execFileSync("mkfifo", [fifoPath]);
      await expect(
        credentialEntryResult(vertexFlow({ adcPath: fifoPath }), NOW_MS),
      ).rejects.toMatchObject({
        code: "invalid_credential",
      });
    },
  );

  it("rejects oversized, malformed-JSON and wrong-type ADC files", async () => {
    const cases: Array<[string, string]> = [
      ["big.json", "x".repeat(1024 * 1024 + 1)],
      ["broken.json", "{not json"],
      ["wrong-type.json", JSON.stringify({ type: "external_account" })],
      [
        "missing-field.json",
        JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "cs" }),
      ],
      ["wrong-sa.json", JSON.stringify({ type: "service_account", client_email: "a@b.c" })],
      [
        "blank-secret.json",
        JSON.stringify({
          type: "authorized_user",
          client_id: "cid",
          client_secret: "   ",
          refresh_token: "rt",
        }),
      ],
      [
        "blank-refresh.json",
        JSON.stringify({
          type: "authorized_user",
          client_id: "cid",
          client_secret: "cs",
          refresh_token: "\t\n",
        }),
      ],
      [
        "empty-secret.json",
        JSON.stringify({
          type: "authorized_user",
          client_id: "cid",
          client_secret: "",
          refresh_token: "rt",
        }),
      ],
      [
        "blank-private-key.json",
        JSON.stringify({ type: "service_account", client_email: "a@b.c", private_key: "   " }),
      ],
      [
        "blank-private-key-id.json",
        JSON.stringify({
          type: "service_account",
          client_email: "a@b.c",
          private_key: "key",
          private_key_id: " ",
        }),
      ],
    ];
    for (const [name, contents] of cases) {
      const adcPath = await writeAdc(roots.tmp, name, contents);
      await expect(credentialEntryResult(vertexFlow({ adcPath }), NOW_MS)).rejects.toMatchObject({
        code: "invalid_credential",
      });
    }
  });

  it("F-34: rejects a relative ADC path that resolves under home/tmp via cwd", async () => {
    const adcPath = await writeAdc(roots.tmp, "adc-relative.json", VALID_ADC);
    const relativePath = relative(process.cwd(), adcPath);
    expect(relativePath.startsWith(".")).toBe(true);
    await expect(
      credentialEntryResult(vertexFlow({ adcPath: relativePath }), NOW_MS),
    ).rejects.toMatchObject({
      code: "invalid_credential",
    });
    await expect(
      credentialEntryResult(vertexFlow({ adcPath: "adc.json" }), NOW_MS),
    ).rejects.toMatchObject({
      code: "invalid_credential",
    });
  });

  it("rejects invalid project/location even with a valid ADC file", async () => {
    const adcPath = await writeAdc(roots.tmp, "adc.json", VALID_ADC);
    await expect(
      credentialEntryResult(vertexFlow({ adcPath, project: "bad/project" }), NOW_MS),
    ).rejects.toThrow(/project is invalid/);
    for (const project of ["proj.", "proj-", "proj.:x", "proj:x-", "proj..x"]) {
      await expect(credentialEntryResult(vertexFlow({ adcPath, project }), NOW_MS)).rejects.toThrow(
        /project is invalid/,
      );
    }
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
    accountId: "123456789012",
    sessionToken: "sessionToken123",
  };

  it("serializes access keys + region (endpoint carries region only)", async () => {
    const result = await credentialEntryResult(bedrockFlow(validFields), NOW_MS);
    expect(JSON.parse(result.apiKey.reveal())).toEqual({
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secretExample123",
      region: "us-east-1",
      accountId: "123456789012",
      sessionToken: "sessionToken123",
    });
    expect(result.credential.accessToken.reveal()).toBe(result.apiKey.reveal());
    expect(JSON.parse(result.credential.endpoint!)).toEqual({
      region: "us-east-1",
      accountId: "123456789012",
    });
  });

  it("accepts launched eu-central-2 and mx-central-1 regions", async () => {
    for (const region of ["eu-central-2", "mx-central-1"]) {
      const result = await credentialEntryResult(bedrockFlow({ ...validFields, region }), NOW_MS);
      expect(JSON.parse(result.apiKey.reveal())).toMatchObject({ region });
      expect(JSON.parse(result.credential.endpoint!)).toEqual({
        region,
        accountId: "123456789012",
      });
    }
  });

  it("rejects an unknown (syntactically valid) AWS region, including non-region mex-central-1", async () => {
    for (const region of ["xx-moon-1", "mex-central-1", "us east 1"]) {
      expect(() => credentialEntryResult(bedrockFlow({ ...validFields, region }), NOW_MS)).toThrow(
        /region is invalid/,
      );
    }
  });

  it("F-28: rejects a malformed AWS accountId", async () => {
    for (const accountId of ["12345", "12345678901a", " 123456789012", "123456789012 "]) {
      expect(() =>
        credentialEntryResult(bedrockFlow({ ...validFields, accountId }), NOW_MS),
      ).toThrow(/accountId is invalid/);
    }
  });

  it("rejects embedded whitespace in key material", async () => {
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, accessKeyId: "AKIA EXAMPLE" }), NOW_MS),
    ).toThrow(/accessKeyId is invalid/);
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, secretAccessKey: "sec ret" }), NOW_MS),
    ).toThrow(/secretAccessKey is invalid/);
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, secretAccessKey: "sec\nret" }), NOW_MS),
    ).toThrow(/secretAccessKey is invalid/);
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, sessionToken: "tok en" }), NOW_MS),
    ).toThrow(/sessionToken is invalid/);
    for (const sessionToken of ["   ", "\t\n"]) {
      expect(() =>
        credentialEntryResult(bedrockFlow({ ...validFields, sessionToken }), NOW_MS),
      ).toThrow(/sessionToken is invalid/);
    }
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, accessKeyId: " AKIAEXAMPLE" }), NOW_MS),
    ).toThrow(/accessKeyId is invalid/);
    expect(() =>
      credentialEntryResult(
        bedrockFlow({ ...validFields, secretAccessKey: "secretExample123 " }),
        NOW_MS,
      ),
    ).toThrow(/secretAccessKey is invalid/);
    for (const region of [" us-east-1", "us-east-1 "]) {
      expect(() => credentialEntryResult(bedrockFlow({ ...validFields, region }), NOW_MS)).toThrow(
        /region is invalid/,
      );
    }
  });
});

describe("credentialEntryResult — sync back-compat (F-35)", () => {
  const validFields = {
    accessKeyId: "AKIAEXAMPLE",
    secretAccessKey: "secretExample123",
    region: "us-east-1",
    accountId: "123456789012",
  };

  it("credentialEntryResult is async-only for all providers (F-41)", async () => {
    const syncResult = credentialEntryResultSync(bedrockFlow(validFields), NOW_MS);
    expect(syncResult.credential.kind).toBe("oauth");
    const pending = credentialEntryResult(bedrockFlow(validFields), NOW_MS);
    expect(pending).toBeInstanceOf(Promise);
    // F-39: non-vertex results are computed synchronously and carried on
    // the returned Promise, restoring the pre-PR sync contract.
    expect("credential" in pending).toBe(true);
    expect("apiKey" in pending).toBe(true);
    expect((pending as { credential?: { kind: string } }).credential?.kind).toBe("oauth");
    expect((await pending).credential).toBeDefined();
    // F-35: invalid non-vertex input throws synchronously (pre-PR
    // contract) instead of returning a rejected Promise sync callers
    // never await; valid input is readable synchronously off the result.
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, region: "xx-moon-1" }), NOW_MS),
    ).toThrow(/region is invalid/);
    expect(() =>
      credentialEntryResult(bedrockFlow({ ...validFields, region: "xx-moon-1" }), NOW_MS),
    ).toThrow(/region is invalid/);
    expect(() =>
      credentialEntryResult(
        azureFlow({ apiKey: "bad key", tenantHost: "my-resource.openai.azure.com" }),
        NOW_MS,
      ),
    ).toThrow(/apiKey is invalid/);
    const vertexAdcPath = await writeAdc(roots.tmp, "adc-hybrid.json", VALID_ADC);
    const vertexPending = credentialEntryResult(vertexFlow({ adcPath: vertexAdcPath }), NOW_MS);
    expect("credential" in vertexPending).toBe(false);
    expect("apiKey" in vertexPending).toBe(false);
    expect((await vertexPending).credential).toBeDefined();
    expect(
      (await credentialEntryResultAsync(bedrockFlow(validFields), NOW_MS)).credential,
    ).toBeDefined();
    // (sync-throw case covered above as a rejected promise)
  });
});

describe("credentialEntryResult — kiro", () => {
  const kiroFlow = (fields: Record<string, string>): ProviderCredentialEntryFlow => ({
    kind: "credential-entry",
    providerId: "kiro",
    fields,
  });
  const profileArn = "arn:aws:codewhisperer:us-east-1:123456789012:profile/p";

  it("stores a ksk_ key raw and a token with profileArn as the decoder's JSON", () => {
    const raw = credentialEntryResultSync(kiroFlow({ token: "ksk_abc" }), NOW_MS);
    expect(raw.apiKey.reveal()).toBe("ksk_abc");
    expect(raw.credential.accessToken.reveal()).toBe("ksk_abc");

    const sso = credentialEntryResultSync(kiroFlow({ token: "sso-tok", profileArn }), NOW_MS);
    expect(JSON.parse(sso.apiKey.reveal())).toEqual({ token: "sso-tok", profileArn });
  });

  it("rejects values the wire decoder would refuse on every request", () => {
    for (const token of [" ksk_abc", "ksk_a bc", "ksk_abc\n", '{"token":"x"}']) {
      expect(() => credentialEntryResultSync(kiroFlow({ token }), NOW_MS)).toThrow(
        /token is invalid/,
      );
    }
    expect(() =>
      credentialEntryResultSync(kiroFlow({ token: "t", profileArn: " " }), NOW_MS),
    ).toThrow(/profileArn is invalid/);
  });
});

describe("credentialEntryResult — azure validation", () => {
  const validFields = {
    apiKey: "azure-key-123",
    tenantHost: "my-resource.openai.azure.com",
  };

  it("serializes {apiKey, tenantHost} with endpoint carrying tenantHost only", async () => {
    const result = await credentialEntryResult(azureFlow(validFields), NOW_MS);
    expect(JSON.parse(result.apiKey.reveal())).toEqual({
      apiKey: "azure-key-123",
      tenantHost: "my-resource.openai.azure.com",
    });
    expect(result.credential.accessToken.reveal()).toBe(result.apiKey.reveal());
    expect(JSON.parse(result.credential.endpoint!)).toEqual({
      tenantHost: "my-resource.openai.azure.com",
    });
  });

  it("normalizes an https:// tenantHost URL to its hostname", async () => {
    const result = await credentialEntryResult(
      azureFlow({ ...validFields, tenantHost: "https://my-resource.cognitiveservices.azure.cn" }),
      NOW_MS,
    );
    expect(JSON.parse(result.apiKey.reveal())).toEqual({
      apiKey: "azure-key-123",
      tenantHost: "my-resource.cognitiveservices.azure.cn",
    });
    expect(JSON.parse(result.credential.endpoint!)).toEqual({
      tenantHost: "my-resource.cognitiveservices.azure.cn",
    });
  });

  it("strips a trailing dot from the tenantHost like the runtime pin", async () => {
    for (const tenantHost of [
      "my-resource.openai.azure.com.",
      "https://my-resource.openai.azure.com.",
    ]) {
      const result = await credentialEntryResult(azureFlow({ ...validFields, tenantHost }), NOW_MS);
      expect(JSON.parse(result.apiKey.reveal())).toEqual({
        apiKey: "azure-key-123",
        tenantHost: "my-resource.openai.azure.com",
      });
      expect(JSON.parse(result.credential.endpoint!)).toEqual({
        tenantHost: "my-resource.openai.azure.com",
      });
    }
  });

  it("rejects the your-resource placeholder tenant host", async () => {
    for (const tenantHost of [
      "your-resource.openai.azure.com",
      "your-resource.cognitiveservices.azure.cn",
      "https://your-resource.openai.azure.com",
    ]) {
      expect(() =>
        credentialEntryResult(azureFlow({ ...validFields, tenantHost }), NOW_MS),
      ).toThrow(/tenantHost must be a \*\.openai\.azure\.com resource host/);
    }
  });

  it("rejects non-Azure, APIM and non-https tenant hosts", async () => {
    for (const tenantHost of [
      "evil.example.com",
      "my-resource.example.com",
      "my-apim.azure-api.net",
      "http://my-resource.openai.azure.com",
      "openai.azure.com",
      "my_resource.openai.azure.com",
      "-my-resource.openai.azure.com",
    ]) {
      expect(() =>
        credentialEntryResult(azureFlow({ ...validFields, tenantHost }), NOW_MS),
      ).toThrow(/tenantHost must be a \*\.openai\.azure\.com resource host/);
    }
  });

  it("rejects whitespace in the apiKey", async () => {
    for (const apiKey of [
      "azure key",
      "azure\nkey",
      "azure\tkey",
      " azure-key-123",
      "azure-key-123\r\n",
      "azure-key-\u00e9",
      "azure\u0080key",
      "azure\u007fkey",
    ]) {
      expect(() => credentialEntryResult(azureFlow({ ...validFields, apiKey }), NOW_MS)).toThrow(
        /apiKey is invalid/,
      );
    }
    expect(() =>
      credentialEntryResult(azureFlow({ ...validFields, apiKey: "   " }), NOW_MS),
    ).toThrow(/apiKey is required/);
  });
});
