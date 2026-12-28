import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as FsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createGoogleVertexFetch } from "../src/model/vertex-kiro-fetch.js";

// Swaps the ADC file around the read's open() call, inside the window between
// the containment check and the read.
const swap = vi.hoisted(() => ({
  before: undefined as ((path: string) => void) | undefined,
  after: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      swap.before?.(String(args[0]));
      const handle = await actual.open(...args);
      swap.after?.(String(args[0]));
      return handle;
    },
  };
});

const PINS = { KANBANOS_VERTEX_PROJECT: "kanbanos-proj", KANBANOS_VERTEX_LOCATION: "us-central1" };
const saved = Object.keys(PINS).map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  Object.assign(process.env, PINS);
});

afterEach(() => {
  swap.before = undefined;
  swap.after = undefined;
  vi.restoreAllMocks();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const CONTENT = JSON.stringify({ type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" });

function adcFixture() {
  const adcPath = join(mkdtempSync(join(tmpdir(), "kanbanos-adc-read-")), "adc.json");
  writeFileSync(adcPath, CONTENT, { mode: 0o600 });
  const apiKey = JSON.stringify({ adcPath, adcSha256: createHash("sha256").update(CONTENT).digest("hex") });
  const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ access_token: "ya29.x", expires_in: 3600 }));
  const underlying = vi.fn<typeof fetch>(async () => Response.json({}));
  const shim = createGoogleVertexFetch(underlying, { apiKey, tokenFetch });
  const send = () =>
    shim("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent", {
      method: "POST",
      body: "{}",
    });
  return { adcPath, send, tokenFetch };
}

describe.skipIf(process.platform === "win32")("vertex ADC file read", () => {
  it("F-50: refuses a file swapped for a symlink after the containment check", async () => {
    const { send, tokenFetch } = adcFixture();
    swap.before = (path) => {
      unlinkSync(path);
      symlinkSync("/etc/hosts", path);
    };
    await expect(send()).rejects.toThrow(/not found/);
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  it("F-50: refuses a parent directory swapped during the read", async () => {
    const { send, tokenFetch } = adcFixture();
    swap.after = (path) => {
      renameSync(dirname(path), `${dirname(path)}-moved`);
      mkdirSync(dirname(path));
      writeFileSync(path, CONTENT);
    };
    await expect(send()).rejects.toThrow(/changed during read/);
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  it("F-56: refuses a world-writable file in the temp directory", async () => {
    const { adcPath, send, tokenFetch } = adcFixture();
    chmodSync(adcPath, 0o666);
    await expect(send()).rejects.toThrow(/temp directory/);
    expect(tokenFetch).not.toHaveBeenCalled();
  });

  // Root-owned files are accepted, so a root test run cannot fake a foreign owner.
  it.skipIf(process.getuid?.() === 0)("F-56: refuses another user's file in the temp directory", async () => {
    const { send, tokenFetch } = adcFixture();
    const uid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    await expect(send()).rejects.toThrow(/temp directory/);
    expect(tokenFetch).not.toHaveBeenCalled();
  });
});
