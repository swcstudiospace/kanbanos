import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// 根因回归：agent 以 CJS 单文件打包运行，import.meta.url 为空；插件必须照样建得出来，
// 否则打包版无法新建任何会话。
describe("Realm plugin in a CJS bundle", () => {
  it("constructs and reports its identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "realm-cjs-"));
    try {
      const result = await build({
        stdin: {
          contents: `const { createRealmPlugin } = require("./src/plugin/index.ts");
const plugin = createRealmPlugin({ workspaceRoot: ${JSON.stringify(directory)}, env: {} });
process.stdout.write("constructed");
void plugin.close();`,
          resolveDir: fileURLToPath(new URL("..", import.meta.url)),
          loader: "js",
        },
        bundle: true,
        platform: "node",
        format: "cjs",
        write: false,
        logLevel: "silent",
      });
      const bundle = join(directory, "bundle.cjs");
      await writeFile(bundle, result.outputFiles[0]!.text);
      expect(execFileSync(process.execPath, [bundle], { encoding: "utf8", timeout: 60_000 })).toBe(
        "constructed",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    // 打包加子进程启动在负载高的机器上超过默认 5 秒。
  }, 120_000);
});
