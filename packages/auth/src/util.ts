import { AuthError } from "#auth/errors";

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Real timer based sleep; rejects with AuthError("aborted") when the signal fires. */
export const defaultSleep: SleepFn = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AuthError("aborted", "operation aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AuthError("aborted", "operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
