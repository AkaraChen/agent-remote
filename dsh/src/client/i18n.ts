import enLocale from "../../locale/en.json" with { type: "json" };
import zhLocale from "../../locale/zh.json" with { type: "json" };

export type SupportedLocale = "en" | "zh";
export type LocaleBundle = typeof enLocale;

export const LOCALE_BUNDLES: Record<SupportedLocale, LocaleBundle> = {
  en: enLocale,
  zh: zhLocale,
};

export function flattenLocaleDict(
  obj: Record<string, unknown>,
  prefix = "",
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[fullKey] = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(out, flattenLocaleDict(value as Record<string, unknown>, fullKey));
    }
  }
  return out;
}

export const FLAT_LOCALE_BUNDLES: Record<SupportedLocale, Record<string, string>> = {
  en: flattenLocaleDict(enLocale as unknown as Record<string, unknown>),
  zh: flattenLocaleDict(zhLocale as unknown as Record<string, unknown>),
};

export function normalizeLocale(raw?: string | null): SupportedLocale {
  if (!raw) return "en";
  return raw.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function getLocaleBundle(locale?: string | null): LocaleBundle {
  return LOCALE_BUNDLES[normalizeLocale(locale)];
}
