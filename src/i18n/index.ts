import i18n, { type Callback } from 'i18next';
import { initReactI18next } from 'react-i18next';
import enUS from './locales/en-US';

/**
 * 支持的语言配置
 * - key: MXU 使用的语言代码（BCP 47 格式）
 * - interfaceKey: interface.json 翻译文件中使用的语言键（ProjectInterface V2 协议规范）
 */
export const SUPPORTED_LANGUAGES = {
  'zh-CN': { interfaceKey: 'zh_cn' },
  'zh-TW': { interfaceKey: 'zh_tw' },
  'en-US': { interfaceKey: 'en_us' },
  'ja-JP': { interfaceKey: 'ja_jp' },
  'ko-KR': { interfaceKey: 'ko_kr' },
} as const;

export type SupportedLanguage = keyof typeof SUPPORTED_LANGUAGES;
export type LanguagePreference = SupportedLanguage | 'system';

/** 获取所有支持的语言列表 */
export const getSupportedLanguages = (): SupportedLanguage[] => {
  return Object.keys(SUPPORTED_LANGUAGES) as SupportedLanguage[];
};

/** 将任意语言字符串规整为受支持的语言（无法识别则返回 null） */
export const normalizeSupportedLanguage = (lang?: string | null): SupportedLanguage | null => {
  if (!lang) return null;
  if (lang in SUPPORTED_LANGUAGES) return lang as SupportedLanguage;
  const lower = lang.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower.startsWith('zh-hant')) return 'zh-TW';
  if (lower.startsWith('zh')) return 'zh-CN';
  if (lower.startsWith('ja')) return 'ja-JP';
  if (lower.startsWith('ko')) return 'ko-KR';
  if (lower.startsWith('en')) return 'en-US';
  return null;
};

/** 尝试从浏览器/系统语言推断一个支持的语言 */
export const detectSystemLanguage = (): SupportedLanguage => {
  const candidates: string[] = [];

  if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
    if (navigator.language) candidates.push(navigator.language);
  }

  // 精确匹配
  for (const c of candidates) {
    if (c in SUPPORTED_LANGUAGES) return c as SupportedLanguage;
  }

  // 前缀匹配（如 zh -> zh-CN）
  for (const c of candidates) {
    const prefix = c.split('-')[0];
    const matched = getSupportedLanguages().find((lang) => lang.startsWith(prefix));
    if (matched) return matched;
  }

  return 'en-US';
};

/** 将语言偏好解析为实际使用的语言（i18n/label 等需要具体语言） */
export const resolveLanguagePreference = (pref: LanguagePreference): SupportedLanguage => {
  return pref === 'system' ? detectSystemLanguage() : pref;
};

/** 获取 interface.json 翻译键（用于 ProjectInterface 国际化） */
export const getInterfaceLangKey = (lang: LanguagePreference | string): string => {
  const resolved = resolveLanguagePreference(
    (lang === 'system' ? 'system' : (lang as SupportedLanguage)) as LanguagePreference,
  );
  const config = SUPPORTED_LANGUAGES[resolved];
  // 默认回退到英文
  return config?.interfaceKey ?? SUPPORTED_LANGUAGES['en-US'].interfaceKey;
};

/** 从 localStorage 读取语言偏好（可能为 system） */
export const getStoredLanguagePreference = (): LanguagePreference | null => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const stored = localStorage.getItem('mxu-language');
    if (!stored) return null;
    if (stored === 'system') return 'system';
    if (stored in SUPPORTED_LANGUAGES) return stored as SupportedLanguage;
    return null;
  } catch {
    return null;
  }
};

const MXU_LOCALE_LOADERS: Partial<
  Record<SupportedLanguage, () => Promise<{ default: Record<string, unknown> }>>
> = {
  'zh-CN': () => import('./locales/zh-CN'),
  'zh-TW': () => import('./locales/zh-TW'),
  'ja-JP': () => import('./locales/ja-JP'),
  'ko-KR': () => import('./locales/ko-KR'),
};

const loadedMxuLocales = new Set<SupportedLanguage>(['en-US']);
const loadingMxuLocales = new Map<SupportedLanguage, Promise<void>>();

export type LocaleLoaderHook = (lang: SupportedLanguage) => Promise<void>;
const extraLocaleLoaders = new Set<LocaleLoaderHook>();

/** 允许扩展命名空间（如 FGAA）注册按语种按需加载器 */
export const registerLocaleLoader = (loader: LocaleLoaderHook): (() => void) => {
  extraLocaleLoaders.add(loader);
  return () => {
    extraLocaleLoaders.delete(loader);
  };
};

