import { spawn, execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);
const adapterSource = fileURLToPath(
  new URL("../src/exec/node-execution-adapter.ts", import.meta.url),
);

// 子进程树用独立的极小脚本：打包后的 driver 有数万行，满载机器上每层 node 解析它要数秒，
// 会让下面的超时/就绪期限测到解析耗时而不是进程清理。
const childSource = `
const { spawn } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const mode = process.argv[2], ready = join(process.argv[3], 'worker.pid');
if (mode === 'worker') {
  process.on('SIGTERM', () => {});
  writeFileSync(ready, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  spawn(process.execPath, [__filename, 'worker', process.argv[3]], { stdio: ['ignore', 1, 2] });
  // worker 就绪后才产出：否则 output_limit 会在 worker 写 pid 之前就杀掉整个进程组。
  const waiting = setInterval(() => {
    if (!existsSync(ready)) return;
    clearInterval(waiting);
    process.stdout.write('root output');
    setInterval(() => {}, 1000);
  }, 20);
}
`;

// 不能在 Vitest worker 内验证保活：框架的 IPC/定时器会掩盖 Node 在 close 尚未完成时退出。
const driverSource = `
import { NodeExecutionAdapter } from ${JSON.stringify(adapterSource)};
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function main() {
  const mode = process.argv[2], root = process.argv[3];
  const ready = join(root, 'worker.pid');
  const adapter = new NodeExecutionAdapter({ outputRootDir: root, ...(mode === 'crash' ? { bashOutputTempDir: root } : {}) });
  const controller = new AbortController();
  const request = {
    command: {
      mode: 'shell', shellProfile: 'posix-bash',
      shellOverride: { path: '/bin/bash', dialect: 'posix', source: 'user-config', display: { name: 'bash' } },
      command: '"$TEST_NODE" "$TEST_CHILD" root "$TEST_ROOT"',
    },
    cwd: root,
    timeoutMs: mode === 'timeout' ? 5000 : 20000,
    env: { set: { TEST_NODE: process.execPath, TEST_CHILD: join(root, '..', 'child.cjs'), TEST_ROOT: root } },
    outputLimit: { persistOutput: 'always', ...(mode === 'output_limit' ? { maxPersistedBytes: 1 } : {}) },
  };
  const options = { signal: controller.signal, onEvent: (event) => {
    if (event.type === 'started') console.log('ROOT_PID ' + event.pid);
  } };
  const pending = mode === 'background' || mode === 'crash'
    ? adapter.runBashWithBackgroundLifecycle(request, { mode: 'explicit' }, options)
    : adapter.run(request, options);
  const background = mode === 'background' || mode === 'crash' ? await pending : undefined;
  if (background) console.log('ROOT_PID ' + background.task.pid);
  const deadline = Date.now() + 10000;
  while (true) {
    try { await access(ready); break; } catch {}
    if (Date.now() >= deadline) throw new Error('Worker did not start');
    await sleep(20);
  }
  if (mode === 'crash') {
    console.log('OUTPUT_PATH ' + background.task.outputPath);
    await new Promise(() => {});
    return;
  }
  if (mode === 'abort') controller.abort();
  if (mode === 'background') await adapter.cancelBackgroundTask(background.task.taskId);
  // 后台 Stop 的 ACK 可早于最终 result；close 后再读取完整结算。
  if (mode === 'close' || mode === 'background') await adapter.close();
  const result = background
    ? (await adapter.waitForBackgroundTask(background.task.taskId)).result
    : await pending;
  console.log('RESULT ' + result.status);
  await adapter.close();
  console.log('CLOSE_FINISHED');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
`;

async function isRunning(pid: number): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "stat=", "-p", String(pid)]);
    // Linux 容器的 init 可能延迟回收孤儿 zombie；已终止的进程不算仍在执行。
    return stdout.trim().length > 0 && !stdout.trim().startsWith("Z");
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("Bash shutdown in an isolated Node", () => {
  let directory: string;
  let driver: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "kanbanos-bash-shutdown-"));
    driver = join(directory, "driver.cjs");
    await writeFile(join(directory, "child.cjs"), childSource);
    await build({
      stdin: { contents: driverSource, resolveDir: process.cwd() },
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: driver,
      logLevel: "silent",
    });
  });
  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("keeps named tmp output when the host is killed without cleanup", async () => {
    const root = join(directory, "crash");
    await mkdir(root);
    const child = spawn(process.execPath, [driver, "crash", root], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout!.on("data", (chunk) => {
      stdout += chunk;
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    try {
      await vi.waitFor(() => expect(stdout).toContain("OUTPUT_PATH "), { timeout: 30_000 });
      const path = /OUTPUT_PATH ([^\r\n]+)/u.exec(stdout)![1]!;
      expect(path).toContain("kanbanos-bash-");
      expect(await readFile(path, "utf8")).toBe("root output");
      child.kill("SIGKILL");
      await closed;
      expect(await readFile(path, "utf8")).toBe("root output");
    } finally {
      child.kill("SIGKILL");
      const pid = Number(/ROOT_PID (\d+)/u.exec(stdout)?.[1]);
      if (pid > 1) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* 清理测试子进程。 */
        }
      }
    }
  }, 45_000);

  it.each(["abort", "close", "background", "timeout", "output_limit"])(
    "finishes cleanup before process exit after %s",
    async (mode) => {
      const root = join(directory, mode);
      await mkdir(root);
      const child = spawn(process.execPath, [driver, mode, root], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "",
        stderr = "";
      child.stdout!.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr!.on("data", (chunk) => {
        stderr += chunk;
      });
      const deadline = setTimeout(() => child.kill("SIGKILL"), 40000);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        expect(code, stderr).toBe(0);
        expect(stdout).toContain("CLOSE_FINISHED");
        expect(stdout).toContain(`RESULT ${mode === "timeout" ? "timed_out" : "cancelled"}`);
        const pid = Number(await readFile(join(root, "worker.pid"), "utf8"));
        await vi.waitFor(async () => expect(await isRunning(pid)).toBe(false));
      } finally {
        clearTimeout(deadline);
        child.kill("SIGKILL");
        const rootPid = Number(/ROOT_PID (\d+)/u.exec(stdout)?.[1]);
        if (rootPid > 1) {
          try {
            process.kill(-rootPid, "SIGKILL");
          } catch {
            /* 测试负责回收失败时留下的进程组。 */
          }
        }
      }
    },
    45000,
  );
});
