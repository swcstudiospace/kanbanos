#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTrustedWindowsSystemRoot, runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const workspaceRoot = resolve(desktopRoot, "../..");
const sourceRoot = resolve(desktopRoot, "native/windows-browser-import-helper");
const targetArch = (process.env.KANBANOS_TARGET_ARCH ?? arch()).toLowerCase();
const targetKey = `win32-${targetArch}`;
const outputDir = resolve(desktopRoot, `bundled-tools/${targetKey}/browser-import`);
const outputPath = resolve(outputDir, "kanbanos-browser-import-helper.exe");
const generatedAssemblyInfoPath = resolve(outputDir, "BrowserImportAssemblyInfo.g.cs");
const appVersion = JSON.parse(readFileSync(resolve(workspaceRoot, "package.json"), "utf8")).version;
const buildCommit = (
  process.env.KANBANOS_COMMIT ??
  execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
    cwd: workspaceRoot,
    encoding: "utf8",
  })
).trim();
// F-11/F-17 (round-2): only the canonical .NET Framework csc.exe locations
// may take the allowCallerNamedPath opt-in below. KANBANOS_CSC_PATH naming
// any other absolute csc.exe (e.g. a writable Tools/Downloads dir) is NOT
// trusted input and is ignored — the previous any-absolute-non-Temp rule
// let an attacker-chosen compiler path bypass the trusted-root check.
// F-12: pin the candidate drive to the corroborated system drive
// (canonical SystemRoot/windir corroborated by SystemDrive, as in
// spawn-command); no corroborated root trusts no candidate, so a
// planted <drive>:\Windows\... tree on a writable non-system drive
// (e.g. D:/Windows/...) can never take the opt-in below.
// F-14 (this round): exit before building any candidate — on non-win32
// hosts realpathSync of a C:\... spelling can only throw, and no
// candidate is ever used there.
if (platform() !== "win32") {
  console.log("[browser-import-helper] skip: Windows helper is built only on Windows");
  process.exit(0);
}
const trustedWindowsRoot = resolveTrustedWindowsSystemRoot(process.env);
// F-13: pin the exact v4.0.30319 segment AND require realpath equality
// with the canonical Framework[64] location — any other version-like
// subdir, or a junction out of the trusted tree, is not trusted.
const isTrustedCscCandidate = (p, envNamed = false) => {
  void envNamed;
  if (typeof p !== "string") return null;
  // F-12: fail closed without a corroborated system root — never default
  // to C:. Where the system drive is not C: (or SystemRoot is absent/
  // mismatched) C: may be a writable data drive holding a planted
  // Microsoft.NET tree that realpath verification alone would bless.
  if (!trustedWindowsRoot) return null;
  // F-17: do not reject %/! in the spelling before realpath — expand
  // %VAR% spellings (e.g. %SystemRoot%\...csc.exe) first, then judge the
  // RESOLVED path below (spawned path is always the resolved one). An
  // 8.3 alias whose leaf contains %/! resolves to the canonical long
  // form and passes; a resolved path still containing %/! cannot match
  // the canonical regex and fails closed without a misleading error.
  // F-18: never expand %VAR% from the (attacker-settable) process env —
  // corroboration would be circular (spoofed SystemRoot+SystemDrive in the
  // same env agree on a planted tree). Any % spelling fails closed; set
  // KANBANOS_CSC_PATH to the absolute canonical path instead.
  if (p.includes("%")) return null;
  const spelled = p;
  // F-14 (this round): judge the RESOLVED path, not lexical equality with
  // the env-named spelling — an 8.3 short-name (…\WINDOW~1\…) or junction
  // spelling whose realpath is the canonical long form must pass (the old
  // equality rejected exactly the path the error message told users to
  // set), and callers spawn the returned resolved path, never the alias.
  let resolved;
  try {
    resolved = realpathSync(spelled).replace(/\//g, "\\").toLowerCase();
  } catch {
    return null;
  }
  if (/[%!]/.test(resolved)) return null;
  if (/(?:^|\\)(?:temp|tmp)(?:\\|$)/.test(resolved)) return null;
  const m = /^([a-z]:)\\windows\\microsoft\.net\\framework(64)?\\v4\.0\.30319\\csc\.exe$/.exec(resolved);
  if (!m) return null;
  // F-13/F-12: pin the RESOLVED drive to the corroborated system drive
  // for env-named and derived candidates alike. Without a corroborated
  // root no candidate is trusted (early return above) — never default
  // to C:, which may be a writable non-system drive.
  const allowedDrive = trustedWindowsRoot.slice(0, 3).toLowerCase();
  if (`${m[1]}\\` !== allowedDrive) return null;
  return resolved;
};
// F-16/F-13/F-14: derive the canonical candidates from the corroborated
// system root/drive instead of hardcoding C:, so a D:\Windows system
// drive works — but only once that root corroborates the drive.
const cscCandidates = (
  trustedWindowsRoot
    ? [
        [process.env.KANBANOS_CSC_PATH, true],
        [`${trustedWindowsRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`, false],
        [`${trustedWindowsRoot}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`, false],
      ]
    : []
)
  .map(([candidate, envNamed]) => isTrustedCscCandidate(candidate, envNamed))
  .filter(Boolean);
const cscPath = cscCandidates.find((candidate) => existsSync(candidate));
if (targetArch !== "x64" && targetArch !== "arm64") {
  throw new Error(`Unsupported Windows browser import helper architecture: ${targetArch}`);
}
if (targetArch === "arm64" && !process.env.KANBANOS_CSC_PATH) {
  throw new Error(
    "Windows arm64 browser import helper requires KANBANOS_CSC_PATH pointing to an arm64-capable Roslyn csc.exe",
  );
}
if (!cscPath) {
  throw new Error(
    trustedWindowsRoot === null
      ? "Windows C# compiler not found and no corroborated SystemRoot is available (fail closed: no drive is trusted without corroboration); set SystemRoot/windir+SystemDrive to the canonical system root, or KANBANOS_CSC_PATH to a csc.exe under a corroborated system root"
      : "Windows C# compiler not found; set KANBANOS_CSC_PATH to a trusted csc.exe under the corroborated system root",
  );
}

mkdirSync(outputDir, { recursive: true });
rmSync(outputPath, { force: true });
const numericVersion = appVersion.split("-", 1)[0].split(".");
while (numericVersion.length < 4) numericVersion.push("0");
if (
  !/^\d+(?:\.\d+){2}(?:-[0-9A-Za-z.-]+)?$/.test(appVersion) ||
  !/^[0-9A-Za-z.-]+$/.test(buildCommit) ||
  numericVersion.some((part) => !/^\d+$/.test(part))
) {
  throw new Error("Invalid Windows browser import helper build identity");
}
writeFileSync(
  generatedAssemblyInfoPath,
  [
    "using System.Reflection;",
    `[assembly: AssemblyVersion("${numericVersion.slice(0, 4).join(".")}")]`,
    `[assembly: AssemblyFileVersion("${numericVersion.slice(0, 4).join(".")}")]`,
    `[assembly: AssemblyInformationalVersion("${appVersion}|${buildCommit}")]`,
    "",
  ].join("\n"),
  "utf8",
);
try {
  runCommand(
    cscPath,
    [
      "/nologo",
      "/optimize+",
      "/target:exe",
      `/platform:${targetArch}`,
      `/win32manifest:${resolve(sourceRoot, "app.manifest")}`,
      "/reference:System.Core.dll",
      "/reference:System.Numerics.dll",
      `/out:${outputPath}`,
      resolve(sourceRoot, "Program.cs"),
      generatedAssemblyInfoPath,
    ],
    { allowCallerNamedPath: true },
  );
} finally {
  rmSync(generatedAssemblyInfoPath, { force: true });
}
console.log(`[browser-import-helper] built ${outputPath}`);
