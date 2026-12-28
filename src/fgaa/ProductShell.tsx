import {
  lazy,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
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
  Download,
  FlaskConical,
  Globe,
  History,
  Languages,
  ListChecks,
  ListTodo,
  ListTree,
  Loader2,
  Menu,
  MessageSquare,
  Monitor,
  MoreVertical,
  Package,
  Plus,
  ScrollText,
  Settings,
  Share2,
  Shirt,
  Sparkles,
  Swords,
  UserRound,
  Layers,
  RefreshCw,
} from 'lucide-react';
import './i18n';
import './productShell.css';
import { normalizeSupportedLanguage } from '../i18n';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import { FGAA_REMINDER_POPUP_EVENT, type ReminderPopupPayload } from './ai/reminderNotifier';
import { useBattleStore } from './battleStore';
import {
  startNavigationCatalogEventListener,
  useNavigationCatalogStore,
} from './navigation/navigationCatalogStore';
import { useAppStore } from '@/stores/appStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import { maaService } from '@/services';
import { RuntimeStatus } from './RuntimeStatus';
import { AppBootScreen } from './AppBootScreen';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { TitleBar } from '@/components/TitleBar';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { resolveThemeMode } from '@/themes';
import { showWindow } from '@/utils/windowUtils';
import { NavigationDrawer } from './NavigationDrawer';
import { withBattleChoices, taskOptionKey, refillResources } from './taskInterface';
import {
  CHALDEA_SUB_ROUTES,
  useShellNavigationStore,
  type ChaldeaSubRoute,
  type MobileSubHeaderMenuItem,
  type ProductPage,
} from './shellNavigationStore';
import { navigateChaldeaRoute } from './chaldeaSettings';
import {
  retryHostReadinessHandshake,
  useHostReadinessStore,
} from './hostReadinessStore';
import { markStartup } from './startupMetrics';
import {
  resolveUnifiedBootGate,
  useAutomationComponentStore,
} from './automationComponent';
import { useBackgroundUpdateStore } from './updates/backgroundUpdateStore';
import { BackgroundUpdateTopBarButton } from './updates/BackgroundUpdateTopBarButton';
import { isPageVisible } from '@/utils/visibilityPolling';
import {
  getActiveWebViewReclaimBlockReasons,
  hasActiveAiStreams,
  subscribeReclaimGuardChange,
  triggerMemoryTrim,
} from '@/utils/memoryTrim';
import { computeTrimmedMountedPages } from './productShellMemory';
import {
  WebViewReclaimGuardReporter,
  evaluateWebViewReclaimGuard,
  hydrateWebViewReclaimStatus,
} from './androidWebViewReclaimGuard';

const loadChaldeaPage = () =>
  import('./ChaldeaPage').then((m) => ({ default: m.ChaldeaPage }));
const loadBattleLibraryPage = () =>
  import('./BattleLibraryPage').then((m) => ({ default: m.BattleLibraryPage }));
const loadProductSettingsPage = () =>
  import('./ProductSettingsPage').then((m) => ({ default: m.ProductSettingsPage }));
const loadAiAssistantPage = () =>
  import('./ai/AiAssistantPage').then((m) => ({ default: m.AiAssistantPage }));
const loadLogsPanel = () =>
  import('@/components/LogsPanel').then((m) => ({ default: m.LogsPanel }));
const loadAutomationComponentPromptModal = () =>
  import('./AutomationComponentPromptModal').then((m) => ({
    default: m.AutomationComponentPromptModal,
  }));
const loadBackgroundUpdateCenterModal = () =>
  import('./updates/BackgroundUpdateCenterModal').then((m) => ({
    default: m.BackgroundUpdateCenterModal,
  }));
const loadInAppWebViewerModal = () =>
  import('./InAppWebViewerModal').then((m) => ({
    default: m.InAppWebViewerModal,
  }));

const LazyChaldeaPage = lazy(loadChaldeaPage);
const LazyBattleLibraryPage = lazy(loadBattleLibraryPage);
const LazyProductSettingsPage = lazy(loadProductSettingsPage);
const LazyAiAssistantPage = lazy(loadAiAssistantPage);
const LazyLogsPanel = lazy(loadLogsPanel);
const LazyAutomationComponentPromptModal = lazy(loadAutomationComponentPromptModal);
const LazyBackgroundUpdateCenterModal = lazy(loadBackgroundUpdateCenterModal);
const LazyInAppWebViewerModal = lazy(loadInAppWebViewerModal);

