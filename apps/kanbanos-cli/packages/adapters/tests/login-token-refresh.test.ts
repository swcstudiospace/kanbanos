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

  it("shares one refresh between concurrent callers and survives one caller aborting", async () => {
    const fake = fakeStore({
      "provider:snowflake:access_token": "stale-tok",
      "provider:snowflake:refresh_token": "ref-1",
      "provider:snowflake:expires_at": String(NOW - 1000),
      "provider:snowflake:endpoint": "https://acct.snowflakecomputing.com",
    });
    const reply = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const fetchFn = (async (_input: unknown, init?: RequestInit) => {
      calls += 1;
      init?.signal?.addEventListener("abort", () => reply.reject(new Error("aborted")));
      started.resolve();
      return reply.promise;
    }) as typeof fetch;
    const deps = depsWith(fake.store, fetchFn);
    const controller = new AbortController();
    const first = resolveFreshLoginAccessToken(deps, snowflakeSpec, controller.signal);
    await started.promise;
    const second = resolveFreshLoginAccessToken(deps, snowflakeSpec);
    controller.abort(new Error("caller gone"));
    await expect(first).rejects.toThrow("caller gone");
    reply.resolve(Response.json({ access_token: "new-tok", expires_in: 3600 }));
    await expect(second).resolves.toBe("new-tok");
    expect(calls).toBe(1);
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

  it("never sends a refresh token to a host named only by the credential store", async () => {
    const calls: string[] = [];
    const fetchFn = (async (input: unknown) => {
      calls.push(String(input));
      return Response.json({ access_token: "new", expires_in: 3600 });
    }) as typeof fetch;
    const resolve = (templateId: string, loginProviderId: string) => {
      const prefix = `provider:${loginProviderId}`;
      const fake = fakeStore({
        [`${prefix}:access_token`]: "stale-tok",
        [`${prefix}:login_access_token`]: "stale-tok",
        [`${prefix}:refresh_token`]: "ref-1",
        [`${prefix}:expires_at`]: String(NOW - 1000),
        [`${prefix}:client_id`]: "client",
        [`${prefix}:token_endpoint`]: "https://other.example/token",
      });
      return resolveFreshLoginAccessToken(
        { ...depsWith(fake.store, fetchFn), staticFallback: "stale-tok" },
        loginRefreshSpecFor({
          access: { type: "api-key" } as never,
          templateId: templateId as never,
        })!,
      );
    };
    await expect(resolve("xai", "xai-oauth")).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    await expect(resolve("kimi-code-cn", "kimi-code")).resolves.toBe("new");
    await expect(resolve("omp-gitlab-duo-chat", "gitlab-duo")).resolves.toBe("new");
    expect(calls).toEqual([
      "https://auth.kimi.com/api/oauth/token",
      "https://gitlab.com/oauth/token",
    ]);
  });
});
