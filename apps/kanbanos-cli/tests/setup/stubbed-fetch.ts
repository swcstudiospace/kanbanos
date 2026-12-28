// 根因：出口加固后，provider 请求先对目的主机做公网 DNS 校验，再经 npm undici.fetch 发送，
// 两步都绕过测试对 globalThis.fetch 的桩：请求打到真实 DNS 与真实供应商（ENOTFOUND、401）。
// 仅当测试打了 fetch 桩时生效：DNS 返回固定公网地址（不会建立连接），undici.fetch 交给桩；未打桩时原样。
import type * as DnsPromises from "node:dns/promises";
import type * as Undici from "undici";
import { vi } from "vitest";

const nativeFetch = globalThis.fetch;
const STUB_ADDRESS = { address: "93.184.215.14", family: 4 };

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof DnsPromises>();
  const lookup = ((hostname: string, options?: { all?: boolean }) =>
    globalThis.fetch === nativeFetch
      ? actual.lookup(hostname, options as never)
      : Promise.resolve(options?.all ? [STUB_ADDRESS] : STUB_ADDRESS)) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof Undici>();
  const fetch = ((input: Parameters<typeof actual.fetch>[0], init: Parameters<typeof actual.fetch>[1]) =>
    globalThis.fetch === nativeFetch
      ? actual.fetch(input, init)
      : globalThis.fetch(input as never, init as never)) as typeof actual.fetch;
  return { ...actual, fetch, default: { ...actual, fetch } };
});
