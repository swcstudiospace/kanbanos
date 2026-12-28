import { InfoIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { useKanbanOSIntl } from "@/i18n/IntlProvider.js";
import { providerEnvPins } from "@/login/providerEnvPins.js";

/** 需要环境变量 pin 的供应商提示；不需要时不渲染。providerId 为登录供应商 id 或模板 id。 */
export function ProviderEnvPinNotice({ providerId }: { providerId: string | null | undefined }) {
  const { intl } = useKanbanOSIntl();
  const pins = providerEnvPins(providerId);
  if (pins === undefined) return null;
  return (
    <Alert variant="warning" role="note" data-testid="provider-env-pin-notice">
      <InfoIcon className="size-4" aria-hidden="true" />
      <AlertDescription>
        <span className="block">{intl.formatMessage({ id: "login.envPins.intro" })}</span>
        <ul className="my-1 flex flex-col gap-1">
          {pins.map(({ name, hintId }) => (
            <li key={name}>
              <code className="font-mono break-all select-all">{name}</code>
              <span className="block break-words">{intl.formatMessage({ id: hintId })}</span>
            </li>
          ))}
        </ul>
        {pins.some(({ name }) => name.endsWith("_BASE_URL")) ? (
          <span className="block">{intl.formatMessage({ id: "login.envPins.exclusive" })}</span>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
