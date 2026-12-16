import { randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { AuthError } from "#auth/errors";
import { errnoCode, isRecord } from "#auth/util";
import type { SleepFn } from "#auth/util";

export interface LockTuning {
  /** A lock older than this is considered abandoned and taken over. Default 30s. */
  readonly staleAfterMs?: number;
  /** Maximum time to wait for the lock. Default 15s. */
  readonly maxWaitMs?: number;
  /** Base polling interval (jittered to 0.5x..1.5x). Default 50ms. */
  readonly pollMs?: number;
  readonly random?: () => number;
  readonly pid?: number;
}

export interface FileLockOptions extends LockTuning {
  readonly now: () => number;
  readonly sleep: SleepFn;
}

export type ReleaseLock = () => Promise<void>;

interface LockInfo {
  readonly ageMs: number;
  readonly nonce: string | undefined;
  readonly ino: number;
}

async function inspectLock(lockPath: string, now: () => number): Promise<LockInfo | undefined> {
  let text: string;
  let mtimeMs: number;
  let ino: number;
  try {
    text = await readFile(lockPath, "utf8");
    const stats = await stat(lockPath);
    mtimeMs = stats.mtimeMs;
    ino = stats.ino;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw new AuthError("store_unavailable", "could not inspect refresh lock file");
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      isRecord(parsed) &&
      typeof parsed["createdAt"] === "number" &&
      typeof parsed["nonce"] === "string"
    ) {
      return { ageMs: now() - parsed["createdAt"], nonce: parsed["nonce"], ino };
    }
  } catch {
    // fall through: unreadable content (e.g. holder crashed between create and write)
  }
  return { ageMs: now() - mtimeMs, nonce: undefined, ino };
}

async function tryCreate(
  lockPath: string,
  nonce: string,
  options: FileLockOptions,
): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return false;
    throw new AuthError("store_unavailable", "could not create refresh lock file");
  }
  try {
    await handle.writeFile(
      JSON.stringify({ pid: options.pid ?? process.pid, createdAt: options.now(), nonce }),
    );
  } catch {
    // Remove only the file this call created (identified by inode), never a lock that a
    // stale takeover or a new holder placed at the path in the meantime.
    const ino = await handle.stat().then(
      (stats) => stats.ino,
      () => undefined,
    );
    await handle.close().catch(() => undefined);
    if (ino !== undefined) {
      await deleteCapturedLock(lockPath, options.now, (info) => info?.ino === ino);
    }
    throw new AuthError("store_unavailable", "could not write refresh lock file");
  }
  await handle.close().catch(() => undefined);
  return true;
}

/**
 * Atomically captures the file currently at `lockPath` by renaming it to a private path
 * (at most one caller can capture a given file) and returns the captured file's info.
 * Returns undefined when no file exists at the path.
 */
async function captureLockFile(
  lockPath: string,
  now: () => number,
): Promise<{ capturePath: string; info: LockInfo | undefined } | undefined> {
  const capturePath = `${lockPath}.capture-${randomBytes(8).toString("hex")}`;
  try {
    await rename(lockPath, capturePath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw new AuthError("store_unavailable", "could not capture refresh lock file");
  }
  const info = await inspectLock(capturePath, now).catch(() => undefined);
  return { capturePath, info };
}

/** Puts a captured file back at `lockPath` without clobbering a newer lock. */
async function restoreCapturedLock(capturePath: string, lockPath: string): Promise<void> {
  try {
    await link(capturePath, lockPath);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw new AuthError("store_unavailable", "could not restore refresh lock file");
    }
    // A newer lock already occupies the path; the captured holder's release() is
    // identity-guarded, so dropping the capture cannot delete the newer lock.
  }
  await unlink(capturePath).catch(() => undefined);
}

/**
 * Deletes the file at `lockPath` only when the captured file satisfies `matches`.
 * Any other file is restored untouched. This is the only deletion path for lock files:
 * nothing ever unlinks the live path after a mere inspection.
 */
async function deleteCapturedLock(
  lockPath: string,
  now: () => number,
  matches: (info: LockInfo | undefined) => boolean,
): Promise<boolean> {
  const captured = await captureLockFile(lockPath, now);
  if (captured === undefined) return false;
  if (matches(captured.info)) {
    await unlink(captured.capturePath).catch(() => undefined);
    return true;
  }
  await restoreCapturedLock(captured.capturePath, lockPath);
  return false;
}

/**
 * Returns true when the lock is gone (removed now or already absent) and creation should
 * be retried.
 *
 * Takeover never unlinks the live path directly: the file that was inspected is captured
 * by an atomic rename to a private path (at most one waiter can capture a given file),
 * its identity (inode + nonce) is verified there, and only the captured file is deleted.
 * If the capture turns out to be a different, fresh lock, it is restored with `link`,
 * which refuses to clobber a newer lock that appeared in the meantime.
 */
async function removeIfStale(
  lockPath: string,
  staleAfterMs: number,
  now: () => number,
): Promise<boolean> {
  const info = await inspectLock(lockPath, now);
  if (info === undefined) return true;
  if (info.ageMs < staleAfterMs) return false;
  const deleted = await deleteCapturedLock(
    lockPath,
    now,
    (captured) =>
      captured !== undefined &&
      captured.ino === info.ino &&
      captured.nonce === info.nonce &&
      captured.ageMs >= staleAfterMs,
  );
  // Deleted: the stale lock is gone. Not deleted: a different file was captured and
  // restored (or the path was already empty, which also means creation can proceed).
  return deleted || (await inspectLock(lockPath, now).catch(() => undefined)) === undefined;
}

async function release(lockPath: string, nonce: string, now: () => number): Promise<void> {
  // Best effort: the stale-lock TTL covers failures here. Only the captured file whose
  // nonce matches ours is deleted; any other holder's lock is restored untouched.
  try {
    await deleteCapturedLock(lockPath, now, (info) => info?.nonce === nonce);
  } catch {
    // ignored by design; see comment above
  }
}

/**
 * Cross-process advisory lock based on exclusive file creation (`wx`).
 * Stale takeover is rename-capture based (see removeIfStale): a waiter only ever deletes
 * the exact file it inspected. Callers must still re-validate state after acquiring
 * (RefreshManager re-reads the store).
 */
export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions,
): Promise<ReleaseLock> {
  const staleAfterMs = options.staleAfterMs ?? 30_000;
  const maxWaitMs = options.maxWaitMs ?? 15_000;
  const pollMs = options.pollMs ?? 50;
  const random = options.random ?? Math.random;
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const startedAt = options.now();
  const nonce = randomBytes(8).toString("hex");
  let firstAttempt = true;
  for (;;) {
    // The wait bound is checked on every iteration (not only when a fresh lock is
    // being held), and every iteration sleeps: repeated stale takeovers by other
    // waiters can neither busy-spin this loop nor push it past maxWaitMs.
    if (!firstAttempt && options.now() - startedAt >= maxWaitMs) {
      throw new AuthError(
        "lock_timeout",
        "timed out waiting for another process to finish refreshing credentials",
      );
    }
    firstAttempt = false;
    if (await tryCreate(lockPath, nonce, options)) {
      return () => release(lockPath, nonce, options.now);
    }
    await removeIfStale(lockPath, staleAfterMs, options.now);
    await options.sleep(Math.max(1, Math.round(pollMs * (0.5 + random()))));
  }
}
