import { randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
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
}

async function inspectLock(lockPath: string, now: () => number): Promise<LockInfo | undefined> {
  let text: string;
  let mtimeMs: number;
  try {
    text = await readFile(lockPath, "utf8");
    mtimeMs = (await stat(lockPath)).mtimeMs;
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
      return { ageMs: now() - parsed["createdAt"], nonce: parsed["nonce"] };
    }
  } catch {
    // fall through: unreadable content (e.g. holder crashed between create and write)
  }
  return { ageMs: Date.now() - mtimeMs, nonce: undefined };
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
    await unlink(lockPath).catch(() => undefined);
    throw new AuthError("store_unavailable", "could not write refresh lock file");
  } finally {
    await handle.close().catch(() => undefined);
  }
  return true;
}

/** Returns true when the lock is gone (removed now or already absent) and creation should be retried. */
async function removeIfStale(
  lockPath: string,
  staleAfterMs: number,
  now: () => number,
): Promise<boolean> {
  const info = await inspectLock(lockPath, now);
  if (info === undefined) return true;
  if (info.ageMs < staleAfterMs) return false;
  // Re-check immediately before unlinking so we do not delete a lock that was retaken meanwhile.
  const again = await inspectLock(lockPath, now);
  if (again === undefined) return true;
  if (again.nonce !== info.nonce || again.ageMs < staleAfterMs) return false;
  await unlink(lockPath).catch((error: unknown) => {
    if (errnoCode(error) !== "ENOENT") {
      throw new AuthError("store_unavailable", "could not remove stale refresh lock file");
    }
  });
  return true;
}

async function release(lockPath: string, nonce: string, now: () => number): Promise<void> {
  // Best effort: the stale-lock TTL covers failures here. Only delete our own lock.
  try {
    const info = await inspectLock(lockPath, now);
    if (info !== undefined && info.nonce === nonce) {
      await unlink(lockPath);
    }
  } catch {
    // ignored by design; see comment above
  }
}

/**
 * Cross-process advisory lock based on exclusive file creation (`wx`).
 * Residual race: two waiters observing the same stale lock may both try to take over; callers
 * must re-validate state after acquiring (RefreshManager re-reads the store).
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
  for (;;) {
    if (await tryCreate(lockPath, nonce, options)) {
      return () => release(lockPath, nonce, options.now);
    }
    if (await removeIfStale(lockPath, staleAfterMs, options.now)) {
      continue;
    }
    if (options.now() - startedAt >= maxWaitMs) {
      throw new AuthError(
        "lock_timeout",
        "timed out waiting for another process to finish refreshing credentials",
      );
    }
    await options.sleep(Math.max(1, Math.round(pollMs * (0.5 + random()))));
  }
}
