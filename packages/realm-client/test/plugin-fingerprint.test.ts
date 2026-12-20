import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  computeCatalogueFingerprint,
  diffCatalogues,
  sha256Hex,
  validateJsonSchema,
} from "../src/plugin/index.js";
import type { SurfaceCatalogue } from "../src/plugin/index.js";

function catalogue(overrides: Partial<SurfaceCatalogue> = {}): SurfaceCatalogue {
  return {
    name: "agent-realm",
    version: "0.18.51",
    tools: [
      {
        name: "read",
        inputSchema: {
          type: "object",
          required: ["path"],
          properties: { path: { type: "string" } },
        },
      },
      {
        name: "exec",
        inputSchema: {
          type: "object",
          properties: { argv: { type: "array" }, script: { type: "string" } },
        },
      },
    ],
    ...overrides,
  };
}

describe("canonicalJson + sha256-canon-v1 fingerprint", () => {
  it("sorts object keys at every depth and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 0, y: 1 }] } })).toBe(
      '{"a":{"c":[3,{"y":1,"z":0}],"d":2},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(sha256Hex("abc")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable across input order and sensitive to name, version, tools and schemas", () => {
    const first = computeCatalogueFingerprint(catalogue());
    const reordered = catalogue({
      tools: [...catalogue().tools].reverse(),
    });
    expect(computeCatalogueFingerprint(reordered)).toBe(first);
    expect(computeCatalogueFingerprint(catalogue({ version: "0.18.52" }))).not.toBe(first);
    expect(computeCatalogueFingerprint(catalogue({ name: "other-realm" }))).not.toBe(first);
    expect(
      computeCatalogueFingerprint(catalogue({ tools: catalogue().tools.slice(0, 1) })),
    ).not.toBe(first);
    const changedSchema = catalogue({
      tools: [
        ...catalogue().tools.slice(0, 1),
        {
          name: "exec",
          inputSchema: { type: "object", properties: { argv: { type: "array", minItems: 1 } } },
        },
      ],
    });
    expect(computeCatalogueFingerprint(changedSchema)).not.toBe(first);
  });

  it("diffs catalogues by added, dropped and changed tools", () => {
    const before = catalogue();
    const after = catalogue({
      tools: [
        { name: "read", inputSchema: { type: "object", required: ["path", "maxBytes"] } },
        { name: "git", inputSchema: { type: "object" } },
      ],
    });
    const diff = diffCatalogues(before, after);
    expect(diff.added).toEqual(["git"]);
    expect(diff.dropped).toEqual(["exec"]);
    expect(diff.changed).toEqual(["read"]);
  });
});

describe("discovered-schema validation", () => {
  it("enforces object shape, required keys, additionalProperties, enums, bounds and patterns", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["op", "limit"],
      properties: {
        op: { type: "string", enum: ["a", "b"] },
        limit: { type: "integer", minimum: 1, maximum: 5 },
        name: { type: "string", minLength: 2, pattern: "^[a-z]+$" },
        paths: { type: "array", minItems: 1, items: { type: "string" } },
      },
    };
    expect(validateJsonSchema({ op: "a", limit: 2, name: "ab", paths: ["x"] }, schema)).toEqual([]);
    expect(
      validateJsonSchema({ op: "c", limit: 6, name: "A", paths: [], extra: true }, schema).length,
    ).toBeGreaterThanOrEqual(5);
    expect(validateJsonSchema({ op: "a" }, schema).join(" ")).toContain('missing required "limit"');
  });
});
