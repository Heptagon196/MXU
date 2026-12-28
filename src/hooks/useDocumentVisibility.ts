import { useEffect, useState } from 'react';
import { isPageVisible } from '@/utils/visibilityPolling';

/**
 * Reactive wrapper over `document.visibilityState` / `document.hidden`.
 * Updates immediately on `visibilitychange` so UI panels can gate streams and DOM updates.
 */
export function useDocumentVisibility(): boolean {
  const [visible, setVisible] = useState<boolean>(() => isPageVisible());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setVisible(isPageVisible());
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  return visible;
}
