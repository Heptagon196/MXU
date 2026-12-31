import { invoke, isTauri } from '@tauri-apps/api/core';
import { create } from 'zustand';

export type ProductPage = 'chaldea' | 'automation' | 'battle' | 'assistant' | 'logs' | 'settings';
export type AssistantSubTab = 'chat' | 'history' | 'plans' | 'tasks' | 'skills';
export type ChaldeaSubRoute =
  | 'servants'
  | 'craftEssences'
  | 'items'
  | 'mysticCodes'
  | 'commandCodes'
  | 'laplace';

export type ChaldeaDataPhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'offline'
  | 'error'
  | 'paused';

export interface ChaldeaDataState {
  phase: ChaldeaDataPhase;
  progress: number | null;
  detail: string;
  mirror: boolean | null;
  skipped: boolean;
  readyOnce: boolean;
  moduleMissing: boolean;
}

export const CHALDEA_SUB_ROUTES: readonly ChaldeaSubRoute[] = [
  'servants',
  'craftEssences',
  'items',
  'mysticCodes',
  'commandCodes',
  'laplace',
] as const;

const isAndroidRuntime = () => typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;

const initialChaldeaData = (): ChaldeaDataState => ({
  phase: isAndroidRuntime() ? 'checking' : 'idle',
  progress: null,
  detail: '',
  mirror: null,
  skipped: false,
  readyOnce: false,
  moduleMissing: false,
});

export interface MobileSubHeaderMenuItem {
  id: string;
  label: string;
  description?: string;
  badge?: string;
  icon?: 'sparkles' | 'swords' | 'languages' | 'refresh' | 'download' | 'share' | 'globe';
  active?: boolean;
  disabled?: boolean;
  testId?: string;
  onSelect: () => void;
}

export interface MobileSubHeaderMenuGroup {
  id: string;
  label: string;
  items: MobileSubHeaderMenuItem[];
}

export interface MobileSubHeaderMenu {
  ariaLabel: string;
  icon?: 'more' | 'ai';
  active?: boolean;
  busy?: boolean;
  badgeCount?: number;
  testId?: string;
  groups: MobileSubHeaderMenuGroup[];
}

export interface MobileSubHeaderTocAction {
  ariaLabel: string;
  onClick: () => void;
  active?: boolean;
  testId?: string;
}

export interface MobileSubHeader {
  id: string;
  depth?: number;
  title: string;
  onBack: () => void;
  backAriaLabel?: string;
  hideDrawerMenu?: boolean;
  tocAction?: MobileSubHeaderTocAction;
  rightAction?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
  };
  rightMenu?: MobileSubHeaderMenu;
}

export interface PendingWikiTarget {
  route?: ChaldeaSubRoute;
  detail?: {
    kind: 'servant' | 'craftEssence' | 'item' | 'mysticCode' | 'commandCode';
    id: number;
  };
  traitFilter?: {
    exprCompact?: string;
    title?: string;
  };
  search?: string;
  nonce: number;
}

export interface PendingAiPrompt {
  text: string;
  autoSend?: boolean;
  nonce: number;
}

export interface InAppWebViewerState {
  url: string;
  title?: string;
  nonce: number;
}

interface ShellNavigationState {
  page: ProductPage;
  assistantSubTab: AssistantSubTab;
  /** Currently opened chat session ID; null means blank new chat (persisted only on first send). */
  activeChatSessionId: string | null;
  chaldeaRoute: ChaldeaSubRoute;
  pendingWikiTarget: PendingWikiTarget | null;
  pendingAiPrompt: PendingAiPrompt | null;
  inAppWebViewer: InAppWebViewerState | null;
  chaldeaData: ChaldeaDataState;
  chaldeaWarmupRequested: boolean;
  drawerOpen: boolean;
  battleDrawerSlot: HTMLElement | null;
  settingsDrawerSlot: HTMLElement | null;
  mobileSubHeaderStack: MobileSubHeader[];
  automationScreenshotHandler: (() => void) | null;
  setPage: (page: ProductPage) => void;
  setAssistantSubTab: (tab: AssistantSubTab) => void;
  setActiveChatSessionId: (sessionId: string | null) => void;
  startNewChat: () => void;
  openChatSession: (sessionId: string) => void;
  openScheduleTab: () => void;
  setChaldeaRoute: (route: ChaldeaSubRoute) => void;
  navigateToWikiTarget: (target: Omit<PendingWikiTarget, 'nonce'>) => void;
  clearPendingWikiTarget: () => void;
  openAiWithPrompt: (text: string, opts?: { autoSend?: boolean; newChat?: boolean }) => void;
  clearPendingAiPrompt: () => void;
  openInAppWebViewer: (url: string, title?: string) => void;
  closeInAppWebViewer: () => void;
  updateChaldeaData: (patch: Partial<ChaldeaDataState>) => void;
  skipChaldeaStartupDownload: () => void;
  requestChaldeaWarmup: () => void;
  setDrawerOpen: (open: boolean) => void;
  closeDrawer: () => void;
  setBattleDrawerSlot: (slot: HTMLElement | null) => void;
  setSettingsDrawerSlot: (slot: HTMLElement | null) => void;
  pushMobileSubHeader: (entry: MobileSubHeader) => void;
  removeMobileSubHeader: (id: string) => void;
  clearMobileSubHeaders: () => void;
  setAutomationScreenshotHandler: (handler: (() => void) | null) => void;
  resetForPlatform: () => void;
}

