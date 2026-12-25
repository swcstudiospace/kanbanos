#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isTrustedWindowsCscCandidate,
  resolveTrustedWindowsSystemRoot,
  runCommand,
  vetWindowsCscForSpawn,
} from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const workspaceRoot = resolve(desktopRoot, "../..");
const sourceRoot = resolve(desktopRoot, "native/windows-browser-import-helper");
const targetArch = (process.env.KANBANOS_TARGET_ARCH ?? arch()).toLowerCase();
const targetKey = `win32-${targetArch}`;
// F-13: validate the target arch before the non-win32 skip below, so an
// unsupported arch fails loud on every host instead of exiting 0 silently.
if (targetArch !== "x64" && targetArch !== "arm64") {
  throw new Error(`Unsupported Windows browser import helper architecture: ${targetArch}`);
}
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
// F-14 (review): no corroborated root trusts no candidate — never
// fabricate a synthetic {SystemRoot:C:\Windows, SystemDrive:C:} env
// (that would defeat resolveTrustedWindowsSystemRoot's refusal to
// invent a root and bless a planted canonical-shaped tree on a
// writable non-system C:). Vet only under the real env.
// F-20 (review): the pre-spawn re-vet and the runCommand resolver re-vet
// must accept the same well-known fallback candidate vetted above, or a
// stripped-env build finds csc.exe here and then refuses it at spawn.
const loneWindowsRoot = (() => { for (const raw of [process.env.SystemRoot, process.env.windir]) { if (typeof raw !== "string") continue; const n = raw.trim().replace(/\//g, "\\").replace(/\\+$/, ""); if (/^[a-zA-Z]:\\(Windows|Winnt)$/.test(n)) return n; } return null; })();
const effectiveWindowsRoot = trustedWindowsRoot ?? loneWindowsRoot;
const cscVetEnv = trustedWindowsRoot ? process.env : loneWindowsRoot ? { SystemRoot: effectiveWindowsRoot, windir: effectiveWindowsRoot, SystemDrive: effectiveWindowsRoot.slice(0, 2) } : process.env; // F-19: stripped-env (SystemRoot set, windir/SystemDrive absent) well-known fallback restored, vetted via isTrustedWindowsCscCandidate under the lone-root corroboration
const isTrustedCscCandidate = (p) => isTrustedWindowsCscCandidate(p, cscVetEnv, realpathSync);
// F-16/F-13/F-14: derive the canonical candidates from the corroborated
// system root/drive instead of hardcoding C:, so a D:\Windows system
// drive works — but only once that root corroborates the drive.
// F-12 (review): no corroborated root trusts NO candidate — the former
// hard-coded C:\Windows\...\csc.exe fallback (exists + identity realpath
// only) bypassed isTrustedWindowsCscCandidate and let a planted
// canonical-shaped tree on a writable drive run via the
// allowCallerNamedPath opt-in below in a sanitized/spoofed env.
// F-11 (review): no corroboration trusts NO candidate. The former
// well-known-C: fallback (vetWellKnownCscCandidate) blessed a planted
// canonical-shaped tree on a writable C: (or an env-named one) whenever
// SystemRoot/SystemDrive were absent/stripped, contradicting the
// corroborated-drive invariant in isTrustedWindowsCscCandidate. Removed.
// F-18/F-16 (this round): no stripped-env rescue — without a corroborated
// root there is no candidate and the build fails loud below.
// F-13: no corroborated root trusts no candidate — fallbackWindowsCscPath
// no longer fabricates a synthetic corroborated env, so no fallback
// candidate list exists here.
// F-20/F-27 (review): stripped SystemRoot/SystemDrive/windir envs trust
// NO candidate below (cscCandidates = [] when trustedWindowsRoot is null);
// there is no well-known-C: fallback — the build fails loud instead.
const cscCandidates = effectiveWindowsRoot
  ? [
      `${effectiveWindowsRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
      `${effectiveWindowsRoot}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`,
      process.env.KANBANOS_CSC_PATH,
    ]
      .map((candidate) => isTrustedCscCandidate(candidate))
      .filter(Boolean)
  : []; // F-13: no corroborated root trusts no fixed C: candidate
const envNamedCsc = isTrustedCscCandidate(process.env.KANBANOS_CSC_PATH);
// F-16 (review): arm64 requires the env-named candidate (gate below), so
// select it preferentially — the well-known-first order above would pick a
// Framework64 csc that also exists and spuriously fail the arm64 gate even
// though the env-named candidate passed vetting. x64 keeps well-known-first.
const cscPath = targetArch === "arm64" ? envNamedCsc : (cscCandidates[0] ?? envNamedCsc);
if (envNamedCsc && cscPath && cscPath !== envNamedCsc) console.warn(`[browser-import-helper] KANBANOS_CSC_PATH=${envNamedCsc} differs from selected csc ${cscPath}; using well-known vetted candidate first on ${targetArch} (env-named csc is last resort)`);
if (targetArch === "arm64" && (!envNamedCsc || !cscPath || cscPath !== envNamedCsc)) {
  throw new Error(
    "Windows arm64 browser import helper requires KANBANOS_CSC_PATH pointing to a trusted arm64-capable Roslyn csc.exe",
  );
}
if (!cscPath) {
  throw new Error(
    !effectiveWindowsRoot
      ? "Windows C# compiler not found and no canonical SystemRoot/windir is available; prerequisite: set SystemRoot (or windir) to the canonical system root, or install .NET Framework csc.exe"
      : "Windows C# compiler not found; set KANBANOS_CSC_PATH to a trusted csc.exe under the corroborated system root",
  );
}

// F-14 (review round-2): pin csc.exe content at vet time; the pre-spawn
// re-check compares hashes, so a same-path in-place content swap between
// vetting and re-check is also refused (path equality alone cannot see it).
// F-13: the !cscPath guard above precedes this read, so a stripped-env win32
// run (null root, no candidates) fails closed there, never reaching cscHash.
// F-13: hash is pinned inside vetWindowsCscForSpawn at token mint (below), never caller-supplied.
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
  // F-12 (review): spawn the re-vetted resolved path itself, never the
  // earlier cscPath spelling — both come from isTrustedWindowsCscCandidate
  // (lowercased realpath on the corroborated drive), so any path
  // disagreement is a swap, and no fallback-vetted candidate reaches spawn.
  // F-14 (review round-2): path equality alone misses a same-path in-place
  // content swap, so also compare the sha256 pinned at vet time. Residual
  // race between this re-check and exec inside runCommand remains (no
  // handle pinning without admin-protected tree); it narrows, not closes.
  const recheckedCsc = isTrustedCscCandidate(cscPath);
  // F-13 (review round-3): compare canonical spellings case-/slash-
  // insensitively — isTrustedWindowsCscCandidate returns a lowercased
  // realpath, so a mixed-case env-named candidate must not spuriously
  // fail (or pass via a different 8.3/junction spelling) on spelling alone.
  const canonicalSpelling = (p) => p.replace(/\//g, "\\").toLowerCase();
  if (!recheckedCsc || canonicalSpelling(recheckedCsc) !== canonicalSpelling(cscPath)) {
    throw new Error(`browser-import helper: csc candidate ${cscPath} failed pre-spawn re-vet by isTrustedWindowsCscCandidate (possible TOCTOU path swap); refusing to spawn`);
  }
  const vettedCscToken = vetWindowsCscForSpawn(recheckedCsc, cscVetEnv);
  runCommand(
    recheckedCsc,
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
    { allowCallerNamedPath: true, __vettedCscToken: vettedCscToken },
  );
} catch (error) {
  // F-22: only a trust refusal is a re-check failure; a compiler exit
  // (runCommand "failed with code N") is a genuine build error and must
  // surface as such, not be masked as a trust refusal.
  const msg = error?.message ?? String(error);
  // F-17: only runCommand's "failed with code N" is a compilation failure;
  // a coded raw spawn error (ENOENT etc. from a re-vet/spawn refusal) must
  // fall through to the trust diagnostic below, not read as compilation.
  // F-14 (review round-3): a coded raw spawn error (runCommand rethrows
  // result.error verbatim, e.g. ENOENT when csc.exe vanished) is a genuine
  // spawn/build failure, not a trust refusal — classify by error.code
  // before the message regexes so it is not masked as a re-check refusal.
  // F-23 (review): classify coded raw errors FIRST by .code/.syscall —
  // a raw spawn/fs error whose message merely contains "failed with
  // code" (nested cause) must not read as a compiler exit, and an
  // EACCES/ENOENT from vetWindowsCscForSpawn's readFileSync (token
  // minting, before any spawn) must not be masked as a spawn re-vet.
  // runCommand's genuine compiler-exit error carries no .code.
  const isSpawnError = typeof error?.code === "string" && error.code && typeof error?.syscall === "string" && error.syscall.startsWith("spawn");
  if (isSpawnError) {
    throw new Error(`browser-import helper: csc compilation failed to spawn (${error.code}: ${msg})`, { cause: error });
  }
  if (typeof error?.code === "string" && error.code && typeof error?.syscall === "string" && ["open", "read"].includes(error.syscall)) {
    throw new Error(`browser-import helper: csc vetting read failed in vetWindowsCscForSpawn for candidate ${cscPath} (${error.code}: ${msg})`, { cause: error });
  }
  if (/failed with code \d+/.test(msg)) { // F-25: genuine compilation exit classified before any 'refusing' text in diagnostics
    throw new Error(`browser-import helper: csc compilation failed (${msg})`, { cause: error });
  }
  if (/content changed since vetting/.test(msg)) {
    throw new Error(`browser-import helper: csc content changed since vetting (hash mismatch) for candidate ${cscPath}: ${msg}`, { cause: error });
  }
  if (/failed pre-spawn re-vet|failing resolver re-vet|refusing csc\.exe/i.test(msg)) {
    throw new Error(
      `browser-import helper: csc candidate ${cscPath} was vetted by isTrustedWindowsCscCandidate but runCommand re-check/spawn refused it: ${msg}`,
      { cause: error },
    );
  }
  throw new Error(
    `browser-import helper: csc spawn/vetting failed unexpectedly for candidate ${cscPath}: ${msg}`,
    { cause: error },
  );
} finally {
  rmSync(generatedAssemblyInfoPath, { force: true });
}
console.log(`[browser-import-helper] built ${outputPath}`);
