import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createSwarmSupervision,
  parseConnectorLock,
  type Exec,
  type SwarmSupervisorPort,
} from "../src/index.js";

const LOCK = fileURLToPath(new URL("../../../connectors/connectors.lock.json", import.meta.url));
const manifest = parseConnectorLock(readFileSync(LOCK, "utf8")).find((entry) => entry.id === "swarm")!;
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "swarm-supervision-"));
  mkdirSync(join(root, "connectors"), { recursive: true });
  copyFileSync(LOCK, join(root, "connectors/connectors.lock.json"));
  // `.git`：只有自带 `.git` 的检出才按 `git rev-parse` 校验 pin。
  for (const file of [".git", manifest.checkoutMarker, ...manifest.requiredPaths]) {
    const path = join(root, manifest.submodulePath, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function harness(headSha: string) {
  const supervisor: SwarmSupervisorPort = {
    start: vi.fn(async () => ({}) as never),
    drain: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    healthWire: () => ({ status: "down", generation: 0, roster: [], quarantined: [] }),
  };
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
  return { supervisor, supervision };
}

describe("swarm supervision", () => {
  it("starts only after the preference is known, and drains on toggle-off", async () => {
    const { supervisor, supervision } = harness(manifest.pinnedSha);
    await supervision.health();
    expect(supervisor.start).not.toHaveBeenCalled();
    supervision.setEnabled(true);
    await supervision.health();
    expect(supervisor.start).toHaveBeenCalledTimes(1);
    supervision.setEnabled(false);
    expect(supervisor.drain).toHaveBeenCalledTimes(1);
    await supervision.dispose();
  });

  it("retries loading after an initially absent checkout instead of caching undefined", async () => {
    const lateRoot = mkdtempSync(join(tmpdir(), "swarm-supervision-late-"));
    try {
      const supervisor: SwarmSupervisorPort = {
        start: vi.fn(async () => ({}) as never),
        drain: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        healthWire: () => ({ status: "down", generation: 0, roster: [], quarantined: [] }),
      };
      const exec: Exec = async (command) => ({
        code: 0,
        stdout: command === "git" ? manifest.pinnedSha : "99.0.0",
        stderr: "",
      });
      const supervision = createSwarmSupervision({
        moduleDir: lateRoot,
        env: {},
        exec,
        warn: () => {},
        createSupervisor: () => supervisor,
      });
      await expect(supervision.health()).resolves.toMatchObject({ status: "down", reason: "not-bundled" });
      mkdirSync(join(lateRoot, "connectors"), { recursive: true });
      copyFileSync(LOCK, join(lateRoot, "connectors/connectors.lock.json"));
      for (const file of [manifest.checkoutMarker, ...manifest.requiredPaths]) {
        const path = join(lateRoot, manifest.submodulePath, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "");
      }
      supervision.setEnabled(true);
      await supervision.health();
      expect(supervisor.start).toHaveBeenCalledTimes(1);
      await supervision.dispose();
    } finally {
      rmSync(lateRoot, { recursive: true, force: true });
    }
  });

  it("never supervises a version-mismatched checkout", async () => {
    const { supervisor, supervision } = harness("0".repeat(40));
    supervision.setEnabled(true);
    await supervision.health();
    expect(supervisor.start).not.toHaveBeenCalled();
    await supervision.dispose();
  });
});