export const useShellNavigationStore = create<ShellNavigationState>((set) => ({
  page: isAndroidRuntime() ? 'chaldea' : 'automation',
  assistantSubTab: 'chat',
  activeChatSessionId: null,
  chaldeaRoute: 'servants',
  pendingWikiTarget: null,
  pendingAiPrompt: null,
  inAppWebViewer: null,
  chaldeaData: initialChaldeaData(),
  chaldeaWarmupRequested: false,
  drawerOpen: false,
  battleDrawerSlot: null,
  settingsDrawerSlot: null,
  mobileSubHeaderStack: [],
  automationScreenshotHandler: null,
  setPage: (page) =>
    set((state) => ({
      page,
      // Re-entering assistant from another product tab starts a fresh blank chat by default
      activeChatSessionId:
        page === 'assistant' && state.page !== 'assistant' ? null : state.activeChatSessionId,
      assistantSubTab:
        page === 'assistant' && state.page !== 'assistant' ? 'chat' : state.assistantSubTab,
      mobileSubHeaderStack: page === state.page ? state.mobileSubHeaderStack : [],
    })),
  setAssistantSubTab: (assistantSubTab) => set({ assistantSubTab }),
  setActiveChatSessionId: (activeChatSessionId) => set({ activeChatSessionId }),
  startNewChat: () =>
    set({
      page: 'assistant',
      assistantSubTab: 'chat',
      activeChatSessionId: null,
      drawerOpen: false,
    }),
  openChatSession: (sessionId) =>
    set({
      page: 'assistant',
      assistantSubTab: 'chat',
      activeChatSessionId: sessionId,
      drawerOpen: false,
    }),
  openScheduleTab: () => set({ page: 'assistant', assistantSubTab: 'plans', drawerOpen: false }),
  setChaldeaRoute: (chaldeaRoute) => set({ chaldeaRoute }),
  navigateToWikiTarget: (target) =>
    set((state) => {
      const derivedRoute: ChaldeaSubRoute =
        target.route ??
        (target.detail?.kind === 'craftEssence'
          ? 'craftEssences'
          : target.detail?.kind === 'item'
            ? 'items'
            : target.detail?.kind === 'mysticCode'
              ? 'mysticCodes'
              : target.detail?.kind === 'commandCode'
                ? 'commandCodes'
                : 'servants');
      return {
        page: 'chaldea',
        chaldeaRoute: derivedRoute,
        pendingWikiTarget: { ...target, route: derivedRoute, nonce: Date.now() },
        drawerOpen: false,
        mobileSubHeaderStack: state.page === 'chaldea' ? state.mobileSubHeaderStack : [],
      };
    }),
  clearPendingWikiTarget: () => set({ pendingWikiTarget: null }),
  openAiWithPrompt: (text, opts) =>
    set((state) => ({
      page: 'assistant',
      assistantSubTab: 'chat',
      activeChatSessionId: opts?.newChat ? null : state.activeChatSessionId,
      pendingAiPrompt: { text, autoSend: opts?.autoSend, nonce: Date.now() },
      drawerOpen: false,
      mobileSubHeaderStack: state.page === 'assistant' ? state.mobileSubHeaderStack : [],
    })),
  clearPendingAiPrompt: () => set({ pendingAiPrompt: null }),
  openInAppWebViewer: (url, title) => {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) return;
    const cleanTitle = title?.trim() || undefined;
    if (isTauri()) {
      set({ drawerOpen: false });
      void invoke('fgaa_open_in_app_web_viewer', {
        url: trimmed,
        title: cleanTitle ?? null,
      }).catch(() => {
        set({
          inAppWebViewer: {
            url: trimmed,
            ...(cleanTitle ? { title: cleanTitle } : {}),
            nonce: Date.now(),
          },
          drawerOpen: false,
        });
      });
      return;
    }
    set({
      inAppWebViewer: {
        url: trimmed,
        ...(cleanTitle ? { title: cleanTitle } : {}),
        nonce: Date.now(),
      },
      drawerOpen: false,
    });
  },
  closeInAppWebViewer: () => set({ inAppWebViewer: null }),
  updateChaldeaData: (patch) =>
    set((state) => ({
      chaldeaData: {
        ...state.chaldeaData,
        ...patch,
        readyOnce:
          state.chaldeaData.readyOnce ||
          patch.phase === 'ready' ||
          patch.phase === 'offline' ||
          Boolean(patch.readyOnce),
      },
    })),
  skipChaldeaStartupDownload: () =>
    set((state) => ({
      chaldeaData: {
        ...state.chaldeaData,
        skipped: true,
      },
    })),
  requestChaldeaWarmup: () =>
    set((state) => (state.chaldeaWarmupRequested ? state : { chaldeaWarmupRequested: true })),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  closeDrawer: () => set({ drawerOpen: false }),
  setBattleDrawerSlot: (battleDrawerSlot) => set({ battleDrawerSlot }),
  setSettingsDrawerSlot: (settingsDrawerSlot) => set({ settingsDrawerSlot }),
  pushMobileSubHeader: (entry) =>
    set((state) => {
      const idx = state.mobileSubHeaderStack.findIndex((item) => item.id === entry.id);
      const next =
        idx >= 0
          ? state.mobileSubHeaderStack.map((item, i) => (i === idx ? entry : item))
          : [...state.mobileSubHeaderStack, entry];
      next.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0));
      return { mobileSubHeaderStack: next };
    }),
  removeMobileSubHeader: (id) =>
    set((state) => ({
      mobileSubHeaderStack: state.mobileSubHeaderStack.filter((item) => item.id !== id),
    })),
  clearMobileSubHeaders: () => set({ mobileSubHeaderStack: [] }),
  setAutomationScreenshotHandler: (automationScreenshotHandler) =>
    set({ automationScreenshotHandler }),
  resetForPlatform: () =>
    set({
      page: isAndroidRuntime() ? 'chaldea' : 'automation',
      assistantSubTab: 'chat',
      activeChatSessionId: null,
      drawerOpen: false,
      mobileSubHeaderStack: [],
    }),
}));
