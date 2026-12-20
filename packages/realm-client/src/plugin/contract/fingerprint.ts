import { createHash } from "node:crypto";

import type { SurfaceCatalogue } from "./types.js";

/**
 * Canonical JSON: object keys sorted lexicographically at every depth, arrays in order,
 * no whitespace, `undefined` members omitted. Two schema objects that differ only in key
 * order produce the same canonical text (and therefore the same fingerprint).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry === undefined ? null : entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * sha256-canon-v1 fingerprint (CONTRACT §4.2): sha256 over the canonical string
 *
 *   sha256-canon-v1
 *   surface:<name>@<version>
 *   tool:<tool-name>:<sha256(canonicalJson(inputSchema))>   (tools sorted by name)
 *
 * The surface's reported name + version come first, then each discovered tool in sorted
 * order with its name and the sha256 of its canonicalised input schema.
 */
export function computeCatalogueFingerprint(catalogue: SurfaceCatalogue): string {
  const tools = [...catalogue.tools].sort((a, b) => a.name.localeCompare(b.name));
  const lines = [
    "sha256-canon-v1",
    `surface:${catalogue.name}@${catalogue.version}`,
    ...tools.map((tool) => `tool:${tool.name}:${sha256Hex(canonicalJson(tool.inputSchema))}`),
  ];
  return sha256Hex(lines.join("\n"));
}

export interface CatalogueDiff {
  readonly added: readonly string[];
  readonly dropped: readonly string[];
  readonly changed: readonly string[];
}

export function diffCatalogues(previous: SurfaceCatalogue, next: SurfaceCatalogue): CatalogueDiff {
  const before = new Map(
    previous.tools.map((tool) => [tool.name, canonicalJson(tool.inputSchema)]),
  );
  const after = new Map(next.tools.map((tool) => [tool.name, canonicalJson(tool.inputSchema)]));
  const added: string[] = [];
  const dropped: string[] = [];
  const changed: string[] = [];
  for (const name of [...after.keys()].sort()) {
    if (!before.has(name)) added.push(name);
    else if (before.get(name) !== after.get(name)) changed.push(name);
  }
  for (const name of [...before.keys()].sort()) {
    if (!after.has(name)) dropped.push(name);
  }
  return { added, dropped, changed };
}
