import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import {
  BookOpen,
  CalendarClock,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  ListChecks,
  ListTodo,
  Menu,
  MessageSquare,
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
  const assistantSubTab = useShellNavigationStore((state) => state.assistantSubTab);
  const setAssistantSubTab = useShellNavigationStore((state) => state.setAssistantSubTab);
  const openScheduleTab = useShellNavigationStore((state) => state.openScheduleTab);
  const chaldeaRoute = useShellNavigationStore((state) => state.chaldeaRoute);
  const chaldeaData = useShellNavigationStore((state) => state.chaldeaData);
  const drawerOpen = useShellNavigationStore((state) => state.drawerOpen);
  const setDrawerOpen = useShellNavigationStore((state) => state.setDrawerOpen);
  const closeDrawer = useShellNavigationStore((state) => state.closeDrawer);
  const setBattleDrawerSlot = useShellNavigationStore((state) => state.setBattleDrawerSlot);
  const setSettingsDrawerSlot = useShellNavigationStore((state) => state.setSettingsDrawerSlot);
  const mobileSubHeaderStack = useShellNavigationStore((state) => state.mobileSubHeaderStack);
  const activeSubHeader =
    mobileSubHeaderStack.length > 0
      ? mobileSubHeaderStack[mobileSubHeaderStack.length - 1]
      : null;
  const skipChaldeaStartupDownload = useShellNavigationStore(
    (state) => state.skipChaldeaStartupDownload,
  );

  type SidebarSection = 'chaldea' | 'workspace' | 'battle' | 'settings';
  const defaultSectionForPage = (target: ProductPage): SidebarSection | null => {
    switch (target) {
      case 'chaldea':
        return 'chaldea';
      case 'automation':
      case 'assistant':
        return 'workspace';
      case 'battle':
        return 'battle';
      case 'settings':
        return 'settings';
      default:
        return null;
    }
  };
  const [expandedSections, setExpandedSections] = useState<Record<SidebarSection, boolean>>(() => {
    const activeSec = defaultSectionForPage(page);
    return {
      chaldea: activeSec === 'chaldea',
      workspace: activeSec === 'workspace',
      battle: activeSec === 'battle',
      settings: activeSec === 'settings',
    };
  });
  const toggleSidebarSection = (section: SidebarSection) => {
    setExpandedSections((prev) => ({ ...prev, [section]: !prev[section] }));
  };

  useEffect(() => {
    if (android && !['chaldea', 'automation', 'battle', 'assistant', 'logs', 'settings'].includes(page)) {
      setPage('chaldea');
    }
  }, [android, page, setPage]);

  useEffect(() => {
    const activeSec = defaultSectionForPage(page);
    setExpandedSections({
      chaldea: activeSec === 'chaldea',
      workspace: activeSec === 'workspace',
      battle: activeSec === 'battle',
      settings: activeSec === 'settings',
    });
  }, [page]);

  // Android hardware/gesture Back (dispatched as Escape by MainActivity) pops drawer or nested sub-pages.
  useEffect(() => {
    if (!android || (!drawerOpen && !activeSubHeader)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (drawerOpen) {
        event.preventDefault();
        closeDrawer();
        return;
      }
      if (document.querySelector('dialog[open]')) return;
      if (activeSubHeader) {
        event.preventDefault();
        activeSubHeader.onBack();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [android, drawerOpen, closeDrawer, activeSubHeader]);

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

  // Only block the whole app with the full-screen download/skip screen during ACTUAL network
  // download or error on first launch; local cache loading ('checking') stays decoupled & non-blocking!
  const showChaldeaStartupOverlay =
    !chaldeaData.skipped &&
    !chaldeaData.readyOnce &&
    !chaldeaData.moduleMissing &&
    (chaldeaData.phase === 'downloading' || chaldeaData.phase === 'error');

  // When Chaldea is loaded & active on mobile, Chaldea's own 52px AppBar (with ≡ opening FGAA's
  // global drawer and native Search/Filter/Actions) serves as the single unified TopBar!
  const chaldeaOwnsMobileTopBar =
    android &&
    page === 'chaldea' &&
    !activeSubHeader &&
    chaldeaData.readyOnce &&
    !chaldeaData.moduleMissing;

  const showChaldeaCompactBanner =
    chaldeaData.readyOnce &&
    !chaldeaData.skipped &&
    (chaldeaData.phase === 'downloading' || chaldeaData.phase === 'error');

  return (
    <div
      className={`fgaa-product-shell h-full flex flex-col bg-bg-primary text-text-primary ${android ? 'fgaa-product-shell-mobile' : ''}`}
    >
      {!android && <TitleBar />}

      {/* Mobile fixed top app bar — ALWAYS a single unified bar (handles both root menu and nested back navigation) */}
      {android && !chaldeaOwnsMobileTopBar && (
        <header className="fgaa-mobile-topbar flex shrink-0 items-center gap-1.5 border-b border-border bg-bg-secondary px-2 py-1">
          {activeSubHeader ? (
            <button
              type="button"
              id="fgaa-mobile-back-button"
              aria-label={t('mobileShell.backToWorkspace')}
              onClick={activeSubHeader.onBack}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-primary hover:bg-bg-hover active:bg-bg-active transition-colors"
            >
              <ChevronLeft size={22} />
            </button>
          ) : (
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
          )}
          <h1 className="min-w-0 flex-1 truncate text-base font-semibold text-text-primary">
            {activeSubHeader ? activeSubHeader.title : mobileTopTitle}
          </h1>
          {activeSubHeader?.rightAction && (
            <button
              type="button"
              disabled={activeSubHeader.rightAction.disabled}
              onClick={activeSubHeader.rightAction.onClick}
              className="shrink-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
            >
              {activeSubHeader.rightAction.label}
            </button>
          )}
          {activeSubHeader && (
            <button
              type="button"
              id="fgaa-mobile-menu-button"
              aria-label={t('openMenu')}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-bg-hover active:bg-bg-active transition-colors"
            >
              <Menu size={19} />
            </button>
          )}
          {!activeSubHeader && chaldeaData.phase === 'downloading' && chaldeaData.skipped && (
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

      {/* Unified Global Sidebar (Mobile): ALWAYS contains all sections; auto-expands the active page's group */}
      {android && (
        <NavigationDrawer
          open={drawerOpen}
          onClose={closeDrawer}
          title={t('mobileShell.sidebarTitle')}
        >
          <div className="flex h-full flex-col">
            <div className="flex-1 divide-y divide-border/80">
              {/* 1. Chaldea sub-engine */}
              <div className="p-2.5">
                <button
                  type="button"
                  id="fgaa-drawer-section-chaldea"
                  aria-expanded={expandedSections.chaldea}
                  onClick={() => toggleSidebarSection('chaldea')}
                  className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
                >
                  <span className="inline-flex items-center gap-2">
                    <BookOpen size={15} className="text-accent" />
                    <span>{t('mobileShell.chaldeaEngine')}</span>
                  </span>
                  {expandedSections.chaldea ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                <div className={expandedSections.chaldea ? 'mt-1 space-y-0.5' : 'hidden'}>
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
                        className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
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
              </div>

              {/* 2. Tasks & AI Assistant */}
              <div className="p-2.5">
                <button
                  type="button"
                  id="fgaa-drawer-section-workspace"
                  aria-expanded={expandedSections.workspace}
                  onClick={() => toggleSidebarSection('workspace')}
                  className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
                >
                  <span className="inline-flex items-center gap-2">
                    <Sparkles size={15} className="text-emerald-500" />
                    <span>任务与 AI 助手</span>
                  </span>
                  {expandedSections.workspace ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                <div className={expandedSections.workspace ? 'mt-1 space-y-0.5' : 'hidden'}>
                  <button
                    type="button"
                    id="fgaa-drawer-automation"
                    aria-current={page === 'automation' ? 'page' : undefined}
                    onClick={() => handleNavigate('automation')}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'automation'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <ListChecks size={16} className="shrink-0" />
                    <span>{t('mobileTabs.automation')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-ai-chat"
                    aria-current={page === 'assistant' && assistantSubTab === 'chat' ? 'page' : undefined}
                    onClick={() => {
                      setAssistantSubTab('chat');
                      handleNavigate('assistant');
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'chat'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <MessageSquare size={16} className="shrink-0" />
                    <span>{t('ai.tabs.chat')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-schedule"
                    aria-current={page === 'assistant' && assistantSubTab === 'plans' ? 'page' : undefined}
                    onClick={openScheduleTab}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'plans'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <CalendarClock size={16} className="shrink-0" />
                    <span>{t('mobileShell.scheduleEntry')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-ai-tasks"
                    aria-current={page === 'assistant' && assistantSubTab === 'tasks' ? 'page' : undefined}
                    onClick={() => {
                      setAssistantSubTab('tasks');
                      handleNavigate('assistant');
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'tasks'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <ListTodo size={16} className="shrink-0" />
                    <span>{t('ai.tabs.tasks')}</span>
                  </button>
                </div>
              </div>

              {/* 3. Battle Config Library (ALWAYS mounted & populated via portal) */}
              <div className="p-2.5">
                <button
                  type="button"
                  id="fgaa-drawer-section-battle"
                  aria-expanded={expandedSections.battle}
                  onClick={() => toggleSidebarSection('battle')}
                  className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
                >
                  <span className="inline-flex items-center gap-2">
                    <Swords size={15} className="text-amber-500" />
                    <span>{t('mobileShell.contextBattleList')}</span>
                    <span className="rounded-full bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-medium text-text-secondary">
                      {library.entries.length}
                    </span>
                  </span>
                  {expandedSections.battle ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                <div
                  ref={setBattleDrawerSlot}
                  id="fgaa-global-drawer-battle"
                  className={expandedSections.battle ? 'mt-1' : 'hidden'}
                />
              </div>

              {/* 4. Settings Categories (ALWAYS mounted & populated via portal) */}
              <div className="p-2.5">
                <button
                  type="button"
                  id="fgaa-drawer-section-settings"
                  aria-expanded={expandedSections.settings}
                  onClick={() => toggleSidebarSection('settings')}
                  className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
                >
                  <span className="inline-flex items-center gap-2">
                    <Settings size={15} className="text-text-secondary" />
                    <span>{t('mobileShell.settingsEntry')}</span>
                  </span>
                  {expandedSections.settings ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                <div
                  ref={setSettingsDrawerSlot}
                  id="fgaa-global-drawer-settings"
                  className={expandedSections.settings ? 'mt-1' : 'hidden'}
                />
              </div>
            </div>

            {/* Pinned bottom entry: Run Logs */}
            <div className="shrink-0 border-t border-border p-2.5">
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

      {/* Unified full-screen brand launch screen: seamlessly continues index.html boot screen with Chaldea data check/download & Skip */}
      {showChaldeaStartupOverlay && (
        <div
          id="fgaa-chaldea-startup-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t('mobileShell.chaldeaStartupDownloading')}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-bg-primary px-6 py-8"
        >
          <div className="flex w-full max-w-[320px] flex-col items-center text-center gap-3.5">
            <img
              src="/fgaa-icon.svg"
              alt="FGAA"
              className="h-[72px] w-[72px] rounded-[18px] border border-border bg-bg-secondary p-2.5 shadow-lg"
            />
            <div className="space-y-1">
              <h2 className="text-2xl font-bold tracking-wide text-text-primary">FGAA</h2>
              <p className="text-[13px] text-text-secondary">FGO Automation &amp; Assistant</p>
            </div>

            {chaldeaData.phase !== 'error' && (
              <div className="mt-2 w-[200px] space-y-1.5">
                <div className="h-1 w-full overflow-hidden rounded-full bg-border">
                  {typeof chaldeaData.progress === 'number' && chaldeaData.progress > 0 ? (
                    <div
                      className="h-full rounded-full bg-accent transition-all duration-200"
                      style={{
                        width: `${Math.max(4, Math.min(100, Math.round(chaldeaData.progress * 100)))}%`,
                      }}
                    />
                  ) : (
                    <div className="fgaa-boot-bar h-full w-[45%] rounded-full bg-accent" />
                  )}
                </div>
                {typeof chaldeaData.progress === 'number' && chaldeaData.progress > 0 && (
                  <p className="text-[11px] font-mono text-text-muted">
                    {Math.round(chaldeaData.progress * 100)}%
                  </p>
                )}
              </div>
            )}

            <div className="space-y-1">
              <p
                className={`text-xs ${
                  chaldeaData.phase === 'error' ? 'text-error' : 'text-text-secondary'
                }`}
              >
                {chaldeaData.phase === 'error'
                  ? t('mobileShell.chaldeaStartupError')
                  : chaldeaData.phase === 'downloading'
                    ? t('mobileShell.chaldeaStartupDownloading')
                    : chaldeaData.detail || t('mobileShell.chaldeaStartupChecking')}
              </p>
              {chaldeaData.phase !== 'checking' && chaldeaData.detail && (
                <p className="text-[11px] text-text-muted truncate max-w-[280px]">
                  {chaldeaData.detail}
                </p>
              )}
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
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
                className="rounded-lg border border-border bg-bg-secondary px-3 py-2 text-xs text-text-primary hover:bg-bg-hover"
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
                className="rounded-lg border border-border bg-bg-secondary px-4 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover"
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
