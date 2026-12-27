import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthError } from "#auth/errors";
import { statesMatch } from "#auth/oauth/state";
import { Secret } from "#auth/secret";

export interface LoopbackOptions {
  readonly expectedState: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Callback path. Default "/callback". */
  readonly path?: string;
  /** Port to bind; default 0 (ephemeral). */
  readonly port?: number;
  /** Ports tried in order when the previous one is busy (0 = ephemeral). */
  readonly fallbackPorts?: readonly number[];
  /** Host written into the redirect URI; the socket always binds 127.0.0.1. Default "127.0.0.1". */
  readonly redirectHost?: "localhost" | "127.0.0.1";
}

export interface LoopbackResult {
  /** The authorization code is wrapped so it is never logged by accident. */
  readonly code: Secret;
  readonly state: string;
}

export interface LoopbackSession {
  /** Use as the OAuth redirect_uri. */
  readonly redirectUri: string;
  readonly port: number;
  /** Settles after the HTTP server has been closed. */
  readonly result: Promise<LoopbackResult>;
  /** Cancels the wait (result rejects with "aborted") and closes the server. */
  close(): Promise<void>;
}

const SUCCESS_PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><title>Signed in</title></head><body><p>Sign-in complete. You can close this window and return to the application.</p></body></html>';
const FAILURE_PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><title>Sign-in failed</title></head><body><p>Sign-in could not be completed. You can close this window and try again from the application.</p></body></html>';

type Outcome =
  | { readonly ok: true; readonly value: LoopbackResult }
  | { readonly ok: false; readonly error: AuthError };

/**
 * Starts a one-shot OAuth redirect receiver bound to 127.0.0.1. Validates the `state` (constant
 * time) and the Host header (DNS-rebinding guard); always closes the server when it settles.
 */
export function startLoopbackServer(options: LoopbackOptions): Promise<LoopbackSession> {
  if (options.expectedState.length === 0) {
    // An empty state would let any local caller forge a callback with `state=`
    // and no knowledge of any secret.
    throw new AuthError("illegal_state", "loopback expectedState must not be empty");
  }
  const path = options.path ?? "/callback";
  const server = createServer();
  let port = 0;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let resolveResult: (value: LoopbackResult) => void = () => undefined;
  let rejectResult: (reason: AuthError) => void = () => undefined;
  const result = new Promise<LoopbackResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // The caller may never await `result` (e.g. when it only calls close()).
  result.catch(() => undefined);

  let closed: Promise<void> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let forceClose: (() => void) | undefined;
  const shutdown = (force: boolean): Promise<void> => {
    if (closed === undefined) {
      closed = new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => {
          if (drainTimer !== undefined) clearTimeout(drainTimer);
          resolve();
        });
        server.closeIdleConnections();
        forceClose = () => server.closeAllConnections();
        if (force) {
          forceClose();
        } else {
          // Bounded drain: a connection holding a partial request must not hang
          // shutdown — and with it settlement, whose own timeout has already been
          // cleared — forever. Anything still open after the bound is destroyed.
          drainTimer = setTimeout(() => server.closeAllConnections(), 250);
          drainTimer.unref?.();
        }
      });
    } else if (force) {
      forceClose?.();
    }
    return closed;
  };

  const settle = async (outcome: Outcome, force: boolean): Promise<void> => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) options.signal?.removeEventListener("abort", onAbort);
    await shutdown(force);
    if (outcome.ok) {
      resolveResult(outcome.value);
    } else {
      rejectResult(outcome.error);
    }
  };

  const sendPage = (res: ServerResponse, status: number, body: string, then?: () => void): void => {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      Connection: "close",
    });
    res.end(body, () => {
      then?.();
    });
  };

  const fail = (res: ServerResponse, status: number, error: AuthError): void => {
    sendPage(res, status, FAILURE_PAGE, () => {
      void settle({ ok: false, error }, false);
    });
  };

  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    if (finished) {
      sendPage(res, 410, FAILURE_PAGE);
      return;
    }
    const host = req.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      sendPage(res, 400, FAILURE_PAGE);
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendPage(res, 400, FAILURE_PAGE);
      return;
    }
    if (url.pathname !== path) {
      sendPage(res, 404, FAILURE_PAGE);
      return;
    }
    if (req.method !== "GET") {
      sendPage(res, 405, FAILURE_PAGE);
      return;
    }
    // State gates settlement: a callback is only acted on (success OR error return,
    // RFC 6749 section 4.1.2.1) when it proves knowledge of the state. A request with a
    // missing/mismatched state is answered 400 and otherwise IGNORED — it must not be
    // able to terminate the flow, or any unauthenticated local process could kill a
    // sign-in in progress by guessing the callback path.
    const state = url.searchParams.get("state");
    if (state === null || !statesMatch(options.expectedState, state)) {
      sendPage(res, 400, FAILURE_PAGE);
      return;
    }
    const errorParam = url.searchParams.get("error");
    if (errorParam !== null) {
      fail(
        res,
        400,
        errorParam === "access_denied"
          ? new AuthError("access_denied", "the user denied the authorization request")
          : new AuthError("protocol_error", "the authorization server returned an error"),
      );
      return;
    }
    const code = url.searchParams.get("code");
    if (code === null || code === "") {
      fail(res, 400, new AuthError("protocol_error", "authorization callback is missing code"));
      return;
    }
    sendPage(res, 200, SUCCESS_PAGE, () => {
      void settle({ ok: true, value: { code: new Secret(code), state } }, false);
    });
  });

  const candidates = [options.port ?? 0, ...(options.fallbackPorts ?? [])];
  return new Promise<LoopbackSession>((resolve, reject) => {
    const onListening = (): void => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        void shutdown(true).then(() =>
          reject(new AuthError("protocol_error", "loopback server has no TCP address")),
        );
        return;
      }
      port = address.port;
      server.on("error", () => {
        void settle(
          { ok: false, error: new AuthError("protocol_error", "loopback server error") },
          true,
        );
      });
      timer = setTimeout(() => {
        void settle(
          {
            ok: false,
            error: new AuthError("timeout", "timed out waiting for the sign-in callback"),
          },
          true,
        );
      }, options.timeoutMs);
      const abortOutcome: Outcome = {
        ok: false,
        error: new AuthError("aborted", "sign-in was cancelled"),
      };
      const signal = options.signal;
      if (signal !== undefined) {
        if (signal.aborted) {
          void settle(abortOutcome, true);
        } else {
          onAbort = () => {
            void settle(abortOutcome, true);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
      resolve({
        redirectUri: `http://${options.redirectHost ?? "127.0.0.1"}:${port}${path}`,
        port,
        result,
        close: async () => {
          await settle(abortOutcome, true);
          await shutdown(true);
        },
      });
    };
    // 根因：固定端口被占用时 begin 直接抛原始 listen 错误，规则声明的回退端口从未使用。
    const listen = (index: number): void => {
      const candidate = candidates[index]!;
      const onError = (error: NodeJS.ErrnoException): void => {
        server.off("listening", ready);
        if (error.code !== "EADDRINUSE") reject(error);
        else if (index + 1 < candidates.length) listen(index + 1);
        else {
          reject(
            new AuthError("protocol_error", `OAuth callback port ${candidate} is already in use`),
          );
        }
      };
      const ready = (): void => {
        server.off("error", onError);
        onListening();
      };
      server.once("error", onError);
      server.once("listening", ready);
      server.listen({ host: "127.0.0.1", port: candidate });
    };
    listen(0);
  });
}
