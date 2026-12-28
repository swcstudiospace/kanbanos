import { useCallback, useEffect, useState } from "react";
import type { OnboardingProvidersStatus } from "@kanbanos/shared";
import { Button } from "@/components/ui/button.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOnboardingRecordService } from "@/hooks/useOnboardingRecordService.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { resolveProviderAvailabilityState } from "@/lib/modelProviderAvailability.js";
import { logger } from "@/logger.js";

/**
 * Settings 内保存/创建供应商后记录步骤状态：可用才记 completed，否则记 partial。
 * 修复根因：此前任何保存都无条件记 completed，未填完的供应商会让续接提示永久消失。
 * 记录不含供应商 id 或凭据；写失败不影响供应商保存。
 */
export function useRecordProviderSetupStatus(): () => Promise<void> {
  const onboardingRecord = useOnboardingRecordService();
  const platform = usePlatform();
  const { modelSelectionService } = useServices();
  return useCallback(async () => {
    if (!onboardingRecord) return;
    try {
      const { hasUsableProvider } = resolveProviderAvailabilityState({
        modelSelectionView: await modelSelectionService.getView(),
      });
      await onboardingRecord.setProvidersStatus(
        platform.getDeviceId(),
        hasUsableProvider ? "completed" : "partial",
      );
    } catch (cause) {
      logger.warn("[ModelProviderSection] 写入 provider 步骤状态失败", { error: String(cause) });
    }
  }, [modelSelectionService, onboardingRecord, platform]);
}

/** 首启跳过或未完成的 provider 步骤，在没有可用 provider 时从这里续接。 */
export function ProviderResumeBanner({
  onResume,
  recordRevision,
}: {
  onResume: () => void;
  /** 每次步骤状态写入完成后递增，让横幅重新读取记录。 */
  recordRevision: number;
}) {
  const { intl } = useKanbanOSIntl();
  const onboardingRecord = useOnboardingRecordService();
  const { modelSelectionService } = useServices();
  const { state } = useModelSelectionServiceView(modelSelectionService);
  const needsProvider =
    state.status === "ready" &&
    !resolveProviderAvailabilityState({ modelSelectionView: state.view }).hasUsableProvider;
  const [status, setStatus] = useState<OnboardingProvidersStatus | null>(null);

  useEffect(() => {
    // 依赖变化时先清掉上一条记录的状态，避免新读取返回前沿用旧记录的显隐。
    setStatus(null);
    if (!needsProvider || !onboardingRecord) return;
    let disposed = false;
    onboardingRecord.getProvidersStatus().then(
      (record) => {
        if (!disposed) setStatus(record?.status ?? null);
      },
      (cause: unknown) => {
        logger.warn("[ModelProviderSection] 读取 provider 步骤状态失败", { error: String(cause) });
      },
    );
    return () => {
      disposed = true;
    };
    // 修复根因：保存后的记录写入晚于可用性变化，只在 needsProvider 变化时读取会停在旧的 completed。
  }, [needsProvider, onboardingRecord, recordRevision]);

  if (!needsProvider || status === null || status === "completed") return null;

  return (
    <div
      role="status"
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-base text-foreground"
      data-testid="provider-resume-banner"
    >
      <span>{intl.formatMessage({ id: "settings.modelProvider.resume.message" })}</span>
      <Button type="button" variant="outline" onClick={onResume}>
        {intl.formatMessage({ id: "settings.modelProvider.resume.action" })}
      </Button>
    </div>
  );
}
