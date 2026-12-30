import { watch, type FSWatcher } from "node:fs";

/**
 * W3: 目录变化唤醒——状态文件等待方（waitForPersistedStatus /
 * waitForServerStopped）原来每 100ms 重读 status/lock 文件；现在
 * fs.watch 是主唤醒源，等待方传入的安全超时只是兜底（watch 漏事件时
 * 最迟在安全超时后重查），deadline 语义不变。watch 建立失败（目录不
 * 存在等）时 wait 退化为纯定时等待，行为与旧轮询等价但更慢。
 */
export interface DirectoryWake {
  /** 等到任一被监视目录发生变化，或 timeoutMs 到期，先到为准。 */
  wait: (timeoutMs: number) => Promise<void>;
  close: () => void;
}

export function createDirectoryWake(directories: readonly string[]): DirectoryWake {
  let wakeCurrent: (() => void) | undefined;
  const watchers: FSWatcher[] = [];
  for (const directory of new Set(directories)) {
    try {
      const watcher = watch(directory, () => {
        const current = wakeCurrent;
        wakeCurrent = undefined;
        current?.();
      });
      watcher.on("error", () => undefined);
      watcher.unref();
      watchers.push(watcher);
    } catch {
      // 该目录暂时不可监视：wait 仍有安全超时兜底。
    }
  }
  return {
    wait: (timeoutMs: number) =>
      new Promise<void>((resolve) => {
        if (watchers.length === 0) {
          setTimeout(resolve, timeoutMs);
          return;
        }
        const timer = setTimeout(() => {
          wakeCurrent = undefined;
          resolve();
        }, timeoutMs);
        wakeCurrent = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    close: () => {
      for (const watcher of watchers) watcher.close();
      watchers.length = 0;
    },
  };
}