const prefetchedPageChunks = new Set<ProductPage>();
function preloadPageChunk(target: ProductPage): void {
  if (prefetchedPageChunks.has(target)) return;
  prefetchedPageChunks.add(target);
  switch (target) {
    case 'chaldea':
      void loadChaldeaPage().catch(() => {
        prefetchedPageChunks.delete(target);
      });
      break;
    case 'battle':
      void loadBattleLibraryPage().catch(() => {
        prefetchedPageChunks.delete(target);
      });
      break;
    case 'settings':
      void loadProductSettingsPage().catch(() => {
        prefetchedPageChunks.delete(target);
      });
      break;
    case 'assistant':
      void loadAiAssistantPage().catch(() => {
        prefetchedPageChunks.delete(target);
      });
      break;
    case 'logs':
      void loadLogsPanel().catch(() => {
        prefetchedPageChunks.delete(target);
      });
      break;
    default:
      break;
  }
}

function scheduleDeferredIdleWork(delayMs: number, task: () => void): () => void {
  let idleId: number | null = null;
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  const timer = window.setTimeout(() => {
    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(() => {
        idleId = null;
        task();
      }, { timeout: 2000 });
    } else {
      task();
    }
  }, delayMs);
  return () => {
    window.clearTimeout(timer);
    if (idleId !== null) {
      win.cancelIdleCallback?.(idleId);
    }
  };
}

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

const mobileSubHeaderMenuIcons: Record<
  NonNullable<MobileSubHeaderMenuItem['icon']>,
  typeof Sparkles
