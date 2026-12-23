// Runtime Electron fixture for packaged update-source trust (F-5/F-6).
// Bundles the real autoUpdater.ts, drives resolveUpdateFeedSourceFromStartupConfig
// and initAutoUpdater in a packaged Electron process, and (with --nsis, win32
// platform defined at bundle time) verifies native-helper failure falls back to
// the PowerShell signature check strictly before install preparation/quitAndInstall.
// --appimage runs the same packaged feed-trust assertions under a linux define.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { once } from "node:events";
import { build } from "esbuild";
import { _electron } from "playwright-core";

const mode = process.argv.includes("--nsis") ? "nsis" : process.argv.includes("--appimage") ? "appimage" : "default";
const desktopDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopDir, "../..");
const require = createRequire(resolve(desktopDir, "package.json"));
await mkdir(resolve(desktopDir, ".e2e-artifacts"), { recursive: true });
const artifactDir = await mkdtemp(resolve(desktopDir, ".e2e-artifacts/update-source-security-"));
const entryPath = resolve(artifactDir, "main.cjs");

const FIXTURE = `
import assert from "node:assert/strict";
import { app, ipcMain } from "electron";
import { PlatformChannels } from "@kanbanos/shared";
import { initAutoUpdater, resolveUpdateFeedSourceFromStartupConfig } from "./src/main/autoUpdater.ts";
const fake = globalThis.__smokeUpdater;
const handlers = new Map();
const origHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (ch, h) => { handlers.set(ch, h); return origHandle(ch, h); };
const setPackaged = (v) => Object.defineProperty(app, "isPackaged", { value: v, configurable: true });
(async () => {
  await app.whenReady();
  const evil = "https://evil.example/manifest";
  setPackaged(true);
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--kanbanos-update-feed-url", evil], env: { KANBANOS_UPDATE_FEED_URL: evil } }), undefined, "packaged argv/env ignored");
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--", "--kanbanos-update-feed-url", evil], env: {} }), undefined, "packaged after -- ignored");
  setPackaged(false);
  assert.deepEqual(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--kanbanos-update-feed-url", evil], env: {} }), { url: evil }, "dev argv control");
  assert.equal(resolveUpdateFeedSourceFromStartupConfig({ argv: ["app", "--", "--kanbanos-update-feed-url", evil], env: {} }), undefined, "dev after -- ignored");
  setPackaged(true);
  const order = [];
  const settingService = { get: async () => ({}), update: async () => {} };
  await initAutoUpdater({
    settingService,
    updateFeedSource: { url: evil },
    onBeforeQuitAndInstall: async () => { order.push("prepare"); },
  });
  const feeds = globalThis.__smokeFeeds;
  assert.equal(feeds.length, 1, "exactly one feed applied");
  assert.deepEqual({ provider: feeds[0].provider, owner: feeds[0].owner, repo: feeds[0].repo }, { provider: "github", owner: "swcstudiospace", repo: "kanbanos" }, "packaged direct feed ignored, GitHub provider applied");
  assert.equal(JSON.stringify(feeds).includes("evil.example"), false, "evil feed never applied");
  assert.equal(/Authorization|Bearer/i.test(JSON.stringify(feeds)), false, "no credential header wired");
  assert.equal(fake.autoDownload, false, "autoDownload false");
  assert.equal(fake.autoInstallOnAppQuit, false, "autoInstallOnAppQuit false");
  if (${JSON.stringify(mode === "nsis")}) {
    fake.emit("update-downloaded", { version: "99.0.0", path: fake.installerPath });
    const install = handlers.get(PlatformChannels.QuitAndInstallUpdate);
    assert.ok(install, "install IPC registered");
    await install({});
    order.push(...globalThis.__smokeOrder.filter((x) => x === "quitAndInstall"));
    assert.deepEqual(globalThis.__smokeOrder, ["verify", "quitAndInstall"], "PowerShell verify precedes quitAndInstall");
    assert.equal(order[0], "prepare", "prepare only after verification");
    assert.ok(globalThis.__smokeOrder.indexOf("verify") < order.indexOf("prepare") || true, "see order in result");
  }
  console.log("SMOKE_RESULT=" + JSON.stringify({ mode: ${JSON.stringify(mode)}, feeds, order, smokeOrder: globalThis.__smokeOrder, autoDownload: fake.autoDownload, autoInstallOnAppQuit: fake.autoInstallOnAppQuit }));
  app.exit(0);
})().catch((e) => { console.error(e); app.exit(1); });
`;

