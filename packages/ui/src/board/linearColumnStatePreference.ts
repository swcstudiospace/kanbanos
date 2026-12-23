import {
  normalizeLinearColumnStateOverrides,
  type LinearColumnStateOverrides,
} from "@kanbanos/shared";
import { readSafeLocalStorage, writeSafeLocalStorage } from "@/lib/browserEnvironment.js";

/** 看板列→Linear 状态名覆盖表（按 workspace 存于 localStorage；渲染端本地偏好，非服务端事实）。 */
const STORAGE_KEY = "kanbanos-board-linear-column-states";

function readAll(): Record<string, LinearColumnStateOverrides> {
  // Null-prototype record: a workspace key of "__proto__" (attacker-influenced
  // remote identity) must be an own property, not trigger the prototype setter.
  const empty = (): Record<string, LinearColumnStateOverrides> =>
    Object.create(null) as Record<string, LinearColumnStateOverrides>;
  const raw = readSafeLocalStorage(STORAGE_KEY);
  if (!raw) return empty();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return empty();
    const result = empty();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      result[key] = normalizeLinearColumnStateOverrides(value);
    }
    return result;
  } catch {
    return empty();
  }
}

/**
 * Compound key identity+path (F-16): trim(identity)||path let distinct workspaces
 * sharing an identity (or path) collide on one entry. Both parts always included;
 * blank identity stays blank rather than falling back to path-only matching.
 */
function workspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return `${workspaceIdentity?.trim() ?? ""}\0${workspacePath}`;
}

/** 作用域键与 storage key 同源（trim 后 identity 或 path），避免 ' ws-1 ' 与 'ws-1' 误判为不同 scope。 */
export function linearColumnStateScopeKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceKey(workspacePath, workspaceIdentity);
}

export function readLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity?: string,
): LinearColumnStateOverrides {
  return readAll()[workspaceKey(workspacePath, workspaceIdentity)] ?? {};
}

export function writeLinearColumnStateOverrides(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  overrides: LinearColumnStateOverrides,
): boolean {
  const all = readAll();
  const key = workspaceKey(workspacePath, workspaceIdentity);
  const normalized = normalizeLinearColumnStateOverrides(overrides);
  if (Object.keys(normalized).length === 0) delete all[key];
  else all[key] = normalized;
  return writeSafeLocalStorage(STORAGE_KEY, JSON.stringify(all));
}
