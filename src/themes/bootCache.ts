import {
  applyTheme,
  clearCustomAccents,
  getAccentTheme,
  registerCustomAccent,
  resolveThemeMode,
  type AccentColor,
  type CustomAccent,
} from '@/themes';
import { loadWebUIAppearance } from '@/services/appearanceStorage';
import type { Theme } from '@/stores/types';
import { isTauri } from '@/utils/paths';

export const THEME_BOOT_CACHE_KEY = 'fgaa-theme-boot-cache';

export interface ThemeBootSnapshot {
  version: 1;
  theme: Theme;
  accentColor: AccentColor;
  customAccent?: CustomAccent;
}

const VALID_THEMES = new Set<Theme>(['light', 'dark', 'system']);

function isValidCustomAccent(value: unknown): value is CustomAccent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<CustomAccent>;
  const colors = candidate.colors as Partial<CustomAccent['colors']> | undefined;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.name === 'string' &&
    candidate.name.length > 0 &&
    Boolean(candidate.label && typeof candidate.label === 'object') &&
    Boolean(
      colors &&
        typeof colors.default === 'string' &&
        typeof colors.hover === 'string' &&
        typeof colors.light === 'string' &&
        typeof colors.lightDark === 'string',
    )
  );
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadThemeBootCache(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): ThemeBootSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(THEME_BOOT_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed as Partial<ThemeBootSnapshot>;
    if (candidate.version !== 1) return null;
    if (!candidate.theme || !VALID_THEMES.has(candidate.theme)) return null;
    if (typeof candidate.accentColor !== 'string' || !candidate.accentColor.trim()) return null;
    const customAccent = isValidCustomAccent(candidate.customAccent)
      ? candidate.customAccent
      : undefined;
    return {
      version: 1,
      theme: candidate.theme,
      accentColor: candidate.accentColor,
      ...(customAccent ? { customAccent } : {}),
    };
  } catch {
    return null;
  }
}

export function saveThemeBootCache(
  input: {
    theme: Theme;
    accentColor: AccentColor;
    customAccents?: CustomAccent[];
  },
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): void {
  if (!storage) return;
  if (!VALID_THEMES.has(input.theme) || !input.accentColor) return;
  try {
    const customAccent = input.customAccents?.find((item) => item.name === input.accentColor);
    const snapshot: ThemeBootSnapshot = {
      version: 1,
      theme: input.theme,
      accentColor: input.accentColor,
      ...(customAccent ? { customAccent } : {}),
    };
    storage.setItem(THEME_BOOT_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export interface HydrateInitialThemeResult {
  theme: Theme;
  accentColor: AccentColor;
  source: 'webui' | 'cache' | 'fallback';
}

/**
 * Synchronously hydrates the active DOM theme before first shell render so deferred `<App />`
 * mounting (`pathsReady`) never clobbers the active theme with unhydrated store placeholders.
 */
export function hydrateInitialTheme(options?: {
  isTauriEnv?: boolean;
  storage?: Pick<Storage, 'getItem'> | null;
  applyStore?: (patch: { theme: Theme; accentColor: AccentColor }) => void;
}): HydrateInitialThemeResult {
  const tauriEnv = options?.isTauriEnv ?? isTauri();
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;

  if (!tauriEnv) {
    const localAppearance = loadWebUIAppearance();
    if (localAppearance) {
      clearCustomAccents();
      localAppearance.customAccents?.forEach((accent) => registerCustomAccent(accent));
      if (getAccentTheme(localAppearance.accentColor)) {
        const mode = resolveThemeMode(localAppearance.theme);
        applyTheme(mode, localAppearance.accentColor);
        options?.applyStore?.({
          theme: localAppearance.theme,
          accentColor: localAppearance.accentColor,
        });
        return {
          theme: localAppearance.theme,
          accentColor: localAppearance.accentColor,
          source: 'webui',
        };
      }
    }
  }

  const cached = loadThemeBootCache(storage);
  if (cached) {
    if (cached.customAccent) {
      registerCustomAccent(cached.customAccent);
    }
    if (getAccentTheme(cached.accentColor)) {
      const mode = resolveThemeMode(cached.theme);
      applyTheme(mode, cached.accentColor);
      options?.applyStore?.({
        theme: cached.theme,
        accentColor: cached.accentColor,
      });
      return {
        theme: cached.theme,
        accentColor: cached.accentColor,
        source: 'cache',
      };
    }
  }

  // First-ever boot without any cached preference: align with Rust default_config() + importConfig().
  const fallbackTheme: Theme = 'system';
  const fallbackAccent: AccentColor = 'deepsea';
  applyTheme(resolveThemeMode(fallbackTheme), fallbackAccent);
  options?.applyStore?.({
    theme: fallbackTheme,
    accentColor: fallbackAccent,
  });
  return {
    theme: fallbackTheme,
    accentColor: fallbackAccent,
    source: 'fallback',
  };
}
