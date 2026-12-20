import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { bindChaldeaWindow } from './chaldeaSettings';
import { useShellNavigationStore } from './shellNavigationStore';

/** Load the bundled Chaldea app once; switching product tabs preserves its state. */
export function ChaldeaPage({ active }: { active: boolean }) {
  const { t } = useTranslation('fgaa');
  const androidTauri = '__FGAA_ANDROID__' in window && '__TAURI_INTERNALS__' in window;
  // On native Android APK builds, /chaldea/index.html is always bundled locally — mount the iframe
  // immediately on first render without waiting for an extra fetch() round-trip.
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'missing'>(() =>
    androidTauri ? 'ready' : 'idle',
  );
  const [attempt, setAttempt] = useState(0);
  const updateChaldeaData = useShellNavigationStore((s) => s.updateChaldeaData);
  const chaldeaData = useShellNavigationStore((s) => s.chaldeaData);

  useEffect(() => {
    if (state === 'ready') return;
    const controller = new AbortController();
    setState('loading');
    updateChaldeaData({ moduleMissing: false });
    fetch('/chaldea/index.html', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok || !(await response.text()).includes('data-fgaa="true"'))
          throw new Error('Chaldea module unavailable');
        setState('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState('missing');
          updateChaldeaData({ moduleMissing: true, phase: 'idle' });
        }
      });
    return () => controller.abort();
    // The first successful probe owns the iframe for this application session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const showInTabCacheLoader =
    state === 'ready' &&
    !chaldeaData.readyOnce &&
    !chaldeaData.skipped &&
    (chaldeaData.phase === 'idle' || chaldeaData.phase === 'checking');

  if (state === 'ready')
    return (
      <div className="relative h-full w-full">
        <iframe
          title={t('chaldea')}
          tabIndex={active ? 0 : -1}
          src="/chaldea/index.html"
          className="h-full w-full border-0"
          onLoad={(event) => bindChaldeaWindow(event.currentTarget.contentWindow)}
        />
        {showInTabCacheLoader && (
          <div
            aria-live="polite"
            className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-bg-primary px-6 text-center"
          >
            <img
              src="/fgaa-icon.svg"
              alt="Chaldea"
              className="h-12 w-12 rounded-2xl border border-border bg-bg-secondary p-2 shadow-sm"
            />
            <div className="w-40 space-y-1.5">
              <div className="h-1 w-full overflow-hidden rounded-full bg-border">
                {typeof chaldeaData.progress === 'number' && chaldeaData.progress > 0 ? (
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-150"
                    style={{
                      width: `${Math.max(5, Math.min(100, Math.round(chaldeaData.progress * 100)))}%`,
                    }}
                  />
                ) : (
                  <div className="fgaa-boot-bar h-full w-[45%] rounded-full bg-accent" />
                )}
              </div>
              <p className="text-xs text-text-secondary">
                {chaldeaData.detail || '正在载入 Chaldea 本地缓存…'}
              </p>
            </div>
          </div>
        )}
      </div>
    );
  return (
    <div className="p-6 text-sm text-text-secondary" role="status">
      <span>{t(state === 'missing' ? 'chaldeaModuleMissing' : 'chaldeaLoading')}</span>
      {state === 'missing' && (
        <button className="ml-3 text-accent" onClick={() => setAttempt((value) => value + 1)}>
          {t('chaldeaRetry')}
        </button>
      )}
    </div>
  );
}
