import { randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { open, rename, unlink } from "node:fs/promises";
import { AuthError } from "#auth/errors";

/** Writes `data` to a 0o600 temp file next to `filePath`, fsyncs it, then renames over the target. */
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
  } catch {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw new AuthError("store_unavailable", "failed to write credential file");
  }
}
