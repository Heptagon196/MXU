import { create } from 'zustand';
import { setLocalizationStartupSyncManagedExternally } from '../chaldea/localization/wikiLocBridge';
import { detectNetworkMetering } from './networkStatus';
import { getDefaultBackgroundUpdateProviders, PROVIDER_COOLDOWN_MS } from './providers';
import {
  BACKGROUND_UPDATE_PROVIDER_GROUPS,
  BACKGROUND_UPDATE_PROVIDER_IDS,
  type BackgroundUpdateGroup,
  type BackgroundUpdateItemState,
  type BackgroundUpdatePreferences,
  type BackgroundUpdateProvider,
  type BackgroundUpdateProviderId,
  type BackgroundUpdateSummary,
  type NetworkMeteringInfo,
} from './types';

const PREFERENCES_STORAGE_KEY = 'fgaa.backgroundUpdates.preferences.v1';

const DEFAULT_PREFERENCES: BackgroundUpdatePreferences = {
  autoDownloadOnUnmetered: true,
  confirmOnMetered: true,
};

const DEFAULT_NETWORK: NetworkMeteringInfo = {
  online: true,
  metered: false,
  transport: 'desktop',
  source: 'fallback',
};

function createInitialItemState(id: BackgroundUpdateProviderId): BackgroundUpdateItemState {
  return {
    id,
    group: BACKGROUND_UPDATE_PROVIDER_GROUPS[id],
    status: 'idle',
    progress: null,
    progressDetail: null,
    summary: null,
    currentVersion: null,
    availableVersion: null,
    itemCount: null,
    estimatedBytes: null,
    requiresManualReview: false,
    reviewReason: null,
    requiresRestart: false,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    errorMessage: null,
  };
}

export function createInitialBackgroundUpdateItems(): Record<
  BackgroundUpdateProviderId,
  BackgroundUpdateItemState
> {
  return {
    chaldea_data: createInitialItemState('chaldea_data'),
    automation_component: createInitialItemState('automation_component'),
    avatar_vision: createInitialItemState('avatar_vision'),
    models_dev: createInitialItemState('models_dev'),
    ugc_collections: createInitialItemState('ugc_collections'),
    ugc_skills: createInitialItemState('ugc_skills'),
    wiki_localization: createInitialItemState('wiki_localization'),
    navigation_ota: createInitialItemState('navigation_ota'),
  };
}

function loadPersistedPreferences(): BackgroundUpdatePreferences {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_PREFERENCES };
    const raw = localStorage.getItem(PREFERENCES_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<BackgroundUpdatePreferences>;
    return {
      autoDownloadOnUnmetered:
        typeof parsed.autoDownloadOnUnmetered === 'boolean'
          ? parsed.autoDownloadOnUnmetered
          : DEFAULT_PREFERENCES.autoDownloadOnUnmetered,
      confirmOnMetered:
        typeof parsed.confirmOnMetered === 'boolean'
          ? parsed.confirmOnMetered
          : DEFAULT_PREFERENCES.confirmOnMetered,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function persistPreferences(prefs: BackgroundUpdatePreferences): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // Ignore storage quota or SSR errors.
  }
}

export function summarizeBackgroundUpdates(
  items: Record<BackgroundUpdateProviderId, BackgroundUpdateItemState>,
): BackgroundUpdateSummary {
  let downloadingCount = 0;
  let progressSum = 0;
  let pendingCount = 0;
  let reviewCount = 0;
  let errorCount = 0;
  let completedCount = 0;
  let corePendingCount = 0;
  let extensionPendingCount = 0;
  let totalEstimatedBytes = 0;

  for (const id of BACKGROUND_UPDATE_PROVIDER_IDS) {
    const item = items[id];
    if (!item) continue;
    const group = item.group ?? BACKGROUND_UPDATE_PROVIDER_GROUPS[id];
    switch (item.status) {
      case 'downloading':
        downloadingCount += 1;
        progressSum +=
          typeof item.progress === 'number' && Number.isFinite(item.progress)
            ? Math.max(0, Math.min(100, item.progress))
            : 0;
        break;
      case 'available':
      case 'awaiting_confirm':
        pendingCount += 1;
        if (group === 'core') {
          corePendingCount += 1;
        } else {
          extensionPendingCount += 1;
        }
        if (
          typeof item.estimatedBytes === 'number' &&
          Number.isFinite(item.estimatedBytes) &&
          item.estimatedBytes > 0
        ) {
          totalEstimatedBytes += item.estimatedBytes;
        }
        break;
      case 'requires_review':
        reviewCount += 1;
        break;
      case 'error':
        errorCount += 1;
        break;
      case 'completed':
        completedCount += 1;
        break;
      default:
        break;
    }
  }

  const averageProgress =
    downloadingCount > 0 ? Math.round(progressSum / downloadingCount) : 0;
  const totalBadgeCount = pendingCount + reviewCount + errorCount;
  const visible =
    downloadingCount > 0 || pendingCount > 0 || reviewCount > 0 || errorCount > 0;

  return {
    visible,
    downloadingCount,
    averageProgress,
    pendingCount,
    reviewCount,
    errorCount,
    completedCount,
    totalBadgeCount,
    corePendingCount,
    extensionPendingCount,
    totalEstimatedBytes,
  };
}

