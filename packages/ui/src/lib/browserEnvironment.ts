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
  try {
    const storage = getSafeLocalStorage();
    if (!storage) {
      // Absent entirely (SSR/no window, no global localStorage): persistence
      // was never expected here, so this is a no-op success as before (F-13)
      // — otherwise SSR renders falsely report "save failed". In a browser
      // (window present) storage is expected, so an unusable/blocked store
      // is a real failure and must not claim "saved" (F-6).
      const inBrowser = typeof window !== "undefined";
      return !inBrowser;
    }
    storage.setItem(key, value);
    return true;
  } catch {
    // SSR/测试环境或隐私模式下 localStorage 可能存在但不可写。
    // 写入失败不应阻断 UI 渲染，真实偏好下次仍可从 settingService 或默认值恢复；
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
