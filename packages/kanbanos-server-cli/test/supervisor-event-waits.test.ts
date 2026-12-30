import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createStoppedServerStatus, type ServerStatus } from "../src/contracts.js";
import { resolveServerLayout, type ServerLayout } from "../src/runtime/paths.js";
import { waitForServerStopped } from "../src/runtime/shutdownWait.js";
import type { LifecycleState } from "../src/contracts.js";
import { waitForUpdateReady } from "../src/runtime/updateReadiness.js";
import { Supervisor } from "../src/supervisor/supervisor.js";

const roots: string[] = [];
function tempLayout(): ServerLayout {
  const root = mkdtempSync(join(tmpdir(), "w3-proof-server-"));
  roots.push(root);
  const layout = resolveServerLayout(root);
  mkdirSync(layout.runDir, { recursive: true });
  return layout;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("W3 proof: waitForUpdateReady event wait", () => {
  it("resolves on the state-change notification, not on a poll cadence", async () => {
    let state: LifecycleState = "starting";
    let reads = 0;
    let notify: (() => void) | undefined;
    const pending = waitForUpdateReady(
      () => {
        reads += 1;
        return state;
      },
      5_000,
      (listener) => {
        notify = listener;
        return () => {};
      },
    );
    state = "ready";
    notify?.();
    await expect(pending).resolves.toBeUndefined();
    // 初查 + 订阅后重查 + 通知后重查；旧 50ms 轮询在同等时间内会多读数十次。
    expect(reads).toBe(3);
  });

  it("still rejects on the deadline when nothing changes", async () => {
    await expect(
      waitForUpdateReady(
        () => "starting",
        200,
        (listener) => {
          void listener;
          return () => {};
        },
      ),
    ).rejects.toThrow(/Timed out waiting for Server Core ready/);
  });
});

describe("W3 proof: waitForServerStopped fs.watch wait", () => {
  it("resolves when the persisted status flips to stopped (watch-driven)", async () => {
    const layout = tempLayout();
    const running: ServerStatus = {
      ...createStoppedServerStatus("9.9.9"),
      state: "ready",
      pid: 1234,
    };
    writeFileSync(layout.statusFile, JSON.stringify(running));
    const startedAt = Date.now();
    const pending = waitForServerStopped(layout);
    setTimeout(() => {
      writeFileSync(layout.statusFile, JSON.stringify(createStoppedServerStatus("9.9.9")));
    }, 250);
    await expect(pending).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("resolves at once when no status file exists", async () => {
    const layout = tempLayout();
    await expect(waitForServerStopped(layout)).resolves.toBeUndefined();
  });
});

describe("W3 proof: Supervisor state-change notification", () => {
  it("notifies subscribers on starting -> ready transitions", async () => {
    const layout = tempLayout();
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      send: ReturnType<typeof vi.fn>;
      kill: ReturnType<typeof vi.fn>;
    };
    child.pid = 4242;
    child.send = vi.fn((message: { command?: string }) => {
      if ((message as { command?: string }).command === "shutdown")
        setTimeout(() => child.emit("exit", 0, null), 10);
      return true;
    });
    child.kill = vi.fn();
    const supervisor = new Supervisor({
      layout,
      version: "9.9.9",
      launcher: { launch: () => child as never },
    });
    const seen: string[] = [];
    const readySeen = new Promise<void>((resolve) => {
      supervisor.onStateChange(() => {
        seen.push(supervisor.status().state);
        if (supervisor.status().state === "ready") resolve();
      });
    });
    await supervisor.start();
    expect(supervisor.status().state).toBe("starting");
    child.emit("message", {
      type: "ready",
      host: "127.0.0.1",
      port: 4317,
      version: "9.9.9",
      generation: 1,
    });
    await readySeen;
    expect(seen).toContain("starting");
    expect(seen).toContain("ready");
    await supervisor.stop();
    expect(supervisor.status().state).toBe("stopped");
    expect(dirname(layout.statusFile)).toBe(layout.runDir);
  });
});
