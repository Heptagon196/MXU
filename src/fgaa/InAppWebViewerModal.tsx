import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { BookOpen, Copy, ExternalLink, Globe, Loader2, RotateCw, X } from 'lucide-react';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { isTauri } from '@tauri-apps/api/core';
import { useShellNavigationStore } from './shellNavigationStore';

function extractHostLabel(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function isMooncellHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'fgo.wiki' || lower.endsWith('.fgo.wiki');
}

async function openExternalBrowser(url: string): Promise<boolean> {
  if (isTauri()) {
    try {
      const opener = await import('@tauri-apps/plugin-opener');
      if (typeof opener.openUrl === 'function') {
        await opener.openUrl(url);
        return true;
      }
    } catch {
      // Fall through to window.open below
    }
  }
  if (typeof window !== 'undefined') {
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    return Boolean(win);
  }
  return false;
}

export function InAppWebViewerModal() {
  const { t } = useTranslation('fgaa');
  const viewer = useShellNavigationStore((s) => s.inAppWebViewer);
  const closeViewer = useShellNavigationStore((s) => s.closeInAppWebViewer);
  const containerRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const [reloadKey, setReloadKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [openingExternal, setOpeningExternal] = useState(false);

  const open = Boolean(viewer);
  useModalFocusTrap({
    active: open,
    containerRef,
    initialFocusRef: closeBtnRef,
    onEscape: closeViewer,
  });

  useEffect(() => {
    if (!viewer) return;
    setLoading(true);
    setReloadKey((k) => k + 1);
    const fallbackTimer = window.setTimeout(() => setLoading(false), 6000);
    return () => window.clearTimeout(fallbackTimer);
  }, [viewer?.url, viewer?.nonce]);

  const handleReload = useCallback(() => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  }, []);

  const handleCopyUrl = useCallback(async () => {
    if (!viewer) return;
    try {
      await navigator.clipboard.writeText(viewer.url);
      toast.success(t('ai.webViewer.copiedUrl'));
    } catch {
      toast.error(t('ai.webViewer.copyFailed'));
    }
  }, [viewer, t]);

  const handleOpenExternal = useCallback(async () => {
    if (!viewer || openingExternal) return;
    setOpeningExternal(true);
    try {
      await openExternalBrowser(viewer.url);
    } finally {
      setOpeningExternal(false);
    }
  }, [viewer, openingExternal]);

  if (!viewer) return null;

  const host = extractHostLabel(viewer.url);
  const mooncell = isMooncellHost(host);
  const displayTitle = viewer.title?.trim() || (mooncell ? 'Mooncell' : host);

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px] sm:items-center sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) closeViewer();
        }}
      >
        <div
          ref={containerRef}
          role="dialog"
          aria-modal="true"
          aria-label={t('ai.webViewer.dialogAria', { title: displayTitle })}
          data-testid="in-app-web-viewer-modal"
          className="mxu-overlay-surface flex h-[92dvh] w-full max-w-5xl flex-col overflow-hidden rounded-t-2xl border border-border bg-bg-secondary shadow-2xl sm:h-[86vh] sm:rounded-2xl"
        >
          {/* Top toolbar: close + title/host on left, reload + copy + external browser on right */}
          <header className="flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary/95 px-2.5 py-2 sm:px-3.5">
            <button
              ref={closeBtnRef}
              type="button"
              onClick={closeViewer}
              aria-label={t('ai.webViewer.close')}
              title={t('ai.webViewer.close')}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>

            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/12 text-accent">
                {mooncell ? (
                  <BookOpen className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Globe className="h-4 w-4" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="m-0 truncate text-sm font-semibold text-text-primary">
                  {displayTitle}
                </h2>
                <p className="m-0 truncate font-mono text-[11px] text-text-muted">{host}</p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={handleReload}
                aria-label={t('ai.webViewer.reload')}
                title={t('ai.webViewer.reload')}
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <RotateCw className={`h-4 w-4 ${loading ? 'animate-spin text-accent' : ''}`} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyUrl()}
                aria-label={t('ai.webViewer.copyUrl')}
                title={t('ai.webViewer.copyUrl')}
                className="hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:inline-flex"
              >
                <Copy className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={openingExternal}
                onClick={() => void handleOpenExternal()}
                data-testid="in-app-web-viewer-external-btn"
                aria-label={t('ai.webViewer.openExternal')}
                title={t('ai.webViewer.openExternal')}
                className="accent-action inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60"
              >
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{t('ai.webViewer.openExternal')}</span>
                <span className="sm:hidden">{t('ai.webViewer.openExternalShort')}</span>
              </button>
            </div>
          </header>

          {/* Embedded webpage body */}
          <div className="relative min-h-0 flex-1 bg-bg-primary">
            {loading && (
              <div
                role="status"
                className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-center gap-2 border-b border-border/70 bg-bg-secondary/95 px-3 py-2 text-xs text-text-secondary backdrop-blur-xs"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
                <span>{t('ai.webViewer.loading', { host })}</span>
              </div>
            )}
            <iframe
              key={`${viewer.nonce}_${reloadKey}`}
              src={viewer.url}
              title={displayTitle}
              data-testid="in-app-web-viewer-iframe"
              referrerPolicy="no-referrer"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
              onLoad={() => setLoading(false)}
              className="h-full w-full border-0 bg-bg-primary"
            />
          </div>

          {/* Slim fallback hint bar */}
          <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-bg-tertiary/50 px-3 py-1.5 text-[11px] text-text-secondary">
            <span className="min-w-0 truncate">{t('ai.webViewer.fallbackHint')}</span>
            <button
              type="button"
              onClick={() => void handleCopyUrl()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 font-medium text-accent hover:bg-bg-hover sm:hidden"
            >
              <Copy className="h-3 w-3" aria-hidden="true" />
              <span>{t('ai.webViewer.copyUrlShort')}</span>
            </button>
          </footer>
        </div>
      </div>
    </ModalPortal>
  );
}
