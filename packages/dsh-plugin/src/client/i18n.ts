import enLocale from "../../locale/en.json" with { type: "json" };
import zhLocale from "../../locale/zh.json" with { type: "json" };

export type SupportedLocale = "en" | "zh";
export type LocaleBundle = typeof enLocale;

export const LOCALE_BUNDLES: Record<SupportedLocale, LocaleBundle> = {
  en: enLocale,
  zh: zhLocale,
};

export function normalizeLocale(raw?: string | null): SupportedLocale {
  if (!raw) return "en";
  return raw.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function getLocaleBundle(locale?: string | null): LocaleBundle {
  return LOCALE_BUNDLES[normalizeLocale(locale)];
}
