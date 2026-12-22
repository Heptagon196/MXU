import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { Toaster } from 'sonner';
import {
  Blocks,
  BookOpen,
  CalendarClock,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  History,
  ListChecks,
  ListTodo,
  Loader2,
  Menu,
  MessageSquare,
  Monitor,
  Package,
  Plus,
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
import { triggerHostAiRecovery } from './ai/aiHostBridge';
import { getSharedSyncCoordinator } from './sync/syncCoordinator';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import { FGAA_REMINDER_POPUP_EVENT, type ReminderPopupPayload } from './ai/reminderNotifier';
import { useBattleStore } from './battleStore';
import { useAppStore } from '@/stores/appStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { maaService } from '@/services';
import { RuntimeStatus } from './RuntimeStatus';
import { ChaldeaPage } from './ChaldeaPage';
import { AppBootScreen } from './AppBootScreen';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { TitleBar } from '@/components/TitleBar';
import { ModalDialog } from '@/components/ui/Modal';
import { resolveThemeMode } from '@/themes';
import { NavigationDrawer } from './NavigationDrawer';
import { withBattleChoices, taskOptionKey, refillResources } from './taskInterface';
import {
  CHALDEA_SUB_ROUTES,
  useShellNavigationStore,
  type ChaldeaSubRoute,
  type ProductPage,
} from './shellNavigationStore';
import { navigateChaldeaRoute } from './chaldeaSettings';
import {
  retryHostReadinessHandshake,
  useHostReadinessStore,
} from './hostReadinessStore';
import { markStartup } from './startupMetrics';
import { AutomationComponentPromptModal } from './AutomationComponentPromptModal';
import {
  resolveUnifiedBootGate,
  useAutomationComponentStore,
} from './automationComponent';
import { hydrateModelsDevCatalogFromHost } from './ai/modelCatalog';
import { useBackgroundUpdateStore } from './updates/backgroundUpdateStore';
import { BackgroundUpdateTopBarButton } from './updates/BackgroundUpdateTopBarButton';
import { BackgroundUpdateCenterModal } from './updates/BackgroundUpdateCenterModal';

const LazyBattleLibraryPage = lazy(() =>
  import('./BattleLibraryPage').then((m) => ({ default: m.BattleLibraryPage })),
);
const LazyProductSettingsPage = lazy(() =>
  import('./ProductSettingsPage').then((m) => ({ default: m.ProductSettingsPage })),
);
const LazyAiAssistantPage = lazy(() =>
  import('./ai/AiAssistantPage').then((m) => ({ default: m.AiAssistantPage })),
);
const LazyLogsPanel = lazy(() =>
  import('@/components/LogsPanel').then((m) => ({ default: m.LogsPanel })),
);

function HostCapabilityBanner({
  slowConnecting,
  hostError,
  maaState,
  maaError,
  showMaaStatus = false,
  onRetryHost,
  onRetryMaa,
  onInstallComponent,
}: {
  slowConnecting: boolean;
  hostError: string | null;
  maaState: string;
  maaError: string | null;
  showMaaStatus?: boolean;
  onRetryHost: () => void;
  onRetryMaa: () => void;
  onInstallComponent?: () => void;
}) {
  const { t } = useTranslation('fgaa');
  if (hostError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-error/30 bg-error/10 px-3 py-1.5 text-xs text-error"
      >
        <span>{t('shell.hostUnavailable', { error: hostError })}</span>
        <button
          type="button"
          onClick={onRetryHost}
          className="inline-flex min-h-[40px] sm:min-h-0 items-center rounded border border-error/40 bg-bg-primary px-2.5 py-1 sm:py-0.5 font-medium text-error hover:bg-bg-hover"
        >
          {t('shell.retryConnection')}
        </button>
      </div>
    );
  }
  if (slowConnecting) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 border-b border-border bg-bg-secondary/95 px-3 py-1.5 text-xs text-text-secondary"
      >
        <RefreshCw size={12} className="animate-spin text-accent" />
        <span>{t('shell.connectingHost')}</span>
      </div>
    );
  }
  if (showMaaStatus && (maaState === 'missing' || maaState === 'error')) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300"
      >
        <span>
          {maaState === 'missing'
            ? t('shell.maaMissingBanner')
            : t('shell.maaErrorBanner', { error: maaError || t('shell.unknownError') })}
        </span>
        <div className="flex items-center gap-1.5">
          {onInstallComponent && (
            <button
              type="button"
              onClick={onInstallComponent}
              className="inline-flex min-h-[40px] sm:min-h-0 items-center rounded accent-action px-2.5 py-1 sm:py-0.5 font-medium"
            >
              {maaState === 'missing' ? t('shell.installComponent') : t('shell.repairComponent')}
            </button>
          )}
          <button
            type="button"
            onClick={onRetryMaa}
            className="inline-flex min-h-[40px] sm:min-h-0 items-center rounded border border-amber-500/40 bg-bg-primary px-2.5 py-1 sm:py-0.5 font-medium hover:bg-bg-hover"
          >
            {t('shell.retryLoad')}
          </button>
        </div>
      </div>
    );
  }
  return null;
}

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
  commandCodes: Sparkles,
  laplace: FlaskConical,
};

