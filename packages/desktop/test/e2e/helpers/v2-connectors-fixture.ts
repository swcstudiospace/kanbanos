import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LOCK_RELATIVE_PATH = join("connectors", "connectors.lock.json");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");

export type ToolkitToolId = "core" | "swarm" | "substrate" | "ultrathink" | "realm";

interface LockConnector {
  id: ToolkitToolId;
  submodulePath: string;
  checkoutMarker: string;
  requiredPaths?: string[];
  commandDirs: string[];
  runtimes: string[];
  runtimeMinimums?: Record<string, string>;
}

export interface ConnectorsFixture {
  /** 交给 Electron 启动环境：连接器根指向夹具，Substrate 有假凭据，git 不向上找仓库。 */
  readonly env: Readonly<Record<string, string>>;
  dispose(): Promise<void>;
}

/**
 * 按仓库锁文件造一个离线 connectors 根：不依赖子模块检出和 Python/Bun 版本（运行时统一降为
 * 任意版本的 node），`broken` 里的工具不落检出标记，因此只有它探测为 not-bundled。
 */
export async function createConnectorsFixture(
  options: { broken?: readonly ToolkitToolId[] } = {},
): Promise<ConnectorsFixture> {
  const lock = JSON.parse(await readFile(join(REPO_ROOT, LOCK_RELATIVE_PATH), "utf8")) as {
    connectors: LockConnector[];
  };
  // 必须在任何 git 仓库之外：否则 rev-parse 读到外层 HEAD，五个工具全部报 pin-mismatch。
  const root = await mkdtemp(join(tmpdir(), "kanbanos-e2e-connectors-"));
  for (const connector of lock.connectors) {
    connector.runtimes = ["node"];
    connector.runtimeMinimums = {};
    if (options.broken?.includes(connector.id)) continue;
    const base = join(root, connector.submodulePath);
    for (const commandDir of connector.commandDirs) {
      await mkdir(join(base, commandDir), { recursive: true });
    }
    for (const file of [connector.checkoutMarker, ...(connector.requiredPaths ?? [])]) {
      await mkdir(dirname(join(base, file)), { recursive: true });
      await writeFile(join(base, file), "---\ndescription: e2e connector stub\n---\n", "utf8");
    }
  }
  await mkdir(join(root, "connectors"), { recursive: true });
  await writeFile(join(root, LOCK_RELATIVE_PATH), JSON.stringify(lock), "utf8");
  return {
    env: {
      KANBANOS_CONNECTORS_ROOT: root,
      SUBSTRATE_TOKEN: "e2e-fake-substrate-token",
      GIT_CEILING_DIRECTORIES: tmpdir(),
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}
