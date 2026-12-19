import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  BookOpen,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  ListChecks,
  Menu,
  Package,
  ScrollText,
  Settings,
  Shirt,
  Sparkles,
  Swords,
  UserRound,
  Layers,
  RefreshCw,
} from 'lucide-react';
import './i18n';
import './productShell.css';
import { BattleLibraryPage } from './BattleLibraryPage';
import { ProductSettingsPage } from './ProductSettingsPage';
import { AiAssistantPage } from './ai/AiAssistantPage';
import { useBattleStore } from './battleStore';
import { useAppStore } from '@/stores/appStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { RuntimeStatus } from './RuntimeStatus';
import { ChaldeaPage } from './ChaldeaPage';
import { TitleBar } from '@/components/TitleBar';
import { LogsPanel } from '@/components/LogsPanel';
import { NavigationDrawer } from './NavigationDrawer';
import { withBattleChoices, taskOptionKey, refillResources } from './taskInterface';
import {
  CHALDEA_SUB_ROUTES,
  useShellNavigationStore,
  type ChaldeaSubRoute,
  type ProductPage,
} from './shellNavigationStore';
import { navigateChaldeaRoute, sendChaldeaDataAction } from './chaldeaSettings';

const desktopPages = [
  { id: 'automation', icon: ListChecks },
  { id: 'battle', icon: Swords },
  { id: 'chaldea', icon: BookOpen },
  { id: 'assistant', icon: Sparkles },
  { id: 'settings', icon: Settings },
] as const;

const mobileBottomPages = [
  { id: 'chaldea', icon: BookOpen },
  { id: 'automation', icon: ListChecks },
  { id: 'battle', icon: Swords },
  { id: 'assistant', icon: Sparkles },
] as const;

const chaldeaRouteIcons: Record<ChaldeaSubRoute, typeof UserRound> = {
  servants: UserRound,
  craftEssences: Layers,
  items: Package,
  mysticCodes: Shirt,
  laplace: FlaskConical,
};

