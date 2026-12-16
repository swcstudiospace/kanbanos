export interface AuthorizationUrlParams {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly state: string;
  readonly codeChallenge: string;
  readonly extraParams?: Readonly<Record<string, string>>;
}

/** Authorization-code + PKCE (S256) request URL. */
export function buildAuthorizationUrl(params: AuthorizationUrlParams): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  if (params.scopes.length > 0) {
    url.searchParams.set("scope", params.scopes.join(" "));
  }
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [name, value] of Object.entries(params.extraParams ?? {})) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}
