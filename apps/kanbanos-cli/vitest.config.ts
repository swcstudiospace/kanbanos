import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Bugfix: 外部 kanbanos-cli 历史里同时存在 test/ 和 tests/ 目录；合入 apps 后需要同时保留两种约定，避免新增包测试被根 include 规则过滤掉。
    // turbo 按包目录运行 vitest（root 是包目录），setup 路径须为绝对路径。
    setupFiles: [fileURLToPath(new URL("./tests/setup/stubbed-fetch.ts", import.meta.url))],
    include: [
      "test/**/*.test.ts",
      "tests/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      "packages/*/tests/**/*.test.ts",
    ],
  },
});
