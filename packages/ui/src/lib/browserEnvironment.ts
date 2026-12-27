export interface BrowserReadableStorageLike {
  getItem(key: string): string | null;
}

export interface BrowserStorageLike extends BrowserReadableStorageLike {
  setItem(key: string, value: string): void;
}

function getLocalStorageCandidateResult(): { storage: unknown; threw: boolean } {
  try {
    return {
      storage:
        typeof window !== "undefined"
          ? window.localStorage
          : typeof localStorage !== "undefined"
            ? localStorage
            : undefined,
      threw: false,
    };
  } catch {
    return { storage: undefined, threw: true };
  }
}

function getLocalStorageCandidate(): unknown {
  return getLocalStorageCandidateResult().storage;
}

function isBrowserReadableStorageLike(storage: unknown): storage is BrowserReadableStorageLike {
  return (
    Boolean(storage) &&
    typeof (storage as Partial<BrowserReadableStorageLike>).getItem === "function"
  );
}

function isBrowserStorageLike(storage: unknown): storage is BrowserStorageLike {
  return (
    isBrowserReadableStorageLike(storage) &&
    typeof (storage as Partial<BrowserStorageLike>).setItem === "function"
  );
}

export function getSafeReadableLocalStorage(): BrowserReadableStorageLike | null {
  const storage = getLocalStorageCandidate();

  if (!isBrowserReadableStorageLike(storage)) {
    return null;
  }

  return storage;
}

export function getSafeLocalStorage(): BrowserStorageLike | null {
  const storage = getLocalStorageCandidate();

  if (!isBrowserStorageLike(storage)) {
    return null;
  }

  return storage;
}

export function readSafeLocalStorage(key: string): string | null {
  try {
    return getSafeReadableLocalStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/**
 * 返回是否写入成功。返回值是新增信息：既有 fire-and-forget 调用方忽略返回值即可
 * （TS 下忽略 boolean 合法），需要「已保存」类反馈的调用方必须检查 false（F-4）。
 * 注意：无存储（candidate===undefined，SSR/jsdom 无 localStorage）时返回 true
 * 仅为遗留静默 no-op 成功，并非「已持久化」——持久化类调用方不得仅凭
 * `!== false` 宣称已保存，必须先用 getSafeLocalStorage()!==null 把关
 * （见 writeLinearColumnStateOverrides）。candidate 为非存储样对象（如 {}）
 * 或访问抛错时返回 false。
 */
export function writeSafeLocalStorage(key: string, value: string): boolean {
  const { storage: candidate, threw } = getLocalStorageCandidateResult();
  // Accessing storage threw (blocked/denied): a real write failure.
  if (threw) return false;
  if (!isBrowserStorageLike(candidate)) {
    // F-3: no storage at all (SSR/no-window/jsdom-without-storage) keeps the
    // legacy silent no-op success, so pre-existing fire-and-forget callers
    // (incl. void-typed wrappers/mocks returning undefined) are unaffected.
    // Persistence-requiring callers fail closed via getSafeLocalStorage()
    // === null themselves (writeLinearColumnStateOverrides).
    return candidate === undefined;
  }
  const storage: BrowserStorageLike = candidate;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    // 隐私模式下 localStorage 可能存在但不可写。写入失败不应阻断 UI 渲染；
    // 返回 false 让调用方不要呈现「已保存」类成功状态。
    return false;
  }
}

export function readNavigatorLanguage(): string | null {
  if (typeof navigator === "undefined" || typeof navigator.language !== "string") {
    return null;
  }

  return navigator.language;
}
