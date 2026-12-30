import type { LoginChainState } from "@kanbanos/continuum";

/** Waiting login-chain states in which a late polling failure still applies. */
export const OAUTH_WAITING_LOGIN_STATES: readonly LoginChainState[] = [
  "device_code_pending",
  "authorization_code_pending",
  "following_authorization",
];

/**
 * 同一轮登录已经成功或正在完成成功回调时，忽略另一条路径的迟到失败。
 *
 * 这条判定是登录链 FSM 的状态投影，但直接按等待状态成员判定，不借某个
 * 事件是否被列出来推断:迟到的失败只在链条仍处于等待授权状态
 * (device_code_pending / authorization_code_pending /
 * following_authorization)时生效;一旦进入 validating(成功回调正在处理)
 * 或终态 materialized(已经成功),另一条路径的迟到失败必须被忽略。
 */
export function shouldApplyOAuthPollingFailure(
  loginSucceeded: boolean,
  loginSuccessInFlight = false,
): boolean {
  const state: LoginChainState = loginSucceeded
    ? "materialized"
    : loginSuccessInFlight
      ? "validating"
      : "following_authorization";
  return OAUTH_WAITING_LOGIN_STATES.includes(state);
}