export interface CheckAllUpdatesOptions {
  force?: boolean;
  providers?: BackgroundUpdateProvider[];
  detectNetwork?: () => Promise<NetworkMeteringInfo>;
  now?: () => number;
}

export interface CheckOneUpdateOptions {
  providers?: BackgroundUpdateProvider[];
  detectNetwork?: () => Promise<NetworkMeteringInfo>;
  now?: () => number;
}

export interface DownloadItemOptions {
  provider?: BackgroundUpdateProvider;
  now?: () => number;
}

export interface BackgroundUpdateStoreState {
  items: Record<BackgroundUpdateProviderId, BackgroundUpdateItemState>;
  network: NetworkMeteringInfo;
  modalOpen: boolean;
  preferences: BackgroundUpdatePreferences;
  lastCheckedAt: string | null;
  isCheckingAny: boolean;

  openModal(): void;
  closeModal(): void;
  toggleModal(): void;
  setPreferences(patch: Partial<BackgroundUpdatePreferences>): void;
  dismissCompleted(): void;
  schedulePostBootCheck(delayMs?: number): boolean;
  checkAll(options?: CheckAllUpdatesOptions): Promise<void>;
  checkOne(id: BackgroundUpdateProviderId, options?: CheckOneUpdateOptions): Promise<void>;
  downloadItem(id: BackgroundUpdateProviderId, options?: DownloadItemOptions): Promise<void>;
  downloadAllPending(options?: {
    providers?: BackgroundUpdateProvider[];
    now?: () => number;
  }): Promise<void>;
  resetForTests(): void;
}

let postBootTimer: ReturnType<typeof setTimeout> | null = null;
let postBootScheduled = false;
let activeCheckCount = 0;

// Session provider overrides (used by unit tests and Playwright debug bridge).
const providerOverrides = new Map<BackgroundUpdateProviderId, BackgroundUpdateProvider>();

function resolveProvider(
  id: BackgroundUpdateProviderId,
  explicitProviders?: BackgroundUpdateProvider[],
): BackgroundUpdateProvider | undefined {
  if (explicitProviders) {
    const found = explicitProviders.find((p) => p.id === id);
    if (found) return found;
  }
  const override = providerOverrides.get(id);
  if (override) return override;
  return getDefaultBackgroundUpdateProviders().find((p) => p.id === id);
}

function resolveProviderList(explicitProviders?: BackgroundUpdateProvider[]): BackgroundUpdateProvider[] {
  if (explicitProviders) {
    for (const provider of explicitProviders) {
      providerOverrides.set(provider.id, provider);
    }
    return explicitProviders;
  }
  return BACKGROUND_UPDATE_PROVIDER_IDS.map((id) => resolveProvider(id)!).filter(Boolean);
}

