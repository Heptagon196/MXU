/**
 * Frontend Atlas Academy asset mirror URL helper (Phase C2).
 *
 * Pre-serialized Chaldea Wiki section files store canonical global Atlas URLs
 * (`https://static.atlasacademy.io/...`) so toggling the CN Atlas mirror never
 * requires recompiling or re-fetching the Wiki index.
 */

export const ATLAS_ASSET_GLOBAL = 'https://static.atlasacademy.io/';
export const ATLAS_ASSET_CN = 'https://static.atlas.chaldea.center/';

const ATLAS_ASSET_GLOBAL_ORIGIN = 'https://static.atlasacademy.io';
const ATLAS_ASSET_CN_ORIGIN = 'https://static.atlas.chaldea.center';

/**
 * Rewrite an Atlas Academy static asset URL according to the active CN mirror preference.
 *
 * - Returns `null` for `null`, `undefined`, or blank strings.
 * - Rewrites `https://static.atlasacademy.io/...` <-> `https://static.atlas.chaldea.center/...`
 *   in both directions so toggling `useCnMirror` immediately applies to both canonical and
 *   legacy-proxied URLs.
 * - Leaves all non-Atlas URLs (local `/fgo-cards/...`, `data:`, `blob:`, third-party hosts)
 *   completely untouched.
 */
export function resolveAtlasAssetUrl(
  url: string | null | undefined,
  useCnMirror: boolean,
): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  if (useCnMirror) {
    if (trimmed.startsWith(ATLAS_ASSET_GLOBAL)) {
      return `${ATLAS_ASSET_CN}${trimmed.slice(ATLAS_ASSET_GLOBAL.length)}`;
    }
    if (trimmed === ATLAS_ASSET_GLOBAL_ORIGIN) {
      return ATLAS_ASSET_CN_ORIGIN;
    }
    return trimmed;
  }

  if (trimmed.startsWith(ATLAS_ASSET_CN)) {
    return `${ATLAS_ASSET_GLOBAL}${trimmed.slice(ATLAS_ASSET_CN.length)}`;
  }
  if (trimmed === ATLAS_ASSET_CN_ORIGIN) {
    return ATLAS_ASSET_GLOBAL_ORIGIN;
  }
  return trimmed;
}

/**
 * Resolve a list of Atlas asset URLs with the active CN mirror preference.
 */
export function resolveAtlasAssetUrls(
  urls: readonly (string | null | undefined)[],
  useCnMirror: boolean,
): (string | null)[] {
  return urls.map((url) => resolveAtlasAssetUrl(url, useCnMirror));
}
