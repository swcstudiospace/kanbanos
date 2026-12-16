import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { chmod, mkdir, open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "#auth/atomic-file";
import { decodeCredential, encodeCredential, profileKey } from "#auth/credential";
import type { Credential, ProfileKey } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { acquireFileLock } from "#auth/lock";
import type { LockTuning } from "#auth/lock";
import type { Secret } from "#auth/secret";
import { defaultSleep, errnoCode, isRecord } from "#auth/util";
import type { SleepFn } from "#auth/util";

export interface CredentialStore {
  get(key: ProfileKey): Promise<Credential | undefined>;
  set(key: ProfileKey, credential: Credential): Promise<void>;
  delete(key: ProfileKey): Promise<boolean>;
  list(providerId?: string): Promise<ProfileKey[]>;
  /**
   * Atomic read-modify-write: `updater` runs with the currently stored credential
   * while the store's mutation lock (in-process AND cross-process) is held, so no
   * concurrent writer — including a sign-in that never takes a caller's lock — can
   * interleave between the read and the write. Return the next credential to
   * persist it (resolves true), or undefined to leave the entry untouched
   * (resolves false).
   */
  update(
    key: ProfileKey,
    updater: (current: Credential | undefined) => Credential | undefined,
  ): Promise<boolean>;
}

/** Serialises async operations within one process. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

// ---------------------------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------------------------

export class MemoryCredentialStore implements CredentialStore {
  private readonly entries = new Map<string, { key: ProfileKey; credential: Credential }>();

  async get(key: ProfileKey): Promise<Credential | undefined> {
    return this.entries.get(profileKey(key))?.credential;
  }

  async set(key: ProfileKey, credential: Credential): Promise<void> {
    this.entries.set(profileKey(key), {
      key: { providerId: key.providerId, profileId: key.profileId },
      credential,
    });
  }

  async delete(key: ProfileKey): Promise<boolean> {
    return this.entries.delete(profileKey(key));
  }

  async update(
    key: ProfileKey,
    updater: (current: Credential | undefined) => Credential | undefined,
  ): Promise<boolean> {
    const id = profileKey(key);
    const next = updater(this.entries.get(id)?.credential);
    if (next === undefined) return false;
    this.entries.set(id, {
      key: { providerId: key.providerId, profileId: key.profileId },
      credential: next,
    });
    return true;
  }

  async list(providerId?: string): Promise<ProfileKey[]> {
    return [...this.entries.values()]
      .map((entry) => entry.key)
      .filter((key) => providerId === undefined || key.providerId === providerId);
  }
}

// ---------------------------------------------------------------------------------------------
// Encrypted file
// ---------------------------------------------------------------------------------------------

export interface KdfParams {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** scrypt parameters (OWASP: N=2^17, r=8, p=1). Tests may pass a cheaper set. */
export const DEFAULT_KDF: KdfParams = { N: 2 ** 17, r: 8, p: 1 };

const FILE_AAD = Buffer.from("kanbanos-auth/credential-file/v1", "utf8");
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Bound on retained derived keys; the envelope salt changes whenever the file is replaced. */
const MAX_DERIVED_KEY_CACHE = 4;

function isValidKdf(kdf: KdfParams): boolean {
  return (
    Number.isInteger(kdf.N) &&
    kdf.N >= 2 ** 10 &&
    kdf.N <= 2 ** 18 &&
    (kdf.N & (kdf.N - 1)) === 0 &&
    Number.isInteger(kdf.r) &&
    kdf.r >= 1 &&
    kdf.r <= 8 &&
    Number.isInteger(kdf.p) &&
    kdf.p >= 1 &&
    kdf.p <= 4 &&
    // Cost bounds, applied to parameters read from the unauthenticated file envelope
    // BEFORE any derivation runs: scrypt memory is ~128*N*r bytes and work is ~N*r*p,
    // so a replaced credential file cannot force an oversized derivation on every read.
    // The defaults (N=2^17, r=8, p=1) sit inside both bounds.
    128 * kdf.N * kdf.r <= 256 * 2 ** 20 &&
    kdf.N * kdf.r * kdf.p <= 2 ** 21
  );
}

function corrupt(detail = "credential file is malformed"): AuthError {
  return new AuthError("store_corrupt", detail);
}

function decodeBase64(value: unknown, expectedLength?: number): Buffer {
  if (typeof value !== "string") throw corrupt();
  const bytes = Buffer.from(value, "base64");
  if (expectedLength !== undefined && bytes.length !== expectedLength) throw corrupt();
  return bytes;
}

interface Envelope {
  readonly kdf: KdfParams;
  readonly salt: Buffer;
  readonly iv: Buffer;
  readonly tag: Buffer;
  readonly ct: Buffer;
}

function parseEnvelope(bytes: Buffer): Envelope {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw corrupt();
  }
  if (!isRecord(raw) || raw["v"] !== 1 || raw["kdf"] !== "scrypt") throw corrupt();
  const N = raw["N"];
  const r = raw["r"];
  const p = raw["p"];
  if (typeof N !== "number" || typeof r !== "number" || typeof p !== "number") throw corrupt();
  const kdf: KdfParams = { N, r, p };
  if (!isValidKdf(kdf)) throw corrupt("credential file uses unsupported key derivation parameters");
  return {
    kdf,
    salt: decodeBase64(raw["salt"], SALT_BYTES),
    iv: decodeBase64(raw["iv"], IV_BYTES),
    tag: decodeBase64(raw["tag"], TAG_BYTES),
    ct: decodeBase64(raw["ct"]),
  };
}

