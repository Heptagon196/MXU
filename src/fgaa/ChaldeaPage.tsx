import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { bindChaldeaWindow } from './chaldeaSettings';
import { useShellNavigationStore } from './shellNavigationStore';
import { markStartup } from './startupMetrics';
import { ChaldeaWikiPage } from './chaldea/ChaldeaWikiPage';

/**
 * Chaldea Wiki & On-Demand Laplace Host.
 *
 * - All Wiki browsing (Servants, Craft Essences, Items, Mystic Codes, Command Codes,
 *   Search, Filters, Details) is rendered 100% by our native-speed React Wiki backed
 *   by the Rust `chaldea_data` disk index (~10-20ms cold load, zero white screen, low RAM).
 * - Initial Chaldea data check/download happens cleanly on the App Startup Screen (`AppBootScreen`).
 * - The legacy Flutter Laplace simulator iframe is NEVER mounted on startup or Wiki browsing;
 *   it mounts strictly on-demand if the user explicitly launches Laplace or starts a battle simulation.
 */
export function ChaldeaPage({ active }: { active: boolean }) {
  const { t } = useTranslation('fgaa');
  const chaldeaWarmupRequested = useShellNavigationStore((s) => s.chaldeaWarmupRequested);
  const [laplaceVisible, setLaplaceVisible] = useState(false);

  // Mount headless/visible Laplace engine ONLY when explicitly requested by user or simulation RPC.
  const mountLaplaceIframe = laplaceVisible || chaldeaWarmupRequested;

  useEffect(() => {
    if (active) {
      markStartup('chaldea_page_enter', {
        once: true,
        detail: { nativeWiki: true, laplaceMounted: mountLaplaceIframe },
      });
    }
  }, [active, mountLaplaceIframe]);

  useEffect(() => {
    if (!mountLaplaceIframe) {
      bindChaldeaWindow(null);
    }
  }, [mountLaplaceIframe]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      {/* Native-speed Mooncell + Chaldea hybrid React Wiki */}
      <div className={laplaceVisible ? 'hidden h-full w-full' : 'h-full w-full'}>
        <ChaldeaWikiPage
          active={active && !laplaceVisible}
          onLaunchLaplace={() => setLaplaceVisible(true)}
        />
      </div>

      {/* Strictly on-demand Laplace simulator iframe (0 MB RAM unless explicitly launched) */}
      {mountLaplaceIframe && (
        <div
          className={
            laplaceVisible
              ? 'flex h-full w-full flex-col bg-bg-primary'
              : 'pointer-events-none fixed -left-[9999px] top-0 h-px w-px opacity-0'
          }
          aria-hidden={!laplaceVisible}
        >
          {laplaceVisible && (
            <div className="flex shrink-0 items-center justify-between border-b border-border bg-bg-secondary px-3 py-1.5 text-xs">
              <button
                type="button"
                onClick={() => setLaplaceVisible(false)}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 font-medium text-text-primary hover:bg-bg-hover"
              >
                <ArrowLeft size={14} />
                <span>返回 FGAA 图鉴</span>
              </button>
              <span className="text-text-secondary">Laplace 独立模拟器（按需加载）</span>
            </div>
          )}
          <iframe
            title={t('chaldea')}
            tabIndex={active && laplaceVisible ? 0 : -1}
            src="/chaldea/index.html"
            className="min-h-0 flex-1 w-full border-0"
            onLoad={(event) => {
              bindChaldeaWindow(event.currentTarget.contentWindow);
            }}
          />
        </div>
      )}
    </div>
  );
}
