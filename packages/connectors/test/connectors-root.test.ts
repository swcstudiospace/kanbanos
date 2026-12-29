import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { CONNECTORS_LOCK_RELATIVE_PATH, resolveConnectorsRoot } from "../src/index.js";

/** Only the lock planted under `root` exists. */
const lockAt = (root: string) => async (path: string) =>
  path === join(resolve(root), CONNECTORS_LOCK_RELATIVE_PATH);

describe("resolveConnectorsRoot ceiling", () => {
  it.each([
    "/tmp/.mount_KanbanOS/resources/glm",
    "/tmp/.mount_KanbanOS/resources/app.asar/out/main",
    "/tmp/KanbanOS.app/Contents/Resources/glm",
  ])("never adopts a lock planted above the packaged install (%s)", async (moduleDir) => {
    const result = await resolveConnectorsRoot({ moduleDir, pathExists: lockAt("/tmp") });
    expect(result.root).toBeUndefined();
  });

  it("honours an explicit ceiling, including for a module outside it", async () => {
    for (const moduleDir of ["/opt/app/res/main", "/elsewhere/main"]) {
      const result = await resolveConnectorsRoot({
        moduleDir,
        ceiling: "/opt/app/res",
        pathExists: lockAt("/opt"),
      });
      expect(result.root).toBeUndefined();
    }
  });

  it.each(["/opt/app/resources/glm", "/opt/app/resources/app.asar/out/main"])(
    "finds a lock bundled at the ceiling itself (%s)",
    async (moduleDir) => {
      const result = await resolveConnectorsRoot({
        moduleDir,
        ceiling: "/opt/app/resources",
        pathExists: lockAt("/opt/app/resources"),
      });
      expect(result.root).toBe(resolve("/opt/app/resources"));
    },
  );

  it.each([
    "/home/u/.kanbanos/server/agents/glm",
    "/home/u/.kanbanos/runtime/releases/1.2.3/agent",
    "/tmp/unpacked",
  ])("a deployed bundle never adopts a lock above its own folder (%s)", async (moduleDir) => {
    for (const planted of ["/home/u", "/tmp", "/"]) {
      const result = await resolveConnectorsRoot({
        moduleDir,
        bundled: true,
        pathExists: lockAt(planted),
      });
      expect(result.root).toBeUndefined();
    }
  });

  it.each([
    "/src/kanbanos/apps/kanbanos-cli/packages/cli/dist",
    "/src/kanbanos/packages/desktop/bundled-agents/linux-x64/glm",
  ])("a bundle built in a checkout finds the checkout root, no higher (%s)", async (moduleDir) => {
    const found = await resolveConnectorsRoot({
      moduleDir,
      bundled: true,
      pathExists: lockAt("/src/kanbanos"),
    });
    expect(found.root).toBe(resolve("/src/kanbanos"));
    const above = await resolveConnectorsRoot({
      moduleDir,
      bundled: true,
      pathExists: lockAt("/src"),
    });
    expect(above.root).toBeUndefined();
  });

  it("still walks up to the checkout root in development", async () => {
    const result = await resolveConnectorsRoot({
      moduleDir: "/src/kanbanos/packages/desktop/out/main",
      pathExists: lockAt("/src/kanbanos"),
    });
    expect(result.root).toBe(resolve("/src/kanbanos"));
  });
});
