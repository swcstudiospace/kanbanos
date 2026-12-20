import { readFile } from "node:fs/promises";

import {
  PLUGIN_EVENT_CLASSES,
  type HostContractDeclaration,
  type PluginManifest,
} from "./types.js";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/;

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseSemver(value: string): Semver | undefined {
  const match = SEMVER.exec(value.trim());
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkStringArray(
  value: unknown,
  where: string,
  errors: string[],
  options: { readonly allowEmpty?: boolean } = {},
): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${where}: must be an array of strings`);
    return [];
  }
  const out: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || entry.length === 0) {
      errors.push(`${where}[${index}]: must be a non-empty string`);
      continue;
    }
    out.push(entry);
  }
  if (out.length === 0 && options.allowEmpty !== true) {
    errors.push(`${where}: must not be empty`);
  }
  return out;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  errors: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${where}: unknown field "${key}"`);
  }
}

/** Structural validation of the copy-exact plugin manifest (CONTRACT §2; C-01). */
export function validatePluginManifest(
  value: unknown,
):
  | { readonly ok: true; readonly manifest: PluginManifest }
  | { readonly ok: false; readonly errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ["manifest: must be an object"] };
  rejectUnknownKeys(
    value,
    [
      "id",
      "name",
      "version",
      "contract",
      "surface",
      "capabilities",
      "blocked_surfaces",
      "health",
      "events",
      "async_jobs",
      "receipts",
      "ownership",
      "conformance",
    ],
    "manifest",
    errors,
  );
  if (asString(value["id"]) === undefined) errors.push("id: must be a non-empty string");
  if (asString(value["name"]) === undefined) errors.push("name: must be a non-empty string");
  if (asString(value["version"]) === undefined) errors.push("version: must be a non-empty string");
  else if (parseSemver(String(value["version"])) === undefined)
    errors.push("version: must be semver");

  const contract = value["contract"];
  if (!isRecord(contract)) errors.push("contract: must be an object");
  else {
    rejectUnknownKeys(contract, ["version_range", "fingerprint_algorithm"], "contract", errors);
    if (asString(contract["version_range"]) === undefined)
      errors.push("contract.version_range: required");
    if (contract["fingerprint_algorithm"] !== "sha256-canon-v1") {
      errors.push('contract.fingerprint_algorithm: must be "sha256-canon-v1"');
    }
  }

  const surface = value["surface"];
  if (!isRecord(surface)) errors.push("surface: must be an object");
  else {
    rejectUnknownKeys(surface, ["kind", "reference", "transports", "identity"], "surface", errors);
    if (asString(surface["kind"]) === undefined) errors.push("surface.kind: required");
    if (asString(surface["reference"]) === undefined) errors.push("surface.reference: required");
    checkStringArray(surface["transports"], "surface.transports", errors);
    const identity = surface["identity"];
    if (!isRecord(identity)) errors.push("surface.identity: must be an object");
    else {
      rejectUnknownKeys(identity, ["host_label"], "surface.identity", errors);
      if (asString(identity["host_label"]) === undefined)
        errors.push("surface.identity.host_label: required");
    }
  }

  const capabilities = value["capabilities"];
  if (!isRecord(capabilities)) errors.push("capabilities: must be an object");
  else {
    rejectUnknownKeys(
      capabilities,
      ["mode", "ttl_seconds", "on_drift", "pinned_tools"],
      "capabilities",
      errors,
    );
    if (asString(capabilities["mode"]) === undefined) errors.push("capabilities.mode: required");
    const ttl = capabilities["ttl_seconds"];
    if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 3600) {
      errors.push("capabilities.ttl_seconds: integer within 60..3600");
    }
    if (asString(capabilities["on_drift"]) === undefined)
      errors.push("capabilities.on_drift: required");
    const pinned = checkStringArray(
      capabilities["pinned_tools"],
      "capabilities.pinned_tools",
      errors,
    );
    if (new Set(pinned).size !== pinned.length)
      errors.push("capabilities.pinned_tools: duplicates");
  }

  const blocked = value["blocked_surfaces"];
  if (!Array.isArray(blocked)) errors.push("blocked_surfaces: must be an array");
  else {
    const seen = new Set<string>();
    for (const [index, entry] of blocked.entries()) {
      const where = `blocked_surfaces[${index}]`;
      if (!isRecord(entry)) {
        errors.push(`${where}: must be an object`);
        continue;
      }
      rejectUnknownKeys(entry, ["tool", "reason", "source", "enforcement"], where, errors);
      const tool = asString(entry["tool"]);
      if (tool === undefined) errors.push(`${where}.tool: required`);
      else if (seen.has(tool)) errors.push(`${where}.tool: duplicate "${tool}"`);
      else seen.add(tool);
      for (const key of ["reason", "source", "enforcement"] as const) {
        if (asString(entry[key]) === undefined) errors.push(`${where}.${key}: required`);
      }
    }
  }

  const health = value["health"];
  if (!isRecord(health)) errors.push("health: must be an object");
  else {
    rejectUnknownKeys(
      health,
      ["session_required", "session_kind", "degraded_modes"],
      "health",
      errors,
    );
    if (typeof health["session_required"] !== "boolean")
      errors.push("health.session_required: boolean");
    if (asString(health["session_kind"]) === undefined)
      errors.push("health.session_kind: required");
    checkStringArray(health["degraded_modes"], "health.degraded_modes", errors, {
      allowEmpty: true,
    });
  }

  const events = value["events"];
  if (!isRecord(events)) errors.push("events: must be an object");
  else {
    rejectUnknownKeys(events, ["emits", "subscribes"], "events", errors);
    const emits = checkStringArray(events["emits"], "events.emits", errors);
    for (const cls of emits) {
      if (!(PLUGIN_EVENT_CLASSES as readonly string[]).includes(cls)) {
        errors.push(`events.emits: unknown event class "${cls}"`);
      }
    }
    checkStringArray(events["subscribes"], "events.subscribes", errors, { allowEmpty: true });
  }

  const asyncJobs = value["async_jobs"];
  if (!isRecord(asyncJobs)) errors.push("async_jobs: must be an object");
  else {
    rejectUnknownKeys(asyncJobs, ["supported"], "async_jobs", errors);
    if (typeof asyncJobs["supported"] !== "boolean") errors.push("async_jobs.supported: boolean");
  }

  const receipts = value["receipts"];
  if (!isRecord(receipts)) errors.push("receipts: must be an object");
  else {
    rejectUnknownKeys(receipts, ["required", "fields"], "receipts", errors);
    if (typeof receipts["required"] !== "boolean") errors.push("receipts.required: boolean");
    const fields = checkStringArray(receipts["fields"], "receipts.fields", errors);
    for (const required of [
      "correlation_id",
      "caller",
      "plugin_id",
      "tool",
      "outcome",
      "duration_ms",
    ]) {
      if (!fields.includes(required)) errors.push(`receipts.fields: missing "${required}"`);
    }
  }

  const ownership = value["ownership"];
  if (!isRecord(ownership)) errors.push("ownership: must be an object");
  else {
    rejectUnknownKeys(ownership, ["owned_record_classes"], "ownership", errors);
    checkStringArray(ownership["owned_record_classes"], "ownership.owned_record_classes", errors);
  }

  const conformance = value["conformance"];
  if (!isRecord(conformance)) errors.push("conformance: must be an object");
  else {
    rejectUnknownKeys(conformance, ["checklist", "last_run"], "conformance", errors);
    if (asString(conformance["checklist"]) === undefined)
      errors.push("conformance.checklist: required");
    const lastRun = conformance["last_run"];
    if (lastRun !== null && asString(lastRun) === undefined) {
      errors.push("conformance.last_run: null or a non-empty date string");
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, manifest: value as unknown as PluginManifest };
}

