import { randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { link, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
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
 * Deletes the file at `lockPath` only when it is exactly the file that satisfies
 * `matches`. The candidate is pinned with a hard LINK: the original file stays at
 * `lockPath` the whole time (the path is never emptied, and no restore step exists
 * that could clobber or orphan a newer lock), its identity is verified through the
 * link, and the live path is unlinked only after a final re-check that the path
 * still holds that same file (inode + nonce). This is the only deletion path for
 * lock files: nothing ever unlinks the live path after a mere inspection.
 */
async function deleteCapturedLock(
  lockPath: string,
  now: () => number,
  matches: (info: LockInfo | undefined) => boolean,
): Promise<boolean> {
  const capturePath = `${lockPath}.capture-${randomBytes(8).toString("hex")}`;
  try {
    await link(lockPath, capturePath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw new AuthError("store_unavailable", "could not pin refresh lock file");
  }
  try {
    const info = await inspectLock(capturePath, now).catch(() => undefined);
    if (info === undefined || !matches(info)) return false;
    const current = await inspectLock(lockPath, now).catch(() => undefined);
    if (current === undefined || current.ino !== info.ino || current.nonce !== info.nonce) {
      return false;
    }
    await unlink(lockPath).catch((error: unknown) => {
      if (errnoCode(error) !== "ENOENT") {
        throw new AuthError("store_unavailable", "could not remove refresh lock file");
      }
    });
    return true;
  } finally {
    await unlink(capturePath).catch(() => undefined);
  }
}

/**
 * Returns true when the lock is gone (removed now or already absent) and creation should
 * be retried.
 *
 * Takeover never unlinks the live path on inspection alone: the inspected file is
 * pinned with a hard link, its identity (inode + nonce) is verified through the link
 * and again at the path itself, and only then is the path unlinked. The path is
 * never emptied speculatively, so no third waiter can slip a new lock into a
 * capture window and no restore step can clobber a newer lock.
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
 * Stale takeover is link-pinned identity deletion (see removeIfStale): a waiter only
 * ever deletes the exact file it inspected. Callers must still re-validate state
 * after acquiring (RefreshManager re-reads the store).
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