/** Feature pages are independent of MXU's original per-instance TabBar. */
export function ProductShell({
  children,
  hostReadyPromise,
}: {
  children: (automationVisible: boolean, mobileSurface?: 'automation') => ReactNode;
  hostReadyPromise?: Promise<unknown>;
}) {
  const pathsReady = useHostReadinessStore((s) => s.pathsReady);
  const slowConnecting = useHostReadinessStore((s) => s.slowConnecting);
  const hostError = useHostReadinessStore((s) => s.hostError);
  const maaState = useHostReadinessStore((s) => s.maaState);
  const maaError = useHostReadinessStore((s) => s.maaError);

  useEffect(() => {
    markStartup('shell_mounted', { once: true });
    const frameId = requestAnimationFrame(() => {
      markStartup('first_interactive_control', {
        once: true,
        detail: { initialPage: useShellNavigationStore.getState().page },
      });
    });
    return () => cancelAnimationFrame(frameId);
  }, []);

  useEffect(() => {
    if (!hostReadyPromise) {
      markStartup('native_host_ready', { once: true, detail: { mode: 'immediate' } });
      return;
    }
    let cancelled = false;
    hostReadyPromise.catch((error) => {
      if (!cancelled) {
        markStartup('native_host_error', {
          once: true,
          detail: { error: error instanceof Error ? error.message : String(error) },
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hostReadyPromise]);

  // Once host paths become ready, hydrate blocked host-backed stores without overwriting local defaults.
  useEffect(() => {
    if (!pathsReady) return;
    if (useFgaaSettingsStore.getState().blocked) {
      void useFgaaSettingsStore.getState().retry();
    }
    if (useBattleStore.getState().blocked) {
      void useBattleStore.getState().retry();
    }
  }, [pathsReady]);

  useEffect(() => {
    if (!('__FGAA_ANDROID__' in window) || !pathsReady) return;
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
  }, [pathsReady]);

  const { t } = useTranslation('fgaa');
  const android = '__FGAA_ANDROID__' in window;
  const page = useShellNavigationStore((state) => state.page);
  const setPage = useShellNavigationStore((state) => state.setPage);
  const assistantSubTab = useShellNavigationStore((state) => state.assistantSubTab);
  const setAssistantSubTab = useShellNavigationStore((state) => state.setAssistantSubTab);
  const startNewChat = useShellNavigationStore((state) => state.startNewChat);
  const openScheduleTab = useShellNavigationStore((state) => state.openScheduleTab);
  const [activeReminderPopup, setActiveReminderPopup] = useState<ReminderPopupPayload | null>(null);

  // Track which lazy pages have been mounted so non-active pages don't block first frame,
  // then prefetch them during idle after first interactive render (and immediately on click).
  const [mountedPages, setMountedPages] = useState<Record<ProductPage, boolean>>(() => ({
    chaldea: page === 'chaldea',
    automation: page === 'automation',
    battle: page === 'battle',
    assistant: page === 'assistant',
    logs: page === 'logs',
    settings: page === 'settings',
  }));

  useEffect(() => {
    setMountedPages((prev) => (prev[page] ? prev : { ...prev, [page]: true }));
  }, [page]);

  useEffect(() => {
    const prefetch = () => {
      setMountedPages((prev) => ({
        ...prev,
        battle: true,
        settings: true,
        assistant: true,
        ...(android ? { logs: true } : {}),
      }));
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(prefetch, { timeout: 600 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = setTimeout(prefetch, 250);
    return () => clearTimeout(timer);
  }, [android]);

  const instances = useAppStore((state) => state.instances);
  const activeInstanceId = useAppStore((state) => state.activeInstanceId);
  const instanceConnectionStatus = useAppStore((state) => state.instanceConnectionStatus);
  const theme = useAppStore((state) => state.theme);
  const androidRegion = useAndroidServerStore((state) => state.region);
  const activeConnectionStatus = activeInstanceId
    ? instanceConnectionStatus[activeInstanceId]
    : undefined;
  const automationConnected = activeConnectionStatus === 'Connected';
  const automationConnecting = activeConnectionStatus === 'Connecting';
  const { scope: activeAiScope } = resolveActiveProfileScope({
    instances,
    activeInstanceId,
    overrideRegion: android ? androidRegion : null,
  });
  const activeAiProfileId = activeAiScope.profileId;
  const activeAiRegion = activeAiScope.region;

  // Unified AI recovery trigger across app startup (only once pathsReady and whenever active profile/region resolves or switches),
  // network reconnect, and foreground return.
  useEffect(() => {
    if (!pathsReady) return;
    const scope = { profileId: activeAiProfileId, region: activeAiRegion };
    const runRecovery = (trigger: 'startup' | 'network_online' | 'foreground') => {
      void triggerHostAiRecovery(scope, trigger).catch(() => {});
    };
    runRecovery('startup');
    const onOnline = () => runRecovery('network_online');
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        runRecovery('foreground');
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pathsReady, activeAiProfileId, activeAiRegion]);

  // Start WebDAV sync coordinator once host paths are ready (handles startup/foreground pull,
  // debounced local-change upload, offline queue reconnect flush, and deviceId alignment).
  useEffect(() => {
    if (!pathsReady) return;
    const coordinator = getSharedSyncCoordinator();
    coordinator.start();
    return () => {
      coordinator.stop();
    };
  }, [pathsReady]);

  // Global in-app popup banner for scheduled notify reminders
  useEffect(() => {
    const onPopup = (evt: Event) => {
      const detail = (evt as CustomEvent<ReminderPopupPayload>).detail;
      if (detail) setActiveReminderPopup(detail);
    };
    window.addEventListener(FGAA_REMINDER_POPUP_EVENT, onPopup);
    return () => window.removeEventListener(FGAA_REMINDER_POPUP_EVENT, onPopup);
  }, []);
  const chaldeaRoute = useShellNavigationStore((state) => state.chaldeaRoute);
  const chaldeaBootGateActive = useChaldeaDataStore((state) => state.bootGateActive);
  const automationBootGateActive = useAutomationComponentStore((state) => state.bootGateActive);
  const bootGateActive = resolveUnifiedBootGate({
    chaldeaGateActive: chaldeaBootGateActive,
    automationGateActive: automationBootGateActive,
  });
  const drawerOpen = useShellNavigationStore((state) => state.drawerOpen);
  const setDrawerOpen = useShellNavigationStore((state) => state.setDrawerOpen);
  const closeDrawer = useShellNavigationStore((state) => state.closeDrawer);
  const setBattleDrawerSlot = useShellNavigationStore((state) => state.setBattleDrawerSlot);
  const setSettingsDrawerSlot = useShellNavigationStore((state) => state.setSettingsDrawerSlot);
  const mobileSubHeaderStack = useShellNavigationStore((state) => state.mobileSubHeaderStack);
  const automationScreenshotHandler = useShellNavigationStore(
    (state) => state.automationScreenshotHandler,
  );
  const activeSubHeader =
    mobileSubHeaderStack.length > 0
      ? mobileSubHeaderStack[mobileSubHeaderStack.length - 1]
      : null;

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
        return t('shell.chaldeaRouteTitle', { route: t(`chaldeaRoutes.${chaldeaRoute}`) });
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

  useEffect(() => {
    void useChaldeaDataStore.getState().initAtAppBoot();
  }, []);

  useEffect(() => {
    if (!pathsReady) return;
    void useChaldeaDataStore.getState().initAtAppBoot();
    void useAutomationComponentStore.getState().initAtAppBoot();
  }, [pathsReady]);

  useEffect(() => {
    if (hostError && !pathsReady) {
      useAutomationComponentStore.getState().markBootError(hostError);
    }
  }, [hostError, pathsReady]);

  // Hydrate runtime models.dev cache and schedule unified post-boot background update check once past boot gate.
  useEffect(() => {
    if (bootGateActive) return;
    void hydrateModelsDevCatalogFromHost();
    useBackgroundUpdateStore.getState().schedulePostBootCheck();
  }, [bootGateActive, pathsReady]);

  const handleSelectChaldeaRoute = (route: ChaldeaSubRoute) => {
    navigateChaldeaRoute(route);
    setPage('chaldea');
    closeDrawer();
  };

  const handleNavigate = (target: ProductPage) => {
    setPage(target);
    closeDrawer();
  };

  const handleRetryHost = () => {
    const retry = retryHostReadinessHandshake();
    if (retry) {
      void retry.catch(() => {});
    } else {
      location.reload();
    }
  };

  const handleRetryMaa = () => {
    void maaService.init().catch(() => {});
  };

  // App-level startup screen owns initial Chaldea data + MaaFramework/OCR component preparation
  // before entering the main shell. Each item can be skipped individually or bypassed on network error.
  if (bootGateActive) {
    return (
      <div
        className={`fgaa-product-shell h-full flex flex-col bg-bg-primary text-text-primary ${android ? 'fgaa-product-shell-mobile' : ''}`}
      >
        {!android && <TitleBar />}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <AppBootScreen />
        </div>
      </div>
    );
  }

  return (
    <div
      className={`fgaa-product-shell h-full flex flex-col bg-bg-primary text-text-primary ${android ? 'fgaa-product-shell-mobile' : ''}`}
    >
      {!android && <TitleBar />}

      {/* Mobile fixed top app bar — ALWAYS owned by FGAA so navigation and back behavior never disappear */}
      {android && (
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
              className="min-h-[40px] shrink-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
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
          {!activeSubHeader && page === 'automation' && (
            <button
              type="button"
              id="fgaa-mobile-screenshot-button"
              disabled={!automationScreenshotHandler}
              onClick={() => automationScreenshotHandler?.()}
              title={t('connectionBar.liveScreenshot')}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-bg-tertiary/80 px-2.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover active:bg-bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  automationConnected
                    ? 'bg-success'
                    : automationConnecting
                      ? 'bg-amber-500'
                      : 'bg-text-muted/40'
                }`}
                aria-hidden="true"
              />
              <Monitor size={14} aria-hidden="true" />
              <span className="whitespace-nowrap">{t('connectionBar.liveScreenshot')}</span>
            </button>
          )}
          {!activeSubHeader && (
            <BackgroundUpdateTopBarButton
              compact
              alwaysVisible={page === 'chaldea' && !activeSubHeader}
            />
          )}
        </header>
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
                  className="flex min-h-[40px] w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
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
                        className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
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
                  className="flex min-h-[40px] w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
                >
                  <span className="inline-flex items-center gap-2">
                    <Sparkles size={15} className="text-emerald-600 dark:text-emerald-400" />
                    <span>{t('shell.tasksAndAi')}</span>
                  </span>
                  {expandedSections.workspace ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                </button>
                <div className={expandedSections.workspace ? 'mt-1 space-y-0.5' : 'hidden'}>
                  <button
                    type="button"
                    id="fgaa-drawer-automation"
                    aria-current={page === 'automation' ? 'page' : undefined}
                    onClick={() => handleNavigate('automation')}
                    className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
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
                    id="fgaa-drawer-ai-new-chat"
                    onClick={startNewChat}
                    className="flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-accent hover:bg-accent/10 transition-colors"
                  >
                    <Plus size={16} className="shrink-0" />
                    <span>{t('ai.chat.newChat')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-ai-chat"
                    aria-current={page === 'assistant' && assistantSubTab === 'chat' ? 'page' : undefined}
                    onClick={() => {
                      setAssistantSubTab('chat');
                      handleNavigate('assistant');
                    }}
                    className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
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
                    id="fgaa-drawer-ai-history"
                    aria-current={page === 'assistant' && assistantSubTab === 'history' ? 'page' : undefined}
                    onClick={() => {
                      setAssistantSubTab('history');
                      handleNavigate('assistant');
                    }}
                    className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'history'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <History size={16} className="shrink-0" />
                    <span>{t('ai.tabs.history')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-schedule"
                    aria-current={page === 'assistant' && assistantSubTab === 'plans' ? 'page' : undefined}
                    onClick={openScheduleTab}
                    className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'plans'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <CalendarClock size={16} className="shrink-0" />
                    <span>{t('ai.tabs.plans')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-ai-tasks"
                    aria-current={page === 'assistant' && assistantSubTab === 'tasks' ? 'page' : undefined}
                    onClick={() => {
                      setAssistantSubTab('tasks');
                      handleNavigate('assistant');
                    }}
                    className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'tasks'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <ListTodo size={16} className="shrink-0" />
                    <span>{t('ai.tabs.tasks')}</span>
                  </button>
                  <button
                    type="button"
                    id="fgaa-drawer-ai-skills"
                    aria-current={page === 'assistant' && assistantSubTab === 'skills' ? 'page' : undefined}
                    onClick={() => {
                      setAssistantSubTab('skills');
                      handleNavigate('assistant');
                    }}
                    className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors ${
                      page === 'assistant' && assistantSubTab === 'skills'
                        ? 'bg-accent/15 font-medium text-accent'
                        : 'text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    <Blocks size={16} className="shrink-0" />
                    <span>{t('ugc.skills.tabLabel')}</span>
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
                  className="flex min-h-[40px] w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
                >
                  <span className="inline-flex items-center gap-2">
                    <Swords size={15} className="text-amber-600 dark:text-amber-400" />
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
                  className="flex min-h-[40px] w-full items-center justify-between rounded-xl px-2.5 py-2 text-xs font-semibold tracking-wide text-text-secondary hover:bg-bg-hover"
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
                className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors ${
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
      {android ? (
        <nav
          role="tablist"
          aria-label={t('navigation')}
          className="fgaa-product-navigation fgaa-no-scrollbar flex shrink-0 overflow-x-auto gap-1 border-b border-border bg-bg-secondary px-3 py-2 fgaa-product-navigation-bottom"
        >
          {navPages.map(({ id, icon: Icon }, index) => {
            const ariaLabel = t(`mobileTabs.${id}`);
            return (
              <button
                key={id}
                type="button"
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
                <Icon size={20} />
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
      ) : (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary px-3 py-2">
          <nav
            role="tablist"
            aria-label={t('navigation')}
            className="fgaa-product-navigation fgaa-no-scrollbar flex min-w-0 flex-1 overflow-x-auto gap-1"
          >
            {navPages.map(({ id, icon: Icon }, index) => {
              const ariaLabel =
                id === 'settings'
                  ? t('globalSettingsTab')
                  : id === 'assistant'
                    ? t('aiTab')
                    : t(id);
              return (
                <button
                  key={id}
                  type="button"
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
                  <Icon size={16} />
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
          <BackgroundUpdateTopBarButton alwaysVisible={page === 'chaldea'} />
        </div>
      )}

      {/* Settings page: categories, search, and static info open immediately; host-backed writes unlock when pathsReady */}
      <div
        id="fgaa-page-settings"
        role={android ? 'region' : 'tabpanel'}
        aria-labelledby={android ? undefined : 'fgaa-tab-settings'}
        aria-label={android ? t('mobileShell.settingsEntry') : undefined}
        hidden={page !== 'settings'}
        className="flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <HostCapabilityBanner
          slowConnecting={slowConnecting}
          hostError={hostError}
          maaState={maaState}
          maaError={maaError}
          onRetryHost={handleRetryHost}
          onRetryMaa={handleRetryMaa}
          onInstallComponent={() => {
            void useAutomationComponentStore.getState().refreshStatus();
            useAutomationComponentStore.getState().openPrompt();
          }}
        />
        <div className="flex-1 min-h-0 overflow-hidden">
          {mountedPages.settings && (
            <Suspense
              fallback={
                <div
                  role="status"
                  className="flex h-full items-center justify-center gap-2 p-6 text-sm text-text-secondary"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                  <span>{t('shell.loadingSettings')}</span>
                </div>
              }
            >
              <LazyProductSettingsPage
                active={page === 'settings'}
                onClose={() => setPage(android ? 'chaldea' : 'automation')}
              />
            </Suspense>
          )}
        </div>
      </div>

      {/* Dedicated Run Logs page (mobile sidebar entry): opens immediately with existing logs */}
      {android && (
        <div
          id="fgaa-page-logs"
          role="region"
          aria-label={t('mobileShell.logsEntry')}
          hidden={page !== 'logs'}
          className="flex-1 min-h-0 flex flex-col overflow-hidden"
        >
          <HostCapabilityBanner
            slowConnecting={slowConnecting}
            hostError={hostError}
            maaState={maaState}
            maaError={maaError}
            onRetryHost={handleRetryHost}
            onRetryMaa={handleRetryMaa}
          />
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-2">
            {mountedPages.logs && (
              <Suspense
                fallback={
                  <div
                    role="status"
                    className="flex h-full items-center justify-center gap-2 p-6 text-sm text-text-secondary"
                  >
                    <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                    <span>{t('shell.loadingLogs')}</span>
                  </div>
                }
              >
                <LazyLogsPanel />
              </Suspense>
            )}
          </div>
        </div>
      )}

      {/* Keep the original app mounted once host paths are ready: running tasks and instance state survive page changes. */}
      <div
        id="fgaa-page-automation"
        role="tabpanel"
        aria-labelledby="fgaa-tab-automation"
        hidden={page !== 'automation'}
        className="flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <HostCapabilityBanner
          slowConnecting={slowConnecting}
          hostError={hostError}
          maaState={maaState}
          maaError={maaError}
          showMaaStatus
          onRetryHost={handleRetryHost}
          onRetryMaa={handleRetryMaa}
          onInstallComponent={() => {
            void useAutomationComponentStore.getState().refreshStatus();
            useAutomationComponentStore.getState().openPrompt();
          }}
        />
        {pathsReady ? (
          <div className="flex-1 min-h-0 flex flex-col">
            <RuntimeStatus />
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {children(page === 'automation', android ? 'automation' : undefined)}
            </div>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-text-secondary">
            <span>
              {hostError
                ? t('shell.automationHostFailed', { error: hostError })
                : slowConnecting
                  ? t('shell.automationHostConnecting')
                  : t('shell.automationPreparing')}
            </span>
            {hostError && (
              <button
                type="button"
                className="inline-flex min-h-[40px] sm:min-h-0 items-center rounded-lg accent-action px-4 py-2 text-xs font-medium"
                onClick={handleRetryHost}
              >
                {t('shell.retryConnection')}
              </button>
            )}
          </div>
        )}
      </div>

      <div
        id="fgaa-page-battle"
        role="tabpanel"
        aria-labelledby="fgaa-tab-battle"
        hidden={page !== 'battle'}
        className="flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <HostCapabilityBanner
          slowConnecting={slowConnecting}
          hostError={hostError}
          maaState={maaState}
          maaError={maaError}
          onRetryHost={handleRetryHost}
          onRetryMaa={handleRetryMaa}
          onInstallComponent={() => {
            void useAutomationComponentStore.getState().refreshStatus();
            useAutomationComponentStore.getState().openPrompt();
          }}
        />
        <div className="flex-1 min-h-0">
          {mountedPages.battle && (
            <Suspense
              fallback={
                <div
                  role="status"
                  className="flex h-full items-center justify-center gap-2 p-6 text-sm text-text-secondary"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                  <span>{t('shell.loadingBattle')}</span>
                </div>
              }
            >
              <LazyBattleLibraryPage active={page === 'battle'} />
            </Suspense>
          )}
        </div>
      </div>

      <div
        id="fgaa-page-chaldea"
        role="tabpanel"
        aria-labelledby="fgaa-tab-chaldea"
        hidden={page !== 'chaldea'}
        className="flex-1 min-h-0 overflow-hidden"
      >
        <ChaldeaPage active={page === 'chaldea'} />
      </div>

      <div
        id="fgaa-page-assistant"
        role="tabpanel"
        aria-labelledby="fgaa-tab-assistant"
        hidden={page !== 'assistant'}
        className="flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <HostCapabilityBanner
          slowConnecting={slowConnecting}
          hostError={hostError}
          maaState={maaState}
          maaError={maaError}
          onRetryHost={handleRetryHost}
          onRetryMaa={handleRetryMaa}
          onInstallComponent={() => {
            void useAutomationComponentStore.getState().refreshStatus();
            useAutomationComponentStore.getState().openPrompt();
          }}
        />
        <div className="flex-1 min-h-0">
          {mountedPages.assistant && (
            <Suspense
              fallback={
                <div
                  role="status"
                  className="flex h-full items-center justify-center gap-2 p-6 text-sm text-text-secondary"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                  <span>{t('shell.loadingAssistant')}</span>
                </div>
              }
            >
              <LazyAiAssistantPage />
            </Suspense>
          )}
        </div>
      </div>
      <AutomationComponentPromptModal
        onOpenSettings={() => {
          useAppStore.getState().setSettingsTargetSection('maintenance');
          setPage('settings');
        }}
      />
      <BackgroundUpdateCenterModal />
      <Toaster
        theme={resolveThemeMode(theme)}
        position="top-center"
        offset={android ? 56 : 48}
        richColors
        closeButton
        toastOptions={{ style: { fontSize: '13px' } }}
      />
      <ModalDialog
        open={Boolean(activeReminderPopup)}
        onClose={() => setActiveReminderPopup(null)}
        role="alertdialog"
        ariaLabel={activeReminderPopup?.title}
        panelClassName="max-w-sm border-amber-500/40"
      >
        {activeReminderPopup && (
          <div className="min-h-0 flex-1 overflow-y-auto p-5 space-y-3">
            <div className="flex items-center gap-2 text-amber-600 dark:text-amber-300">
              <CalendarClock size={18} className="shrink-0" />
              <h3 className="text-sm font-semibold">{activeReminderPopup.title}</h3>
            </div>
            <p className="text-xs leading-relaxed text-text-primary whitespace-pre-wrap">
              {activeReminderPopup.body}
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setActiveReminderPopup(null);
                  openScheduleTab();
                }}
                className="min-h-[40px] sm:min-h-0 rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-xs text-text-primary hover:bg-bg-hover"
              >
                {t('shell.viewPlansAndReminders')}
              </button>
              <button
                type="button"
                onClick={() => setActiveReminderPopup(null)}
                className="min-h-[40px] sm:min-h-0 rounded-lg accent-action px-3 py-1.5 text-xs font-medium"
              >
                {t('shell.dismissReminder')}
              </button>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
