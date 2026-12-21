import { describe, expect, it } from "vitest";
import {
  loginRefreshSpecFor,
  resolveFreshLoginAccessToken,
  type LoginRefreshDeps,
} from "../src/model/login-token-refresh.js";

const NOW = 1_700_000_000_000;

function fakeStore(initial: Record<string, string | null>) {
  const data = { ...initial };
  let reads = 0;
  return {
    data,
    get reads() {
      return reads;
    },
    store: {
      async loadMany(keys: readonly string[]) {
        reads += 1;
        return Object.fromEntries(keys.map((key) => [key, data[key] ?? null]));
      },
      async updateMany(
        changes: Readonly<Record<string, string | null>>,
        options?: { expected?: Readonly<Record<string, string | null>> },
      ) {
        for (const [key, expected] of Object.entries(options?.expected ?? {})) {
          if ((data[key] ?? null) !== expected) return false;
        }
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete data[key];
          else data[key] = value;
        }
        return true;
      },
    },
  };
}

const snowflakeSpec = loginRefreshSpecFor({
  access: { type: "api-key" } as never,
  templateId: "omp-snowflake-messages" as never,
})!;

function depsWith(store: LoginRefreshDeps["store"], fetchFn: typeof fetch): LoginRefreshDeps {
  return { store, fetchFn, now: () => NOW };
}

describe("login token refresh", () => {
  it("maps builtin templates to login refresh specs and rejects non-api-key access", () => {
    expect(snowflakeSpec.loginProviderId).toBe("snowflake");
    expect(
      loginRefreshSpecFor({
        access: { type: "api-key" } as never,
        templateId: "omp-openai-codex" as never,
      })?.loginProviderId,
    ).toBe("openai-codex");
    expect(
      loginRefreshSpecFor({
        access: { type: "zhipu-account" } as never,
        templateId: "omp-snowflake-messages" as never,
      }),
    ).toBeUndefined();
    expect(
      loginRefreshSpecFor({
        access: { type: "api-key" } as never,
        templateId: "omp-openai" as never,
      }),
    ).toBeUndefined();
  });

  it("returns the stored token while fresh without fetching", async () => {
    const { store } = fakeStore({
      "provider:snowflake:access_token": "fresh-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW + 3_600_000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(store, fetchFn), snowflakeSpec),
    ).resolves.toBe("fresh-tok");
  });

  it("refreshes an expired token and CAS-writes the rotation", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:scopes": "refresh_token",
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const calls: { url: string; body: string }[] = [];
    const fetchFn = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? "") });
      return Response.json({
        access_token: "new-tok",
        refresh_token: "ref-2",
        expires_in: 3600,
      });
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), snowflakeSpec),
    ).resolves.toBe("new-tok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://acct.snowflakecomputing.com/oauth/token-request");
    expect(calls[0]?.body).toContain("grant_type=refresh_token");
    expect(calls[0]?.body).toContain("refresh_token=ref-1");
    expect(calls[0]?.body).toContain("client_id=LOCAL_APPLICATION");
    expect(fake.data["provider:snowflake:access_token"]).toBe("new-tok");
    expect(fake.data["provider:snowflake:refresh_token"]).toBe("ref-2");
    expect(fake.data["provider:snowflake:expires_at"]).toBe(String(NOW + 3_600_000));
  });

  it("returns undefined on invalid_grant instead of throwing", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-dead",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const fetchFn = (async () =>
      Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), snowflakeSpec),
    ).resolves.toBeUndefined();
  });

  it("returns undefined when no refresh token is stored", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), snowflakeSpec),
    ).resolves.toBeUndefined();
  });
});