/** Feature pages are independent of MXU's original per-instance TabBar. */
export function ProductShell({
  children,
}: {
  children: (automationVisible: boolean, mobileSurface?: 'automation') => ReactNode;
}) {
  useEffect(() => {
    if (!('__FGAA_ANDROID__' in window)) return;
    const sync = () => {
      void invoke('fgaa_android_system_theme', {
        dark: document.documentElement.classList.contains('dark'),
      }).catch((error) => console.warn('Android system theme sync failed', error));
    };
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('focus', sync);
    sync();
    return () => {
      observer.disconnect();
      window.removeEventListener('focus', sync);
    };
  }, []);

  const { t } = useTranslation('fgaa');
  const android = '__FGAA_ANDROID__' in window;
  const page = useShellNavigationStore((state) => state.page);
  const setPage = useShellNavigationStore((state) => state.setPage);
  const openScheduleTab = useShellNavigationStore((state) => state.openScheduleTab);
  const chaldeaRoute = useShellNavigationStore((state) => state.chaldeaRoute);
  const chaldeaData = useShellNavigationStore((state) => state.chaldeaData);
  const drawerOpen = useShellNavigationStore((state) => state.drawerOpen);
  const setDrawerOpen = useShellNavigationStore((state) => state.setDrawerOpen);
  const closeDrawer = useShellNavigationStore((state) => state.closeDrawer);
  const setDrawerContextSlot = useShellNavigationStore((state) => state.setDrawerContextSlot);
  const skipChaldeaStartupDownload = useShellNavigationStore(
    (state) => state.skipChaldeaStartupDownload,
  );
  const [chaldeaMenuExpanded, setChaldeaMenuExpanded] = useState(true);

  useEffect(() => {
    if (android && !['chaldea', 'automation', 'battle', 'assistant', 'logs', 'settings'].includes(page)) {
      setPage('chaldea');
    }
  }, [android, page, setPage]);

  useEffect(() => {
    if (page === 'chaldea') setChaldeaMenuExpanded(true);
  }, [page]);

  const currentPage = useAppStore((state) => state.currentPage);
  useEffect(() => {
    if (currentPage !== 'settings') return;
    setPage('settings');
    useAppStore.getState().setCurrentPage('main');
  }, [currentPage, setPage]);

  const dirty = useBattleStore((state) => state.dirty);
  const recoveryDraft = useBattleStore((state) => state.recoveryDraft);
  const library = useBattleStore((state) => state.library);
  const hideSQ = useFgaaSettingsStore((state) => state.values.hide_sq_in_ap_resources);
  const pi = useAppStore((state) => state.projectInterface);

  useEffect(() => {
    if (!pi || pi.name !== 'FGAA') return;
    const next = withBattleChoices(pi, library);
    const key = taskOptionKey('Battle', 'refill_resource');
    const refill = next.option?.[key];
    if (refill && (refill.type === 'select' || refill.type === undefined)) {
      next.option = {
        ...next.option,
        [key]: {
          ...refill,
          cases: refillResources
            .filter((name) => !hideSQ || name !== 'SQ')
            .map((name) => ({ name, label: `$tasks.refill.${name}` })),
        },
      };
    }
    if (JSON.stringify(next.option) !== JSON.stringify(pi.option))
      useAppStore.getState().setProjectInterface(next);
  }, [pi, library, hideSQ]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (dirty || recoveryDraft) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [dirty, recoveryDraft]);

  const navPages = android ? mobileBottomPages : desktopPages;

  const mobileTopTitle = (() => {
    switch (page) {
      case 'chaldea':
        return `Chaldea · ${t(`chaldeaRoutes.${chaldeaRoute}`)}`;
      case 'automation':
        return t('mobileTabs.automation');
      case 'battle':
        return t('battle');
      case 'assistant':
        return t('aiTab');
      case 'logs':
        return t('logsTab');
      case 'settings':
        return t('mobileShell.settingsEntry');
    }
  })();

  const handleSelectChaldeaRoute = (route: ChaldeaSubRoute) => {
    navigateChaldeaRoute(route);
    setPage('chaldea');
    closeDrawer();
  };

  const handleNavigate = (target: ProductPage) => {
    setPage(target);
    closeDrawer();
  };

  const showChaldeaStartupOverlay =
    !chaldeaData.skipped &&
    !chaldeaData.readyOnce &&
    !chaldeaData.moduleMissing &&
    (chaldeaData.phase === 'checking' ||
      chaldeaData.phase === 'downloading' ||
      chaldeaData.phase === 'error');

  const showChaldeaCompactBanner =
    chaldeaData.readyOnce &&
    !chaldeaData.skipped &&
    (chaldeaData.phase === 'downloading' || chaldeaData.phase === 'error');

  return (
    <div
      className={`fgaa-product-shell h-full flex flex-col bg-bg-primary text-text-primary ${android ? 'fgaa-product-shell-mobile' : ''}`}
    >
      {!android && <TitleBar />}

      {/* Mobile fixed top app bar with unified global sidebar trigger */}
      {android && (
        <header className="fgaa-mobile-topbar flex shrink-0 items-center gap-2 border-b border-border bg-bg-secondary px-2 py-1.5">
          <button
            type="button"
            id="fgaa-mobile-menu-button"
            aria-label={t('openMenu')}
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-primary hover:bg-bg-hover active:bg-bg-active transition-colors"
          >
            <Menu size={20} />
          </button>
          <h1 className="min-w-0 flex-1 truncate text-base font-semibold text-text-primary">
            {mobileTopTitle}
          </h1>
          {chaldeaData.phase === 'downloading' && chaldeaData.skipped && (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
              <RefreshCw size={11} className="animate-spin" />
              {typeof chaldeaData.progress === 'number'
                ? `${Math.round(chaldeaData.progress * 100)}%`
                : '…'}
            </span>
          )}
        </header>
      )}

      {/* Non-blocking background Chaldea update notice after startup */}
      {showChaldeaCompactBanner && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-secondary/95 px-3 py-1.5 text-xs"
        >
          <span className="text-text-secondary">
            {chaldeaData.phase === 'error'
              ? t('mobileShell.chaldeaStartupError')
              : `${t('mobileShell.chaldeaStartupDownloading')}${
                  typeof chaldeaData.progress === 'number'
                    ? ` ${Math.round(chaldeaData.progress * 100)}%`
                    : ''
                }`}
          </span>
          <div className="flex items-center gap-2">
            {chaldeaData.phase === 'error' && (
              <button
                type="button"
                onClick={() => sendChaldeaDataAction('refresh')}
                className="rounded border border-border px-2 py-0.5 text-text-primary hover:bg-bg-hover"
              >
                {t('mobileShell.chaldeaStartupRetry')}
              </button>
            )}
            <button
              type="button"
              onClick={() => sendChaldeaDataAction('skip')}
              className="rounded border border-border px-2 py-0.5 text-text-secondary hover:bg-bg-hover"
            >
              {t('mobileShell.chaldeaStartupSkip')}
            </button>
          </div>
        </div>
      )}

      {/* Unified Global Sidebar (Mobile): consolidates Battle list, Chaldea sub-engine, Settings TOC, Logs, and Settings */}
      {android && (
        <NavigationDrawer
          open={drawerOpen}
          onClose={closeDrawer}
          title={t('mobileShell.sidebarTitle')}
        >
          <div className="flex h-full flex-col">
            {/* Contextual section portaled by active page (Battle config list / Settings TOC) */}
            <div
              ref={setDrawerContextSlot}
              id="fgaa-global-drawer-context"
              className="empty:hidden border-b border-border"
            />

            {/* Chaldea sub-engine section merged from Chaldea's standalone Drawer */}
            <div className="border-b border-border p-3">
              <button
                type="button"
                aria-expanded={chaldeaMenuExpanded}
                onClick={() => setChaldeaMenuExpanded((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-semibold uppercase tracking-wider text-text-secondary hover:bg-bg-hover"
              >
                <span className="inline-flex items-center gap-2">
                  <BookOpen size={14} className="text-accent" />
                  {t('mobileShell.chaldeaEngine')}
                </span>
                {chaldeaMenuExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              {chaldeaMenuExpanded && (
                <div className="mt-1.5 space-y-0.5">
                  {CHALDEA_SUB_ROUTES.map((route) => {
                    const RouteIcon = chaldeaRouteIcons[route];
                    const active = page === 'chaldea' && chaldeaRoute === route;
                    return (
                      <button
                        key={route}
                        type="button"
                        id={`fgaa-drawer-chaldea-${route}`}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => handleSelectChaldeaRoute(route)}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors ${
                          active
                            ? 'bg-accent/15 font-medium text-accent'
                            : 'text-text-primary hover:bg-bg-hover'
                        }`}
                      >
                        <RouteIcon size={16} className="shrink-0" />
                        <span className="truncate">{t(`chaldeaRoutes.${route}`)}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Global tools & system entries */}
            <div className="mt-auto space-y-1 p-3">
              <div className="px-2 pb-1 text-xs font-semibold uppercase tracking-wider text-text-secondary">
                {t('mobileShell.toolsSection')}
              </div>
              <button
                type="button"
                id="fgaa-drawer-schedule"
                onClick={openScheduleTab}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm text-text-primary hover:bg-bg-hover transition-colors"
              >
                <CalendarClock size={16} className="shrink-0 text-text-secondary" />
                <span>{t('mobileShell.scheduleEntry')}</span>
              </button>
              <button
                type="button"
                id="fgaa-drawer-logs"
                aria-current={page === 'logs' ? 'page' : undefined}
                onClick={() => handleNavigate('logs')}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors ${
                  page === 'logs'
                    ? 'bg-accent/15 font-medium text-accent'
                    : 'text-text-primary hover:bg-bg-hover'
                }`}
              >
                <ScrollText size={16} className="shrink-0" />
                <span>{t('mobileShell.logsEntry')}</span>
              </button>
              <button
                type="button"
                id="fgaa-drawer-settings"
                aria-current={page === 'settings' ? 'page' : undefined}
                onClick={() => handleNavigate('settings')}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors ${
                  page === 'settings'
                    ? 'bg-accent/15 font-medium text-accent'
                    : 'text-text-primary hover:bg-bg-hover'
                }`}
              >
                <Settings size={16} className="shrink-0" />
                <span>{t('mobileShell.settingsEntry')}</span>
              </button>
            </div>
          </div>
        </NavigationDrawer>
      )}

      {/* Primary navigation: Desktop top bar / Mobile 4-tab bottom bar (Chaldea, Tasks, Battle, AI) */}
      <nav
        role="tablist"
        aria-label={t('navigation')}
        className={`fgaa-product-navigation flex shrink-0 overflow-x-auto gap-1 border-b border-border bg-bg-secondary px-3 py-2 ${android ? 'fgaa-product-navigation-bottom' : ''}`}
      >
        {navPages.map(({ id, icon: Icon }, index) => {
          const ariaLabel =
            id === 'settings'
              ? t('globalSettingsTab')
              : id === 'assistant'
                ? t('aiTab')
                : android
                  ? t(`mobileTabs.${id}`)
                  : t(id);
          return (
            <button
              key={id}
              id={`fgaa-tab-${id}`}
              role="tab"
              aria-label={ariaLabel}
              aria-selected={page === id}
              aria-controls={`fgaa-page-${id}`}
              tabIndex={page === id ? 0 : -1}
              onClick={() => setPage(id)}
              onKeyDown={(event) => {
                const next =
                  event.key === 'ArrowRight'
                    ? (index + 1) % navPages.length
                    : event.key === 'ArrowLeft'
                      ? (index - 1 + navPages.length) % navPages.length
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? navPages.length - 1
                          : null;
                if (next === null) return;
                event.preventDefault();
                setPage(navPages[next].id);
                document.getElementById(`fgaa-tab-${navPages[next].id}`)?.focus();
              }}
              className={`inline-flex shrink-0 whitespace-nowrap items-center gap-2 rounded-md px-4 py-2 text-sm transition-colors ${
                page === id ? 'bg-bg-active text-accent font-medium' : 'text-text-secondary hover:bg-bg-hover'
              }`}
            >
              <Icon size={android ? 20 : 16} />
              <span className="fgaa-navigation-label">{ariaLabel}</span>
              {id === 'battle' && dirty && (
                <span className="fgaa-navigation-dirty" aria-label={t('unsaved')}>
                  •
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Settings page */}
      <div
        id="fgaa-page-settings"
        role="tabpanel"
        aria-labelledby={android ? 'fgaa-drawer-settings' : 'fgaa-tab-settings'}
        hidden={page !== 'settings'}
        className="flex-1 min-h-0 overflow-hidden"
      >
        <ProductSettingsPage
          active={page === 'settings'}
          onClose={() => setPage(android ? 'chaldea' : 'automation')}
        />
      </div>

      {/* Dedicated Run Logs page (mobile sidebar entry) */}
      {android && (
        <div
          id="fgaa-page-logs"
          role="tabpanel"
          aria-labelledby="fgaa-drawer-logs"
          hidden={page !== 'logs'}
          className="flex-1 min-h-0 flex flex-col overflow-hidden p-2"
        >
          <LogsPanel />
        </div>
      )}

      {/* Keep the original app mounted: running tasks and instance state survive page changes. */}
      <div
        id="fgaa-page-automation"
        role="tabpanel"
        aria-labelledby="fgaa-tab-automation"
        hidden={page !== 'automation'}
        className="flex-1 min-h-0"
      >
        <div className="h-full flex flex-col">
          <RuntimeStatus />
          <div className="flex-1 min-h-0">
            {children(page === 'automation', android ? 'automation' : undefined)}
          </div>
        </div>
      </div>

      <div
        id="fgaa-page-battle"
        role="tabpanel"
        aria-labelledby="fgaa-tab-battle"
        hidden={page !== 'battle'}
        className="flex-1 min-h-0"
      >
        <BattleLibraryPage active={page === 'battle'} />
      </div>

      <div
        id="fgaa-page-chaldea"
        role="tabpanel"
        aria-labelledby="fgaa-tab-chaldea"
        hidden={page !== 'chaldea'}
        className="flex-1 min-h-0"
      >
        <ChaldeaPage active={page === 'chaldea'} />
      </div>

      <div
        id="fgaa-page-assistant"
        role="tabpanel"
        aria-labelledby="fgaa-tab-assistant"
        hidden={page !== 'assistant'}
        className="flex-1 min-h-0"
      >
        <AiAssistantPage />
      </div>

      {/* Unified startup Chaldea data download overlay with Skip support */}
      {showChaldeaStartupOverlay && (
        <div
          id="fgaa-chaldea-startup-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t('mobileShell.chaldeaStartupDownloading')}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-bg-primary/95 p-6 backdrop-blur-sm"
        >
          <div className="w-full max-w-sm rounded-2xl border border-border bg-bg-secondary p-6 text-center shadow-xl space-y-4">
            <img
              src="/fgaa-icon.svg"
              alt="FGAA"
              className="mx-auto h-16 w-16 rounded-2xl border border-border bg-bg-primary p-2"
            />
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-text-primary">FGAA</h2>
              <p className="text-xs text-text-secondary">
                {chaldeaData.phase === 'error'
                  ? t('mobileShell.chaldeaStartupError')
                  : chaldeaData.phase === 'checking'
                    ? t('mobileShell.chaldeaStartupChecking')
                    : t('mobileShell.chaldeaStartupDownloading')}
              </p>
              {chaldeaData.detail && (
                <p className="text-[11px] text-text-muted truncate">{chaldeaData.detail}</p>
              )}
            </div>

            {chaldeaData.phase !== 'error' && (
              <div className="space-y-1.5">
                <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-200"
                    style={{
                      width:
                        typeof chaldeaData.progress === 'number'
                          ? `${Math.max(5, Math.min(100, Math.round(chaldeaData.progress * 100)))}%`
                          : '35%',
                    }}
                  />
                </div>
                {typeof chaldeaData.progress === 'number' && (
                  <p className="text-xs font-mono text-text-muted">
                    {Math.round(chaldeaData.progress * 100)}%
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {chaldeaData.phase === 'error' && (
                <button
                  type="button"
                  onClick={() => sendChaldeaDataAction('refresh')}
                  className="rounded-lg bg-accent px-4 py-2 text-xs font-medium text-white hover:opacity-90"
                >
                  {t('mobileShell.chaldeaStartupRetry')}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  sendChaldeaDataAction('setMirror', chaldeaData.mirror === true ? false : true)
                }
                className="rounded-lg border border-border bg-bg-primary px-3 py-2 text-xs text-text-primary hover:bg-bg-hover"
              >
                {t('mobileShell.chaldeaStartupSwitchMirror')} (
                {chaldeaData.mirror
                  ? t('mobileShell.chaldeaStartupMirrorGlobal')
                  : t('mobileShell.chaldeaStartupMirrorCn')}
                )
              </button>
              <button
                type="button"
                id="fgaa-chaldea-startup-skip"
                onClick={() => {
                  skipChaldeaStartupDownload();
                  sendChaldeaDataAction('skip');
                }}
                className="rounded-lg border border-border px-4 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover"
              >
                {t('mobileShell.chaldeaStartupSkip')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
