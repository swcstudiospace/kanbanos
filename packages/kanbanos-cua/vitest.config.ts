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
      // 只改写 linearIssueMove 实际传递依赖的 "@/…/*.js" 模块到同名 .ts；
      // 不做 ".js" 通配改写，避免把引用 .tsx 组件的导入误指向不存在的 .ts。
      // 其余 "@/…" 无后缀形式落到下一条按原样解析（Vite 扩展名解析）。
      {
        find: /^@\/board\/linearIssueSource\.js$/,
        replacement: resolve(uiSrc, "board/linearIssueSource.ts"),
      },
      {
        find: /^@\/board\/trackers\.js$/,
        replacement: resolve(uiSrc, "board/trackers.ts"),
      },
      {
        find: /^@\/board\/taskIssueSource\.js$/,
        replacement: resolve(uiSrc, "board/taskIssueSource.ts"),
      },
      { find: /^@\/logger\.js$/, replacement: resolve(uiSrc, "logger.ts") },
      { find: /^@\/(.+)$/, replacement: `${uiSrc}/$1` },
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
