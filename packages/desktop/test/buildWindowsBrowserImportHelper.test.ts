import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

describe("build-windows-browser-import-helper csc vetting (F-13/F-14)", () => {
  const helperSource = readFileSync(scriptPath, "utf8");
  const spawnSource = readFileSync(resolve(desktopDir, "../../scripts/spawn-command.mjs"), "utf8");
  it("accepts the 32-bit Framework candidate and threads the vet env to the spawn re-vet", () => {
    expect(helperSource).toContain("vetWindowsCscForSpawn(recheckedCsc, cscVetEnv)");
    expect(helperSource).toContain("__vettedCscToken: vettedCscToken");
    expect(helperSource).not.toContain("__vettedCscHash"); // F-13: no caller-supplied hash
    expect(helperSource).not.toContain('SystemRoot: "C:'); // F-13 no fabricated vet env
    expect(helperSource).not.toContain("loneWindowsRoot"); // F-15: lone root never anchors trust
    expect(helperSource).not.toContain("windir: effectiveWindowsRoot"); // F-15/F-16: no fabricated corroborated triple
    expect(spawnSource).toContain("vetWindowsCscForSpawn");
  });
  it("gates arm64 on the vetted env-named candidate, not raw env presence", () => {
    expect(helperSource).toContain("cscPath !== envNamedCsc");
  });
});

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