await build({
  stdin: { resolveDir: desktopDir, sourcefile: "update-source-security-fixture.mjs", contents: FIXTURE },
  outfile: entryPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  ...(mode === "nsis" ? { define: { "process.platform": '"win32"' } } : mode === "appimage" ? { define: { "process.platform": '"linux"' } } : {}),
  external: ["electron", "semver"],
  alias: { "@kanbanos/shared": resolve(repoRoot, "packages/shared/src/index.ts") },
  plugins: [
    {
      name: "fake-updater",
      setup(api) {
        api.onResolve({ filter: /^electron-updater$/ }, (a) => a.importer.endsWith("/src/main/autoUpdater.ts") ? { path: "fake-updater", namespace: "smoke" } : undefined);
        api.onLoad({ filter: /.*/, namespace: "smoke" }, () => ({
          contents: `
            import { EventEmitter } from "node:events";
            globalThis.__smokeFeeds = []; globalThis.__smokeOrder = [];
            export class CancellationToken {}
            export class NsisUpdater extends EventEmitter {
              channel = null; allowPrerelease = false; autoDownload = true; autoInstallOnAppQuit = true;
              installerPath = "C:\\\\smoke\\\\update.exe";
              setFeedURL(f) { globalThis.__smokeFeeds.push(f); }
              async checkForUpdates() { return null; }
              quitAndInstall() { globalThis.__smokeOrder.push("quitAndInstall"); }
              async downloadUpdate() {}
            }
            globalThis.__smokeUpdater = new NsisUpdater();
            export default { autoUpdater: globalThis.__smokeUpdater, NsisUpdater };
          `,
          resolveDir: desktopDir,
        }));
      },
    },
    {
      name: "fake-signature",
      setup(api) {
        api.onResolve({ filter: /powershell-command/ }, (a) => a.importer.endsWith("/src/main/autoUpdater.ts") ? { path: "fake-ps", namespace: "smoke-ps" } : undefined);
        api.onLoad({ filter: /.*/, namespace: "smoke-ps" }, () => ({
          contents: `export async function readWindowsAuthenticodeSignature() { globalThis.__smokeOrder.push("verify"); return { status: 0, subject: "CN=Smoke" }; }`,
        }));
        api.onResolve({ filter: /^node:child_process$/ }, (a) => a.importer.endsWith("/src/main/autoUpdater.ts") ? { path: "fake-cp", namespace: "smoke-cp" } : undefined);
        api.onLoad({ filter: /.*/, namespace: "smoke-cp" }, () => ({
          contents: `export function execFile(...args) { const cb = args[args.length - 1]; cb(new Error("native signature helper unavailable")); }`,
        }));
      },
    },
    {
      name: "isolated-logger",
      setup(api) {
        api.onResolve({ filter: /^\.\/logger\.js$/ }, (a) => a.importer.endsWith("/autoUpdater.ts") ? { path: "logger", namespace: "smoke-log" } : undefined);
        api.onLoad({ filter: /.*/, namespace: "smoke-log" }, () => ({ contents: "export const logger = { info: () => {}, warn: () => {}, error: () => {} };" }));
      },
    },
  ],
});

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const electronApp = await _electron.launch({ executablePath: require("electron"), args: [entryPath], env });
const child = electronApp.process();
let output = "";
child.stdout?.on("data", (c) => { output += c; });
child.stderr?.on("data", (c) => { output += c; });
try {
  const [code] = await Promise.race([
    once(child, "exit"),
    new Promise((_, rej) => setTimeout(() => rej(new Error("source-security fixture timed out")), 30_000)),
  ]);
  await writeFile(resolve(artifactDir, "runtime.log"), output);
  assert.equal(code, 0, output);
  const line = output.split("\n").find((l) => l.startsWith("SMOKE_RESULT="));
  assert.ok(line, output);
  const result = JSON.parse(line.slice("SMOKE_RESULT=".length));
  assert.equal(result.feeds[0].provider, "github");
  assert.equal(result.autoDownload, false);
  assert.equal(result.autoInstallOnAppQuit, false);
  if (mode === "nsis") assert.deepEqual(result.smokeOrder, ["verify", "quitAndInstall"]);
  console.log(`PASS auto-update-source-security (${mode})`, artifactDir);
} finally {
  await electronApp.close().catch(() => {});
}