function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export const useBackgroundUpdateStore = create<BackgroundUpdateStoreState>((set, get) => {
  const updateItem = (
    id: BackgroundUpdateProviderId,
    updater: (prev: BackgroundUpdateItemState) => BackgroundUpdateItemState,
  ) => {
    set((state) => ({
      items: {
        ...state.items,
        [id]: updater(state.items[id] ?? createInitialItemState(id)),
      },
    }));
  };

  const runSingleProviderCheck = async (
    provider: BackgroundUpdateProvider,
    network: NetworkMeteringInfo,
    options: { force: boolean; nowMs: number; nowIso: string },
  ): Promise<void> => {
    const currentItem = get().items[provider.id];
    if (currentItem.status === 'downloading') {
      return;
    }

    // Respect provider cooldown unless force === true.
    if (!options.force && currentItem.lastCheckedAt) {
      const lastMs = Date.parse(currentItem.lastCheckedAt);
      if (Number.isFinite(lastMs) && options.nowMs - lastMs < provider.cooldownMs) {
        return;
      }
    }

    updateItem(provider.id, (prev) => ({
      ...prev,
      status: 'checking',
      errorMessage: null,
    }));

    try {
      const res = await provider.check({ force: options.force, network });
      if (!res.hasUpdate) {
        updateItem(provider.id, (prev) => ({
          ...prev,
          status: 'up_to_date',
          progress: null,
          progressDetail: null,
          requiresManualReview: false,
          reviewReason: null,
          errorMessage: null,
          lastCheckedAt: options.nowIso,
          currentVersion: res.currentVersion !== undefined ? res.currentVersion : prev.currentVersion,
          availableVersion: null,
          itemCount: null,
          estimatedBytes: null,
          summary: res.summary !== undefined ? res.summary : prev.summary,
        }));
        return;
      }

      const requiresReview = Boolean(res.requiresManualReview);
      const prefs = get().preferences;

      let nextStatus: BackgroundUpdateItemState['status'];
      let shouldAutoDownload = false;

      if (requiresReview) {
        // Safety rule: updates requiring manual review NEVER auto-apply, even on Wi-Fi/PC.
        nextStatus = 'requires_review';
      } else if (network.metered && prefs.confirmOnMetered) {
        // Metered network rule: pause for explicit user confirmation, NEVER auto-apply.
        nextStatus = 'awaiting_confirm';
      } else if (!network.metered && prefs.autoDownloadOnUnmetered) {
        nextStatus = 'available';
        shouldAutoDownload = true;
      } else {
        nextStatus = 'available';
      }

      updateItem(provider.id, (prev) => ({
        ...prev,
        status: nextStatus,
        progress: null,
        progressDetail: null,
        requiresManualReview: requiresReview,
        reviewReason: res.reviewReason ?? null,
        summary: res.summary ?? null,
        currentVersion: res.currentVersion !== undefined ? res.currentVersion : prev.currentVersion,
        availableVersion: res.availableVersion ?? null,
        itemCount: res.itemCount ?? null,
        estimatedBytes: res.estimatedBytes ?? null,
        lastCheckedAt: options.nowIso,
        errorMessage: null,
      }));

      if (shouldAutoDownload) {
        await get().downloadItem(provider.id, { provider });
      }
    } catch (err) {
      updateItem(provider.id, (prev) => ({
        ...prev,
        status: 'error',
        progress: null,
        progressDetail: null,
        errorMessage: err instanceof Error ? err.message : String(err),
        lastCheckedAt: options.nowIso,
      }));
    }
  };

  return {
    items: createInitialBackgroundUpdateItems(),
    network: { ...DEFAULT_NETWORK },
    modalOpen: false,
    preferences: loadPersistedPreferences(),
    lastCheckedAt: null,
    isCheckingAny: false,

    openModal: () => set({ modalOpen: true }),
    closeModal: () => set({ modalOpen: false }),
    toggleModal: () => set((state) => ({ modalOpen: !state.modalOpen })),

    setPreferences: (patch) =>
      set((state) => {
        const next: BackgroundUpdatePreferences = {
          ...state.preferences,
          ...patch,
        };
        persistPreferences(next);
        return { preferences: next };
      }),

    dismissCompleted: () =>
      set((state) => {
        const nextItems = { ...state.items };
        let changed = false;
        for (const id of BACKGROUND_UPDATE_PROVIDER_IDS) {
          const item = nextItems[id];
          if (item.status === 'completed') {
            changed = true;
            nextItems[id] = {
              ...item,
              status: 'up_to_date',
              progress: null,
              progressDetail: null,
            };
          }
        }
        return changed ? { items: nextItems } : state;
      }),

    schedulePostBootCheck: (delayMs = 6000) => {
      if (postBootScheduled) return false;
      postBootScheduled = true;
      // Coordinate with wikiLocBridge so startup localization sync does not run twice.
      setLocalizationStartupSyncManagedExternally(true);
      postBootTimer = setTimeout(() => {
        postBootTimer = null;
        void get().checkAll();
      }, Math.max(0, delayMs));
      return true;
    },

    checkAll: async (options) => {
      const nowMs = options?.now ? options.now() : Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const detect = options?.detectNetwork ?? detectNetworkMetering;
      const network = await detect();
      set({ network });

      if (!network.online && !options?.force) {
        return;
      }

      const providers = resolveProviderList(options?.providers);
      activeCheckCount += 1;
      set({ isCheckingAny: true });

      try {
        await Promise.allSettled(
          providers.map((provider) =>
            runSingleProviderCheck(provider, network, {
              force: Boolean(options?.force),
              nowMs,
              nowIso,
            }),
          ),
        );
        set({ lastCheckedAt: nowIso });
      } finally {
        activeCheckCount = Math.max(0, activeCheckCount - 1);
        if (activeCheckCount === 0) {
          set({ isCheckingAny: false });
        }
      }
    },

    checkOne: async (id, options) => {
      const nowMs = options?.now ? options.now() : Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const detect = options?.detectNetwork ?? detectNetworkMetering;
      const network = await detect();
      set({ network });

      if (options?.providers) {
        for (const p of options.providers) {
          providerOverrides.set(p.id, p);
        }
      }

      const provider = resolveProvider(id, options?.providers);
      if (!provider) return;

      activeCheckCount += 1;
      set({ isCheckingAny: true });
      try {
        await runSingleProviderCheck(provider, network, {
          force: true,
          nowMs,
          nowIso,
        });
        set({ lastCheckedAt: nowIso });
      } finally {
        activeCheckCount = Math.max(0, activeCheckCount - 1);
        if (activeCheckCount === 0) {
          set({ isCheckingAny: false });
        }
      }
    },

    downloadItem: async (id, options) => {
      const current = get().items[id];
      if (!current) return;
      if (current.status === 'downloading') return;
      // Never auto-apply or blind-download an item requiring manual review.
      if (current.requiresManualReview || current.status === 'requires_review') return;

      const provider = options?.provider ?? resolveProvider(id);
      if (!provider) return;

      updateItem(id, (prev) => ({
        ...prev,
        status: 'downloading',
        progress: 0,
        progressDetail: null,
        requiresRestart: false,
        errorMessage: null,
      }));

      try {
        const result = await provider.apply(
          (progressUpdate) => {
            updateItem(id, (prev) => ({
              ...prev,
              status: 'downloading',
              progress:
                typeof progressUpdate.progress === 'number'
                  ? clampProgress(progressUpdate.progress)
                  : progressUpdate.progress === null
                    ? null
                    : prev.progress,
              progressDetail:
                progressUpdate.detail !== undefined ? progressUpdate.detail : prev.progressDetail,
            }));
          },
          { network: get().network },
        );

        const completedIso = new Date(options?.now ? options.now() : Date.now()).toISOString();
        updateItem(id, (prev) => ({
          ...prev,
          status: 'completed',
          progress: 100,
          progressDetail: null,
          errorMessage: null,
          requiresRestart: Boolean(result?.requiresRestart),
          lastUpdatedAt: completedIso,
          currentVersion:
            result?.currentVersion !== undefined
              ? result.currentVersion
              : (prev.availableVersion ?? prev.currentVersion),
          availableVersion: null,
          estimatedBytes: null,
          summary: result?.summary !== undefined ? result.summary : prev.summary,
        }));
      } catch (err) {
        updateItem(id, (prev) => ({
          ...prev,
          status: 'error',
          progress: null,
          progressDetail: null,
          errorMessage: err instanceof Error ? err.message : String(err),
        }));
      }
    },

    downloadAllPending: async (options) => {
      if (options?.providers) {
        for (const p of options.providers) {
          providerOverrides.set(p.id, p);
        }
      }
      const items = get().items;
      const pendingIds = BACKGROUND_UPDATE_PROVIDER_IDS.filter((id) => {
        const item = items[id];
        return (
          item &&
          !item.requiresManualReview &&
          (item.status === 'available' || item.status === 'awaiting_confirm')
        );
      });

      await Promise.allSettled(
        pendingIds.map((id) =>
          get().downloadItem(id, {
            provider: resolveProvider(id, options?.providers),
            now: options?.now,
          }),
        ),
      );
    },

    resetForTests: () => {
      if (postBootTimer !== null) {
        clearTimeout(postBootTimer);
        postBootTimer = null;
      }
      postBootScheduled = false;
      activeCheckCount = 0;
      providerOverrides.clear();
      setLocalizationStartupSyncManagedExternally(false);
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(PREFERENCES_STORAGE_KEY);
        }
      } catch {
        // Ignore storage errors.
      }
      set({
        items: createInitialBackgroundUpdateItems(),
        network: { ...DEFAULT_NETWORK },
        modalOpen: false,
        preferences: { ...DEFAULT_PREFERENCES },
        lastCheckedAt: null,
        isCheckingAny: false,
      });
    },
  };
});

