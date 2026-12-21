import names from '../i18n/locales/fgaa-support-names.json' with { type: 'json' };

export type LocalizedLookupEntry = {
  en?: string;
  zh?: string;
  'zh-CN'?: string;
  'zh-TW'?: string;
  ja?: string;
  ko?: string;
};

/** Picks the best matching localized label across all 5 supported locales with safe fallbacks. */
export function pickLocalizedLookup(
  entry: LocalizedLookupEntry | undefined,
  language: string | undefined,
  fallback: string,
): string {
  if (!entry) return fallback;
  const lang = (language ?? '').toLowerCase();
  if (lang.startsWith('zh-tw') || lang.startsWith('zh-hk') || lang.startsWith('zh-hant')) {
    return entry['zh-TW'] ?? entry['zh-CN'] ?? entry.zh ?? entry.en ?? fallback;
  }
  if (lang.startsWith('zh')) {
    return entry['zh-CN'] ?? entry.zh ?? entry['zh-TW'] ?? entry.en ?? fallback;
  }
  if (lang.startsWith('ja')) {
    return entry.ja ?? entry.en ?? entry['zh-CN'] ?? entry.zh ?? fallback;
  }
  if (lang.startsWith('ko')) {
    return entry.ko ?? entry.en ?? entry['zh-CN'] ?? entry.zh ?? fallback;
  }
  return entry.en ?? entry['zh-CN'] ?? entry.zh ?? fallback;
}

/** Localize presentation only. References passed to FGA remain byte-for-byte unchanged. */
export function supportName(field: string, reference: string, language: string): string {
  const kind =
    field === 'support_pref_servant_list'
      ? 'servant'
      : field === 'support_pref_ce_list'
        ? 'ce'
        : null;
  if (!kind) return reference;
  const entries = names[kind] as Record<string, LocalizedLookupEntry>;
  if (!Object.prototype.hasOwnProperty.call(entries, reference)) return reference;
  return pickLocalizedLookup(entries[reference], language, reference);
}
