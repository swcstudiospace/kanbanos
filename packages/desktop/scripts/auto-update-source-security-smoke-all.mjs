// Legacy combined-name shim: run split variants in order, propagate exit codes.
// :nsis only on win32 (it exits 2 elsewhere). On win32, spawnSync of pnpm.cmd
// with shell:false fails (Node cannot CreateProcess a .cmd shim), so launch
// bare `pnpm` through cmd.exe with quoted args — cmd also resolves a
// standalone pnpm.exe when no .cmd shim exists.
import { spawnSync } from "node:child_process";
import {
  quoteArgsForWindowsShell,
  resolveSpawnRuntimeOptions,
} from "../../../scripts/spawn-command.mjs";

const steps = [
  "test:auto-update-source-security-smoke:default",
  "test:auto-update-source-security-smoke:appimage",
  ...(process.platform === "win32" ? ["test:auto-update-source-security-smoke:nsis"] : []),
];
const runtimeOptions = resolveSpawnRuntimeOptions("pnpm");
for (const step of steps) {
  const args = ["run", step];
  const r = spawnSync("pnpm", runtimeOptions.shell ? quoteArgsForWindowsShell(args) : args, {
    stdio: "inherit",
    ...runtimeOptions,
  });
  if (r.error) { console.error(r.error); process.exit(1); }
  if (r.status !== 0) process.exit(r.status ?? 1);
}
