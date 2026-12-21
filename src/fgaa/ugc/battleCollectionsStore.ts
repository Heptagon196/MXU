import i18n from 'i18next';
import { create } from 'zustand';
import type { BattleEntry, FgaConfig } from '../battleLibrary';
import { registerBattleDeleteListener, useBattleStore } from '../battleStore';
import {
  ugcCheckGitHubCollectionUpdate,
  ugcLoadCollections,
  ugcSaveCollections,
} from './ugcBridge';
import type {
  BattleCollectionRecord,
  BattleCollectionsDocument,
  CollectionSyncApplyPlan,
  CollectionUpdateCheckResult,
  FetchedGitHubCollection,
  PartyCollectionArchive,
  SubscribedPartyItemState,
  UgcRegion,
} from './types';

function tcol(key: string, fallback: string): string {
  if (!i18n.isInitialized) return fallback;
  const res = i18n.t(key, { ns: 'fgaa', defaultValue: fallback });
  return typeof res === 'string' && res.length > 0 ? res : fallback;
}

export interface BattleCollectionsState {
  loaded: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  revision: string;
  collections: BattleCollectionRecord[];
  activeCollectionId: string | null;
  updatePreviews: Record<string, CollectionUpdateCheckResult>;
  checkingIds: Record<string, boolean>;

  load(): Promise<void>;
  persist(nextCollections: BattleCollectionRecord[]): Promise<void>;
  setActiveCollectionId(id: string | null): void;

  createLocalCollection(input: {
    name: string;
    description?: string;
    region?: UgcRegion | null;
    tags?: string[];
    entryIds?: string[];
    originUrl?: string | null;
  }): Promise<BattleCollectionRecord>;

  updateCollectionMeta(
    id: string,
    patch: Partial<Pick<BattleCollectionRecord, 'name' | 'description' | 'region' | 'tags'>>,
  ): Promise<void>;

  addEntriesToCollection(id: string, entryIds: string[]): Promise<void>;
  removeEntriesFromCollection(
    id: string,
    entryIds: string[],
    deleteFromLibrary?: boolean,
  ): Promise<void>;
  reorderCollectionEntry(id: string, entryId: string, direction: 'up' | 'down'): Promise<void>;
  duplicateCollectionAsLocal(id: string, newName?: string): Promise<BattleCollectionRecord | null>;
  deleteCollection(
    id: string,
    mode: 'dissolve_only' | 'delete_exclusive_entries',
  ): Promise<void>;

  /** Imports a local or Discussions collection archive strictly as a non-subscribable local collection. */
  importCollectionArchive(
    archive: PartyCollectionArchive,
    originUrl?: string | null,
  ): Promise<{ collection: BattleCollectionRecord; importedEntryIds: string[] }>;

  /** Subscribes to a GitHub repository / subfolder collection. Creates isolated local entries. */
  subscribeGitHubCollection(
    fetched: FetchedGitHubCollection,
    discussionUrl?: string | null,
  ): Promise<BattleCollectionRecord>;

  /** Only allowed for kind === 'github_repo_subscription'. */
  checkCollectionUpdate(collectionId: string): Promise<CollectionUpdateCheckResult>;
  checkAllSubscriptionUpdates(): Promise<CollectionUpdateCheckResult[]>;

  applyCollectionUpdate(
    collectionId: string,
    plan: CollectionSyncApplyPlan,
  ): Promise<BattleCollectionRecord>;

