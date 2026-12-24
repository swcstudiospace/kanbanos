export interface BrowserReadableStorageLike {
  getItem(key: string): string | null;
}

export interface BrowserStorageLike extends BrowserReadableStorageLike {
  setItem(key: string, value: string): void;
}

function getLocalStorageCandidate(): unknown {
  try {
    return typeof window !== "undefined"
      ? window.localStorage
      : typeof localStorage !== "undefined"
        ? localStorage
        : undefined;
  } catch {
    return undefined;
  }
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
 */
export function writeSafeLocalStorage(key: string, value: string): boolean {
  let storage: BrowserStorageLike | null;
  try {
    storage = getSafeLocalStorage();
  } catch {
    return false;
  }
  if (!storage) {
    // Distinguish "no storage present" from "storage present but unusable":
    // SSR/no-window (no window/localStorage global at all) keeps the legacy
    // fire-and-forget no-op contract — report true so branching callers do
    // not show a spurious save failure on a server-rendered first paint.
    // A present-but-blocked/invalid storage (accessor throws, or a truthy
    // non-storage object) is a real write failure.
    let hasStorageGlobal = false;
    try {
      hasStorageGlobal = typeof window !== "undefined" || typeof localStorage !== "undefined";
    } catch {
      return false;
    }
    if (!hasStorageGlobal) return true;
    // F-24: a window/storage global exists but no usable storage (undefined
    // localStorage in a browser-like env, or the accessor threw above and
    // was swallowed into `undefined`): nothing was written, so this is a
    // failure — never report success. Only the no-window/no-storage SSR
    // case above keeps the legacy fire-and-forget no-op success.
    return false;
  }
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
