import { randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { link, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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
  /** True once the holder has tombstoned the lock (release in progress). */
  readonly released: boolean;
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
      return {
        ageMs: now() - parsed["createdAt"],
        nonce: parsed["nonce"],
        ino,
        released: parsed["released"] === true,
      };
    }
  } catch {
    // fall through: unreadable content (e.g. holder crashed between create and write)
  }
  return { ageMs: now() - mtimeMs, nonce: undefined, ino, released: false };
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
 * `matches`, combining a hard-link PIN with an atomic rename CAPTURE:
 *
 *  1. The candidate is pinned with `link` — the path keeps pointing at the same
 *     inode while its identity (inode + nonce) is verified through the pin.
 *  2. The path is then captured with an atomic rename and the captured file's
 *     inode is re-verified against the pin before anything is unlinked, so the
 *     deletion provably targets the verified file and nothing else.
 *  3. On an identity mismatch the capture is restored with `link` (which refuses
 *     to clobber a successor's lock) or quarantined for the TTL sweep — never
 *     destroyed.
 *
 * Callers only ever target files that are not live locks: the caller's own
 * tombstone (release), another holder's tombstone (already released), or a lock
 * older than the stale TTL, whose holder the protocol defines as presumed-dead.
 */
async function deleteCapturedLock(
  lockPath: string,
  now: () => number,
  matches: (info: LockInfo | undefined) => boolean,
): Promise<boolean> {
  const pinPath = `${lockPath}.pin-${randomBytes(8).toString("hex")}`;
  try {
    await link(lockPath, pinPath);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw new AuthError("store_unavailable", "could not pin refresh lock file");
  }
  try {
    const pinned = await inspectLock(pinPath, now).catch(() => undefined);
    if (pinned === undefined || !matches(pinned)) return false;
    // Re-verify the path itself still holds the pinned inode immediately before
    // the capture: if a successor has already replaced the file, abort without
    // touching the path at all.
    const atPath = await inspectLock(lockPath, now).catch(() => undefined);
    if (atPath === undefined || atPath.ino !== pinned.ino) return false;
    const capturePath = `${lockPath}.capture-${randomBytes(8).toString("hex")}`;
    try {
      await rename(lockPath, capturePath);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return false;
      throw new AuthError("store_unavailable", "could not capture refresh lock file");
    }
    const captured = await inspectLock(capturePath, now).catch(() => undefined);
    if (captured !== undefined && captured.ino === pinned.ino && captured.nonce === pinned.nonce) {
      await unlink(capturePath).catch(() => undefined);
      return true;
    }
    try {
      await link(capturePath, lockPath);
      await unlink(capturePath).catch(() => undefined);
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") {
        throw new AuthError("store_unavailable", "could not restore refresh lock file");
      }
      // A newer lock occupies the path: the captured file stays quarantined
      // under its capture name (never unlinked here); the TTL sweep removes it
      // once it is older than the stale window.
    }
    return false;
  } finally {
    await unlink(pinPath).catch(() => undefined);
  }
}

/**
 * Quarantined capture files (see deleteCapturedLock) are swept once they are older
 * than the stale window: by then any holder they belonged to is definitionally
 * stale, so unlinking the orphan cannot destroy a live lock. This bounds the
 * on-disk footprint of the quarantine path.
 */
async function sweepCaptureFiles(
  lockPath: string,
  staleAfterMs: number,
  now: () => number,
): Promise<void> {
  const dir = dirname(lockPath);
  const prefix = `${basename(lockPath)}.capture-`;
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const candidate = join(dir, entry);
    const stats = await stat(candidate).catch(() => undefined);
    if (stats !== undefined && now() - stats.mtimeMs >= staleAfterMs) {
      await unlink(candidate).catch(() => undefined);
    }
  }
}

/**
 * Returns true when the lock is gone (removed now or already absent) and creation should
 * be retried.
 *
 * Takeover never unlinks the live path on inspection alone: the file is captured
 * with an atomic rename (see deleteCapturedLock), its identity (inode + nonce) is
 * verified on the capture, and only the verified capture is deleted. A mismatched
 * capture is restored without clobbering, or quarantined — never destroyed.
 */
async function removeIfStale(
  lockPath: string,
  staleAfterMs: number,
  now: () => number,
): Promise<boolean> {
  const info = await inspectLock(lockPath, now);
  if (info === undefined) return true;
  await sweepCaptureFiles(lockPath, staleAfterMs, now);
  if (info.released) {
    // A tombstone is not a live lock: its holder has already left the critical
    // section, so capturing it cannot displace anyone.
    return deleteCapturedLock(
      lockPath,
      now,
      (captured) => captured !== undefined && captured.released && captured.nonce === info.nonce,
    );
  }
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
  // Best effort: the stale-lock TTL covers failures here.
  try {
    // Tombstone first: rewrite OUR file in place (verified by inode + nonce through
    // an open handle) to mark the lock released. From that instant the lock is
    // semantically free — waiters may capture the tombstone immediately — so the
    // capture-delete below never displaces a live holder, and any file created at
    // the path afterwards belongs to a new holder and is never our deletion target.
    const handle = await open(lockPath, "r+").catch(() => undefined);
    if (handle !== undefined) {
      try {
        const info = await inspectLock(lockPath, now).catch(() => undefined);
        const stats = await handle.stat().catch(() => undefined);
        if (
          info !== undefined &&
          stats !== undefined &&
          info.nonce === nonce &&
          info.ino === stats.ino &&
          !info.released
        ) {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, createdAt: now(), nonce, released: true }),
          );
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
    await deleteCapturedLock(lockPath, now, (info) => info?.nonce === nonce);
  } catch {
    // ignored by design; see comment above
  }
}

/**
 * Cross-process advisory lock based on exclusive file creation (`wx`).
 * Stale takeover is rename-capture identity deletion (see removeIfStale): a waiter only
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
  try {
    await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    throw new AuthError("store_unavailable", "could not create refresh lock directory");
  }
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
