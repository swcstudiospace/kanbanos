export interface AuthorizationUrlParams {
  readonly authorizationEndpoint: string;
  /** Optional: providers like Devin authorize without a client_id (standard=false token body). */
  readonly clientId?: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly state: string;
  readonly codeChallenge: string;
  readonly extraParams?: Readonly<Record<string, string>>;
}

/** Parameters owned by this builder; `extraParams` may never override them. */
const PROTECTED_PARAMS: ReadonlySet<string> = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
]);

/** PKCE (S256) request URL for providers that take `callback_url` instead of OAuth parameters. */
export function buildCallbackUrlAuthorizationUrl(
  params: Pick<
    AuthorizationUrlParams,
    "authorizationEndpoint" | "redirectUri" | "state" | "codeChallenge"
  >,
): string {
  const url = new URL(params.authorizationEndpoint);
  // 根因：OpenRouter 拒绝授权时不回传 state，接收器会忽略这次回调，登录要等到超时才结束。
  // state 随 callback_url 自身携带，任何回跳都能通过校验。
  const callback = new URL(params.redirectUri);
  callback.searchParams.set("state", params.state);
  url.searchParams.set("callback_url", callback.toString());
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  return url.toString();
}

/** Authorization-code + PKCE (S256) request URL. */
export function buildAuthorizationUrl(params: AuthorizationUrlParams): string {
  const url = new URL(params.authorizationEndpoint);
  // Extra params are applied first and protected names are skipped, so a caller-supplied
  // extra can never override `state` or downgrade/remove the PKCE challenge.
  for (const [name, value] of Object.entries(params.extraParams ?? {})) {
    if (!PROTECTED_PARAMS.has(name)) {
      url.searchParams.set(name, value);
    }
  }
  url.searchParams.set("response_type", "code");
  if (params.clientId === undefined) {
    url.searchParams.delete("client_id");
  } else {
    url.searchParams.set("client_id", params.clientId);
  }
  url.searchParams.set("redirect_uri", params.redirectUri);
  if (params.scopes.length > 0) {
    url.searchParams.set("scope", params.scopes.join(" "));
  } else {
    // `scope` is a protected param: an endpoint-embedded scope must not survive
    // when the caller asked for none.
    url.searchParams.delete("scope");
  }
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}
