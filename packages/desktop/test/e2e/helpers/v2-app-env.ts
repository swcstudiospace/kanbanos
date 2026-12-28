import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getE2EAppDataPaths } from "./desktop-app.js";

/**
 * 让“下一次 Electron 启动”带上额外环境变量。
 *
 * 原因：reloadSession 复用仍存活的 ChromeDriver，worker 里后改的 process.env 到不了新进程；
 * 而连接器根只在进程启动时读取一次。这里把 ChromeDriver 的 binary 换成
 * `export … && exec 真正的 Electron "$@"` 的包装脚本，参数与进程 PID 保持不变。
 * 只支持 POSIX shell；返回值恢复原 binary。
 */
export async function useElectronLaunchEnv(
  env: Readonly<Record<string, string>>,
): Promise<() => void> {
  const requested = browser.requestedCapabilities as WebdriverIO.Capabilities & {
    "goog:chromeOptions"?: { binary?: string; args?: string[] };
  };
  const chromeOptions = requested["goog:chromeOptions"];
  const binary = chromeOptions?.binary;
  if (!chromeOptions || !binary) {
    throw new Error("requestedCapabilities 里没有 Electron binary，无法注入启动环境");
  }
  const directory = join(getE2EAppDataPaths().homeDir, "v2-launch");
  await mkdir(directory, { recursive: true });
  const script = join(directory, "electron-with-env.sh");
  const exports = Object.entries(env)
    .map(([key, value]) => `export ${key}=${quote(value)}`)
    .join("\n");
  await writeFile(script, `#!/bin/sh\n${exports}\nexec ${quote(binary)} "$@"\n`, "utf8");
  await chmod(script, 0o755);
  chromeOptions.binary = script;
  return () => {
    chromeOptions.binary = binary;
  };
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
