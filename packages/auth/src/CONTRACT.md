# First-party auth

Public entrypoint: `@kanbanos/auth` (`index.ts`). No runtime dependencies and no dependency on any third-party vendor endpoint.

- **Secrets never print.** `Secret` is opaque; `toString`, `toJSON` and `util.inspect` yield `[REDACTED]`. `redactString` / `redactDeep` mask tokens and credential-shaped keys. A canary test asserts no module leaks a seeded secret into JSON, inspect output or error messages.
- **Credential storage.** `CredentialStore` has memory, encrypted-file (AES-256-GCM, scrypt-derived key, 0600 file / 0700 dir, tamper detection, atomic write) and keychain-backed implementations (the concrete OS keychain backend is injected). Mutations include an atomic `update` (compare-and-write under the store's own lock) so refresh persistence cannot clobber a concurrent sign-in. There is no plaintext-on-disk path.
- **OAuth.** PKCE S256, random `state` compared in constant time, a loopback redirect server bound to 127.0.0.1, RFC 8628 device flow, and a token client that maps `invalid_grant` to reauthentication, 429 to rate limited and transport failure to offline.
- **Refresh.** `RefreshManager` is single-flight per profile in-process and across processes (lockfile with stale takeover), re-reads the store after taking the lock, and persists a rotated refresh token before returning the new access token.
- **State machine.** `transition(state, event)` over `signed_out`, `signing_in`, `signed_in`, `refreshing`, `refresh_failed`, `reauth_required`, `revoked`, `offline`, `rate_limited`; illegal transitions throw; `describe` gives the user message and recovery action.
- **Profiles.** Credentials are keyed by `(providerId, profileId)`; selection is explicit and there is no implicit fallback to another provider.
