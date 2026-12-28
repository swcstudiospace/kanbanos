/**
 * Phoenix supervisor host primitives (specs/phoenix-supervision.md, steps 0–1): the per-user
 * singleton lock and the bind-and-hold loopback listener handed to the child.
 */
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PHOENIX_DEFAULT_LOCK_PATH = join(homedir(), ".kanbanos", "swarm-supervisor.lock");

const SQLITE_BUSY = 5;

/**
 * 独占的每用户监督锁。Node 没有 flock，借 SQLite 的 EXCLUSIVE 事务拿 OS 文件锁：
 * 进程崩溃时由内核释放，不会留下需要猜测 pid 的陈旧锁文件。
 * 返回释放函数；另一持有者在世时返回 null；其他错误照常抛出。
 */
export function acquireSupervisorLock(path: string): (() => void) | null {
  // 惰性取内建模块：只有真正启动监督时才加载 sqlite，不给 barrel 的其他消费者增加依赖。
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY) return null;
    throw error;
  }
  return () => db.close();
}

/** Binds `host:port` (0 = OS-assigned) and keeps the listener open; rejects when the bind fails. */
export function holdListener(host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
