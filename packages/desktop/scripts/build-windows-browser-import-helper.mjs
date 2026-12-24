#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isTrustedWindowsCscCandidate,
  resolveTrustedWindowsSystemRoot,
  runCommand,
} from "../../../scripts/spawn-command.mjs";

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
// F-15: the candidate gate itself lives in spawn-command.mjs
// (isTrustedWindowsCscCandidate) so it is unit-tested there; this wrapper
// keeps the envNamed signature (ignored, as before) and the real resolver.
// F-12 (review round): no uncorroborated opt-in — an env-named canonical
// csc.exe on a writable non-system drive is not trusted (see
// isTrustedWindowsCscCandidate).
const isTrustedCscCandidate = (p) => isTrustedWindowsCscCandidate(p, process.env, realpathSync);
// F-16/F-13/F-14: derive the canonical candidates from the corroborated
// system root/drive instead of hardcoding C:, so a D:\Windows system
// drive works — but only once that root corroborates the drive.
// F-12 (review): no corroborated root trusts NO candidate — the former
// hard-coded C:\Windows\...\csc.exe fallback (exists + identity realpath
// only) bypassed isTrustedWindowsCscCandidate and let a planted
// canonical-shaped tree on a writable drive run via the
// allowCallerNamedPath opt-in below in a sanitized/spoofed env.
// F-21 (review): when no corroborated SystemRoot is available (e.g.
// SystemRoot set without SystemDrive corroboration in a sanitized env),
// fall back only to the well-known C: Framework locations — never to an
// env-named tree on a writable drive: the candidate must normalize to
// exactly a canonical C:\Windows\...\v4.0.30319\csc.exe spelling AND its
// realpath must equal that spelling.
const vetWellKnownCscCandidate = (candidate) => {
  if (typeof candidate !== "string" || candidate.includes("%")) return null;
  const normalized = candidate.replace(/\//g, "\\").toLowerCase();
  if (!/^c:\\windows\\microsoft\.net\\framework(64)?\\v4\.0\.30319\\csc\.exe$/.test(normalized))
    return null;
  try {
    const resolved = realpathSync(candidate).replace(/\//g, "\\").toLowerCase();
    return resolved === normalized && existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
};
const cscCandidates = trustedWindowsRoot
  ? [
      process.env.KANBANOS_CSC_PATH,
      `${trustedWindowsRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
      `${trustedWindowsRoot}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`,
    ]
      .map((candidate) => isTrustedCscCandidate(candidate))
      .filter(Boolean)
  : [
      process.env.KANBANOS_CSC_PATH,
      "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
      "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
    ]
      .map((candidate) => vetWellKnownCscCandidate(candidate))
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
      ? "Windows C# compiler not found and no corroborated SystemRoot is available; the well-known C:\\Windows\\Microsoft.NET\\Framework(v4.0.30319)\\csc.exe fallback (realpath-vetted, env-named candidates honored only at that canonical C: spelling) found nothing; prerequisite: install .NET Framework csc.exe there or set SystemRoot (or windir) AND SystemDrive to the canonical system root/drive"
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
  // F-22 (review): re-vet immediately before spawning to narrow the
  // check-to-spawn TOCTOU window (no handle pinning is available here).
  const recheckedCsc = isTrustedCscCandidate(cscPath) ?? vetWellKnownCscCandidate(cscPath);
  if (!recheckedCsc || recheckedCsc !== cscPath.toLowerCase()) {
    throw new Error(`browser-import helper: csc candidate ${cscPath} failed pre-spawn re-vet (possible TOCTOU swap); refusing to spawn`);
  }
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
} catch (error) {
  // F-20 (this round): cscPath was already vetted by
  // isTrustedWindowsCscCandidate above (canonical Framework location,
  // realpath, corroborated drive); if runCommand's re-resolution still
  // refuses it, say so instead of a bare "refusing untrusted" that
  // hides the already-vetted candidate on legitimate installs.
  throw new Error(
    `browser-import helper: csc candidate ${cscPath} was vetted by isTrustedWindowsCscCandidate but runCommand re-check/spawn refused it: ${error?.message ?? error}`,
    { cause: error },
  );
} finally {
  rmSync(generatedAssemblyInfoPath, { force: true });
}
console.log(`[browser-import-helper] built ${outputPath}`);
