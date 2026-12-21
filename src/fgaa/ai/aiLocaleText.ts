import i18n from 'i18next';

/**
 * Node-safe i18next lookup helper for non-React AI runtime modules (`src/fgaa/ai/**`).
 * Returns interpolated `fallback` when `i18next` is not initialized (e.g. Node unit tests),
 * and resolves the active global UI language (`fgaa` namespace) at runtime.
 */
export function tai(
  key: string,
  fallback: string,
  options?: Record<string, unknown>,
): string {
  if (!i18n.isInitialized) {
    if (!options) return fallback;
    return fallback.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
  }
  const res = i18n.t(key, { ns: 'fgaa', defaultValue: fallback, ...options });
  return typeof res === 'string' && res.length > 0 ? res : fallback;
}
