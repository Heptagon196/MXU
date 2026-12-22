import { useEffect, useState } from 'react';

const COMPACT_LANDSCAPE_QUERY = '(max-height: 520px) and (min-width: 560px)';

function matchesCompactLandscape(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(COMPACT_LANDSCAPE_QUERY).matches;
  }
  return window.innerHeight > 0 && window.innerHeight <= 520 && window.innerWidth >= 560;
}

/**
 * Detects Android phone landscape viewports (e.g. 844x390, 915x412) where width is
 * medium/expanded (>= 560px) but vertical height is severely constrained (<= 520px).
 */
export function useCompactLandscape(): boolean {
  const [compactLandscape, setCompactLandscape] = useState<boolean>(matchesCompactLandscape);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setCompactLandscape(matchesCompactLandscape());
    sync();

    const mql =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(COMPACT_LANDSCAPE_QUERY)
        : null;

    mql?.addEventListener?.('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mql?.removeEventListener?.('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  return compactLandscape;
}
