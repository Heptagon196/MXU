import i18next from 'i18next';
import type { LocalizationModule, LocalizationQuality } from './types';

export type WikiLocLocale = 'zh-CN' | 'en-US' | 'zh-TW' | 'ja-JP' | 'ko-KR';

export { wikiLocZhCN } from '../../locales/zh-CN/wikiLoc';
export { wikiLocZhTW } from '../../locales/zh-TW/wikiLoc';
export { wikiLocEnUS } from '../../locales/en-US/wikiLoc';
export { wikiLocJaJP } from '../../locales/ja-JP/wikiLoc';
export { wikiLocKoKR } from '../../locales/ko-KR/wikiLoc';

const MODULE_SHORT_FALLBACK_ZH_CN: Record<LocalizationModule, string> = {
  basicAndSkills: '技',
  bondLore: '绊',
  voiceTranscriptsJp: '语JP',
  voiceTranslationsZh: '语CN',
};

function resolveLocale(lang?: string): WikiLocLocale {
  const raw = (lang || (i18next.isInitialized ? i18next.language : '') || 'zh-CN').toLowerCase();
  if (raw.startsWith('en')) return 'en-US';
  if (raw.startsWith('zh-tw') || raw.startsWith('zh-hk') || raw.startsWith('zh-hant')) return 'zh-TW';
  if (raw.startsWith('ja')) return 'ja-JP';
  if (raw.startsWith('ko')) return 'ko-KR';
  return 'zh-CN';
}

export function wlt(
  key: string,
  params?: Record<string, string | number>,
  lang?: string,
): string {
  const loc = resolveLocale(lang);
  const fullKey = `wikiLoc.${key}`;
  if (i18next.isInitialized) {
    if (i18next.exists(fullKey, { ns: 'fgaa', lng: loc })) {
      const translated = i18next.t(fullKey, {
        ns: 'fgaa',
        ...(lang ? { lng: loc } : {}),
        ...params,
      });
      if (typeof translated === 'string' && translated !== fullKey) {
        return translated;
      }
    }
    if (loc !== 'en-US' && i18next.exists(fullKey, { ns: 'fgaa', lng: 'en-US' })) {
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
  if (key.startsWith('module.short.')) {
    const mod = key.slice('module.short.'.length) as LocalizationModule;
    if (mod in MODULE_SHORT_FALLBACK_ZH_CN) {
      return MODULE_SHORT_FALLBACK_ZH_CN[mod];
    }
  }
  if (!params) return key;
  return key.replace(/\{\{(\w+)\}\}/g, (_, k) => String(params[k] ?? ''));
}

export function formatLocalizationModuleLabel(mod: LocalizationModule, lang?: string): string {
  return wlt(`module.${mod}`, undefined, lang);
}

export function formatLocalizationModuleShortTag(mod: LocalizationModule, lang?: string): string {
  return wlt(`module.short.${mod}`, undefined, lang);
}

export function formatLocalizationQualityLabel(quality: LocalizationQuality, lang?: string): string {
  return wlt(`quality.${quality}`, undefined, lang);
}
