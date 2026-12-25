import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

/** A repository argument was refused. The message says why, and never includes file contents. */
export class PathRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathRefusedError";
  }
}

/** True when `candidate` is `root` itself or sits beneath it. Both arguments must be real paths. */
export function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Resolve a file argument that a script reads, such as a list of changed paths. The file must be a regular
 * file whose real location lies inside the already-resolved repository, so a script never reads a file a
 * caller picked outside the repository.
 */
export async function resolveFileInRepo(file: unknown, repo: string): Promise<string> {
  if (typeof file !== "string" || file.trim() === "") {
    throw new PathRefusedError("file must be a non-empty absolute path");
  }
  if (!isAbsolute(file)) {
    throw new PathRefusedError("file must be an absolute path");
  }
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    throw new PathRefusedError("file does not exist or cannot be resolved");
  }
  const info = await stat(real);
  if (!info.isFile()) {
    throw new PathRefusedError("file must be a regular file");
  }
  if (!isInside(repo, real)) {
    throw new PathRefusedError("file is outside the repository");
  }
  return real;
}

/**
 * Resolve a repository argument to its real path and confirm it lies under an allowed root.
 * Symlinks are followed before the check, so a link that escapes a root is refused.
 */
export async function resolveRepo(repo: unknown, roots: readonly string[]): Promise<string> {
  if (typeof repo !== "string" || repo.trim() === "") {
    throw new PathRefusedError("repo must be a non-empty absolute path");
  }
  if (!isAbsolute(repo)) {
    throw new PathRefusedError("repo must be an absolute path");
  }
  if (roots.length === 0) {
    throw new PathRefusedError("no repository roots are configured (DUET_REPO_ROOTS)");
  }
  let real: string;
  try {
    real = await realpath(repo);
  } catch {
    throw new PathRefusedError("repo does not exist or cannot be resolved");
  }
  const info = await stat(real);
  if (!info.isDirectory()) {
    throw new PathRefusedError("repo must be a directory");
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    if (isInside(realRoot, real)) return real;
  }
  throw new PathRefusedError("repo is outside every root in DUET_REPO_ROOTS");
}
