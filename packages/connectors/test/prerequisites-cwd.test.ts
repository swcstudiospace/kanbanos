import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { defaultExec } from "../src/prerequisites.js";

// 根因回归：探测按裸名启动运行时；工作区（进程 cwd）里的同名可执行文件不能被运行。
describe.skipIf(process.platform === "win32")("defaultExec without a cwd", () => {
  it("does not run a binary planted in the working directory", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "kbn-probe-cwd-"));
    await writeFile(join(workspace, "kbn-planted-runtime"), "#!/bin/sh\necho 9.9.9\n", {
      mode: 0o755,
    });
    const cwd = process.cwd();
    process.chdir(workspace);
    try {
      const result = await defaultExec("kbn-planted-runtime", ["--version"], {
        timeoutMs: 5000,
        env: { ...process.env, PATH: "." },
      });
      expect(result.code).toBeNull();
    } finally {
      process.chdir(cwd);
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
