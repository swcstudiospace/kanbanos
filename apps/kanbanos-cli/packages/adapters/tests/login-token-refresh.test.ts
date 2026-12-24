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

describe("login token refresh — race and fallback paths", () => {
  it("returns the winner token after invalid_grant when the store was rotated concurrently", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const fetchFn = (async () => {
      // Winner process rotates the store while our refresh is in flight.
      fake.data["provider:snowflake:access_token"] = "winner-tok";
      fake.data["provider:snowflake:refresh_token"] = "ref-2";
      fake.data["provider:snowflake:expires_at"] = String(NOW + 3_600_000);
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), snowflakeSpec),
    ).resolves.toBe("winner-tok");
  });

  it("returns the winner token when CAS write-back loses the race", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const store = {
      loadMany: fake.store.loadMany,
      async updateMany() {
        fake.data["provider:snowflake:access_token"] = "winner-tok";
        fake.data["provider:snowflake:refresh_token"] = "ref-2";
        fake.data["provider:snowflake:expires_at"] = String(NOW + 3_600_000);
        return false;
      },
    };
    const fetchFn = (async () =>
      Response.json({
        access_token: "loser-tok",
        refresh_token: "ref-loser",
        expires_in: 3600,
      })) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(store, fetchFn), snowflakeSpec),
    ).resolves.toBe("winner-tok");
  });

  it("falls back to the static config key when the store has no entry at all", async () => {
    const fake = fakeStore({});
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback: "static-key" },
        snowflakeSpec,
      ),
    ).resolves.toBe("static-key");
  });

  it("does not fall back when a stored entry exists but refresh is gone", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:expires_at": String(NOW - 1000),
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback: "static-key" },
        snowflakeSpec,
      ),
    ).resolves.toBeUndefined();
  });

  it("returns undefined for a snowflake endpoint outside snowflakecomputing.com", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://evil.example.com",
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), snowflakeSpec),
    ).resolves.toBeUndefined();
  });

  it("refreshes codex via the static token endpoint", async () => {
    const codexSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "omp-openai-codex" as never,
    })!;
    const fake = fakeStore({
      "provider:openai-codex:access_token": "stale-tok",
      "provider:openai-codex:refresh_token": "cx-ref-1",
      "provider:openai-codex:expires_at": String(NOW - 1000),
      "provider:openai-codex:scopes": "openid offline_access",
    });
    const calls: { url: string; body: string }[] = [];
    const fetchFn = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? "") });
      return Response.json({ access_token: "cx-new", refresh_token: "cx-ref-2", expires_in: 3600 });
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), codexSpec),
    ).resolves.toBe("cx-new");
    expect(calls[0]?.url).toBe("https://auth.openai.com/oauth/token");
    expect(calls[0]?.body).toContain("client_id=app_EMoamEEZ73f0CkXaXp7hrann");
    expect(calls[0]?.body).toContain("scope=openid+offline_access");
  });

  it("throws on non-invalid_grant refresh failures and network errors", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const fiveHundred = (async () =>
      Response.json({ error: "server_error" }, { status: 500 })) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fiveHundred), snowflakeSpec),
    ).rejects.toThrowError(/status 500/);
    const offline = (async () => {
      throw new Error("socket hang up");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, offline), snowflakeSpec),
    ).rejects.toThrowError(/refresh request failed/);
  });

  it("refreshes a shared template only for the key the login issued", async () => {
    const xaiSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "xai" as never,
    })!;
    const fake = fakeStore({
      "provider:xai-oauth:access_token": "stale-tok",
      "provider:xai-oauth:login_access_token": "stale-tok",
      "provider:xai-oauth:refresh_token": "x-ref-1",
      "provider:xai-oauth:expires_at": String(NOW - 1000),
      "provider:xai-oauth:client_id": "x-client",
      "provider:xai-oauth:token_endpoint": "https://auth.x.ai/token",
    });
    const calls: string[] = [];
    const fetchFn = (async (input: unknown) => {
      calls.push(String(input));
      return Response.json({ access_token: "x-new", expires_in: 3600 });
    }) as typeof fetch;
    const resolve = (staticFallback: string) =>
      resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback },
        xaiSpec,
      );
    await expect(resolve("typed-by-user")).resolves.toBe("typed-by-user");
    expect(calls).toEqual([]);
    await expect(resolve("stale-tok")).resolves.toBe("x-new");
    expect(calls).toEqual(["https://auth.x.ai/token"]);
  });

  it("returns undefined (re-login) for an expired shared login token without refresh_token", async () => {
    const xaiSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "xai" as never,
    })!;
    const fake = fakeStore({
      "provider:xai-oauth:access_token": "stale-tok",
      "provider:xai-oauth:login_access_token": "stale-tok",
      "provider:xai-oauth:expires_at": String(NOW - 1000),
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback: "stale-tok" },
        xaiSpec,
      ),
    ).resolves.toBeUndefined();
  });

  it("does not return a pre-PR legacy login token forever: expired legacy login returns undefined", async () => {
    const xaiSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "xai" as never,
    })!;
    // No login_access_token / client_id / token_endpoint (written only by the new sink).
    const fake = fakeStore({
      "provider:xai-oauth:access_token": "legacy-tok",
      "provider:xai-oauth:refresh_token": "x-ref-1",
      "provider:xai-oauth:expires_at": String(NOW - 1000),
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback: "legacy-tok" },
        xaiSpec,
      ),
    ).resolves.toBeUndefined();
  });

  it("uses a fresh stored token when no static key is configured on a shared template", async () => {
    const xaiSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "xai" as never,
    })!;
    const fake = fakeStore({
      "provider:xai-oauth:access_token": "fresh-tok",
      "provider:xai-oauth:login_access_token": "issued-tok",
      "provider:xai-oauth:expires_at": String(NOW + 3_600_000),
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(depsWith(fake.store, fetchFn), xaiSpec),
    ).resolves.toBe("fresh-tok");
  });

  it("refuses to POST the refresh token to a non-https or off-xAI stored endpoint", async () => {
    const xaiSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "xai" as never,
    })!;
    for (const endpoint of ["http://auth.x.ai/token", "https://evil.example/token"]) {
      const fake = fakeStore({
        "provider:xai-oauth:access_token": "stale-tok",
        "provider:xai-oauth:login_access_token": "stale-tok",
        "provider:xai-oauth:refresh_token": "x-ref-1",
        "provider:xai-oauth:expires_at": String(NOW - 1000),
        "provider:xai-oauth:client_id": "x-client",
        "provider:xai-oauth:token_endpoint": endpoint,
      });
      const fetchFn = (async () => {
        throw new Error("must not fetch");
      }) as typeof fetch;
      await expect(
        resolveFreshLoginAccessToken(
          { ...depsWith(fake.store, fetchFn), staticFallback: "stale-tok" },
          xaiSpec,
        ),
      ).resolves.toBeUndefined();
    }
  });

  it("returns a fresh pre-PR legacy login token from the store", async () => {
    const xaiSpec = loginRefreshSpecFor({
      access: { type: "api-key" } as never,
      templateId: "xai" as never,
    })!;
    const fake = fakeStore({
      "provider:xai-oauth:access_token": "legacy-tok",
      "provider:xai-oauth:refresh_token": "x-ref-1",
      "provider:xai-oauth:expires_at": String(NOW + 3_600_000),
    });
    const fetchFn = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback: "legacy-tok" },
        xaiSpec,
      ),
    ).resolves.toBe("legacy-tok");
  });
});
