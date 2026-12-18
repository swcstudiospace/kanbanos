import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { buildRewardsUrl, resolveRewardsOrigin, KANBANOS_ENV } from "@kanbanos/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { useKanbanOSStore } from "@/store/StoreProvider.js";
import { resolveTheme } from "@/useTheme.js";
import { RewardsWebview } from "@/rewards/RewardsWebview.js";
import { logger } from "@/logger.js";

const RewardsContext = createContext<(() => Promise<void>) | null>(null);
export const useOpenRewards = () => useContext(RewardsContext);
export function RewardsProvider({ children, desktop }: { children: ReactNode; desktop: boolean }) {
  const [opened, setOpened] = useState(false);
  const platform = usePlatform();
  const { locale } = useKanbanOSIntl();
  const theme = useKanbanOSStore((s) => s.theme);
  const user = useKanbanOSStore((s) => s.user);
  const loginAttempt = useKanbanOSStore((s) => s.loginEntryAttempt);
  const requestLogin = useKanbanOSStore((s) => s.requestLoginEntry);
  // 登录后营销实例会重建；续接意图由窗口级 Provider 持有，不能挂在旧 controller 上。
  const pendingLogin = useRef<number | null>(null);
  const openPage = useCallback(async () => {
    if (desktop) setOpened(true);
    else {
      const rewardsOrigin = resolveRewardsOrigin({ env: KANBANOS_ENV });
      if (!rewardsOrigin) {
        // Rewards is not configured (no trusted origin): opening is a no-op
        // rather than navigating to an implicit local origin.
        logger.warn("[rewards] open skipped: rewards origin is not configured");
        return;
      }
      await platform.openExternal(
        buildRewardsUrl(
          rewardsOrigin,
          locale,
          resolveTheme(theme) === "dark" ? "zai-dark" : "zai-light",
        ),
      );
    }
  }, [desktop, platform, locale, theme]);
  const open = useCallback(async () => {
    if (!user) {
      if (pendingLogin.current === null)
        pendingLogin.current = requestLogin(undefined, "app-login");
      return;
    }
    pendingLogin.current = null;
    await openPage();
  }, [user, requestLogin, openPage]);
  useEffect(() => {
    const pending = pendingLogin.current;
    if (pending === null || !loginAttempt) return;
    if (
      loginAttempt.id !== pending ||
      loginAttempt.status === "cancelled" ||
      loginAttempt.status === "failed"
    ) {
      pendingLogin.current = null;
      return;
    }
    if (loginAttempt.status === "succeeded" && user) {
      pendingLogin.current = null;
      void openPage().catch((error) => logger.warn("[rewards] 登录后打开失败", { error }));
    }
  }, [loginAttempt, user, openPage]);
  return (
    <RewardsContext.Provider value={open}>
      {children}
      {opened && <RewardsWebview onClose={() => setOpened(false)} />}
    </RewardsContext.Provider>
  );
}
