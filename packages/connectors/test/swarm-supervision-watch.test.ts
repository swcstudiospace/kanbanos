import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createSwarmSupervision, parseConnectorLock, type Exec, type SwarmSupervisorPort } from "../src/index.js";

const LOCK = fileURLToPath(new URL("../../../connectors/connectors.lock.json", import.meta.url));
const manifest = parseConnectorLock(readFileSync(LOCK, "utf8")).find((entry) => entry.id === "swarm")!;
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "w3-proof-swarm-"));
  mkdirSync(join(root, "connectors"), { recursive: true });
  copyFileSync(LOCK, join(root, "connectors/connectors.lock.json"));
  for (const file of [".git", manifest.checkoutMarker, ...manifest.requiredPaths]) {
    const path = join(root, manifest.submodulePath, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("W3 proof: swarm supervision fs.watch reconcile trigger", () => {
  it("reconciles on a lock-file change without waiting for the 30s recheck interval", async () => {
    const supervisor: SwarmSupervisorPort = {
      start: vi.fn(async () => ({}) as never),
      drain: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      healthWire: () => ({ status: "down", generation: 0, roster: [], quarantined: [] }),
    };
    let headSha = manifest.pinnedSha;
    const exec: Exec = async (command) => ({
      code: 0,
      stdout: command === "git" ? headSha : "99.0.0",
      stderr: "",
    });
    const supervision = createSwarmSupervision({
      moduleDir: root,
      env: {},
      exec,
      warn: () => {},
      createSupervisor: () => supervisor,
    });
    try {
      supervision.setEnabled(true);
      await supervision.health();
      expect(supervisor.start).toHaveBeenCalledTimes(1);
      // 检出在运行中变成 version_mismatch：git HEAD 不再等于 pin。
      // 旧路径靠 30s interval 复查 eligible()；watch 路径应在检出目录变化时立刻复查。
      headSha = "0".repeat(40);
      writeFileSync(join(root, manifest.submodulePath, "w3-watch-trigger"), "x");
      await vi.waitFor(() => expect(supervisor.drain).toHaveBeenCalled(), { timeout: 8_000, interval: 100 });
    } finally {
      await supervision.dispose();
    }
  }, 20_000);
});
