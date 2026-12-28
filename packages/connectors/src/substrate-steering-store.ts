/**
 * Main's applied-steering id store (specs/phoenix-supervision.md §Steering rule 3).
 *
 * Only Main reads or writes it. It holds SHA-256 hashes and their expiry, never a message, raw
 * requestId or credential. `reserve` resolves only after the hash is durably on disk: that write is
 * the commit point of an application, so a crash afterwards loses the steering instead of replaying it.
 */
import { createHash, randomBytes } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

export const STEERING_MAX_REMEMBERED_IDS = 10_000;
export const STEERING_MAX_REMEMBERED_IDS_TOTAL = 100_000;

/** `<utf8-byte-length>:<value>` per field, concatenated: unambiguous for any field content. */
export function encodeSteeringFields(fields: readonly string[]): string {
  return fields.map((field) => `${Buffer.byteLength(field, "utf8")}:${field}`).join("");
}

export function steeringIdHash(sessionId: string, requestId: string): string {
  return createHash("sha256")
    .update(encodeSteeringFields([sessionId, requestId]))
    .digest("hex");
}

export interface SteeringIdStore {
  /** `duplicate` or `full` when `reserve` would refuse now; reads only. */
  check(sessionId: string, requestId: string): Promise<"free" | "duplicate" | "full">;
  /** Persists before resolving `reserved`; rejects, remembering nothing, when it cannot. */
  reserve(
    sessionId: string,
    requestId: string,
    retainUntilMs: number,
  ): Promise<"reserved" | "duplicate" | "full">;
  /** Forgets ids whose application failed before anything was shown or injected. */
  release(sessionId: string, requestIds: readonly string[]): Promise<void>;
}

export interface SteeringIdStoreOptions {
  readonly path: string;
  readonly now?: () => number;
  readonly maxPerSession?: number;
  readonly maxTotal?: number;
}

type Sessions = Map<string, Map<string, number>>;

export function createSteeringIdStore(options: SteeringIdStoreOptions): SteeringIdStore {
  const now = options.now ?? Date.now;
  const maxPerSession = options.maxPerSession ?? STEERING_MAX_REMEMBERED_IDS;
  const maxTotal = options.maxTotal ?? STEERING_MAX_REMEMBERED_IDS_TOTAL;
  let sessions: Sessions | undefined;
  let total = 0;
  let queue: Promise<unknown> = Promise.resolve();

  /** One operation at a time: a check and its write never interleave with another. */
  function serialized<T>(operation: (loaded: Sessions) => Promise<T>): Promise<T> {
    const run = queue.then(async () => operation(sessions ?? (await load())));
    queue = run.catch(() => {});
    return run;
  }

  /** An unreadable store rejects: without it a replay cannot be told from a first delivery. */
  async function load(): Promise<Sessions> {
    let text: string | undefined;
    try {
      text = await readFile(options.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const loaded: Sessions = new Map();
    if (text !== undefined) {
      const parsed = JSON.parse(text) as { sessions: [string, [string, number][]][] };
      for (const [sessionId, ids] of parsed.sessions) loaded.set(sessionId, new Map(ids));
    }
    total = 0;
    for (const ids of loaded.values()) total += ids.size;
    sessions = loaded;
    return loaded;
  }

  function purgeExpired(loaded: Sessions): void {
    const time = now();
    for (const [sessionId, ids] of loaded) {
      for (const [hash, retainUntil] of ids) {
        if (retainUntil > time) continue;
        ids.delete(hash);
        total -= 1;
      }
      if (ids.size === 0) loaded.delete(sessionId);
    }
  }

  function inspect(
    loaded: Sessions,
    sessionId: string,
    hash: string,
  ): "free" | "duplicate" | "full" {
    if ((loaded.get(sessionId)?.get(hash) ?? 0) > now()) return "duplicate";
    const atBound = () => total >= maxTotal || (loaded.get(sessionId)?.size ?? 0) >= maxPerSession;
    // Purge only when a bound is hit; an unexpired id is never evicted for a new one.
    if (atBound()) purgeExpired(loaded);
    return atBound() ? "full" : "free";
  }

  async function persist(loaded: Sessions): Promise<void> {
    const text = JSON.stringify({
      sessions: [...loaded].map(([sessionId, ids]) => [sessionId, [...ids]]),
    });
    const temporary = `${options.path}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, options.path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    // Windows cannot open a directory for fsync.
    if (process.platform === "win32") return;
    const directory = await open(dirname(options.path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  return {
    check: (sessionId, requestId) =>
      serialized(async (loaded) =>
        inspect(loaded, sessionId, steeringIdHash(sessionId, requestId)),
      ),
    reserve: (sessionId, requestId, retainUntilMs) =>
      serialized(async (loaded) => {
        const hash = steeringIdHash(sessionId, requestId);
        const state = inspect(loaded, sessionId, hash);
        if (state !== "free") return state;
        const ids = loaded.get(sessionId) ?? new Map<string, number>();
        if (!ids.has(hash)) total += 1;
        loaded.set(sessionId, ids.set(hash, retainUntilMs));
        try {
          await persist(loaded);
        } catch (error) {
          ids.delete(hash);
          total -= 1;
          throw error;
        }
        return "reserved";
      }),
    release: (sessionId, requestIds) =>
      serialized(async (loaded) => {
        const ids = loaded.get(sessionId);
        if (ids === undefined) return;
        for (const requestId of requestIds) {
          if (ids.delete(steeringIdHash(sessionId, requestId))) total -= 1;
        }
        await persist(loaded);
      }),
  };
}
