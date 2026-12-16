import { join } from "node:path";
import { profileFileStem, profileKey } from "#auth/credential";
import type { Credential, OAuthCredential, ProfileKey } from "#auth/credential";
import { AuthError } from "#auth/errors";
import { acquireFileLock } from "#auth/lock";
import type { LockTuning } from "#auth/lock";
import type { FetchLike } from "#auth/oauth/http";
import { refreshAccessToken } from "#auth/oauth/token";
import type { TokenEndpointConfig } from "#auth/oauth/token";
import type { AuthEvent } from "#auth/state-machine";
import type { CredentialStore } from "#auth/store";
import type { SleepFn } from "#auth/util";

export interface RefreshManagerOptions {
  readonly store: CredentialStore;
  /** Directory holding `<stem>.lock` files shared by all processes. */
  readonly lockDir: string;
  readonly endpoint: (providerId: string) => TokenEndpointConfig;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly sleep: SleepFn;
  /** Refresh when the token expires within this window. Default 60s. */
  readonly skewMs?: number;
  readonly lock?: LockTuning;
  /** Feeds the auth state machine (see state-machine.ts). Errors thrown by it are ignored. */
  readonly onEvent?: (key: ProfileKey, event: AuthEvent) => void;
}

const DEFAULT_SKEW_MS = 60_000;

/**
 * Keeps OAuth credentials fresh.
 *  - single-flight per profile inside the process (shared in-flight promise);
 *  - cross-process mutual exclusion via a lockfile, then RE-READ of the store: if another process
 *    already refreshed, no network call is made;
 *  - the rotated refresh token is persisted BEFORE the new access token is returned;
 *  - `invalid_grant` clears the dead refresh token (persisted) so later calls fail fast with
 *    `reauth_required` instead of hitting the network again.
 */
export class RefreshManager {
  private readonly inflight = new Map<string, Promise<OAuthCredential>>();
  private readonly skewMs: number;

  constructor(private readonly options: RefreshManagerOptions) {
    this.skewMs = options.skewMs ?? DEFAULT_SKEW_MS;
  }

  async getFreshCredential(key: ProfileKey): Promise<OAuthCredential> {
    const id = profileKey(key);
    const existing = this.inflight.get(id);
    if (existing !== undefined) return existing;
    const promise = this.refreshIfNeeded(key).finally(() => {
      this.inflight.delete(id);
    });
    this.inflight.set(id, promise);
    return promise;
  }

  private isFresh(credential: OAuthCredential): boolean {
    return credential.expiresAt - this.skewMs > this.options.now();
  }

  private requireOAuth(credential: Credential | undefined): OAuthCredential {
    if (credential === undefined) {
      throw new AuthError("invalid_credential", "no stored credential for this profile");
    }
    if (credential.kind !== "oauth") {
      throw new AuthError("invalid_credential", "this profile does not hold an OAuth credential");
    }
    return credential;
  }

  private emit(key: ProfileKey, event: AuthEvent): void {
    try {
      this.options.onEvent?.(key, event);
    } catch {
      // observer failures must never affect credential handling
    }
  }

  private emitFailure(key: ProfileKey, error: unknown): void {
    if (error instanceof AuthError) {
      if (error.code === "reauth_required") return this.emit(key, "refresh_failed_invalid_grant");
      if (error.code === "offline") return this.emit(key, "network_lost");
      if (error.code === "rate_limited") return this.emit(key, "rate_limited");
    }
    this.emit(key, "refresh_failed_transient");
  }

