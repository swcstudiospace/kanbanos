import { getKanbanOSCopy, type SupportedLocale, type UiLocale } from "@kanbanos/i18n";

export function formatCliHelp(
  version: string,
  locale?: UiLocale,
  detectedLocale?: SupportedLocale,
): string {
  return getKanbanOSCopy(locale, detectedLocale).cli.help(version);
}
