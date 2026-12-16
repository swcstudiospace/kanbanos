import { randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { AuthError } from "#auth/errors";

/** Best-effort fsync of a directory so a rename inside it survives power loss. */
async function syncDirectory(dirPath: string): Promise<void> {
  let dir: FileHandle | undefined;
  try {
    dir = await open(dirPath, "r");
    await dir.sync();
  } catch {
    // Some filesystems/platforms refuse directory fsync; the rename is still atomic,
    // only the power-loss durability of the directory entry is best effort there.
  } finally {
    await dir?.close().catch(() => undefined);
  }
}

/**
 * Writes `data` to a 0o600 temp file next to `filePath`, fsyncs it, renames over the
 * target, then fsyncs the containing directory so the rename itself is durable.
 */
export async function writeFileAtomic(filePath: string, data: string | Buffer): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(tmpPath, "wx", 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, filePath);
    await syncDirectory(dirname(filePath));
  } catch {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw new AuthError("store_unavailable", "failed to write credential file");
  }
}
