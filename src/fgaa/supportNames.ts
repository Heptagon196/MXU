import names from '../i18n/locales/fgaa-support-names.json' with { type: 'json' };

/** Localize presentation only. References passed to FGA remain byte-for-byte unchanged. */
export function supportName(field: string, reference: string, language: string): string {
  const kind =
    field === 'support_pref_servant_list'
      ? 'servant'
      : field === 'support_pref_ce_list'
        ? 'ce'
        : null;
  if (!kind) return reference;
  const entries: Record<string, { en: string; zh: string }> = names[kind];
  if (!Object.prototype.hasOwnProperty.call(entries, reference)) return reference;
  return entries[reference][language.startsWith('zh') ? 'zh' : 'en'];
}
