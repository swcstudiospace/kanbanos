/**
 * Peer identity of a local-socket connection (specs/phoenix-supervision.md §7, caller factor b).
 * Node exposes no peer-credential API, so the kernel option is read through koffi. A platform
 * without it returns `undefined` and Main then offers no proxy entry: never a weaker check.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import type * as Koffi from "koffi";

export type PeerPidLookup = (socket: Socket) => number | undefined;
/** Opaque start time that tells a recycled pid from the recorded process. */
export type ProcessStartTime = (pid: number) => Promise<string | undefined>;

/** `getsockopt` coordinates: Linux SOL_SOCKET/SO_PEERCRED (struct ucred), macOS SOL_LOCAL/LOCAL_PEERPID. */
const PEER_OPTIONS: Partial<
  Record<NodeJS.Platform, { library: string; level: number; name: number; size: number }>
> = {
  linux: { library: "libc.so.6", level: 1, name: 17, size: 12 },
  darwin: { library: "libc.dylib", level: 0, name: 2, size: 4 },
};

export async function loadPeerPidLookup(
  platform: NodeJS.Platform = process.platform,
): Promise<PeerPidLookup | undefined> {
  const option = PEER_OPTIONS[platform];
  if (option === undefined) return undefined;
  try {
    // Dynamic: a native addon that may be absent on a platform must fail closed, not crash Main.
    const loaded = await import("koffi");
    const koffi = ("default" in loaded ? loaded.default : loaded) as typeof Koffi;
    const getsockopt = koffi
      .load(option.library)
      .func(
        "int getsockopt(int fd, int level, int name, _Out_ uint8_t *value, _Inout_ uint32_t *length)",
      ) as (fd: number, level: number, name: number, value: Buffer, length: number[]) => number;
    return (socket) => {
      // `_handle.fd` is Node-internal and untyped; anything else than a descriptor fails closed.
      const handle: unknown = "_handle" in socket ? socket._handle : undefined;
      if (!handle || typeof handle !== "object" || !("fd" in handle)) return undefined;
      const fd = handle.fd;
      if (typeof fd !== "number" || fd < 0) return undefined;
      const value = Buffer.alloc(option.size);
      if (getsockopt(fd, option.level, option.name, value, [option.size]) !== 0) return undefined;
      const pid = value.readInt32LE(0);
      return pid > 0 ? pid : undefined;
    };
  } catch {
    return undefined;
  }
}

export const processStartTime: ProcessStartTime = async (pid) => {
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      // comm may contain spaces and parentheses; field 22 is counted from the last ")".
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    } catch {
      return undefined;
    }
  }
  return new Promise((resolve) => {
    // `lstart` is formatted under the caller's locale and TZ; Main and the session client
    // (whose environment is built from scratch) must produce the same string.
    const env = { LC_ALL: "C", TZ: "UTC0" };
    execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env }, (error, stdout) => {
      resolve(error || stdout.trim() === "" ? undefined : stdout.trim());
    });
  });
};
