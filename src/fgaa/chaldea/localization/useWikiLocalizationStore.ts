import { create } from 'zustand';
import {
  createDefaultWikiLocalizationConfig,
  createEmptyMergedIndex,
  detectMeteredOrCellularNetwork,
  getWikiLocConfig,
  getWikiLocMergedIndex,
  resolveServantLocalization,
  saveWikiLocConfig,
  saveWikiLocManualField,
  setServantLocOverride,
  syncAllLocalizationRepos,
} from './wikiLocBridge';
import type {
  LocalizationBatchSyncSummary,
  LocalizationManualEntityKind,
  ResolvedServantLocalization,
  ServantLocalizationOverride,
  WikiLocalizationConfigDocument,
  WikiLocalizationMergedIndex,
} from './types';

export interface WikiLocalizationStoreState {
  config: WikiLocalizationConfigDocument;
  configLoaded: boolean;
  mergedIndex: WikiLocalizationMergedIndex;
  resolvedBySvtId: Record<number, ResolvedServantLocalization>;
  syncing: boolean;
  lastBatchSummary: LocalizationBatchSyncSummary | null;
  pendingUpdateCount: number;

  loadConfig(): Promise<WikiLocalizationConfigDocument>;
  saveConfig(config: WikiLocalizationConfigDocument): Promise<WikiLocalizationConfigDocument>;
  loadMergedIndex(): Promise<WikiLocalizationMergedIndex>;
  resolveServant(svtId: number, force?: boolean): Promise<ResolvedServantLocalization>;
  setServantOverride(
    svtId: number,
    override: ServantLocalizationOverride,
  ): Promise<WikiLocalizationConfigDocument>;
  saveManualField(
    kind: LocalizationManualEntityKind,
    id: number,
    fieldKey: string,
    text: string | null,
  ): Promise<ResolvedServantLocalization>;
  syncAll(
    trigger?: 'manual' | 'startup' | 'post_chaldea_sync',
    options?: { isMeteredOrCellular?: boolean },
  ): Promise<LocalizationBatchSyncSummary>;
  invalidateServant(svtId: number): void;
  invalidateAllResolved(): void;
  resetForTests(): void;
}

const inFlightResolve = new Map<number, Promise<ResolvedServantLocalization>>();

export const useWikiLocalizationStore = create<WikiLocalizationStoreState>((set, get) => ({
  config: createDefaultWikiLocalizationConfig(),
  configLoaded: false,
  mergedIndex: createEmptyMergedIndex(),
  resolvedBySvtId: {},
  syncing: false,
  lastBatchSummary: null,
  pendingUpdateCount: 0,

  loadConfig: async () => {
    const config = await getWikiLocConfig();
    set({ config, configLoaded: true });
    return config;
  },

  saveConfig: async (nextConfig) => {
    const saved = await saveWikiLocConfig(nextConfig);
    // Priority / enabled changes may affect resolved servants, so clear resolved cache.
    set({ config: saved, configLoaded: true, resolvedBySvtId: {} });
    void get().loadMergedIndex().catch(() => {});
    return saved;
  },

  loadMergedIndex: async () => {
    const mergedIndex = await getWikiLocMergedIndex();
    set({ mergedIndex });
    return mergedIndex;
  },

  resolveServant: async (svtId, force = false) => {
    const cached = get().resolvedBySvtId[svtId];
    if (cached && !force) return cached;

    const existing = inFlightResolve.get(svtId);
    if (existing && !force) return existing;

    const task = resolveServantLocalization(svtId)
      .then((resolved) => {
        set((state) => ({
          resolvedBySvtId: {
            ...state.resolvedBySvtId,
            [svtId]: resolved,
          },
        }));
        return resolved;
      })
      .finally(() => {
        if (inFlightResolve.get(svtId) === task) {
          inFlightResolve.delete(svtId);
        }
      });

    inFlightResolve.set(svtId, task);
    return task;
  },

  setServantOverride: async (svtId, override) => {
    const config = await setServantLocOverride(svtId, override);
    set((state) => {
      const nextResolved = { ...state.resolvedBySvtId };
      delete nextResolved[svtId];
      return { config, configLoaded: true, resolvedBySvtId: nextResolved };
    });
    await get().resolveServant(svtId, true).catch(() => {});
    return config;
  },

  saveManualField: async (kind, id, fieldKey, text) => {
    const resolved = await saveWikiLocManualField(kind, id, fieldKey, text);
    if (kind === 'servant') {
      set((state) => ({
        resolvedBySvtId: {
          ...state.resolvedBySvtId,
          [id]: resolved,
        },
      }));
    }
    void get().loadMergedIndex().catch(() => {});
    return resolved;
  },

  syncAll: async (trigger = 'manual', options) => {
    set({ syncing: true });
    try {
      const summary = await syncAllLocalizationRepos({
        trigger,
        isMeteredOrCellular: options?.isMeteredOrCellular ?? detectMeteredOrCellularNetwork(),
      });
      const pendingUpdateCount =
        summary.pendingNotificationRepos +
        (summary.totalAddedServants + summary.totalUpdatedServants > 0 ? 1 : 0);
      set({
        lastBatchSummary: summary,
        pendingUpdateCount,
        resolvedBySvtId: {},
      });
      await Promise.all([
        getWikiLocConfig()
          .then((config) => set({ config, configLoaded: true }))
          .catch(() => {}),
        getWikiLocMergedIndex()
          .then((mergedIndex) => set({ mergedIndex }))
          .catch(() => {}),
      ]);
      return summary;
    } finally {
      set({ syncing: false });
    }
  },

  invalidateServant: (svtId) => {
    inFlightResolve.delete(svtId);
    set((state) => {
      if (!(svtId in state.resolvedBySvtId)) return state;
      const nextResolved = { ...state.resolvedBySvtId };
      delete nextResolved[svtId];
      return { resolvedBySvtId: nextResolved };
    });
  },

  invalidateAllResolved: () => {
    inFlightResolve.clear();
    set({ resolvedBySvtId: {} });
  },

  resetForTests: () => {
    inFlightResolve.clear();
    set({
      config: createDefaultWikiLocalizationConfig(),
      configLoaded: false,
      mergedIndex: createEmptyMergedIndex(),
      resolvedBySvtId: {},
      syncing: false,
      lastBatchSummary: null,
      pendingUpdateCount: 0,
    });
  },
}));
