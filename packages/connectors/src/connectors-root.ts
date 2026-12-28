import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const CONNECTORS_ROOT_ENV = "KANBANOS_CONNECTORS_ROOT";
export const CONNECTORS_LOCK_RELATIVE_PATH = "connectors/connectors.lock.json";

/** Children of an Electron install's `resources` directory that hold our modules. */
const PACKAGED_RESOURCE_ENTRIES: Readonly<Record<string, true>> = {
  glm: true,
  "app.asar": true,
  "app.asar.unpacked": true,
};

/**
 * The highest directory the lock walk may inspect. In a dev checkout that
 * is the filesystem root (depth-capped below). When the module lives
 * under a `node_modules` directory, the trusted tree ends at the owning
 * package's root: everything above `node_modules` is the consuming
 * workspace, and a lock planted there must never be adopted as
 * scope:"system" roots. Inside a packaged install (`resources/glm`,
 * `resources/app.asar*`) it ends at `resources`.
 */
function trustedWalkCeiling(startDir: string): string {
  const resolved = resolve(startDir);
  const segments = resolved.split(sep);
  const nodeModulesIndex = segments.lastIndexOf("node_modules");
  if (nodeModulesIndex === -1) {
    // 根因：打包产物不带 `connectors/`，一路走到 `/`（AppImage 挂在 /tmp 下）或 `C:\\`
    // 会采信任何本地用户种下的锁，进而执行其中的 Phoenix 二进制。安装目录以上一律不看。
    let resourcesIndex = segments.length - 2;
    while (
      resourcesIndex >= 0 &&
      !(
        segments[resourcesIndex]?.toLowerCase() === "resources" &&
        PACKAGED_RESOURCE_ENTRIES[segments[resourcesIndex + 1] ?? ""] === true
      )
    ) {
      resourcesIndex -= 1;
    }
    if (resourcesIndex < 0) return resolve(sep);
    return segments.slice(0, resourcesIndex + 1).join(sep) || resolve(sep);
  }
  const scoped = segments[nodeModulesIndex + 1]?.startsWith("@") ?? false;
  const packageSegments = segments.slice(0, nodeModulesIndex + (scoped ? 3 : 2));
  return packageSegments.join(sep) || resolve(sep);
}

async function walkUpForLock(
  startDir: string,
  pathExists: (path: string) => Promise<boolean>,
  installCeiling: string | undefined,
): Promise<string | undefined> {
  const ceiling = trustedWalkCeiling(startDir);
  const limit = installCeiling === undefined ? undefined : resolve(installCeiling);
  let current = resolve(startDir);
  if (limit !== undefined) {
    // A module outside the declared install has no trusted tree to search.
    const inside = relative(limit, current);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  }
  for (let depth = 0; depth < 16; depth++) {
    if (await pathExists(join(current, CONNECTORS_LOCK_RELATIVE_PATH))) return current;
    if (current === ceiling || current === limit) return undefined;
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
  /** Packaged hosts pass their `resources` directory: the walk never goes above it. */
  readonly ceiling?: string;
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
  const root = await walkUpForLock(input.moduleDir, input.pathExists, input.ceiling);
  if (root !== undefined) return { root };
  return { reason: `no ${CONNECTORS_LOCK_RELATIVE_PATH} found above the module directory` };
}
