/**
 * Electron Main's Substrate credential store (specs/phoenix-supervision.md §7).
 *
 * Per field a stored value wins over the environment. The token leaves this module only through
 * `read()`, which Main-internal attach code consumes; `status()` never carries it.
 */
import {
  kanbanosSubstrateCredentialUpdateSchema,
  SUBSTRATE_CREDENTIAL_KEYS,
  type KanbanOSSubstrateCredentialField,
  type KanbanOSSubstrateCredentialResult,
  type KanbanOSSubstrateCredentialSource,
  type KanbanOSSubstrateCredentialStatus,
  type KanbanOSSubstrateCredentialUpdate,
} from "@kanbanos/shared/kanbanos-protocol-toolkit";
import { isSubstrateServerKeyFingerprint } from "./substrate-attestation.js";
import {
  SUBSTRATE_SERVER_KEY_FINGERPRINT_ENV_VAR,
  SUBSTRATE_TOKEN_ENV_VAR,
} from "./substrate-session.js";

/** The part of the shared credential service this store needs. */
export interface SubstrateCredentialStorage {
  load(key: string): Promise<string | null>;
  updateMany(changes: Readonly<Record<string, string | null>>): Promise<boolean>;
}

export interface SubstrateCredentials {
  readonly token: string | undefined;
  readonly serverKeyFingerprint: string | undefined;
  /** Raised by every token change; a rejected generation is never presented again. */
  readonly generation: number;
}

export interface SubstrateCredentialStore {
  read(): Promise<SubstrateCredentials>;
  status(): Promise<KanbanOSSubstrateCredentialStatus>;
  save(update: KanbanOSSubstrateCredentialUpdate): Promise<KanbanOSSubstrateCredentialResult>;
  clear(field: KanbanOSSubstrateCredentialField): Promise<KanbanOSSubstrateCredentialResult>;
  onDidChange(listener: () => void): () => void;
}

interface StoredField {
  readonly value: string | undefined;
  readonly source: KanbanOSSubstrateCredentialSource;
}

export function createSubstrateCredentialStore(options: {
  readonly storage: SubstrateCredentialStorage;
  readonly env: () => Promise<Record<string, string | undefined>>;
  readonly warn?: (message: string, error?: unknown) => void;
}): SubstrateCredentialStore {
  const listeners = new Set<() => void>();
  let generation = 1;

  async function field(key: string, envName: string): Promise<StoredField> {
    let stored: string | null;
    try {
      stored = await options.storage.load(key);
    } catch (error) {
      // 读不出的已存值不能悄悄换成环境变量里的旧凭据：按缺失处理，让用户重新保存。
      options.warn?.("[substrate] stored credential is unreadable", error);
      return { value: undefined, source: "unreadable" };
    }
    if (stored !== null) return { value: stored, source: "stored" };
    const fallback = (await options.env())[envName]?.trim();
    return fallback
      ? { value: fallback, source: "environment" }
      : { value: undefined, source: "none" };
  }

  const token = () => field(SUBSTRATE_CREDENTIAL_KEYS.token, SUBSTRATE_TOKEN_ENV_VAR);
  const fingerprint = () =>
    field(SUBSTRATE_CREDENTIAL_KEYS.serverKeyFingerprint, SUBSTRATE_SERVER_KEY_FINGERPRINT_ENV_VAR);

  async function status(): Promise<KanbanOSSubstrateCredentialStatus> {
    const [storedToken, pin] = await Promise.all([token(), fingerprint()]);
    return {
      token: { source: storedToken.source },
      serverKeyFingerprint: {
        source: pin.source,
        ...(pin.value === undefined ? {} : { value: pin.value }),
      },
    };
  }

  async function write(
    changes: Record<string, string | null>,
  ): Promise<KanbanOSSubstrateCredentialResult> {
    try {
      await options.storage.updateMany(changes);
    } catch (error) {
      options.warn?.("[substrate] credential store write failed", error);
      return { ok: false, error: "storage-unavailable" };
    }
    if (SUBSTRATE_CREDENTIAL_KEYS.token in changes) generation += 1;
    for (const listener of listeners) listener();
    return { ok: true, status: await status() };
  }

  return {
    async read() {
      // 代次在读值之前取：读取途中发生的保存只会让本次结果偏旧，变更事件随后重跑。
      const current = generation;
      const [storedToken, pin] = await Promise.all([token(), fingerprint()]);
      return { token: storedToken.value, serverKeyFingerprint: pin.value, generation: current };
    },
    status,
    async save(update) {
      const parsed = kanbanosSubstrateCredentialUpdateSchema.safeParse(update);
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path[0];
        return {
          ok: false,
          error: field === "serverKeyFingerprint" ? "invalid-fingerprint" : "invalid-token",
        };
      }
      const { token: nextToken, serverKeyFingerprint: pin } = parsed.data;
      if (pin !== undefined && !isSubstrateServerKeyFingerprint(pin)) {
        return { ok: false, error: "invalid-fingerprint" };
      }
      return write({
        ...(nextToken === undefined ? {} : { [SUBSTRATE_CREDENTIAL_KEYS.token]: nextToken }),
        ...(pin === undefined ? {} : { [SUBSTRATE_CREDENTIAL_KEYS.serverKeyFingerprint]: pin }),
      });
    },
    clear: (field) =>
      write({
        [field === "token"
          ? SUBSTRATE_CREDENTIAL_KEYS.token
          : SUBSTRATE_CREDENTIAL_KEYS.serverKeyFingerprint]: null,
      }),
    onDidChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
