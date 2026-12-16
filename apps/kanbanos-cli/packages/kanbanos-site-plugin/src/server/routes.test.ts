import { describe, expect, it } from "vitest";
import { resourcePath } from "./routes.ts";

const SITE = "1978123456789012480";
const DEP = "1978123456789012481";

describe("resourcePath", () => {
  it.each([
    ["kanbanos-site://usage", "/api/v1/sites/usage"],
    ["kanbanos-site://plans", "/api/v1/sites/plans"],
    ["kanbanos-site://sites", "/api/v1/sites"],
    ["kanbanos-site://sites?cursor=", "/api/v1/sites"],
    [
      "kanbanos-site://sites?cursor=a%2Fb&limit=20",
      "/api/v1/sites?cursor=a%2Fb&limit=20",
    ],
    [`kanbanos-site://sites/${SITE}`, `/api/v1/sites/${SITE}`],
    [
      `kanbanos-site://sites/${SITE}/deployments?cursor=x`,
      `/api/v1/sites/${SITE}/deployments?cursor=x`,
    ],
    [
      `kanbanos-site://sites/${SITE}/deployments/${DEP}`,
      `/api/v1/sites/${SITE}/deployments/${DEP}`,
    ],
    [`kanbanos-site://sites/${SITE}/cover`, `/api/v1/sites/${SITE}/cover`],
    [`kanbanos-site://sites/${SITE}/analytics`, `/api/v1/sites/${SITE}/analytics`],
    [
      `kanbanos-site://sites/${SITE}/analytics?range=30d`,
      `/api/v1/sites/${SITE}/analytics?range=30d`,
    ],
    [
      `kanbanos-site://sites/analytics/pv24h?siteIds=${SITE},${DEP}`,
      `/api/v1/sites/analytics/pv24h?siteIds=${SITE}%2C${DEP}`,
    ],
    [
      `kanbanos-site://sites/${SITE}/deployments/${DEP}/logs?offset=12`,
      `/api/v1/sites/${SITE}/deployments/${DEP}/logs?offset=12`,
    ],
  ])("maps %s", (uri, path) => {
    expect(resourcePath(uri)).toBe(path);
  });

  it.each([
    "kanbanos-site://other",
    "https://sites/1",
    "kanbanos-site://usage?cursor=1",
    "kanbanos-site://plans?limit=1",
    "kanbanos-site://plans/free",
    "kanbanos-site://sites/abc",
    "kanbanos-site://sites/0123",
    "kanbanos-site://sites/1/deployments/2/logs/extra",
    "kanbanos-site://sites/1/cover/2",
    "kanbanos-site://sites/1/cover?offset=1",
    "kanbanos-site://sites/1/settings",
    "kanbanos-site://sites/1/deployments/2/logs?offset=-1",
    "kanbanos-site://sites?limit=1e3",
    "kanbanos-site://sites?cursor=a&cursor=b",
    "kanbanos-site://sites/1/deployments/2?offset=1",
    "kanbanos-site://user@sites",
    "kanbanos-site://sites/..%2Fusage",
    "kanbanos-site://sites/1/analytics?range=1y",
    "kanbanos-site://sites/1/analytics?offset=1",
    "kanbanos-site://sites/1/analytics/pages",
    "kanbanos-site://sites/analytics",
    "kanbanos-site://sites/analytics/pv24h?siteIds=1,abc",
    `kanbanos-site://sites/analytics/pv24h?siteIds=${Array(21).fill("1").join(",")}`,
    "kanbanos-site://sites/analytics/pv24h?range=24h",
    "not a uri",
  ])("rejects %s", (uri) => {
    expect(resourcePath(uri)).toBeUndefined();
  });
});