interface StoredEntry {
  readonly providerId: string;
  readonly profileId: string;
  /** encodeCredential() output. */
  readonly credential: string;
}

function parseEntries(plaintext: Buffer): Map<string, StoredEntry> {
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw corrupt();
  }
  if (!isRecord(raw) || raw["version"] !== 1 || !isRecord(raw["entries"])) throw corrupt();
  const entries = new Map<string, StoredEntry>();
  for (const [id, value] of Object.entries(raw["entries"])) {
    if (
      !isRecord(value) ||
      typeof value["providerId"] !== "string" ||
      typeof value["profileId"] !== "string" ||
      typeof value["credential"] !== "string"
    ) {
      throw corrupt();
    }
    entries.set(id, {
      providerId: value["providerId"],
      profileId: value["profileId"],
      credential: value["credential"],
    });
  }
  return entries;
}

function deriveScryptKey(passphrase: string, salt: Buffer, kdf: KdfParams): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      passphrase,
      salt,
      KEY_BYTES,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r },
      (error, derived) => {
        if (error !== null) {
          reject(new AuthError("store_unavailable", "key derivation failed"));
        } else {
          resolve(derived);
        }
      },
    );
  });
}

export interface EncryptedFileCredentialStoreOptions {
  readonly filePath: string;
  readonly passphrase: Secret;
  readonly kdf?: KdfParams;
  readonly lock?: LockTuning;
}

interface LoadedFile {
  readonly entries: Map<string, StoredEntry>;
  readonly salt: Buffer;
  readonly kdf: KdfParams;
  readonly key: Buffer;
}

/**
 * AES-256-GCM encrypted credential file. Key = scrypt(passphrase, per-file salt); fresh random
 * 12-byte IV on every write; auth tag verified on read; file 0o600 / directory 0o700; atomic writes;
 * reads refuse group/world accessible files on POSIX. Mutations are serialised in-process and
 * across processes via `<filePath>.lock`.
 */
