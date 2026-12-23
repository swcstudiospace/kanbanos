// Legacy combined-name shim: run split variants in order, propagate exit codes.
// :nsis only on win32 (it exits 2 elsewhere); spawn without shell quoting.
import { spawnSync } from "node:child_process";

const steps = [
  "test:auto-update-source-security-smoke:default",
  "test:auto-update-source-security-smoke:appimage",
  ...(process.platform === "win32" ? ["test:auto-update-source-security-smoke:nsis"] : []),
];
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
for (const step of steps) {
  const r = spawnSync(pnpm, ["run", step], { stdio: "inherit", shell: false });
  if (r.error) { console.error(r.error); process.exit(1); }
  if (r.status !== 0) process.exit(r.status ?? 1);
}
