import { describe, expect, it } from "vitest";

import { readFetchRequestText, readStreamTextWithin } from "../src/model/wire-readers.js";

describe("bounded request readers", () => {
  it("returns undefined past the cap without waiting on the other tee branch", async () => {
    const request = new Request("https://example.test", { method: "POST", body: "12345" });
    expect(await readStreamTextWithin(request.clone().body!, 4)).toBeUndefined();
    expect(await readStreamTextWithin(request.body!, 5)).toBe("12345");
  });

  it("refuses an oversized Request body under the caller's label", async () => {
    const request = new Request("https://example.test", { method: "POST", body: new Uint8Array(16 * 1024 * 1024 + 1) });
    await expect(readFetchRequestText(request, undefined, "Kiro")).rejects.toThrow(/Kiro request body exceeds the 16MiB size limit/);
  });
});
