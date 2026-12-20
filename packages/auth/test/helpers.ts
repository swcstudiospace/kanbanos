import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { OAuthCredential } from "#auth/credential";
import type { FetchLike } from "#auth/oauth/http";
import { Secret } from "#auth/secret";

export const CANARY = "CANARY-sk-live-0123456789abcdef";

const dirs: string[] = [];

export async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kanbanos-auth-"));
  dirs.push(dir);
  return dir;
}

export async function cleanupTempDirs(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: URLSearchParams;
  /** Lowercased header name -> value of the request. */
  readonly headers: Readonly<Record<string, string>>;
  /** Raw request body string (JSON bodies are not form-encoded). */
  readonly rawBody: string;
}

export function fakeFetch(
  handler: (call: RecordedCall, index: number) => Response | Promise<Response>,
): {
  fn: FetchLike;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fn: FetchLike = async (url, init) => {
    const rawBody = String(init?.body ?? "");
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined && init.headers !== null) {
      for (const [key, value] of Object.entries(init.headers as Record<string, unknown>)) {
        if (typeof value === "string") headers[key.toLowerCase()] = value;
      }
    }
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      body: new URLSearchParams(rawBody),
      headers,
      rawBody,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fn, calls };
}

export function fakeClock(start = 1_700_000_000_000): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
  advance: (ms: number) => void;
} {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

export function oauthCredential(
  overrides: Partial<Omit<OAuthCredential, "kind">> = {},
): OAuthCredential {
  return {
    kind: "oauth",
    accessToken: new Secret("access-1"),
    refreshToken: new Secret("refresh-1"),
    expiresAt: 0,
    scopes: ["read"],
    tokenType: "Bearer",
    ...overrides,
  };
}

export async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

export function renderEverything(value: unknown): string[] {
  const parts: string[] = [inspect(value, { depth: 10, showHidden: true })];
  try {
    parts.push(JSON.stringify(value) ?? "");
  } catch {
    // non-serialisable values are covered by inspect
  }
  if (value instanceof Error) {
    parts.push(value.message, value.stack ?? "", String(value));
  } else {
    parts.push(String(value));
  }
  return parts;
}
