import { useEffect } from "react";
import { useOnboardingRecordService } from "@/hooks/useOnboardingRecordService.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/**
 * 启动/可用性变化时把引导记录的 provider 步骤状态与事实对齐（specs/provider-onboarding.md Record）。
 * 修复根因：此前没有任何读者/对账，老用户记录永远为空、首启无 pending，Settings 无从判断是否需要续接。
 * 规则：有可用 provider → completed（含 skipped/partial）；从未记录且无可用 → pending；
 * 其余保留 skipped/partial，不覆盖。enabled 只应在可用性已水合后为 true。
 */
export function useOnboardingProvidersReconcile({
  enabled,
  hasUsableProvider,
}: {
  enabled: boolean;
  hasUsableProvider: boolean;
}) {
  const onboardingRecord = useOnboardingRecordService();
  const platform = usePlatform();

  useEffect(() => {
    if (!enabled || !onboardingRecord) return;
    let cancelled = false;
    void (async () => {
      const current = (await onboardingRecord.getProvidersStatus())?.status ?? null;
      if (cancelled) return;
      if (hasUsableProvider ? current === "completed" : current !== null) return;
      if (cancelled) return;
      await onboardingRecord.setProvidersStatus(
        platform.getDeviceId(),
        hasUsableProvider ? "completed" : "pending",
      );
    })().catch((cause: unknown) => {
      if (!cancelled) logger.warn("[Root] 对账 provider 步骤状态失败", { error: String(cause) });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, hasUsableProvider, onboardingRecord, platform]);
}
