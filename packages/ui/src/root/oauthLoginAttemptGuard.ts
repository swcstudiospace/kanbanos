import { loginChainMachine } from "@kanbanos/continuum";
import type { LoginChainState } from "@kanbanos/continuum";

/**
 * 同一轮登录已经成功或正在完成成功回调时，忽略另一条路径的迟到失败。
 *
 * 这条判定是登录链 FSM(@kanbanos/continuum 的 login-chain machine)的状态
 * 投影:迟到的失败只在链条仍处于 following_authorization(还在跟随授权)时
 * 才生效;一旦进入 validating(成功回调正在处理)或机器终态 materialized
 * (已经成功),另一条路径的迟到失败必须被忽略。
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
  // Machine-driven: only following_authorization lists
  // credentials_materialized, so isListed is true exactly while still
  // following — false in validating and in every terminal state.
  return loginChainMachine.isListed(state, "credentials_materialized");
}