export interface FgaaBackgroundUpdatesDebugBridge {
  getState: () => BackgroundUpdateStoreState;
  setTestState: (patch: {
    network?: Partial<NetworkMeteringInfo>;
    modalOpen?: boolean;
    preferences?: Partial<BackgroundUpdatePreferences>;
    items?: Partial<Record<BackgroundUpdateProviderId, Partial<BackgroundUpdateItemState>>>;
    lastCheckedAt?: string | null;
    isCheckingAny?: boolean;
  }) => void;
  setMockProviders: (
    handlers: Partial<
      Record<
        BackgroundUpdateProviderId,
        {
          group?: BackgroundUpdateGroup;
          check?: BackgroundUpdateProvider['check'];
          apply?: BackgroundUpdateProvider['apply'];
          cooldownMs?: number;
        }
      >
    > | null,
  ) => void;
  reset: () => void;
}

declare global {
  interface Window {
    __FGAA_BG_UPDATES__?: FgaaBackgroundUpdatesDebugBridge;
  }
}

if (typeof window !== 'undefined') {
  window.__FGAA_BG_UPDATES__ = {
    getState: () => useBackgroundUpdateStore.getState(),
    setTestState: (patch) => {
      useBackgroundUpdateStore.setState((prev) => {
        const nextItems = { ...prev.items };
        if (patch.items) {
          for (const id of BACKGROUND_UPDATE_PROVIDER_IDS) {
            const itemPatch = patch.items[id];
            if (itemPatch) {
              nextItems[id] = {
                ...nextItems[id],
                ...itemPatch,
                id,
                group: itemPatch.group ?? nextItems[id]?.group ?? BACKGROUND_UPDATE_PROVIDER_GROUPS[id],
              };
            }
          }
        }
        return {
          ...prev,
          items: nextItems,
          network: patch.network ? { ...prev.network, ...patch.network } : prev.network,
          modalOpen: patch.modalOpen !== undefined ? patch.modalOpen : prev.modalOpen,
          preferences: patch.preferences
            ? { ...prev.preferences, ...patch.preferences }
            : prev.preferences,
          lastCheckedAt:
            patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : prev.lastCheckedAt,
          isCheckingAny:
            patch.isCheckingAny !== undefined ? patch.isCheckingAny : prev.isCheckingAny,
        };
      });
    },
    setMockProviders: (handlers) => {
      providerOverrides.clear();
      if (!handlers) return;
      for (const id of BACKGROUND_UPDATE_PROVIDER_IDS) {
        const cfg = handlers[id];
        if (!cfg) continue;
        const fallback = getDefaultBackgroundUpdateProviders().find((p) => p.id === id);
        providerOverrides.set(id, {
          id,
          group: cfg.group ?? fallback?.group ?? BACKGROUND_UPDATE_PROVIDER_GROUPS[id],
          cooldownMs: cfg.cooldownMs ?? fallback?.cooldownMs ?? PROVIDER_COOLDOWN_MS[id],
          check: cfg.check ?? fallback?.check ?? (async () => ({ hasUpdate: false })),
          apply: cfg.apply ?? fallback?.apply ?? (async () => ({ updated: true })),
        });
      }
    },
    reset: () => {
      useBackgroundUpdateStore.getState().resetForTests();
    },
  };
}
