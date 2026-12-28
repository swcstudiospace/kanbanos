import { dirname, join, resolve, sep } from "node:path";

export const CONNECTORS_ROOT_ENV = "KANBANOS_CONNECTORS_ROOT";
export const CONNECTORS_LOCK_RELATIVE_PATH = "connectors/connectors.lock.json";

/**
 * The highest directory the lock walk may inspect. In a dev checkout that
 * is the filesystem root (depth-capped below). When the module lives
 * under a `node_modules` directory, the trusted tree ends at the owning
 * package's root: everything above `node_modules` is the consuming
 * workspace, and a lock planted there must never be adopted as
 * scope:"system" roots.
 */
function trustedWalkCeiling(startDir: string): string {
  const resolved = resolve(startDir);
  const segments = resolved.split(sep);
  const nodeModulesIndex = segments.lastIndexOf("node_modules");
  if (nodeModulesIndex === -1) return resolve(sep);
  const scoped = segments[nodeModulesIndex + 1]?.startsWith("@") ?? false;
  const packageSegments = segments.slice(0, nodeModulesIndex + (scoped ? 3 : 2));
  return packageSegments.join(sep) || resolve(sep);
}

async function walkUpForLock(
  startDir: string,
  pathExists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  const ceiling = trustedWalkCeiling(startDir);
  let current = resolve(startDir);
  for (let depth = 0; depth < 16; depth++) {
    if (await pathExists(join(current, CONNECTORS_LOCK_RELATIVE_PATH))) return current;
    if (current === ceiling) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Resolves the directory that contains `connectors/connectors.lock.json`.
 * An explicit `KANBANOS_CONNECTORS_ROOT` that does not contain the lock is an error
 * (reported, never silently ignored); without an override, ONLY the calling module's
 * own tree is walked up to the checkout root. The working directory is never
 * walked: resolved roots become scope:"system" command/skill roots, so a lock
 * planted in an untrusted workspace must not be adopted — a packaged build
 * that fails to bundle `connectors/` degrades to `unavailable` with the
 * remediation instead of trusting whatever checkout the user happens to open.
 */
export async function resolveConnectorsRoot(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly moduleDir: string;
  readonly pathExists: (path: string) => Promise<boolean>;
}): Promise<{ readonly root?: string; readonly reason?: string }> {
  const override = input.env?.[CONNECTORS_ROOT_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    const root = resolve(override);
    if (await input.pathExists(join(root, CONNECTORS_LOCK_RELATIVE_PATH))) return { root };
    return {
      reason: `${CONNECTORS_ROOT_ENV}=${override} does not contain ${CONNECTORS_LOCK_RELATIVE_PATH}`,
    };
  }
  const root = await walkUpForLock(input.moduleDir, input.pathExists);
  if (root !== undefined) return { root };
  return { reason: `no ${CONNECTORS_LOCK_RELATIVE_PATH} found above the module directory` };
}
