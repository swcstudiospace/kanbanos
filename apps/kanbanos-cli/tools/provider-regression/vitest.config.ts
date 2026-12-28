import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // turbo 按包目录运行 vitest，本配置不继承 apps/kanbanos-cli/vitest.config.ts 的 setup。
    setupFiles: ["../../tests/setup/stubbed-fetch.ts", "tests/setup/offline-egress.ts"].map((path) =>
      fileURLToPath(new URL(path, import.meta.url)),
    ),
    include: ["tests/**/*.test.ts", "contract.test.ts"],
    testTimeout: 15000,
  },
});
