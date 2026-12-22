import i18n, {
  normalizeSupportedLanguage,
  registerLocaleLoader,
  type SupportedLanguage,
} from '@/i18n';

export type FgaaLocaleBundleModule = {
  default: readonly Record<string, unknown>[];
};

const FGAA_LOCALE_LOADERS: Record<SupportedLanguage, () => Promise<FgaaLocaleBundleModule>> = {
  'zh-CN': () => import('./locales/zh-CN'),
  'zh-TW': () => import('./locales/zh-TW'),
  'en-US': () => import('./locales/en-US'),
  'ja-JP': () => import('./locales/ja-JP'),
  'ko-KR': () => import('./locales/ko-KR'),
};

const loadedFgaaLocales = new Set<SupportedLanguage>();
const loadingFgaaLocales = new Map<SupportedLanguage, Promise<void>>();
let fallbackPreloadScheduled = false;

export function normalizeFgaaLocale(lang?: string | null): SupportedLanguage {
  return normalizeSupportedLanguage(lang) ?? normalizeSupportedLanguage(i18n.language) ?? 'en-US';
}

export function isFgaaLocaleLoaded(lang: SupportedLanguage): boolean {
  return loadedFgaaLocales.has(lang) && i18n.hasResourceBundle(lang, 'fgaa');
}

/**
 * 按需加载指定语言的 FGAA 全量词条包（幂等 + 并发去重）。
 * 若前一次加载失败，会自动清理 in-flight 记录以允许重试。
 */
export function ensureFgaaLocaleLoaded(lang?: string | null): Promise<void> {
  const locale = normalizeFgaaLocale(lang);
  if (isFgaaLocaleLoaded(locale)) {
    return Promise.resolve();
  }
  const existing = loadingFgaaLocales.get(locale);
  if (existing) {
    return existing;
  }

  const loader = FGAA_LOCALE_LOADERS[locale];
  const pending = loader()
    .then((mod) => {
      const bundles = mod.default;
      bundles.forEach((bundle, index) => {
        i18n.addResourceBundle(locale, 'fgaa', bundle, index > 0, true);
      });
      loadedFgaaLocales.add(locale);
    })
    .finally(() => {
      loadingFgaaLocales.delete(locale);
    });

  loadingFgaaLocales.set(locale, pending);
  return pending;
}

/**
 * 当前语言非 en-US 时，在首屏渲染完成后空闲延后预加载 en-US 作为兜底词条，不阻塞启动。
 */
export function scheduleFgaaFallbackLocalePreload(
  activeLang: SupportedLanguage,
  delayMs = 2000,
): void {
  if (fallbackPreloadScheduled || activeLang === 'en-US' || isFgaaLocaleLoaded('en-US')) {
    return;
  }
  fallbackPreloadScheduled = true;
  if (typeof globalThis.setTimeout !== 'function') return;
  const trigger = () => {
    void ensureFgaaLocaleLoaded('en-US').catch(() => {});
  };
  globalThis.setTimeout(() => {
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
      .requestIdleCallback;
    if (typeof ric === 'function') {
      ric(trigger, { timeout: 2000 });
    } else {
      trigger();
    }
  }, delayMs);
}

registerLocaleLoader(ensureFgaaLocaleLoaded);
