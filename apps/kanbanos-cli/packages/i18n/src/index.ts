import type { UiLocale, SupportedLocale } from "@kanbanos/contracts";
import { enUS } from "./locales/en-US.js";
import { zhCN } from "./locales/zh-CN.js";
import {
  DEFAULT_LOCALE,
  detectLocale,
  isSupportedLocale,
  isUiLocale,
  resolveLocale,
  SUPPORTED_LOCALES,
} from "./locale.js";
import type { KanbanOSCopy } from "./types.js";

export {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  detectLocale,
  isSupportedLocale,
  isUiLocale,
  resolveLocale,
};
export type { LocaleDetectionInput } from "./locale.js";
export type { CliCopy, TuiCopy, UiLocale, SupportedLocale, KanbanOSCopy } from "./types.js";

const CATALOGS: Record<SupportedLocale, KanbanOSCopy> = {
  "en-US": enUS,
  "zh-CN": zhCN,
};

export function getKanbanOSCopy(locale?: UiLocale | string, detected?: string | null): KanbanOSCopy {
  return CATALOGS[resolveLocale(locale, detected)];
}
