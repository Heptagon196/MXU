import i18next from 'i18next';

export type LaplaceLocale = 'zh-CN' | 'en-US' | 'zh-TW' | 'ja-JP' | 'ko-KR';

export { laplaceZhCN } from '../locales/zh-CN/laplace';
export { laplaceZhTW } from '../locales/zh-TW/laplace';
export { laplaceEnUS } from '../locales/en-US/laplace';
export { laplaceJaJP } from '../locales/ja-JP/laplace';
export { laplaceKoKR } from '../locales/ko-KR/laplace';

export function resolveLaplaceLocale(lang?: string): LaplaceLocale {
  const raw = (lang || i18next.language || 'zh-CN').trim().toLowerCase();
  if (raw.startsWith('zh-tw') || raw.startsWith('zh-hk') || raw.startsWith('zh-hant')) return 'zh-TW';
  if (raw.startsWith('zh')) return 'zh-CN';
  if (raw.startsWith('ja')) return 'ja-JP';
  if (raw.startsWith('ko')) return 'ko-KR';
  return 'en-US';
}

export function lt(
  key: string,
  params?: Record<string, string | number>,
  langOverride?: string,
): string {
  const locale = resolveLaplaceLocale(langOverride);
  const fullKey = `laplace.${key}`;
  if (i18next.isInitialized) {
    if (i18next.exists(fullKey, { ns: 'fgaa', lng: locale })) {
      const translated = i18next.t(fullKey, {
        ns: 'fgaa',
        ...(langOverride ? { lng: locale } : {}),
        ...params,
      });
      if (typeof translated === 'string' && translated !== fullKey) {
        return translated;
      }
    }
    if (locale !== 'en-US' && i18next.exists(fullKey, { ns: 'fgaa', lng: 'en-US' })) {
      const fallbackTranslated = i18next.t(fullKey, {
        ns: 'fgaa',
        lng: 'en-US',
        ...params,
      });
      if (typeof fallbackTranslated === 'string' && fallbackTranslated !== fullKey) {
        return fallbackTranslated;
      }
    }
  }
  if (!params) return key;
  return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : '',
  );
}
