import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = resolve(desktopDir, "scripts/build-windows-browser-import-helper.mjs");

function runHelper(targetArch: string) {
  return spawnSync(process.execPath, [scriptPath], {
    cwd: desktopDir,
    encoding: "utf8",
    env: {
      ...process.env,
      KANBANOS_TARGET_ARCH: targetArch,
      // Avoid a git dependency for the pre-skip identity reads.
      KANBANOS_COMMIT: "test0000",
    },
  });
}

describe("build-windows-browser-import-helper target arch (F-13)", () => {
  it("fails loud for an unsupported arch instead of silently skipping", () => {
    const result = runHelper("ia32");
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "Unsupported Windows browser import helper architecture: ia32",
    );
  });

  it.runIf(process.platform !== "win32")(
    "still skips with exit 0 on non-win32 for a supported arch",
    () => {
      const result = runHelper("x64");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("skip: Windows helper is built only on Windows");
    },
  );
});
