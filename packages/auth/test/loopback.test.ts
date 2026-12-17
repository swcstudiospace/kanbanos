import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { startLoopbackServer } from "#auth/oauth/loopback";

function httpGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "GET", agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("loopback receiver", () => {
  it("binds 127.0.0.1 on an ephemeral port and resolves with code and state", async () => {
    const session = await startLoopbackServer({ expectedState: "st4te", timeoutMs: 5000 });
    expect(session.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(session.port).toBeGreaterThan(0);
    const response = await httpGet(`${session.redirectUri}?code=abc123&state=st4te`);
    expect(response.status).toBe(200);
    expect(response.body).toContain("Sign-in complete");
    const result = await session.result;
    expect(result.code.reveal()).toBe("abc123");
    expect(result.state).toBe("st4te");
    await expect(httpGet(session.redirectUri)).rejects.toBeInstanceOf(Error);
  });

  it("ignores a state mismatch without settling, and still completes", async () => {
    const session = await startLoopbackServer({ expectedState: "expected", timeoutMs: 5000 });
    const response = await httpGet(`${session.redirectUri}?code=abc&state=forged`);
    expect(response.status).toBe(400);
    expect(response.body).toContain("could not be completed");
    // The forged request did not settle the flow: a genuine callback still succeeds.
    const ok = await httpGet(`${session.redirectUri}?code=abc&state=expected`);
    expect(ok.status).toBe(200);
    const result = await session.result;
    expect(result.code.reveal()).toBe("abc");
    await expect(httpGet(session.redirectUri)).rejects.toBeInstanceOf(Error);
  });

  it("rejects an error parameter without echoing server text", async () => {
    const session = await startLoopbackServer({ expectedState: "s", timeoutMs: 5000 });
    await httpGet(`${session.redirectUri}?error=access_denied&error_description=nope&state=s`);
    await expect(session.result).rejects.toMatchObject({ code: "access_denied" });
  });

  it("ignores an error parameter that arrives without a matching state", async () => {
    const session = await startLoopbackServer({ expectedState: "s", timeoutMs: 5000 });
    const response = await httpGet(`${session.redirectUri}?error=access_denied`);
    expect(response.status).toBe(400);
    // Not settled by the unauthenticated request: the same error with the correct
    // state is what settles the flow.
    await httpGet(`${session.redirectUri}?error=access_denied&state=s`);
    await expect(session.result).rejects.toMatchObject({ code: "access_denied" });
  });

  it("times out and closes", async () => {
    const session = await startLoopbackServer({ expectedState: "s", timeoutMs: 40 });
    await expect(session.result).rejects.toMatchObject({ code: "timeout" });
    await expect(httpGet(session.redirectUri)).rejects.toBeInstanceOf(Error);
  });

  it("aborts via signal", async () => {
    const controller = new AbortController();
    const session = await startLoopbackServer({
      expectedState: "s",
      timeoutMs: 5000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(session.result).rejects.toMatchObject({ code: "aborted" });
  });

  it("aborts via close()", async () => {
    const session = await startLoopbackServer({ expectedState: "s", timeoutMs: 5000 });
    await session.close();
    await expect(session.result).rejects.toMatchObject({ code: "aborted" });
  });

  it("ignores unrelated paths and foreign Host headers without settling", async () => {
    const session = await startLoopbackServer({ expectedState: "s", timeoutMs: 5000 });
    const origin = `http://127.0.0.1:${session.port}`;
    expect((await httpGet(`${origin}/favicon.ico`)).status).toBe(404);
    expect(
      (await httpGet(`${origin}/callback?code=c&state=s`, { Host: "evil.example" })).status,
    ).toBe(400);
    const ok = await httpGet(`${origin}/callback?code=c&state=s`);
    expect(ok.status).toBe(200);
    await expect(session.result).resolves.toMatchObject({ state: "s" });
  });
});
