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
const trustedWindowsRoot = resolveTrustedWindowsSystemRoot(process.env);
// F-13: pin the exact v4.0.30319 segment AND require realpath equality
// with the canonical Framework[64] location — any other version-like
// subdir, or a junction out of the trusted tree, is not trusted.
const isTrustedCscCandidate = (p, envNamed = false) => {
  if (typeof p !== "string") return false;
  const norm = p.replace(/\//g, "\\").toLowerCase();
  const m = /^([a-z]:)\\windows\\microsoft\.net\\framework(64)?\\v4\.0\.30319\\csc\.exe$/.exec(norm);
  // F-11: without a corroborated SystemRoot only the canonical C: drive
  // (the previous hardcoded fallback) may trust a candidate — never an
  // arbitrary drive's planted Windows tree — and realpath equality below
  // still applies. With a root, the drive must match it.
  if (!m) return false;
  // F-17 (this round): without a corroborated root only derived default
  // candidates stay pinned to C:; an explicitly env-named canonical
  // KANBANOS_CSC_PATH on the actual system drive (e.g. D:) is accepted
  // (shape + realpath equality below still apply), matching the error
  // remediation below instead of rejecting the path it tells users to set.
  if (
    trustedWindowsRoot
      ? `${m[1]}\\` !== trustedWindowsRoot.slice(0, 3).toLowerCase()
      : !envNamed && `${m[1]}\\` !== "c:\\"
  )
    return false;
  if (/[%!]/.test(p) || /(?:^|\\)(?:temp|tmp)(?:\\|$)/.test(norm)) return false;
  try {
    return realpathSync(p).replace(/\//g, "\\").toLowerCase() === norm;
  } catch {
    return false;
  }
};
// F-16: derive the canonical candidates from the corroborated system
// root/drive instead of hardcoding C:, so a D:\Windows system drive works.
const cscCandidates = [
  [process.env.KANBANOS_CSC_PATH, true],
  [
    trustedWindowsRoot
      ? `${trustedWindowsRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`
      : "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    false,
  ],
  [
    trustedWindowsRoot
      ? `${trustedWindowsRoot}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`
      : "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
    false,
  ],
]
  .filter(([candidate, envNamed]) => isTrustedCscCandidate(candidate, envNamed))
  .map(([candidate]) => candidate);
const cscPath = cscCandidates.find((candidate) => existsSync(candidate));

if (platform() !== "win32") {
  console.log("[browser-import-helper] skip: Windows helper is built only on Windows");
  process.exit(0);
}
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
      ? "Windows C# compiler not found and no corroborated SystemRoot is available (SystemRoot/windir unset or uncorroborated); set KANBANOS_CSC_PATH to the canonical <system-drive>:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe (or install .NET Framework csc.exe there)"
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
