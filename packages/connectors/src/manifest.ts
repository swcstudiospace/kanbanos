import { readFile } from "node:fs/promises";

import { CONNECTOR_IDS } from "./contract.js";
import type { CodeCommand, ConnectorId, ConnectorManifest, ConnectorRuntime } from "./contract.js";
import { parseVersion } from "./prerequisites.js";

const RUNTIMES: readonly ConnectorRuntime[] = ["python", "bun", "node"];
const SHA_RE = /^[0-9a-f]{40}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(obj: Record<string, unknown>, key: string, where: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${where}: "${key}" must be a non-empty string`);
  }
  return value;
}

function strArray(obj: Record<string, unknown>, key: string, where: string): string[] {
  const value = obj[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${where}: "${key}" must be an array of non-empty strings`);
  }
  return value as string[];
}

/** POSIX-style path relative to the submodule: no absolute, drive-qualified, UNC or backslash forms, no "..". */
function relativePath(value: string, where: string): string {
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    /^[A-Za-z]:/.test(value) ||
    value.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw new Error(`${where}: "${value}" must be a relative POSIX path without "..", empty segments or backslashes`);
  }
  return value;
}

function isConnectorId(value: string): value is ConnectorId {
  return (CONNECTOR_IDS as readonly string[]).includes(value);
}

function parseCodeCommand(value: unknown, where: string): CodeCommand {
  if (!isRecord(value)) throw new Error(`${where}: code command must be an object`);
  return {
    name: str(value, "name", where),
    source: relativePath(str(value, "source", where), where),
  };
}

function parseRuntimeMinimums(
  value: unknown,
  runtimes: readonly ConnectorRuntime[],
  where: string,
): Partial<Record<ConnectorRuntime, string>> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${where}: "runtimeMinimums" must be an object`);
  const result: Partial<Record<ConnectorRuntime, string>> = {};
  for (const [runtime, minimum] of Object.entries(value)) {
    if (!runtimes.includes(runtime as ConnectorRuntime)) {
      throw new Error(`${where}: runtimeMinimums.${runtime} is not one of the connector's runtimes`);
    }
    if (typeof minimum !== "string" || parseVersion(minimum) === undefined) {
      throw new Error(`${where}: runtimeMinimums.${runtime} must be a version like "3.12"`);
    }
    result[runtime as ConnectorRuntime] = minimum;
  }
  return result;
}

/** Parses and validates `connectors/connectors.lock.json`. Throws with a precise location on any defect. */
export function parseConnectorLock(text: string): readonly ConnectorManifest[] {
  const root: unknown = JSON.parse(text);
  if (!isRecord(root) || root["version"] !== 1 || !Array.isArray(root["connectors"])) {
    throw new Error('connectors.lock.json: expected { "version": 1, "connectors": [...] }');
  }
  const manifests: ConnectorManifest[] = [];
  const seen = new Set<ConnectorId>();
  for (const [index, entry] of root["connectors"].entries()) {
    const where = `connectors.lock.json connectors[${index}]`;
    if (!isRecord(entry)) throw new Error(`${where}: must be an object`);
    const id = str(entry, "id", where);
    if (!isConnectorId(id)) throw new Error(`${where}: unknown connector id "${id}"`);
    if (seen.has(id)) throw new Error(`${where}: duplicate connector id "${id}"`);
    seen.add(id);
    const pinnedSha = str(entry, "pinnedSha", where);
    if (!SHA_RE.test(pinnedSha)) throw new Error(`${where}: pinnedSha must be a 40-char lowercase hex SHA`);
    const runtimeNames = strArray(entry, "runtimes", where);
    if (runtimeNames.length === 0) throw new Error(`${where}: "runtimes" must list at least one runtime`);
    const runtimes = runtimeNames.map((runtime) => {
      if (!(RUNTIMES as readonly string[]).includes(runtime)) {
        throw new Error(`${where}: unknown runtime "${runtime}"`);
      }
      return runtime as ConnectorRuntime;
    });
    const runtimeMinimums = parseRuntimeMinimums(entry["runtimeMinimums"], runtimes, where);
    const codeCommandsRaw = entry["codeCommands"];
    if (!Array.isArray(codeCommandsRaw)) throw new Error(`${where}: "codeCommands" must be an array`);
    manifests.push({
      id,
      displayName: str(entry, "displayName", where),
      submodulePath: relativePath(str(entry, "submodulePath", where), where),
      url: str(entry, "url", where),
      pinnedSha,
      license: str(entry, "license", where),
      runtimes,
      runtimeMinimums,
      builtin: true,
      removable: false,
      defaultEnabled: true,
      userToggleable: true,
      checkoutMarker: relativePath(str(entry, "checkoutMarker", where), where),
      requiredPaths: (entry["requiredPaths"] === undefined ? [] : strArray(entry, "requiredPaths", where)).map((p) =>
        relativePath(p, where),
      ),
      codeCommands: codeCommandsRaw.map((command, i) => parseCodeCommand(command, `${where}.codeCommands[${i}]`)),
      commandDirs: strArray(entry, "commandDirs", where).map((dir) => relativePath(dir, where)),
    });
  }
  const missing = CONNECTOR_IDS.filter((id) => !seen.has(id));
  if (missing.length > 0) throw new Error(`connectors.lock.json: missing connectors: ${missing.join(", ")}`);
  return manifests;
}

export async function loadConnectorManifests(lockPath: string): Promise<readonly ConnectorManifest[]> {
  return parseConnectorLock(await readFile(lockPath, "utf8"));
}