/** 确保指定语言的 MXU 基础词条已加载（带幂等 Promise 缓存） */
export const ensureMxuLocaleLoaded = (lang: SupportedLanguage): Promise<void> => {
  if (loadedMxuLocales.has(lang) && i18n.hasResourceBundle(lang, 'translation')) {
    return Promise.resolve();
  }
  const existing = loadingMxuLocales.get(lang);
  if (existing) return existing;

  const loader = MXU_LOCALE_LOADERS[lang];
  if (!loader) {
    loadedMxuLocales.add(lang);
    return Promise.resolve();
  }

  const pending = loader()
    .then((mod) => {
      i18n.addResourceBundle(lang, 'translation', mod.default, true, true);
      loadedMxuLocales.add(lang);
    })
    .finally(() => {
      loadingMxuLocales.delete(lang);
    });

  loadingMxuLocales.set(lang, pending);
  return pending;
};

/** 确保指定语言的 MXU 基础包及所有已注册扩展命名空间（含 FGAA）均已就绪 */
export const ensureLocaleResourcesLoaded = async (
  lang: SupportedLanguage,
): Promise<void> => {
  await Promise.all([
    ensureMxuLocaleLoaded(lang),
    ...Array.from(extraLocaleLoaders).map((loader) => loader(lang)),
  ]);
};

// 仅静态内置 en-US 作为同步 fallback，其余 4 语按需分包加载
const resources = {
  'en-US': { translation: enUS },
};

// 获取系统语言或存储的语言偏好
const getInitialLanguage = (): SupportedLanguage => {
  const storedPref = getStoredLanguagePreference();
  if (storedPref) return resolveLanguagePreference(storedPref);
  return detectSystemLanguage();
};

const RAW_CHANGE_LANGUAGE_SYMBOL = Symbol.for('mxu.i18n.rawChangeLanguage');
type I18nWithRawChangeLanguage = typeof i18n & {
  [RAW_CHANGE_LANGUAGE_SYMBOL]?: typeof i18n.changeLanguage;
};

const i18nInternal = i18n as I18nWithRawChangeLanguage;
const rawChangeLanguage: typeof i18n.changeLanguage =
  i18nInternal[RAW_CHANGE_LANGUAGE_SYMBOL] ?? i18n.changeLanguage.bind(i18n);
i18nInternal[RAW_CHANGE_LANGUAGE_SYMBOL] = rawChangeLanguage;

// Restore unpatched changeLanguage before init() so repeated SSR module reloads
// never invoke a stale wrapper bound to a closed Vite module runner.
i18n.changeLanguage = rawChangeLanguage;

i18n.use(initReactI18next).init({
  resources,
  lng: getInitialLanguage(),
  fallbackLng: 'en-US',
  interpolation: {
    escapeValue: false,
  },
});

const isSsrRunnerTeardownError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const msg = error.message || '';
  return (
    msg.includes('module runner has been closed') ||
    msg.includes('transport was disconnected') ||
    msg.includes('invoke was called before connect') ||
    (error instanceof TypeError && msg.includes("reading 'indexOf'"))
  );
};

i18n.changeLanguage = (async (lng?: string, callback?: Callback) => {
  const resolved = normalizeSupportedLanguage(lng);
  if (resolved) {
    try {
      await ensureLocaleResourcesLoaded(resolved);
    } catch (error) {
      if (!isSsrRunnerTeardownError(error)) {
        console.warn('[i18n] Failed to load locale resources before changeLanguage:', resolved, error);
      }
    }
  }
  return rawChangeLanguage(lng, callback);
}) as typeof i18n.changeLanguage;

let languageSwitchSeq = 0;

export const setLanguage = async (pref: LanguagePreference): Promise<void> => {
  const resolved = resolveLanguagePreference(pref);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem('mxu-language', pref);
    } catch {
      /* ignore storage errors */
    }
  }
  const seq = ++languageSwitchSeq;
  try {
    await ensureLocaleResourcesLoaded(resolved);
  } catch (error) {
    if (!isSsrRunnerTeardownError(error)) {
      console.warn('[i18n] Failed to load locale resources during setLanguage:', resolved, error);
    }
    return;
  }
  if (seq !== languageSwitchSeq) return;
  await rawChangeLanguage(resolved);
};

export const getCurrentLanguage = (): SupportedLanguage =>
  (normalizeSupportedLanguage(i18n.language) ?? 'en-US');

export default i18n;
