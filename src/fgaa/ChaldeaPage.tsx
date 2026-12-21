import { useEffect } from 'react';
import { bindChaldeaWindow } from './chaldeaSettings';
import { markStartup } from './startupMetrics';
import { ChaldeaWikiPage } from './chaldea/ChaldeaWikiPage';

/**
 * Native React Chaldea Wiki & Headless Laplace Host.
 *
 * - All Wiki browsing (Servants, Craft Essences, Items, Mystic Codes, Command Codes,
 *   Search, Filters, Details) is rendered 100% by React backed by Rust `chaldea_data`.
 * - All battle simulation & online team search run on the pure-Dart headless Laplace
 *   Web Worker (`/laplace/laplace-worker.js`, ~1.25 MiB) — zero Flutter Web iframe.
 */
export function ChaldeaPage({ active }: { active: boolean }) {
  useEffect(() => {
    bindChaldeaWindow(null);
  }, []);

  useEffect(() => {
    if (active) {
      markStartup('chaldea_page_enter', {
        once: true,
        detail: { nativeWiki: true, headlessLaplace: true },
      });
    }
  }, [active]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      <ChaldeaWikiPage active={active} />
    </div>
  );
}