export class EncryptedFileCredentialStore implements CredentialStore {
  private readonly filePath: string;
  private readonly passphrase: Secret;
  private readonly kdf: KdfParams;
  private readonly lockTuning: LockTuning;
  private readonly mutex = new Mutex();
  // ECMAScript-private: derived key material must not be reachable through
  // util.inspect, Object.keys or JSON serialisation of the store.
  #keyCache = new Map<string, Buffer>();

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "EncryptedFileCredentialStore { credentials: <redacted> }";
  }

  constructor(options: EncryptedFileCredentialStoreOptions) {
    const kdf = options.kdf ?? DEFAULT_KDF;
    if (!isValidKdf(kdf)) {
      throw new AuthError("invalid_credential", "unsupported key derivation parameters");
    }
    if (options.passphrase.reveal().length === 0) {
      throw new AuthError("invalid_credential", "passphrase must not be empty");
    }
    this.filePath = options.filePath;
    this.passphrase = options.passphrase;
    this.kdf = kdf;
    this.lockTuning = options.lock ?? {};
  }

  async get(key: ProfileKey): Promise<Credential | undefined> {
    const id = profileKey(key);
    return this.mutex.run(async () => {
      const loaded = await this.load();
      const entry = loaded?.entries.get(id);
      return entry === undefined ? undefined : decodeCredential(entry.credential);
    });
  }

  async set(key: ProfileKey, credential: Credential): Promise<void> {
    const id = profileKey(key);
    const entry: StoredEntry = {
      providerId: key.providerId,
      profileId: key.profileId,
      credential: encodeCredential(credential),
    };
    return this.mutate((entries) => {
      entries.set(id, entry);
      return { changed: true, result: undefined };
    });
  }

  async delete(key: ProfileKey): Promise<boolean> {
    const id = profileKey(key);
    return this.mutate((entries) => {
      const removed = entries.delete(id);
      return { changed: removed, result: removed };
    });
  }

  update(
    key: ProfileKey,
    updater: (current: Credential | undefined) => Credential | undefined,
  ): Promise<boolean> {
    const id = profileKey(key);
    return this.mutate((entries) => {
      const existing = entries.get(id);
      const next = updater(
        existing === undefined ? undefined : decodeCredential(existing.credential),
      );
      if (next === undefined) return { changed: false, result: false };
      entries.set(id, {
        providerId: key.providerId,
        profileId: key.profileId,
        credential: encodeCredential(next),
      });
      return { changed: true, result: true };
    });
  }

  list(providerId?: string): Promise<ProfileKey[]> {
    return this.mutex.run(async () => {
      const loaded = await this.load();
      if (loaded === undefined) return [];
      return [...loaded.entries.values()]
        .filter((entry) => providerId === undefined || entry.providerId === providerId)
        .map((entry) => ({ providerId: entry.providerId, profileId: entry.profileId }));
    });
  }

  private mutate<T>(
    fn: (entries: Map<string, StoredEntry>) => { changed: boolean; result: T },
  ): Promise<T> {
    return this.mutex.run(async () => {
      const dirPath = dirname(this.filePath);
      try {
        await mkdir(dirPath, { recursive: true, mode: 0o700 });
        // mkdir's mode only applies to directories it creates: a pre-existing
        // group/world-accessible directory is tightened to the documented 0700.
        const stats = await stat(dirPath);
        if ((stats.mode & 0o077) !== 0) {
          await chmod(dirPath, 0o700);
        }
      } catch {
        throw new AuthError("store_unavailable", "could not create credential directory");
      }
      const release = await acquireFileLock(`${this.filePath}.lock`, {
        now: Date.now,
        sleep: defaultSleep,
        ...this.lockTuning,
      });
      try {
        const loaded = await this.load();
        const entries = loaded?.entries ?? new Map<string, StoredEntry>();
        const outcome = fn(entries);
        if (outcome.changed) {
          await this.persist(entries, loaded);
        }
        return outcome.result;
      } finally {
        await release();
      }
    });
  }

  private async deriveKey(salt: Buffer, kdf: KdfParams): Promise<Buffer> {
    const cacheId = `${salt.toString("base64")}|${kdf.N}|${kdf.r}|${kdf.p}`;
    const cached = this.#keyCache.get(cacheId);
    if (cached !== undefined) return cached;
    const key = await deriveScryptKey(this.passphrase.reveal(), salt, kdf);
    this.#keyCache.set(cacheId, key);
    // Bound retained key material: evict (and wipe) the oldest derivations so a
    // long-lived process cannot accumulate keys for every replaced envelope salt.
    while (this.#keyCache.size > MAX_DERIVED_KEY_CACHE) {
      const oldest = this.#keyCache.keys().next().value;
      if (oldest === undefined) break;
      this.#keyCache.get(oldest)?.fill(0);
      this.#keyCache.delete(oldest);
    }
    return key;
  }

  private async readBytes(): Promise<Buffer | undefined> {
    let handle: FileHandle;
    try {
      handle = await open(this.filePath, "r");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw new AuthError("store_unavailable", "could not open credential file");
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new AuthError("store_unavailable", "credential path is not a regular file");
      }
      if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
        throw new AuthError(
          "store_insecure_permissions",
          `credential file is accessible by group or others (mode ${(info.mode & 0o777).toString(8)}); refusing to read it, run chmod 600`,
        );
      }
      return await handle.readFile();
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError("store_unavailable", "could not read credential file");
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async load(): Promise<LoadedFile | undefined> {
    const bytes = await this.readBytes();
    if (bytes === undefined) return undefined;
    const envelope = parseEnvelope(bytes);
    const key = await this.deriveKey(envelope.salt, envelope.kdf);
    const decipher = createDecipheriv("aes-256-gcm", key, envelope.iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(FILE_AAD);
    decipher.setAuthTag(envelope.tag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(envelope.ct), decipher.final()]);
    } catch {
      throw new AuthError(
        "store_corrupt",
        "credential file failed authentication: it was modified or the passphrase is wrong",
      );
    }
    try {
      return { entries: parseEntries(plaintext), salt: envelope.salt, kdf: envelope.kdf, key };
    } finally {
      plaintext.fill(0);
    }
  }

  private async persist(
    entries: Map<string, StoredEntry>,
    loaded: LoadedFile | undefined,
  ): Promise<void> {
    const salt = loaded?.salt ?? randomBytes(SALT_BYTES);
    const kdf = loaded?.kdf ?? this.kdf;
    const key = loaded?.key ?? (await this.deriveKey(salt, kdf));
    const iv = randomBytes(IV_BYTES);
    const plaintext = Buffer.from(
      JSON.stringify({ version: 1, entries: Object.fromEntries(entries) }),
      "utf8",
    );
    try {
      const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(FILE_AAD);
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      const envelope = {
        v: 1,
        kdf: "scrypt",
        N: kdf.N,
        r: kdf.r,
        p: kdf.p,
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: tag.toString("base64"),
        ct: ct.toString("base64"),
      };
      await writeFileAtomic(this.filePath, JSON.stringify(envelope));
    } finally {
      plaintext.fill(0);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Keychain
// ---------------------------------------------------------------------------------------------

/** Minimal OS keychain contract; the concrete @napi-rs/keyring backend is wired elsewhere. */
export interface KeychainBackend {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, value: string): Promise<void>;
  delete(service: string, account: string): Promise<boolean>;
}

const KEYCHAIN_INDEX_ACCOUNT = "__index__";
const KEYCHAIN_PROBE_ACCOUNT = "__probe__";
export const DEFAULT_KEYCHAIN_SERVICE = "kanbanos-auth";

export interface KeychainCredentialStoreOptions {
  /**
   * Directory for the cross-process index lock file. When provided, `set`/`delete`
   * serialise their credential + `__index__` updates across processes with the same
   * file lock the encrypted-file store uses; without it only the in-process mutex
   * applies and concurrent processes can lose or ghost index entries.
   */
  readonly lockDir?: string;
  readonly lock?: LockTuning;
  readonly now?: () => number;
  readonly sleep?: SleepFn;
}

export class KeychainCredentialStore implements CredentialStore {
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "KeychainCredentialStore { credentials: <redacted> }";
  }

  private readonly mutex = new Mutex();
  private readonly lockDir: string | undefined;
  private readonly lockTuning: LockTuning;
  private readonly lockNow: () => number;
  private readonly lockSleep: SleepFn;

  constructor(
    private readonly backend: KeychainBackend,
    private readonly service: string = DEFAULT_KEYCHAIN_SERVICE,
    options: KeychainCredentialStoreOptions = {},
  ) {
    this.lockDir = options.lockDir;
    this.lockTuning = options.lock ?? {};
    this.lockNow = options.now ?? Date.now;
    this.lockSleep = options.sleep ?? defaultSleep;
  }

  /** Runs `fn` under the cross-process index lock when a lock directory is configured. */
  private async withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.lockDir === undefined) return fn();
    const release = await acquireFileLock(join(this.lockDir, "keychain-index.lock"), {
      now: this.lockNow,
      sleep: this.lockSleep,
      ...this.lockTuning,
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError("store_unavailable", "OS keychain operation failed");
    }
  }

  private async readIndex(): Promise<ProfileKey[]> {
    const text = await this.call(() => this.backend.get(this.service, KEYCHAIN_INDEX_ACCOUNT));
    if (text === null) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw corrupt("keychain index is malformed");
    }
    if (!Array.isArray(raw)) throw corrupt("keychain index is malformed");
    return raw.map((item: unknown) => {
      if (
        !isRecord(item) ||
        typeof item["providerId"] !== "string" ||
        typeof item["profileId"] !== "string"
      ) {
        throw corrupt("keychain index is malformed");
      }
      return { providerId: item["providerId"], profileId: item["profileId"] };
    });
  }

  private async writeIndex(keys: readonly ProfileKey[]): Promise<void> {
    await this.call(() =>
      this.backend.set(this.service, KEYCHAIN_INDEX_ACCOUNT, JSON.stringify(keys)),
    );
  }

  async get(key: ProfileKey): Promise<Credential | undefined> {
    const account = profileKey(key);
    return this.mutex.run(async () => {
      const text = await this.call(() => this.backend.get(this.service, account));
      return text === null ? undefined : decodeCredential(text);
    });
  }

  async set(key: ProfileKey, credential: Credential): Promise<void> {
    const account = profileKey(key);
    const encoded = encodeCredential(credential);
    return this.mutex.run(() =>
      this.withIndexLock(async () => {
        const previous = await this.call(() => this.backend.get(this.service, account));
        await this.call(() => this.backend.set(this.service, account, encoded));
        try {
          const index = await this.readIndex();
          if (!index.some((item) => profileKey(item) === account)) {
            await this.writeIndex([
              ...index,
              { providerId: key.providerId, profileId: key.profileId },
            ]);
          }
        } catch (error) {
          // Roll the credential write back: an index failure must not leave an
          // orphaned credential that list() can never see.
          try {
            if (previous === null) {
              await this.call(() => this.backend.delete(this.service, account));
            } else {
              await this.call(() => this.backend.set(this.service, account, previous));
            }
          } catch {
            // best effort; the original error still propagates
          }
          throw error;
        }
      }),
    );
  }

  async delete(key: ProfileKey): Promise<boolean> {
    const account = profileKey(key);
    return this.mutex.run(() =>
      this.withIndexLock(async () => {
        const previous = await this.call(() => this.backend.get(this.service, account));
        const removed = await this.call(() => this.backend.delete(this.service, account));
        try {
          const index = await this.readIndex();
          const remaining = index.filter((item) => profileKey(item) !== account);
          if (remaining.length !== index.length) {
            await this.writeIndex(remaining);
          }
        } catch (error) {
          // Roll the credential deletion back: a ghost index entry whose get()
          // returns undefined is worse than reporting the delete as failed.
          if (removed && previous !== null) {
            try {
              await this.call(() => this.backend.set(this.service, account, previous));
            } catch {
              // best effort; the original error still propagates
            }
          }
          throw error;
        }
        return removed;
      }),
    );
  }

  update(
    key: ProfileKey,
    updater: (current: Credential | undefined) => Credential | undefined,
  ): Promise<boolean> {
    const account = profileKey(key);
    return this.mutex.run(() =>
      this.withIndexLock(async () => {
        const previous = await this.call(() => this.backend.get(this.service, account));
        const next = updater(previous === null ? undefined : decodeCredential(previous));
        if (next === undefined) return false;
        await this.call(() => this.backend.set(this.service, account, encodeCredential(next)));
        try {
          const index = await this.readIndex();
          if (!index.some((item) => profileKey(item) === account)) {
            await this.writeIndex([
              ...index,
              { providerId: key.providerId, profileId: key.profileId },
            ]);
          }
        } catch (error) {
          // Same rollback as set(): an index failure must not leave an orphan.
          try {
            if (previous === null) {
              await this.call(() => this.backend.delete(this.service, account));
            } else {
              await this.call(() => this.backend.set(this.service, account, previous));
            }
          } catch {
            // best effort; the original error still propagates
          }
          throw error;
        }
        return true;
      }),
    );
  }

  list(providerId?: string): Promise<ProfileKey[]> {
    return this.mutex.run(async () => {
      const index = await this.readIndex();
      return index.filter((item) => providerId === undefined || item.providerId === providerId);
    });
  }

  /** Verifies the keychain is usable (write / read / delete round trip). Never throws. */
  async probe(): Promise<{ ok: true } | { ok: false; reason: string }> {
    // Process-unique probe account under the in-process mutex: concurrent probes in
    // this or other processes must never delete each other's round-trip entry and
    // falsely report the keychain unavailable (which would split credentials across
    // backends via the factory's fallback).
    return this.mutex.run(async () => {
      const account = `${KEYCHAIN_PROBE_ACCOUNT}-${process.pid}-${randomBytes(4).toString("hex")}`;
      try {
        await this.backend.set(this.service, account, "ok");
        const value = await this.backend.get(this.service, account);
        await this.backend.delete(this.service, account);
        return value === "ok" ? { ok: true } : { ok: false, reason: "round trip mismatch" };
      } catch {
        return { ok: false, reason: "backend raised an error" };
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------------------------

export interface CreateCredentialStoreOptions {
  readonly keychain?: KeychainBackend;
  readonly keychainService?: string;
  readonly filePath: string;
  readonly passphrase?: Secret;
  readonly kdf?: KdfParams;
  readonly lock?: LockTuning;
}

export interface CreatedCredentialStore {
  readonly store: CredentialStore;
  readonly backend: "keychain" | "encrypted_file";
  /** Human readable explanations (e.g. why the keychain was not used). */
  readonly warnings: string[];
}

/** Keychain first; otherwise the encrypted file. Never falls back to plaintext. */
export async function createCredentialStore(
  options: CreateCredentialStoreOptions,
): Promise<CreatedCredentialStore> {
  const warnings: string[] = [];
  if (options.keychain !== undefined) {
    const keychainStore = new KeychainCredentialStore(options.keychain, options.keychainService, {
      lockDir: dirname(options.filePath),
      ...(options.lock !== undefined ? { lock: options.lock } : {}),
    });
    const probe = await keychainStore.probe();
    if (probe.ok) {
      return { store: keychainStore, backend: "keychain", warnings };
    }
    warnings.push(
      `OS keychain is unavailable (${probe.reason}); falling back to an encrypted credential file at ${options.filePath}.`,
    );
  } else {
    warnings.push(
      `No OS keychain backend was provided; using an encrypted credential file at ${options.filePath}.`,
    );
  }
  if (options.passphrase === undefined) {
    throw new AuthError(
      "store_unavailable",
      "no usable OS keychain and no passphrase provided; refusing to store credentials unencrypted",
    );
  }
  const store = new EncryptedFileCredentialStore({
    filePath: options.filePath,
    passphrase: options.passphrase,
    ...(options.kdf !== undefined ? { kdf: options.kdf } : {}),
    ...(options.lock !== undefined ? { lock: options.lock } : {}),
  });
  return { store, backend: "encrypted_file", warnings };
}