  clearUpdatePreview(collectionId: string): void;
  cleanupDeletedEntries(deletedIds: string[]): Promise<void>;
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export const useBattleCollectionsStore = create<BattleCollectionsState>((set, get) => ({
  loaded: false,
  loading: false,
  saving: false,
  error: null,
  revision: '',
  collections: [],
  activeCollectionId: null,
  updatePreviews: {},
  checkingIds: {},

  load: async () => {
    if (get().loading) return;
    set({ loading: true, error: null });
    try {
      const doc = await ugcLoadCollections();
      const existingEntryIds = new Set(
        useBattleStore.getState().library.entries.map((e) => e.id),
      );
      // Only prune if battleStore is unblocked & loaded; otherwise keep intact until battleStore loads
      const shouldPrune = !useBattleStore.getState().blocked && existingEntryIds.size > 0;
      const collections = (doc.collections ?? []).map((col) => {
        if (!shouldPrune) return col;
        const entryIds = col.entryIds.filter((id) => existingEntryIds.has(id));
        if (!col.subscription) return { ...col, entryIds };
        const trackedItems: Record<string, SubscribedPartyItemState> = {};
        for (const [path, item] of Object.entries(col.subscription.trackedItems)) {
          if (existingEntryIds.has(item.entryId)) {
            trackedItems[path] = item;
          }
        }
        return {
          ...col,
          entryIds,
          subscription: { ...col.subscription, trackedItems },
        };
      });
      set({
        loaded: true,
        loading: false,
        revision: doc.revision ?? '',
        collections,
      });
    } catch (error) {
      set({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  persist: async (nextCollections) => {
    set({ saving: true, error: null });
    try {
      const doc: BattleCollectionsDocument = {
        version: 1,
        revision: get().revision,
        collections: nextCollections,
      };
      const res = await ugcSaveCollections({
        expectedRevision: get().revision || null,
        document: doc,
      });
      set({
        collections: nextCollections,
        revision: res.revision,
        saving: false,
        loaded: true,
      });
    } catch (error) {
      set({
        saving: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  },

  setActiveCollectionId: (id) => set({ activeCollectionId: id }),

  createLocalCollection: async (input) => {
    const now = new Date().toISOString();
    const record: BattleCollectionRecord = {
      id: crypto.randomUUID(),
      kind: 'local',
      name: input.name.trim() || tcol('ugc.collections.newCollection', 'New Collection'),
      description: input.description?.trim() ?? '',
      region: input.region ?? null,
      tags: dedupeStrings((input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
      createdAt: now,
      updatedAt: now,
      entryIds: dedupeStrings(input.entryIds ?? []),
      ...(input.originUrl ? { originUrl: input.originUrl } : {}),
    };
    const next = [...get().collections, record];
    await get().persist(next);
    return record;
  },

  updateCollectionMeta: async (id, patch) => {
    const now = new Date().toISOString();
    const next = get().collections.map((col) =>
      col.id === id
        ? {
            ...col,
            ...(patch.name !== undefined ? { name: patch.name.trim() || col.name } : {}),
            ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
            ...(patch.region !== undefined ? { region: patch.region } : {}),
            ...(patch.tags !== undefined
              ? { tags: dedupeStrings(patch.tags.map((t) => t.trim()).filter(Boolean)) }
              : {}),
            updatedAt: now,
          }
        : col,
    );
    await get().persist(next);
  },

  addEntriesToCollection: async (id, entryIds) => {
    if (entryIds.length === 0) return;
    const now = new Date().toISOString();
    const next = get().collections.map((col) =>
      col.id === id
        ? { ...col, entryIds: dedupeStrings([...col.entryIds, ...entryIds]), updatedAt: now }
        : col,
    );
    await get().persist(next);
  },

  removeEntriesFromCollection: async (id, entryIds, deleteFromLibrary = false) => {
    if (entryIds.length === 0) return;
    const removeSet = new Set(entryIds);
    const now = new Date().toISOString();
    const next = get().collections.map((col) => {
      if (col.id !== id) return col;
      const filteredEntryIds = col.entryIds.filter((eid) => !removeSet.has(eid));
      if (!col.subscription) {
        return { ...col, entryIds: filteredEntryIds, updatedAt: now };
      }
      const trackedItems: Record<string, SubscribedPartyItemState> = {};
      for (const [path, item] of Object.entries(col.subscription.trackedItems)) {
        if (!removeSet.has(item.entryId)) trackedItems[path] = item;
      }
      return {
        ...col,
        entryIds: filteredEntryIds,
        updatedAt: now,
        subscription: { ...col.subscription, trackedItems },
      };
    });
    await get().persist(next);
    if (deleteFromLibrary) {
      useBattleStore.getState().removeMany(entryIds);
      await useBattleStore.getState().save();
    }
  },

  reorderCollectionEntry: async (id, entryId, direction) => {
    const col = get().collections.find((c) => c.id === id);
    if (!col) return;
    const idx = col.entryIds.indexOf(entryId);
    if (idx < 0) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= col.entryIds.length) return;
    const reordered = [...col.entryIds];
    [reordered[idx], reordered[targetIdx]] = [reordered[targetIdx], reordered[idx]];
    const now = new Date().toISOString();
    const next = get().collections.map((c) =>
      c.id === id ? { ...c, entryIds: reordered, updatedAt: now } : c,
    );
    await get().persist(next);
  },

  duplicateCollectionAsLocal: async (id, newName) => {
    const source = get().collections.find((c) => c.id === id);
    if (!source) return null;
    const libraryEntries = useBattleStore.getState().library.entries;
    const entryMap = new Map<string, BattleEntry>(libraryEntries.map((e) => [e.id, e]));
    const toAdd = source.entryIds
      .map((eid) => entryMap.get(eid))
      .filter((e): e is BattleEntry => Boolean(e))
      .map((e) => ({ data: e.data }));
    const merged = useBattleStore.getState().applyBatchMerge({ add: toAdd });
    await useBattleStore.getState().save();
    return get().createLocalCollection({
      name: newName?.trim() || `${source.name} (${tcol('ugc.collections.copySuffix', 'Copy')})`,
      description: source.description,
      region: source.region ?? null,
      tags: [...source.tags],
      entryIds: merged.added.map((e) => e.id),
      originUrl: source.originUrl ?? source.subscription?.repoRef.canonicalUrl ?? null,
    });
  },

  deleteCollection: async (id, mode) => {
    const target = get().collections.find((c) => c.id === id);
    if (!target) return;
    const remaining = get().collections.filter((c) => c.id !== id);
    let exclusiveIds: string[] = [];
    if (mode === 'delete_exclusive_entries') {
      const referencedElsewhere = new Set<string>();
      for (const col of remaining) {
        for (const eid of col.entryIds) referencedElsewhere.add(eid);
      }
      exclusiveIds = target.entryIds.filter((eid) => !referencedElsewhere.has(eid));
    }
    const nextPreviews = { ...get().updatePreviews };
    delete nextPreviews[id];
    await get().persist(remaining);
    set({
      activeCollectionId: get().activeCollectionId === id ? null : get().activeCollectionId,
      updatePreviews: nextPreviews,
    });
    if (exclusiveIds.length > 0) {
      useBattleStore.getState().removeMany(exclusiveIds);
      await useBattleStore.getState().save();
    }
  },

  importCollectionArchive: async (archive, originUrl) => {
    const merged = useBattleStore.getState().applyBatchMerge({
      add: archive.entries.map((item) => ({ data: item.data })),
    });
    await useBattleStore.getState().save();
    const importedEntryIds = merged.added.map((e) => e.id);
    // Strictly kind: 'local' — never creates subscription state for archive / Discussions / local imports.
    const collection = await get().createLocalCollection({
      name: archive.meta.name,
      description: archive.meta.description,
      region: archive.meta.region,
      tags: archive.meta.tags,
      entryIds: importedEntryIds,
      originUrl: originUrl ?? null,
    });
    return { collection, importedEntryIds };
  },

  subscribeGitHubCollection: async (fetched, discussionUrl) => {
    const now = new Date().toISOString();
    const merged = useBattleStore.getState().applyBatchMerge({
      add: fetched.items.map((item) => ({ data: item.data })),
    });
    await useBattleStore.getState().save();

    const trackedItems: Record<string, SubscribedPartyItemState> = {};
    const entryIds: string[] = [];
    fetched.items.forEach((item, idx) => {
      const created = merged.added[idx];
      if (!created) return;
      entryIds.push(created.id);
      trackedItems[item.remotePath] = {
        remotePath: item.remotePath,
        entryId: created.id,
        remoteBlobSha: item.remoteBlobSha,
        syncedContentSha256: item.contentSha256,
        detachedByUser: false,
      };
    });

    const record: BattleCollectionRecord = {
      id: crypto.randomUUID(),
      kind: 'github_repo_subscription',
      name: fetched.name || `${fetched.repoRef.owner}/${fetched.repoRef.repo}`,
      description: fetched.description || '',
      region: fetched.region ?? null,
      tags: dedupeStrings(fetched.tags ?? []),
      createdAt: now,
      updatedAt: now,
      entryIds,
      originUrl: discussionUrl ?? fetched.repoRef.canonicalUrl,
      subscription: {
        repoRef: fetched.repoRef,
        discussionUrl: discussionUrl ?? null,
        lastCommitSha: fetched.commitSha,
        lastTreeSha: fetched.treeSha,
        subtreeFingerprint: fetched.subtreeFingerprint,
        etag: fetched.etag,
        lastCheckedAt: now,
        lastSyncedAt: now,
        trackedItems,
      },
    };
    const next = [...get().collections, record];
    await get().persist(next);
    return record;
  },

  checkCollectionUpdate: async (collectionId) => {
    const col = get().collections.find((c) => c.id === collectionId);
    if (!col || col.kind !== 'github_repo_subscription' || !col.subscription) {
      throw new Error(
        `UGC_NOT_A_REPO_SUBSCRIPTION: ${tcol('ugc.collections.notRepoSubscription', '仅 GitHub 仓库/子文件夹订阅合集支持远程更新检测')}`,
      );
    }
    set((s) => ({ checkingIds: { ...s.checkingIds, [collectionId]: true } }));
    try {
      const currentEntries: Record<string, FgaConfig> = {};
      const libEntries = useBattleStore.getState().library.entries;
      const byId = new Map(libEntries.map((e) => [e.id, e.data]));
      for (const tracked of Object.values(col.subscription.trackedItems)) {
        const data = byId.get(tracked.entryId);
        if (data) currentEntries[tracked.entryId] = data;
      }
      const result = await ugcCheckGitHubCollectionUpdate({
        collectionId,
        currentEntries,
      });
      set((s) => ({
        updatePreviews: { ...s.updatePreviews, [collectionId]: result },
      }));
      // If notModified or zero diff, refresh lastCheckedAt/commitSha/etag metadata cleanly
      if (!result.hasUpdates) {
        const next = get().collections.map((c) =>
          c.id === collectionId && c.subscription
            ? {
                ...c,
                subscription: {
                  ...c.subscription,
                  lastCommitSha: result.commitSha || c.subscription.lastCommitSha,
                  lastTreeSha: result.treeSha || c.subscription.lastTreeSha,
                  subtreeFingerprint:
                    result.subtreeFingerprint || c.subscription.subtreeFingerprint,
                  etag: result.etag ?? c.subscription.etag,
                  lastCheckedAt: result.checkedAt,
                },
              }
            : c,
        );
        await get().persist(next);
      }
      return result;
    } finally {
      set((s) => {
        const nextChecking = { ...s.checkingIds };
        delete nextChecking[collectionId];
        return { checkingIds: nextChecking };
      });
    }
  },

  checkAllSubscriptionUpdates: async () => {
    const subscribed = get().collections.filter(
      (c) => c.kind === 'github_repo_subscription' && Boolean(c.subscription),
    );
    const results: CollectionUpdateCheckResult[] = [];
    for (const col of subscribed) {
      try {
        results.push(await get().checkCollectionUpdate(col.id));
      } catch {
        // Continue checking remaining subscriptions; errors stay isolated per collection.
      }
    }
    return results;
  },

  applyCollectionUpdate: async (collectionId, plan) => {
    const col = get().collections.find((c) => c.id === collectionId);
    const preview = get().updatePreviews[collectionId];
    if (!col || col.kind !== 'github_repo_subscription' || !col.subscription) {
      throw new Error('UGC_NOT_A_REPO_SUBSCRIPTION');
    }
    if (!preview) {
      throw new Error('UGC_NO_UPDATE_PREVIEW');
    }

    const addQueue: Array<{ data: FgaConfig; remotePath: string; remoteBlobSha: string; contentSha256: string; attachAsTracked: boolean }> = [];
    const overwriteQueue: Array<{ id: string; data: FgaConfig; remotePath: string; remoteBlobSha: string; contentSha256: string }> = [];
    const removeFromLibIds: string[] = [];

    const nextTracked: Record<string, SubscribedPartyItemState> = {
      ...col.subscription.trackedItems,
    };
    const nextEntryIds = [...col.entryIds];

    const addSelectedSet = new Set(plan.applyAddedPaths);
    for (const item of preview.added) {
      if (!addSelectedSet.has(item.remotePath)) continue;
      addQueue.push({
        data: item.data,
        remotePath: item.remotePath,
        remoteBlobSha: item.remoteBlobSha,
        contentSha256: item.contentSha256,
        attachAsTracked: true,
      });
    }

    const cleanSelectedSet = new Set(plan.applyUpdatedCleanPaths);
    for (const item of preview.updatedClean) {
      if (!cleanSelectedSet.has(item.remotePath)) continue;
      const existing = nextTracked[item.remotePath];
      const targetId = item.entryId ?? existing?.entryId;
      if (targetId) {
        overwriteQueue.push({
          id: targetId,
          data: item.data,
          remotePath: item.remotePath,
          remoteBlobSha: item.remoteBlobSha,
          contentSha256: item.contentSha256,
        });
      }
    }

    for (const item of preview.updatedConflict) {
      const choice = plan.conflictResolutions[item.remotePath] ?? 'keep_local_detach';
      const existing = nextTracked[item.remotePath];
      const targetId = item.entryId ?? existing?.entryId;
      if (choice === 'keep_local_detach') {
        if (existing) {
          nextTracked[item.remotePath] = { ...existing, detachedByUser: true };
        }
      } else if (choice === 'overwrite_with_remote' && targetId) {
        overwriteQueue.push({
          id: targetId,
          data: item.data,
          remotePath: item.remotePath,
          remoteBlobSha: item.remoteBlobSha,
          contentSha256: item.contentSha256,
        });
      } else if (choice === 'save_remote_as_copy') {
        if (existing) {
          nextTracked[item.remotePath] = { ...existing, detachedByUser: true };
        }
        addQueue.push({
          data: {
            ...item.data,
            autoskill_name: `${String(item.data.autoskill_name || item.title)} (${tcol('ugc.collections.remoteNewCopySuffix', 'Remote New')})`,
          },
          remotePath: item.remotePath,
          remoteBlobSha: item.remoteBlobSha,
          contentSha256: item.contentSha256,
          attachAsTracked: false,
        });
      }
    }

    for (const item of preview.removedRemote) {
      const choice =
        plan.removedResolutions[item.remotePath] ?? 'remove_from_collection_keep_local';
      delete nextTracked[item.remotePath];
      const idx = nextEntryIds.indexOf(item.entryId);
      if (idx >= 0) nextEntryIds.splice(idx, 1);
      if (choice === 'delete_local_if_unmodified' && !item.locallyModified) {
        removeFromLibIds.push(item.entryId);
      }
    }

    const batchRes = useBattleStore.getState().applyBatchMerge({
      add: addQueue.map((q) => ({ data: q.data })),
      overwrite: overwriteQueue.map((q) => ({ id: q.id, data: q.data })),
      removeIds: removeFromLibIds,
    });
    await useBattleStore.getState().save();

    addQueue.forEach((q, idx) => {
      const created = batchRes.added[idx];
      if (!created) return;
      nextEntryIds.push(created.id);
      if (q.attachAsTracked) {
        nextTracked[q.remotePath] = {
          remotePath: q.remotePath,
          entryId: created.id,
          remoteBlobSha: q.remoteBlobSha,
          syncedContentSha256: q.contentSha256,
          detachedByUser: false,
        };
      }
    });

    for (const q of overwriteQueue) {
      nextTracked[q.remotePath] = {
        remotePath: q.remotePath,
        entryId: q.id,
        remoteBlobSha: q.remoteBlobSha,
        syncedContentSha256: q.contentSha256,
        detachedByUser: false,
      };
    }

    const now = new Date().toISOString();
    const updatedRecord: BattleCollectionRecord = {
      ...col,
      updatedAt: now,
      entryIds: dedupeStrings(nextEntryIds),
      subscription: {
        ...col.subscription,
        lastCommitSha: preview.commitSha,
        lastTreeSha: preview.treeSha,
        subtreeFingerprint: preview.subtreeFingerprint,
        etag: preview.etag,
        lastCheckedAt: preview.checkedAt,
        lastSyncedAt: now,
        trackedItems: nextTracked,
      },
    };

    const nextCollections = get().collections.map((c) =>
      c.id === collectionId ? updatedRecord : c,
    );
    await get().persist(nextCollections);

    set((s) => {
      const nextPreviews = { ...s.updatePreviews };
      delete nextPreviews[collectionId];
      return { updatePreviews: nextPreviews };
    });

    return updatedRecord;
  },

  clearUpdatePreview: (collectionId) =>
    set((s) => {
      const next = { ...s.updatePreviews };
      delete next[collectionId];
      return { updatePreviews: next };
    }),

  cleanupDeletedEntries: async (deletedIds) => {
    if (deletedIds.length === 0) return;
    const removed = new Set(deletedIds);
    let changed = false;
    const now = new Date().toISOString();
    const next = get().collections.map((col) => {
      const filteredEntryIds = col.entryIds.filter((id) => !removed.has(id));
      let trackedChanged = false;
      let nextSub = col.subscription;
      if (col.subscription) {
        const nextTracked: Record<string, SubscribedPartyItemState> = {};
        for (const [path, item] of Object.entries(col.subscription.trackedItems)) {
          if (removed.has(item.entryId)) {
            trackedChanged = true;
          } else {
            nextTracked[path] = item;
          }
        }
        if (trackedChanged) {
          nextSub = { ...col.subscription, trackedItems: nextTracked };
        }
      }
      if (filteredEntryIds.length !== col.entryIds.length || trackedChanged) {
        changed = true;
        return {
          ...col,
          entryIds: filteredEntryIds,
          updatedAt: now,
          ...(nextSub ? { subscription: nextSub } : {}),
        };
      }
      return col;
    });
    if (changed) {
      await get().persist(next);
    }
  },
}));

// Keep battle-collections.json strictly consistent whenever BattleEntry items are deleted.
registerBattleDeleteListener((deletedIds) => {
  void useBattleCollectionsStore.getState().cleanupDeletedEntries(deletedIds).catch(() => {});
});
