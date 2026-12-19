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

const initialChaldeaData: ChaldeaDataState = {
  phase: 'idle',
  progress: null,
  detail: '',
  mirror: null,
  skipped: false,
  readyOnce: false,
  moduleMissing: false,
};

interface ShellNavigationState {
  page: ProductPage;
  assistantSubTab: AssistantSubTab;
  chaldeaRoute: ChaldeaSubRoute;
  chaldeaData: ChaldeaDataState;
  drawerOpen: boolean;
  drawerContextSlot: HTMLElement | null;
  setPage: (page: ProductPage) => void;
  setAssistantSubTab: (tab: AssistantSubTab) => void;
  openScheduleTab: () => void;
  setChaldeaRoute: (route: ChaldeaSubRoute) => void;
  updateChaldeaData: (patch: Partial<ChaldeaDataState>) => void;
  skipChaldeaStartupDownload: () => void;
  setDrawerOpen: (open: boolean) => void;
  closeDrawer: () => void;
  setDrawerContextSlot: (slot: HTMLElement | null) => void;
  resetForPlatform: () => void;
}

export const useShellNavigationStore = create<ShellNavigationState>((set) => ({
  page: isAndroidRuntime() ? 'chaldea' : 'automation',
  assistantSubTab: 'chat',
  chaldeaRoute: 'servants',
  chaldeaData: initialChaldeaData,
  drawerOpen: false,
  drawerContextSlot: null,
  setPage: (page) => set({ page }),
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
  setDrawerContextSlot: (drawerContextSlot) => set({ drawerContextSlot }),
  resetForPlatform: () =>
    set({
      page: isAndroidRuntime() ? 'chaldea' : 'automation',
      assistantSubTab: 'chat',
      drawerOpen: false,
    }),
}));
