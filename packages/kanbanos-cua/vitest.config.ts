import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const uiSrc = resolve(import.meta.dirname, "../ui/src");
const bootstrapSrc = resolve(
  import.meta.dirname,
  "../../apps/kanbanos-cli/packages/bootstrap/src",
);

// 根单测引用固定项目入口；缺失此文件会在发现公共测试前直接终止。
export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    // 跨包接缝只经包名（exports 子路径）引入；别名整串锚定到具体源文件，
    // 不做 ".js" 后缀通配改写，避免误伤无关同名模块。
    alias: [
      {
        find: /^@kanbanos\/bootstrap\/muse-bridge-port$/,
        replacement: resolve(bootstrapSrc, "muse-bridge-port.ts"),
      },
      {
        find: /^@kanbanos\/bootstrap\/kanbanos-protocol\/toolkit$/,
        replacement: resolve(bootstrapSrc, "kanbanos-protocol/toolkit.ts"),
      },
      {
        find: /^@kanbanos\/bootstrap\/kanbanos-protocol\/server-types$/,
        replacement: resolve(bootstrapSrc, "kanbanos-protocol/server-types.ts"),
      },
      // muse-bridge-port 运行时依赖 @kanbanos/adapters，而该包 exports 只指向 dist；
      // 未构建时按其 src 入口解析，避免 cua-placeholder 因缺 dist 而红。
      {
        find: /^@kanbanos\/adapters$/,
        replacement: resolve(
          import.meta.dirname,
          "../../apps/kanbanos-cli/packages/adapters/src/index.ts",
        ),
      },
      {
        find: /^@kanbanos\/shared\/providerLoginRules$/,
        replacement: resolve(import.meta.dirname, "../shared/src/providerLoginRules.ts"),
      },
      {
        find: /^@kanbanos\/connectors$/,
        replacement: resolve(import.meta.dirname, "../connectors/src/index.ts"),
      },
      {
        find: /^@kanbanos\/ui\/board\/linearIssueMove$/,
        replacement: resolve(uiSrc, "board/linearIssueMove.ts"),
      },
      {
        find: /^@kanbanos\/ui\/board\/notionIssueMove$/,
        replacement: resolve(uiSrc, "board/notionIssueMove.ts"),
      },
      // linearIssueMove 及其传递依赖已改用相对导入（F-32）：包导出不再依赖 "@/"
      // 应用别名，故此处不设任何 "@/…" 别名，非 vite 消费者同样可解析。
    ],
  },
  test: {
    name: "cua-placeholder",
    include: ["test/**/*.test.ts"],
    // 根项目已有普通与串行两组；独立分组避免不同 worker 数使整个单测入口退出。
    maxWorkers: 1,
    sequence: { groupOrder: 2 },
  },
});