export async function loadPluginManifest(path: string): Promise<PluginManifest> {
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  const validated = validatePluginManifest(parsed);
  if (!validated.ok) {
    throw new Error(`plugin manifest ${path} is invalid:\n- ${validated.errors.join("\n- ")}`);
  }
  return validated.manifest;
}

/** Majors a version range admits (^M.m.p, ~M.m.p, exact M.m.p, M.x / M.m.x, *). */
export function admittedMajors(versionRange: string): Set<number> | undefined {
  const range = versionRange.trim();
  if (range === "*" || range === "x") return new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const caret = /^[\^~](\d+)\./.exec(range);
  if (caret !== null) return new Set([Number(caret[1])]);
  const majorWildcard = /^(\d+)(?:\.[x*])?(?:\.[x*])?$/.exec(range);
  if (majorWildcard !== null && /[.*x]/.test(range.slice(majorWildcard[1]?.length ?? 0))) {
    return new Set([Number(majorWildcard[1])]);
  }
  const exact = parseSemver(range);
  if (exact !== undefined) return new Set([exact.major]);
  return undefined;
}

export type VersionNegotiation =
  | {
      readonly ok: true;
      readonly hostVersion: string;
      readonly hostMajor: number;
      readonly versionRange: string;
    }
  | {
      readonly ok: false;
      readonly code: "VERSION_MISMATCH";
      readonly reason: string;
      readonly hostVersion: string;
      readonly hostSupportedMajors: readonly number[];
      readonly versionRange: string;
    };

/** Negotiates the manifest's contract.version_range against the host's declared contract majors. */
export function negotiateContractVersion(
  versionRange: string,
  host: HostContractDeclaration,
): VersionNegotiation {
  const allowed = admittedMajors(versionRange);
  const common =
    allowed === undefined ? [] : host.supportedMajors.filter((major) => allowed.has(major));
  if (common.length > 0) {
    return {
      ok: true,
      hostVersion: host.version,
      hostMajor: common[0] ?? host.supportedMajors[0] ?? 1,
      versionRange,
    };
  }
  return {
    ok: false,
    code: "VERSION_MISMATCH",
    reason: `no common contract version: manifest range "${versionRange}" vs host ${host.version} majors [${host.supportedMajors.join(", ")}]`,
    hostVersion: host.version,
    hostSupportedMajors: [...host.supportedMajors],
    versionRange,
  };
}
