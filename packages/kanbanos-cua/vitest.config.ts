import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// 根单测引用固定项目入口；缺失此文件会在发现公共测试前直接终止。
export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    // Phase 8 场景跨包引入 bootstrap/ui 接缝：这两包的 exports 没有对应子路径（bootstrap 只导出 dist），
    // 只能用相对路径；这里把每个 ".js" specifier 显式钉到同名 ".ts" 源文件，解析不依赖构建产物
    // 也不是靠 Vite 的隐式 .js→.ts 回退。包级 "@/…" 与既有根配置同源。
    alias: [
      // 每条都整串锚定匹配并捕获目录前缀（$1），替换只把扩展名 .js 换成同名 .ts 源文件；
      // 不能用后缀匹配 + 绝对路径替换，否则替换只作用于匹配段、会拼在相对前缀之后。
      { find: /^(.+\/)providerLoginRules\.js$/, replacement: "$1providerLoginRules.ts" },
      { find: /^(.+\/)muse-bridge-port\.js$/, replacement: "$1muse-bridge-port.ts" },
      { find: /^(.+\/kanbanos-protocol\/)toolkit\.js$/, replacement: "$1toolkit.ts" },
      { find: /^(.+\/kanbanos-protocol\/)server-types\.js$/, replacement: "$1server-types.ts" },
      { find: /^(.+\/)contract\.js$/, replacement: "$1contract.ts" },
      { find: /^(.+\/)linearIssueMove\.js$/, replacement: "$1linearIssueMove.ts" },
      // muse-bridge-port 运行时依赖 @kanbanos/adapters，而该包 exports 只指向 dist；
      // 未构建时按其 src 入口解析，避免 cua-placeholder 因缺 dist 而红。
      {
        find: /^@kanbanos\/adapters$/,
        replacement: resolve(
          import.meta.dirname,
          "../../../apps/kanbanos-cli/packages/adapters/src/index.ts",
        ),
      },
      // 捕获 "@/ " 之后的剩余路径并以 "/" 接回，保留分隔符（只匹配 "@/" 会把名拼到目录名上）。
      { find: /^@\/(.+)$/, replacement: `${resolve(import.meta.dirname, "../ui/src")}/$1` },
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
