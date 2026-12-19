import { create } from 'zustand';

export type ProductPage = 'chaldea' | 'automation' | 'battle' | 'assistant' | 'logs' | 'settings';
export type AssistantSubTab = 'chat' | 'plans' | 'tasks';
export type ChaldeaSubRoute = 'servants' | 'craftEssences' | 'items' | 'mysticCodes' | 'laplace';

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

export interface MobileSubHeader {
  id: string;
  depth?: number;
  title: string;
  onBack: () => void;
  rightAction?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
  };
}

interface ShellNavigationState {
  page: ProductPage;
  assistantSubTab: AssistantSubTab;
  chaldeaRoute: ChaldeaSubRoute;
  chaldeaData: ChaldeaDataState;
  drawerOpen: boolean;
  battleDrawerSlot: HTMLElement | null;
  settingsDrawerSlot: HTMLElement | null;
  mobileSubHeaderStack: MobileSubHeader[];
  setPage: (page: ProductPage) => void;
  setAssistantSubTab: (tab: AssistantSubTab) => void;
  openScheduleTab: () => void;
  setChaldeaRoute: (route: ChaldeaSubRoute) => void;
  updateChaldeaData: (patch: Partial<ChaldeaDataState>) => void;
  skipChaldeaStartupDownload: () => void;
  setDrawerOpen: (open: boolean) => void;
  closeDrawer: () => void;
  setBattleDrawerSlot: (slot: HTMLElement | null) => void;
  setSettingsDrawerSlot: (slot: HTMLElement | null) => void;
  pushMobileSubHeader: (entry: MobileSubHeader) => void;
  removeMobileSubHeader: (id: string) => void;
  clearMobileSubHeaders: () => void;
  resetForPlatform: () => void;
}

export const useShellNavigationStore = create<ShellNavigationState>((set) => ({
  page: isAndroidRuntime() ? 'chaldea' : 'automation',
  assistantSubTab: 'chat',
  chaldeaRoute: 'servants',
  chaldeaData: initialChaldeaData(),
  drawerOpen: false,
  battleDrawerSlot: null,
  settingsDrawerSlot: null,
  mobileSubHeaderStack: [],
  setPage: (page) =>
    set((state) => ({
      page,
      mobileSubHeaderStack: page === state.page ? state.mobileSubHeaderStack : [],
    })),
  setAssistantSubTab: (assistantSubTab) => set({ assistantSubTab }),
  openScheduleTab: () => set({ page: 'assistant', assistantSubTab: 'plans', drawerOpen: false }),
  setChaldeaRoute: (chaldeaRoute) => set({ chaldeaRoute }),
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
  resetForPlatform: () =>
    set({
      page: isAndroidRuntime() ? 'chaldea' : 'automation',
      assistantSubTab: 'chat',
      drawerOpen: false,
      mobileSubHeaderStack: [],
    }),
}));
