import { afterEach, beforeEach, vi } from "vitest";

// 根因：出口校验在注入的 transport 之前做公网 DNS 解析，本包用例只注入 transport、不打
// fetch 桩，../../tests/setup/stubbed-fetch.ts 因此不生效（ENOTFOUND provider.example.com）。
// 打上拒绝一切的全局桩：DNS 走固定公网地址，任何绕过注入端口的请求直接失败。
beforeEach(() => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("unexpected network request");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