> = {
  sparkles: Sparkles,
  swords: Swords,
  languages: Languages,
  refresh: RefreshCw,
  download: Download,
  share: Share2,
  globe: Globe,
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
    let active = true;
    let unlisten: (() => void) | null = null;
    void import('./agentConsole/laplaceAgentBridge')
      .then((m) => m.startLaplaceAgentBridge())
      .then((fn) => {
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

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

  // Subscribe to `navigation-catalog-updated` events and hydrate the unified runtime catalog once host paths are ready.
  useEffect(() => {
    if (!pathsReady) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void startNavigationCatalogEventListener()
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    const cancelDeferred = scheduleDeferredIdleWork(650, () => {
      if (!cancelled) {
        void useNavigationCatalogStore.getState().hydrate().catch(() => {});
      }
    });
    return () => {
      cancelled = true;
      cancelDeferred();
      unlisten?.();
    };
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

  const { t, i18n } = useTranslation('fgaa');

  useEffect(() => {
    let active = true;
    const syncLocale = (nextLanguage?: string) => {
      const lang =
        normalizeSupportedLanguage(nextLanguage) ??
        normalizeSupportedLanguage(i18n.language) ??
        normalizeSupportedLanguage(i18n.resolvedLanguage);
      if (!lang || !active) return;
      void import('./agentConsole/agentConsoleBridge')
        .then((m) => {
          if (!active) return;
          return m.agentConsoleBridge.setLocale(lang);
        })
        .catch(() => {});
    };

    syncLocale();
    i18n.on('languageChanged', syncLocale);
    return () => {
      active = false;
      i18n.off('languageChanged', syncLocale);
    };
  }, [i18n, i18n.language, i18n.resolvedLanguage]);
  const android = '__FGAA_ANDROID__' in window;
  const page = useShellNavigationStore((state) => state.page);
  const setPage = useShellNavigationStore((state) => state.setPage);
  const assistantSubTab = useShellNavigationStore((state) => state.assistantSubTab);
  const setAssistantSubTab = useShellNavigationStore((state) => state.setAssistantSubTab);
  const startNewChat = useShellNavigationStore((state) => state.startNewChat);
  const openScheduleTab = useShellNavigationStore((state) => state.openScheduleTab);
  const [activeReminderPopup, setActiveReminderPopup] = useState<ReminderPopupPayload | null>(null);

  // Track which pages have been mounted so non-active pages NEVER block startup or the user's
  // first click with simultaneous hidden mounts/IPCs. Instead, warm JS chunks one-by-one after
  // idle and mount React trees strictly on demand (or when Android drawer opens its portals).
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

  // On Android, the slide-out drawer hosts Battle & Settings portal slots: mount them only once
  // the user actually opens the drawer instead of blocking startup at 250ms.
  const drawerOpen = useShellNavigationStore((state) => state.drawerOpen);
  useEffect(() => {
    if (!android || !drawerOpen) return;
    setMountedPages((prev) =>
      prev.battle && prev.settings ? prev : { ...prev, battle: true, settings: true },
    );
  }, [android, drawerOpen]);

  // Stage 1: Quietly warm lazy JS module caches one chunk at a time after first paint.
  // Stage 2: Once idle (past the first-click window), stagger-mount the primary switching tabs
  // (`battle`, then `assistant`) one at a time inside React.startTransition so switching tabs is
  // instantaneous (0ms spinner-free) without ever blocking or interrupting user taps.
  useEffect(() => {
    const chunkQueue: ProductPage[] = android
      ? ['battle', 'assistant', 'settings', 'logs']
      : ['battle', 'assistant', 'settings', 'chaldea'];
    const cleanups: Array<() => void> = [];
    chunkQueue.forEach((target, idx) => {
      cleanups.push(
        scheduleDeferredIdleWork(450 + idx * 450, () => {
          if (!isPageVisible()) return;
          if (android && useAppStore.getState().instances.some((inst) => inst.isRunning)) return;
          preloadPageChunk(target);
        }),
      );
    });
    // Keep Desktop tab switching instantaneous via idle premounting; on Android, mount heavy
    // secondary tabs strictly on demand to avoid retaining decoded DOM/bitmap trees in WebView.
    if (!android) {
      const premountTargets: ProductPage[] = ['battle', 'assistant'];
      premountTargets.forEach((target, idx) => {
        cleanups.push(
          scheduleDeferredIdleWork(950 + idx * 700, () => {
            if (!isPageVisible()) return;
            preloadPageChunk(target);
            startTransition(() => {
              setMountedPages((prev) => (prev[target] ? prev : { ...prev, [target]: true }));
            });
          }),
        );
      });
    }
    return () => {
      for (const cancel of cleanups) cancel();
    };
  }, [android]);

  const instances = useAppStore((state) => state.instances);
  const activeInstanceId = useAppStore((state) => state.activeInstanceId);

  useEffect(() => {
    if (!activeInstanceId) return;
    void import('./agentConsole/agentConsoleBridge')
      .then((m) => m.agentConsoleBridge.setActiveInstance(activeInstanceId))
      .catch(() => {});
  }, [activeInstanceId, pathsReady]);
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

  // Unified AI recovery trigger across app startup (deferred out of the initial first-click
  // window once pathsReady and whenever active profile/region resolves or switches),
  // network reconnect, and foreground return.
  useEffect(() => {
    if (!pathsReady) return;
    let cancelled = false;
    const scope = { profileId: activeAiProfileId, region: activeAiRegion };
    const runRecovery = (trigger: 'startup' | 'network_online' | 'foreground') => {
      void import('./ai/aiHostBridge')
        .then(({ triggerHostAiRecovery }) => {
          if (cancelled) return;
          return triggerHostAiRecovery(scope, trigger);
        })
        .catch(() => {});
    };
    const cancelDeferredStartup = scheduleDeferredIdleWork(1200, () => {
      runRecovery('startup');
    });
    const onOnline = () => runRecovery('network_online');
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        runRecovery('foreground');
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      cancelDeferredStartup();
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pathsReady, activeAiProfileId, activeAiRegion]);

  // Start WebDAV sync coordinator once host paths are ready (deferred slightly so startup pull
  // doesn't contend with the user's first click; still handles foreground/local-change sync).
  useEffect(() => {
    if (!pathsReady) return;
    let cancelled = false;
    let coordinator: { start: () => void; stop: () => void } | null = null;
    const cancelDeferredStart = scheduleDeferredIdleWork(1500, () => {
      void import('./sync/syncCoordinator')
        .then(({ getSharedSyncCoordinator }) => {
          if (cancelled) return;
          coordinator = getSharedSyncCoordinator();
          coordinator.start();
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
      cancelDeferredStart();
      if (coordinator) {
        coordinator.stop();
      }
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
  const automationPromptOpen = useAutomationComponentStore((state) => state.promptOpen);
  const backgroundUpdateModalOpen = useBackgroundUpdateStore((state) => state.modalOpen);
  const inAppWebViewerOpen = useShellNavigationStore((state) => Boolean(state.inAppWebViewer));
  const bootGateActive = resolveUnifiedBootGate({
    chaldeaGateActive: chaldeaBootGateActive,
    automationGateActive: automationBootGateActive,
  });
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

  const [mobileHeaderMenuOpen, setMobileHeaderMenuOpen] = useState(false);
  const mobileHeaderMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileHeaderMenuPanelRef = useRef<HTMLDivElement | null>(null);
  const activeSubHeaderKey = activeSubHeader
    ? `${activeSubHeader.id}::${activeSubHeader.depth ?? 0}::${activeSubHeader.title}::${activeSubHeader.backAriaLabel ?? ''}::${activeSubHeader.rightMenu ? activeSubHeader.rightMenu.testId ?? 'menu' : 'none'}`
    : '';
  const mobileHeaderMenuGroups = activeSubHeader?.rightMenu
    ? activeSubHeader.rightMenu.groups.filter((group) => group.items.length > 0)
    : [];

  const closeMobileHeaderMenu = useCallback((restoreFocus = false) => {
    setMobileHeaderMenuOpen(false);
    if (restoreFocus) {
      mobileHeaderMenuTriggerRef.current?.focus();
    }
  }, []);

  const focusMobileMenuItem = useCallback((position: 'first' | 'last' | 'next' | 'prev') => {
    const panel = mobileHeaderMenuPanelRef.current;
    if (!panel) return;
    const items = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (items.length === 0) return;
    const currentIndex = items.findIndex((el) => el === document.activeElement);
    let nextIndex = 0;
    if (position === 'first') {
      nextIndex = 0;
    } else if (position === 'last') {
      nextIndex = items.length - 1;
    } else if (position === 'next') {
      nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
    } else {
      nextIndex =
        currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1;
    }
    items[nextIndex]?.focus();
  }, []);

  const handleMobileMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMobileHeaderMenu(true);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusMobileMenuItem('next');
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusMobileMenuItem('prev');
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        focusMobileMenuItem('first');
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        focusMobileMenuItem('last');
        return;
      }
      if (event.key === 'Tab') {
        setMobileHeaderMenuOpen(false);
      }
    },
    [closeMobileHeaderMenu, focusMobileMenuItem],
  );

  useEffect(() => {
    setMobileHeaderMenuOpen(false);
  }, [activeSubHeaderKey, drawerOpen]);

  useEffect(() => {
    if (!mobileHeaderMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const insideTrigger = Boolean(target && mobileHeaderMenuTriggerRef.current?.contains(target));
      const insidePanel = Boolean(target && mobileHeaderMenuPanelRef.current?.contains(target));
      if (insideTrigger || insidePanel) return;
      const el = target instanceof Element ? target : null;
      const clickedInteractive = Boolean(
        el?.closest(
          'button, a, input, select, textarea, [tabindex], [role="button"], [role="tab"], [role="menuitem"]',
        ),
      );
      closeMobileHeaderMenu(!clickedInteractive);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [mobileHeaderMenuOpen, closeMobileHeaderMenu]);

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

  // Android hardware/gesture Back (dispatched as Escape by MainActivity) pops drawer, header menu, or nested sub-pages.
  useEffect(() => {
    if (!android || (!drawerOpen && !mobileHeaderMenuOpen && !activeSubHeader)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) {
        return;
      }
      if (drawerOpen) {
        event.preventDefault();
        closeDrawer();
        return;
      }
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (mobileHeaderMenuOpen) {
        event.preventDefault();
        closeMobileHeaderMenu(true);
        return;
      }
      if (activeSubHeader) {
        event.preventDefault();
        activeSubHeader.onBack();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [android, drawerOpen, closeDrawer, mobileHeaderMenuOpen, closeMobileHeaderMenu, activeSubHeader]);

  const currentPage = useAppStore((state) => state.currentPage);
  useEffect(() => {
    if (currentPage !== 'settings') return;
    setPage('settings');
    useAppStore.getState().setCurrentPage('main');
  }, [currentPage, setPage]);

  const dirty = useBattleStore((state) => state.dirty);
  const recoveryDraft = useBattleStore((state) => state.recoveryDraft);
  const anyInstanceRunning = instances.some((inst) => inst.isRunning);

  // Hydrate Android WebView reclaim restore state once on startup (shared single-flight with App)
  // so reload after reclaim skips spurious boot/onboarding prompts and never interrupts a running battle.
  useEffect(() => {
    if (!android) return;
    let cancelled = false;
    void hydrateWebViewReclaimStatus().then((status) => {
      if (cancelled) return;
      if (status.restoredFromReclaim && useChaldeaDataStore.getState().bootGateActive) {
        useChaldeaDataStore.getState().skipBootDownload();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [android]);

  // If Android WebView reloads while a native battle is already running in Rust, dismiss any
  // blocking Chaldea download boot gate immediately so live run controls render cleanly.
  useEffect(() => {
    if (!android || !pathsReady || !bootGateActive) return;
    let cancelled = false;
    void maaService
      .getAllStates()
      .then((states) => {
        if (cancelled || !states?.instances) return;
        const activeBattleRunning = Object.values(states.instances).some((inst) =>
          Boolean(inst?.isRunning),
        );
        if (activeBattleRunning && useChaldeaDataStore.getState().bootGateActive) {
          useChaldeaDataStore.getState().skipBootDownload();
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [android, pathsReady, bootGateActive]);

  // Item 6: Report frontend dirty-editor / AI-streaming guard state to Android native runtime
  // so long-farming WebView reclaim blocks only while unsaved edits or active AI streams exist.
  const reclaimGuardReporterRef = useRef<WebViewReclaimGuardReporter | null>(null);
  useEffect(() => {
    if (!android) return;
    const reporter = new WebViewReclaimGuardReporter();
    reclaimGuardReporterRef.current = reporter;

    const pushGuardState = () => {
      const battleState = useBattleStore.getState();
      reporter.sync(
        evaluateWebViewReclaimGuard({
          battleDirty: battleState.dirty,
          hasRecoveryDraft: Boolean(battleState.recoveryDraft),
          assistantStreaming: hasActiveAiStreams(),
          editorBlockReasons: getActiveWebViewReclaimBlockReasons(),
        }),
      );
    };

    pushGuardState();
    const unsubscribeGuard = subscribeReclaimGuardChange(pushGuardState);
    const handleVisibilityOrHide = () => {
      pushGuardState();
    };
    document.addEventListener('visibilitychange', handleVisibilityOrHide);
    window.addEventListener('pagehide', handleVisibilityOrHide);

    return () => {
      unsubscribeGuard();
      document.removeEventListener('visibilitychange', handleVisibilityOrHide);
      window.removeEventListener('pagehide', handleVisibilityOrHide);
      reporter.stop();
      if (reclaimGuardReporterRef.current === reporter) {
        reclaimGuardReporterRef.current = null;
      }
    };
  }, [android]);

  useEffect(() => {
    if (!android) return;
    reclaimGuardReporterRef.current?.sync(
      evaluateWebViewReclaimGuard({
        battleDirty: dirty,
        hasRecoveryDraft: Boolean(recoveryDraft),
        assistantStreaming: hasActiveAiStreams(),
        editorBlockReasons: getActiveWebViewReclaimBlockReasons(),
      }),
    );
  }, [android, dirty, recoveryDraft]);

  // Trim bounded frontend caches and unmount heavy inactive tabs on background/Android trim.
  useEffect(() => {
    const applyTrim = (reason: 'hidden' | 'android_trim', documentHidden: boolean) => {
      const battleRunning = useAppStore.getState().instances.some((inst) => inst.isRunning);
      useChaldeaDataStore.getState().trimCaches({
        keepPerCache: android || battleRunning ? 0 : 16,
      });
      triggerMemoryTrim({ reason, android, battleRunning });
      setMountedPages((prev) =>
        computeTrimmedMountedPages(prev, {
          activePage: page,
          android,
          documentHidden,
          battleRunning,
          battleDirty: dirty,
          hasRecoveryDraft: Boolean(recoveryDraft),
          drawerOpen,
          assistantStreaming: hasActiveAiStreams(),
        }),
      );
    };

    const handleVisibilityChange = () => {
      if (!isPageVisible()) {
        applyTrim('hidden', true);
      } else {
        setMountedPages((prev) => (prev[page] ? prev : { ...prev, [page]: true }));
      }
    };

    const handleMemoryTrimEvent = () => {
      applyTrim('android_trim', !isPageVisible());
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('fgaa-memory-trim', handleMemoryTrimEvent);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('fgaa-memory-trim', handleMemoryTrimEvent);
    };
  }, [android, page, dirty, recoveryDraft, drawerOpen]);

  // On Android, keep heavy non-essential inactive tabs unmounted when switching tabs or battling.
  useEffect(() => {
    if (!android) return;
    setMountedPages((prev) =>
      computeTrimmedMountedPages(prev, {
        activePage: page,
        android: true,
        documentHidden: !isPageVisible(),
        battleRunning: anyInstanceRunning,
        battleDirty: dirty,
        hasRecoveryDraft: Boolean(recoveryDraft),
        drawerOpen,
        assistantStreaming: hasActiveAiStreams(),
      }),
    );
    if (anyInstanceRunning) {
      useChaldeaDataStore.getState().trimCaches({ keepPerCache: 0 });
      triggerMemoryTrim({ reason: 'battle_running', android: true, battleRunning: true });
    }
  }, [android, page, anyInstanceRunning, dirty, recoveryDraft, drawerOpen]);
  const libraryVersion = useBattleStore((state) => state.library.version);
  const libraryEntries = useBattleStore((state) => state.library.entries);
  const hideSQ = useFgaaSettingsStore((state) => state.values.hide_sq_in_ap_resources);
  const pi = useAppStore((state) => state.projectInterface);

  useEffect(() => {
    if (!pi || pi.name !== 'FGAA') return;
    const next = withBattleChoices(pi, { version: libraryVersion, entries: libraryEntries });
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
  }, [pi, libraryVersion, libraryEntries, hideSQ]);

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

  const chaldeaBootPhase = useChaldeaDataStore((state) => state.status.phase);

  useEffect(() => {
    void useChaldeaDataStore.getState().initAtAppBoot();
  }, []);

  useEffect(() => {
    if (!pathsReady && chaldeaBootPhase === 'checking') return;
    void useChaldeaDataStore.getState().initAtAppBoot();
    void useAutomationComponentStore.getState().initAtAppBoot();
  }, [pathsReady, chaldeaBootPhase]);

  useEffect(() => {
    if (hostError && !pathsReady) {
      useAutomationComponentStore.getState().markBootError(hostError);
    }
  }, [hostError, pathsReady]);

  // Hydrate runtime models.dev cache and schedule unified post-boot background update check once past boot gate.
  useEffect(() => {
    if (bootGateActive) return;
    useBackgroundUpdateStore.getState().schedulePostBootCheck();
    let cancelled = false;
    const cancelDeferred = scheduleDeferredIdleWork(1500, () => {
      void import('./ai/modelCatalog')
        .then(({ hydrateModelsDevCatalogFromHost }) => {
          if (!cancelled) {
            return hydrateModelsDevCatalogFromHost();
          }
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
      cancelDeferred();
    };
  }, [bootGateActive, pathsReady]);

  // Desktop Tauri starts with `visible: false`; if the unified boot gate is active
  // (e.g. initial Chaldea or Maa component download), show the window immediately unless
  // launched via OS autostart so users see download progress and skip actions.
  useEffect(() => {
    if (!bootGateActive || android || !('__TAURI_INTERNALS__' in window)) return;
    let cancelled = false;
    void (async () => {
      let isAutoStart = false;
      try {
        isAutoStart = await invoke<boolean>('is_autostart');
        if (isAutoStart) {
          useAppStore.getState().setIsAutoStartMode(true);
        }
      } catch {
        // Treat failure as manual launch so the user is never stuck with a hidden window.
      }
      if (!cancelled && !isAutoStart) {
        void showWindow();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bootGateActive, android]);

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
        <header className="fgaa-mobile-topbar relative flex shrink-0 items-center gap-1.5 border-b border-border bg-bg-secondary px-2 py-1">
          {activeSubHeader ? (
            <button
              type="button"
              id="fgaa-mobile-back-button"
              aria-label={activeSubHeader.backAriaLabel || t('mobileShell.backToWorkspace')}
              onClick={activeSubHeader.onBack}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-primary transition-colors hover:bg-bg-hover active:bg-bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <ChevronLeft size={22} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              id="fgaa-mobile-menu-button"
              aria-label={t('openMenu')}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-primary transition-colors hover:bg-bg-hover active:bg-bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Menu size={20} aria-hidden="true" />
            </button>
          )}
          <h1 className="min-w-0 flex-1 truncate text-base font-semibold text-text-primary">
            {activeSubHeader ? activeSubHeader.title : mobileTopTitle}
          </h1>
          {activeSubHeader?.rightMenu ? (
            <button
              ref={mobileHeaderMenuTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={mobileHeaderMenuOpen}
              aria-controls={mobileHeaderMenuOpen ? 'fgaa-mobile-actions-menu' : undefined}
              aria-label={activeSubHeader.rightMenu.ariaLabel}
              data-testid={activeSubHeader.rightMenu.testId ?? 'fgaa-mobile-actions-menu-button'}
              data-menu-icon={activeSubHeader.rightMenu.icon ?? 'more'}
              onClick={() => setMobileHeaderMenuOpen((open) => !open)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  if (!mobileHeaderMenuOpen) {
                    setMobileHeaderMenuOpen(true);
                    requestAnimationFrame(() => focusMobileMenuItem('first'));
                  } else {
                    focusMobileMenuItem('first');
                  }
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  if (!mobileHeaderMenuOpen) {
                    setMobileHeaderMenuOpen(true);
                    requestAnimationFrame(() => focusMobileMenuItem('last'));
                  } else {
                    focusMobileMenuItem('last');
                  }
                } else if (event.key === 'Escape' && mobileHeaderMenuOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  closeMobileHeaderMenu(true);
                }
              }}
              className={`relative inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                mobileHeaderMenuOpen || activeSubHeader.rightMenu.active
                  ? 'bg-accent/15 text-accent hover:bg-accent/20'
                  : activeSubHeader.rightMenu.icon === 'ai'
                    ? 'text-accent hover:bg-accent/12 active:bg-accent/18'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary active:bg-bg-active'
              }`}
            >
              {activeSubHeader.rightMenu.busy ? (
                <Loader2 size={19} className="animate-spin text-accent" aria-hidden="true" />
              ) : activeSubHeader.rightMenu.icon === 'ai' ? (
                <Sparkles size={19} aria-hidden="true" />
              ) : (
                <MoreVertical size={19} aria-hidden="true" />
              )}
              {(activeSubHeader.rightMenu.badgeCount ?? 0) > 0 ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-0.5 top-0.5 inline-flex min-w-[16px] items-center justify-center rounded-full accent-action px-1 py-0.5 font-mono text-[10px] font-semibold leading-none tabular-nums"
                >
                  {(activeSubHeader.rightMenu.badgeCount ?? 0) > 99
                    ? '99+'
                    : activeSubHeader.rightMenu.badgeCount}
                </span>
              ) : (
                activeSubHeader.rightMenu.active &&
                !activeSubHeader.rightMenu.busy && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent ring-2 ring-bg-secondary"
                  />
                )
              )}
            </button>
          ) : activeSubHeader?.rightAction ? (
            <button
              type="button"
              disabled={activeSubHeader.rightAction.disabled}
              onClick={activeSubHeader.rightAction.onClick}
              className="min-h-[40px] shrink-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
            >
              {activeSubHeader.rightAction.label}
            </button>
          ) : null}
          {activeSubHeader?.tocAction ? (
            <button
              type="button"
              aria-label={activeSubHeader.tocAction.ariaLabel}
              aria-pressed={Boolean(activeSubHeader.tocAction.active)}
              data-testid={activeSubHeader.tocAction.testId ?? 'fgaa-mobile-toc-button'}
              onClick={() => {
                setMobileHeaderMenuOpen(false);
                activeSubHeader.tocAction?.onClick();
              }}
              className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                activeSubHeader.tocAction.active
                  ? 'bg-accent/15 text-accent hover:bg-accent/20'
                  : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary active:bg-bg-active'
              }`}
            >
              <ListTree size={19} aria-hidden="true" />
            </button>
          ) : activeSubHeader && !activeSubHeader.hideDrawerMenu ? (
            <button
              type="button"
              id="fgaa-mobile-menu-button"
              aria-label={t('openMenu')}
              aria-expanded={drawerOpen}
              onClick={() => {
                setMobileHeaderMenuOpen(false);
                setDrawerOpen(true);
              }}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-hover active:bg-bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Menu size={19} aria-hidden="true" />
            </button>
          ) : null}
          {activeSubHeader?.rightMenu && mobileHeaderMenuOpen && (
            <div
              ref={mobileHeaderMenuPanelRef}
              id="fgaa-mobile-actions-menu"
              role="menu"
              aria-label={activeSubHeader.rightMenu.ariaLabel}
              data-testid="fgaa-mobile-actions-menu"
              onKeyDown={handleMobileMenuKeyDown}
              className="mxu-overlay-surface absolute right-2 top-[calc(100%+4px)] z-40 w-[min(17rem,calc(100vw-1rem))] max-h-[70dvh] overflow-y-auto rounded-2xl border border-border bg-bg-secondary p-1.5 shadow-xl"
            >
              {mobileHeaderMenuGroups.map((group, groupIdx) => (
                <div
                  key={group.id}
                  role="group"
                  aria-labelledby={`fgaa-mobile-menu-group-${group.id}`}
                  className={groupIdx > 0 ? 'mt-1.5 border-t border-border/70 pt-1.5' : ''}
                >
                  <div
                    id={`fgaa-mobile-menu-group-${group.id}`}
                    className="select-none px-2.5 pb-1 pt-1 text-[11px] font-semibold text-text-muted"
                  >
                    {group.label}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map((item) => {
                      const ItemIcon = item.icon ? mobileSubHeaderMenuIcons[item.icon] : null;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="menuitem"
                          disabled={item.disabled}
                          data-testid={item.testId}
                          onClick={() => {
                            if (item.disabled) return;
                            closeMobileHeaderMenu(true);
                            item.onSelect();
                          }}
                          className={`flex min-h-[40px] w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50 ${
                            item.active
                              ? 'bg-accent/12 text-accent hover:bg-accent/18'
                              : 'text-text-primary hover:bg-bg-hover active:bg-bg-active'
                          }`}
                        >
                          {ItemIcon && (
                            <ItemIcon
                              size={16}
                              className={`shrink-0 ${
                                item.active ? 'text-accent' : 'text-text-secondary'
                              }`}
                              aria-hidden="true"
                            />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium leading-snug">
                              {item.label}
                            </span>
                            {item.description && (
                              <span className="mt-0.5 block break-words text-[11px] leading-snug text-text-secondary">
                                {item.description}
                              </span>
                            )}
                          </span>
                          {item.badge && (
                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold leading-none ${
                                item.active
                                  ? 'border border-accent/35 bg-accent/15 text-accent'
                                  : 'bg-bg-tertiary text-text-secondary'
                              }`}
                            >
                              {item.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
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
                      {libraryEntries.length}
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
                  onPointerEnter={() => preloadPageChunk(id)}
                  onFocus={() => preloadPageChunk(id)}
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
                <LazyLogsPanel active={page === 'logs'} />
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
        {mountedPages.chaldea && (
          <Suspense
            fallback={
              <div
                role="status"
                className="flex h-full items-center justify-center gap-2 p-6 text-sm text-text-secondary"
              >
                <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
              </div>
            }
          >
            <LazyChaldeaPage active={page === 'chaldea'} />
          </Suspense>
        )}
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
      {automationPromptOpen && (
        <Suspense fallback={null}>
          <LazyAutomationComponentPromptModal
            onOpenSettings={() => {
              useAppStore.getState().setSettingsTargetSection('maintenance');
              setPage('settings');
            }}
          />
        </Suspense>
      )}
      {backgroundUpdateModalOpen && (
        <Suspense fallback={null}>
          <LazyBackgroundUpdateCenterModal />
        </Suspense>
      )}
      {inAppWebViewerOpen && (
        <Suspense fallback={null}>
          <LazyInAppWebViewerModal />
        </Suspense>
      )}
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
          <>
            <ModalHeader
              icon={<CalendarClock size={16} aria-hidden="true" />}
              iconClassName="bg-amber-500/12 text-amber-600 dark:text-amber-300"
              title={activeReminderPopup.title}
              onClose={() => setActiveReminderPopup(null)}
              closeLabel={t('battleLibrary.close')}
            />
            <ModalBody>
              <p className="text-xs leading-relaxed text-text-primary whitespace-pre-wrap">
                {activeReminderPopup.body}
              </p>
            </ModalBody>
            <ModalFooter>
              <button
                type="button"
                onClick={() => {
                  setActiveReminderPopup(null);
                  openScheduleTab();
                }}
                className="min-h-[36px] rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('shell.viewPlansAndReminders')}
              </button>
              <button
                type="button"
                onClick={() => setActiveReminderPopup(null)}
                className="min-h-[36px] rounded-xl accent-action px-3.5 py-1.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('shell.dismissReminder')}
              </button>
            </ModalFooter>
          </>
        )}
      </ModalDialog>
    </div>
  );
}