  private async refreshIfNeeded(key: ProfileKey): Promise<OAuthCredential> {
    const first = this.requireOAuth(await this.options.store.get(key));
    if (this.isFresh(first)) return first;
    this.emit(key, "token_expiring");
    try {
      if (first.refreshToken === undefined) {
        throw new AuthError(
          "reauth_required",
          "the access token expired and no refresh token is available",
        );
      }
      const release = await acquireFileLock(
        join(this.options.lockDir, `${profileFileStem(key)}.lock`),
        { now: this.options.now, sleep: this.options.sleep, ...this.options.lock },
      );
      // Bound the total time spent holding the lock: the retry loop below must
      // finish well inside the lock's stale window, or a slow-but-live holder
      // (this process) would be stale-taken-over and refreshes could duplicate.
      // The network budget therefore reserves room for the persist step: a store
      // update can itself wait up to the store lock's maxWaitMs (15s default) on
      // a contended store, and that wait is part of the hold.
      const staleAfterMs = this.options.lock?.staleAfterMs ?? 30_000;
      const STORE_LOCK_RESERVE_MS = 15_000;
      const holdDeadline =
        this.options.now() + Math.max(1_000, staleAfterMs - STORE_LOCK_RESERVE_MS - 2_000);
      try {
        // Another process may have refreshed while we waited for the lock.
        let current = this.requireOAuth(await this.options.store.get(key));
        for (let attempt = 0; ; attempt++) {
          if (this.isFresh(current)) {
            this.emit(key, "refresh_succeeded");
            return current;
          }
          const refreshToken = current.refreshToken;
          if (refreshToken === undefined) {
            throw new AuthError(
              "reauth_required",
              "the access token expired and no refresh token is available",
            );
          }
          if (attempt >= 3) {
            throw new AuthError(
              "invalid_credential",
              "the credential kept changing while it was being refreshed",
            );
          }
          const remainingMs = holdDeadline - this.options.now();
          if (remainingMs <= 0) {
            throw new AuthError(
              "lock_timeout",
              "refresh did not finish inside the lock stale window",
            );
          }
          let refreshed: OAuthCredential;
          try {
            refreshed = await refreshAccessToken(
              this.options.endpoint(key.providerId),
              { refreshToken, scopes: current.scopes },
              { fetch: this.options.fetch, now: this.options.now, timeoutMs: remainingMs },
            );
          } catch (error) {
            if (error instanceof AuthError && error.code === "reauth_required") {
              await this.dropDeadRefreshToken(key, current);
            }
            throw error;
          }
          // Persist atomically: a concurrent sign-in (store.set does not take this
          // lock) may have replaced the credential while the token request was in
          // flight. update() runs the comparison under the store's own mutation
          // lock, so the check and the write cannot be interleaved. On a mismatch
          // nothing is written; loop and refresh the newer credential instead of
          // clobbering it or returning it dead.
          let latest: Credential | undefined;
          const persisted = await this.options.store.update(key, (stored) => {
            latest = stored;
            if (stored === undefined || stored.kind !== "oauth") return undefined;
            return stored.refreshToken?.reveal() === refreshToken.reveal() ? refreshed : undefined;
          });
          if (persisted) {
            this.emit(key, "refresh_succeeded");
            return refreshed;
          }
          if (latest === undefined || latest.kind !== "oauth") {
            throw new AuthError(
              "invalid_credential",
              "the credential was removed while it was being refreshed",
            );
          }
          current = latest;
        }
      } finally {
        await release();
      }
    } catch (error) {
      this.emitFailure(key, error);
      throw error;
    }
  }

  private async dropDeadRefreshToken(key: ProfileKey, current: OAuthCredential): Promise<void> {
    try {
      // Atomic compare-and-strip: a concurrent sign-in may have stored a NEW
      // credential (store.set does not take this manager's lock) while the doomed
      // refresh was in flight. update() checks the live refresh token under the
      // store's mutation lock and only then writes, so a newer credential can
      // never be clobbered by the stale snapshot.
      const failedRefresh = current.refreshToken?.reveal();
      await this.options.store.update(key, (stored) => {
        if (stored === undefined || stored.kind !== "oauth") return undefined;
        const liveRefresh = stored.refreshToken?.reveal();
        if (liveRefresh === undefined) return undefined;
        if (failedRefresh !== undefined && liveRefresh !== failedRefresh) return undefined;
        return {
          kind: "oauth",
          accessToken: stored.accessToken,
          expiresAt: stored.expiresAt,
          scopes: stored.scopes,
          tokenType: stored.tokenType,
        };
      });
    } catch {
      // Best effort: the caller still receives reauth_required for this attempt.
    }
  }
}
