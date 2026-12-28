import { create } from 'zustand';
import { nativeDocument, nativeStorage } from './nativeStorage';
import { notifySyncDirty } from './sync/syncDirtyBus';
import {
  loadLibrary,
  saveLibrary,
  updateEntry,
  validateFga,
  decodeLibrary,
  libraryKey,
  type BattleEntry,
  type BattleLibrary,
  type FgaConfig,
} from './battleLibrary';
import type {
  BattleStoreBatchMergeOps,
  BattleStoreBatchMergeResult,
} from './ugc/types';

type BattleDeleteListener = (deletedIds: string[]) => void;
const battleDeleteListeners = new Set<BattleDeleteListener>();

export function registerBattleDeleteListener(listener: BattleDeleteListener): () => void {
  battleDeleteListeners.add(listener);
  return () => {
    battleDeleteListeners.delete(listener);
  };
}

function notifyBattleEntriesDeleted(deletedIds: string[]): void {
  if (deletedIds.length === 0) return;
  for (const listener of battleDeleteListeners) {
    try {
      listener([...deletedIds]);
    } catch {
      // Never block battle deletion on secondary listener errors.
    }
  }
}

/**
 * Reconciles an externally updated `battle-library.json` from disk against the current in-memory
 * store (Issue #24):
 * - When `dirty === false`, adopts the fresh disk library directly.
 * - When `dirty === true`, preserves locally modified or newly added unsaved entries while
 *   merging external disk updates for entries the user has not locally modified.
 */
export function reconcileDiskBattleLibrary(
  current: BattleLibrary,
  baseline: BattleLibrary,
  disk: BattleLibrary,
  dirty: boolean,
): BattleLibrary {
  if (!dirty) {
    return disk;
  }
  const baselineJson = new Map(baseline.entries.map((entry) => [entry.id, JSON.stringify(entry.data)]));
  const currentById = new Map(current.entries.map((entry) => [entry.id, entry]));
  const merged: BattleEntry[] = [];
  const includedIds = new Set<string>();

  for (const diskEntry of disk.entries) {
    const baseStr = baselineJson.get(diskEntry.id);
    const diskStr = JSON.stringify(diskEntry.data);
    const localEntry = currentById.get(diskEntry.id);

    if (localEntry) {
      const localStr = JSON.stringify(localEntry.data);
      const locallyModified = baseStr === undefined || localStr !== baseStr;
      merged.push(locallyModified ? localEntry : diskEntry);
      includedIds.add(diskEntry.id);
    } else if (baseStr !== undefined && baseStr === diskStr) {
      // User deleted this entry locally and disk has not modified it externally -> keep deleted.
      continue;
    } else {
      // Entry was newly added or externally updated on disk -> include fresh disk entry.
      merged.push(diskEntry);
      includedIds.add(diskEntry.id);
    }
  }

  for (const localEntry of current.entries) {
    if (includedIds.has(localEntry.id)) continue;
    const baseStr = baselineJson.get(localEntry.id);
    const localStr = JSON.stringify(localEntry.data);
    // Keep unsaved newly added entries or entries that were locally edited before external removal.
    if (baseStr === undefined || localStr !== baseStr) {
      merged.push(localEntry);
      includedIds.add(localEntry.id);
    }
  }

  return { version: 1, entries: merged };
}

interface BattleState {
  library: BattleLibrary;
  diskBaseline: BattleLibrary;
  selectedId: string | null;
  dirty: boolean;
  error: string | null;
  blocked: boolean;
  undoStacks: Record<string, FgaConfig[]>;
  redoStacks: Record<string, FgaConfig[]>;
  select(id: string): void;
  add(data: FgaConfig): void;
  remove(id: string): void;
  removeMany(ids: string[]): void;
  update(changes: FgaConfig): void;
  saving: boolean;
  loading: boolean;
  recoveryDraft: BattleLibrary | null;
  restoreDraft(): void;
  save(): Promise<void>;
  retry(): Promise<void>;
  reloadFromDiskIfChanged(): Promise<boolean>;
  exportForSync(): BattleLibrary;
  applySyncedLibrary(next: BattleLibrary): Promise<void>;
  applyBatchMerge(ops: BattleStoreBatchMergeOps): BattleStoreBatchMergeResult;
  undo(): void;
  redo(): void;
}
function read() {
  try {
    return { library: loadLibrary(localStorage), error: null, blocked: false };
  } catch (error) {
    return { library: { version: 1 as const, entries: [] }, error: String(error), blocked: true };
  }
}
export interface DiskBattleReloaderDeps {
  isEnabled: () => boolean;
  readRaw: () => Promise<string | null>;
  isLoaded: () => boolean;
  currentRevision: () => string | null;
  adoptRevision: (raw: string | null) => void;
  getMutationEpoch: () => number;
  getState: () => {
    loading: boolean;
    saving: boolean;
    library: BattleLibrary;
    diskBaseline: BattleLibrary;
    selectedId: string | null;
    dirty: boolean;
  };
  applyState: (next: {
    library: BattleLibrary;
    diskBaseline: BattleLibrary;
    selectedId: string | null;
    blocked: boolean;
    error: string | null;
  }) => void;
}

/**
 * Single-flight, epoch-guarded disk reloader for `battle-library.json` (Issue #24).
 * Prevents concurrent `readRaw()` calls and ensures a stale pre-save read can never
 * overwrite a concurrent `save()`, `applySyncedLibrary()`, or `retry()` mutation.
 */
export function createDiskBattleReloader(deps: DiskBattleReloaderDeps): () => Promise<boolean> {
  let activeReload: Promise<boolean> | null = null;

  return () => {
    if (activeReload) {
      return activeReload;
    }
    const initial = deps.getState();
    if (!deps.isEnabled() || initial.loading || initial.saving) {
      return Promise.resolve(false);
    }
    const expectedEpoch = deps.getMutationEpoch();
    const expectedRevision = deps.currentRevision();
    const wasLoaded = deps.isLoaded();

    let run: Promise<boolean> | undefined;
    run = (async () => {
      try {
        const source = await deps.readRaw();
        const current = deps.getState();
        if (
          current.loading ||
          current.saving ||
          deps.getMutationEpoch() !== expectedEpoch ||
          deps.currentRevision() !== expectedRevision
        ) {
          return false;
        }
        if (wasLoaded && source === expectedRevision) {
          return false;
        }
        const diskLibrary: BattleLibrary =
          source === null ? { version: 1 as const, entries: [] } : decodeLibrary(source);
        const nextLibrary = reconcileDiskBattleLibrary(
          current.library,
          current.diskBaseline,
          diskLibrary,
          current.dirty,
        );
        deps.adoptRevision(source);
        const prevSelected = current.selectedId;
        const stillExists =
          prevSelected !== null && nextLibrary.entries.some((entry) => entry.id === prevSelected);
        deps.applyState({
          library: nextLibrary,
          diskBaseline: diskLibrary,
          selectedId: stillExists ? prevSelected : (nextLibrary.entries[0]?.id ?? null),
          blocked: false,
          error: null,
        });
        return true;
      } catch {
        return false;
      } finally {
        if (activeReload === run) {
          activeReload = null;
        }
      }
    })();

    activeReload = run;
    return run;
  };
}

const repository = nativeDocument('library');
let battleMutationEpoch = 0;
const bumpBattleMutationEpoch = () => {
  battleMutationEpoch += 1;
};
const initial = nativeStorage
  ? { library: { version: 1 as const, entries: [] }, error: null, blocked: true }
  : read();
export const useBattleStore = create<BattleState>((set, get) => ({
  ...initial,
  diskBaseline: initial.library,
  selectedId: initial.library.entries[0]?.id ?? null,
  dirty: false,
  saving: false,
  loading: false,
  recoveryDraft: null,
  restoreDraft: () => {
    const { recoveryDraft, library, blocked, loading } = get();
    if (!recoveryDraft || blocked || loading) return;
    const entries = recoveryDraft.entries.map((entry) => ({ ...entry, id: crypto.randomUUID() }));
    set({
      library: { version: 1, entries: [...library.entries, ...entries] },
      selectedId: entries[0]?.id ?? get().selectedId,
      recoveryDraft: null,
      dirty: true,
    });
  },
  undoStacks: {},
  redoStacks: {},
  select: (id) => set({ selectedId: id }),
  add: (data) => {
    if (get().blocked) return;
    const entry = { id: crypto.randomUUID(), data: validateFga(data) };
    set({
      library: { version: 1, entries: [...get().library.entries, entry] },
      selectedId: entry.id,
      dirty: true,
    });
  },
  update: (changes) => {
    const { selectedId, library, blocked } = get();
    if (!selectedId || blocked) return;
    const previous = library.entries.find((entry) => entry.id === selectedId)!.data;
    set({
      library: updateEntry(library, selectedId, changes),
      dirty: true,
      undoStacks: {
        ...get().undoStacks,
        [selectedId]: [...(get().undoStacks[selectedId] ?? []), previous].slice(-100),
      },
      redoStacks: { ...get().redoStacks, [selectedId]: [] },
    });
  },
  remove: (id) => get().removeMany([id]),
  removeMany: (ids) => {
    const { library, selectedId, blocked, loading, saving, undoStacks, redoStacks } = get();
    if (blocked || loading || saving) return;
    const deleting = new Set(ids);
    const index = library.entries.findIndex((entry) => deleting.has(entry.id));
    if (index < 0) return;
    const removedIds = library.entries
      .filter((entry) => deleting.has(entry.id))
      .map((entry) => entry.id);
    const entries = library.entries.filter((entry) => !deleting.has(entry.id));
    const nextUndo = { ...undoStacks };
    const nextRedo = { ...redoStacks };
    for (const id of deleting) {
      delete nextUndo[id];
      delete nextRedo[id];
    }
    set({
      library: { version: 1, entries },
      selectedId:
        selectedId !== null && deleting.has(selectedId)
          ? (entries[Math.min(index, entries.length - 1)]?.id ?? null)
          : selectedId,
      undoStacks: nextUndo,
      redoStacks: nextRedo,
      dirty: true,
    });
    notifyBattleEntriesDeleted(removedIds);
  },
  undo: () => {
    const { selectedId, library, undoStacks, redoStacks } = get();
    if (get().blocked || !selectedId || !undoStacks[selectedId]?.length) return;
    const previous = undoStacks[selectedId][undoStacks[selectedId].length - 1];
    const current = library.entries.find((entry) => entry.id === selectedId)!.data;
    set({
      library: {
        version: 1,
        entries: library.entries.map((entry) =>
          entry.id === selectedId ? { ...entry, data: previous } : entry,
        ),
      },
      dirty: true,
      undoStacks: { ...undoStacks, [selectedId]: undoStacks[selectedId].slice(0, -1) },
      redoStacks: { ...redoStacks, [selectedId]: [...(redoStacks[selectedId] ?? []), current] },
    });
  },
  redo: () => {
    const { selectedId, library, undoStacks, redoStacks } = get();
    if (get().blocked || !selectedId || !redoStacks[selectedId]?.length) return;
    const next = redoStacks[selectedId][redoStacks[selectedId].length - 1];
    const current = library.entries.find((entry) => entry.id === selectedId)!.data;
    set({
      library: {
        version: 1,
        entries: library.entries.map((entry) =>
          entry.id === selectedId ? { ...entry, data: next } : entry,
        ),
      },
      dirty: true,
      redoStacks: { ...redoStacks, [selectedId]: redoStacks[selectedId].slice(0, -1) },
      undoStacks: { ...undoStacks, [selectedId]: [...(undoStacks[selectedId] ?? []), current] },
    });
  },
  save: async () => {
    if (get().blocked || get().saving) return;
    bumpBattleMutationEpoch();
    const library = get().library;
    set({ saving: true });
    try {
      if (nativeStorage) {
        const source = JSON.stringify(library);
        decodeLibrary(source);
        await repository.save(source);
      } else saveLibrary(localStorage, library);
      bumpBattleMutationEpoch();
      set({
        dirty: get().library !== library,
        diskBaseline: library,
        error: null,
      });
      notifySyncDirty('battle');
    } catch (error) {
      set({ error: String(error) });
    } finally {
      set({ saving: false });
    }
  },
  reloadFromDiskIfChanged: createDiskBattleReloader({
    isEnabled: () => nativeStorage,
    readRaw: () => repository.readRaw(),
    isLoaded: () => repository.isLoaded(),
    currentRevision: () => repository.currentRevision(),
    adoptRevision: (raw) => repository.adoptRevision(raw),
    getMutationEpoch: () => battleMutationEpoch,
    getState: () => get(),
    applyState: (next) => set(next),
  }),
  retry: async () => {
    if (get().loading || get().saving) return;
    bumpBattleMutationEpoch();
    const previous = get();
    set({ loading: true, blocked: true });
    try {
      const state = nativeStorage
        ? {
            library: await repository.load(
              () => localStorage.getItem(libraryKey),
              (source) =>
                source === null ? { version: 1 as const, entries: [] } : decodeLibrary(source),
            ),
            blocked: false,
            error: null,
          }
        : read();
      if (state.blocked) {
        set({ blocked: true, error: state.error });
        return;
      }
      bumpBattleMutationEpoch();
      const recoveryDraft = previous.dirty
        ? {
            version: 1 as const,
            entries: [...(previous.recoveryDraft?.entries ?? []), ...previous.library.entries].map(
              (entry) => ({ ...entry, id: crypto.randomUUID() }),
            ),
          }
        : previous.recoveryDraft;
      set({
        ...state,
        diskBaseline: state.library,
        selectedId: state.library.entries[0]?.id ?? null,
        dirty: false,
        undoStacks: {},
        redoStacks: {},
        recoveryDraft,
      });
    } catch (error) {
      set({ blocked: true, error: String(error) });
    } finally {
      set({ loading: false });
    }
  },
  exportForSync: () => {
    const lib = get().library;
    return {
      version: 1 as const,
      entries: lib.entries.map((entry) => ({
        id: entry.id,
        data: validateFga(entry.data),
      })),
    };
  },
  applyBatchMerge: (ops) => {
    const { library, selectedId, blocked, undoStacks, redoStacks } = get();
    if (blocked) {
      throw new Error('battleStoreBlocked');
    }
    const nextUndo: Record<string, FgaConfig[]> = { ...undoStacks };
    const nextRedo: Record<string, FgaConfig[]> = { ...redoStacks };
    const overwriteMap = new Map<string, FgaConfig>();
    for (const item of ops.overwrite ?? []) {
      overwriteMap.set(item.id, validateFga(item.data));
    }
    const removeSet = new Set<string>(ops.removeIds ?? []);

    const overwrittenIds: string[] = [];
    const removedIds: string[] = [];
    let entries: BattleEntry[] = [];

    for (const entry of library.entries) {
      if (removeSet.has(entry.id)) {
        removedIds.push(entry.id);
        delete nextUndo[entry.id];
        delete nextRedo[entry.id];
        continue;
      }
      const nextData = overwriteMap.get(entry.id);
      if (nextData) {
        nextUndo[entry.id] = [...(nextUndo[entry.id] ?? []), entry.data].slice(-100);
        nextRedo[entry.id] = [];
        overwrittenIds.push(entry.id);
        entries.push({ id: entry.id, data: nextData });
      } else {
        entries.push(entry);
      }
    }

    const existingIds = new Set(entries.map((e) => e.id));
    const added: BattleEntry[] = [];
    for (const item of ops.add ?? []) {
      let id = item.id && !existingIds.has(item.id) ? item.id : crypto.randomUUID();
      while (existingIds.has(id)) {
        id = crypto.randomUUID();
      }
      const entry: BattleEntry = { id, data: validateFga(item.data) };
      existingIds.add(id);
      added.push(entry);
      entries.push(entry);
    }

    const nextSelectedId =
      selectedId !== null && entries.some((e) => e.id === selectedId)
        ? selectedId
        : (added[0]?.id ?? entries[0]?.id ?? null);

    set({
      library: { version: 1, entries },
      selectedId: nextSelectedId,
      undoStacks: nextUndo,
      redoStacks: nextRedo,
      dirty: true,
    });
    notifyBattleEntriesDeleted(removedIds);
    return { added, overwrittenIds, removedIds };
  },
  applySyncedLibrary: async (next) => {
    bumpBattleMutationEpoch();
    const validated: BattleLibrary = {
      version: 1,
      entries: next.entries.map((entry) => ({
        id: entry.id,
        data: validateFga(entry.data),
      })),
    };
    const source = JSON.stringify(validated);
    decodeLibrary(source);
    if (nativeStorage) {
      await repository.save(source);
    } else {
      saveLibrary(localStorage, validated);
    }
    bumpBattleMutationEpoch();
    const prevSelected = get().selectedId;
    const stillExists = prevSelected !== null && validated.entries.some((e) => e.id === prevSelected);
    set({
      library: validated,
      diskBaseline: validated,
      selectedId: stillExists ? prevSelected : (validated.entries[0]?.id ?? null),
      dirty: false,
      blocked: false,
      error: null,
    });
  },
}));
if (nativeStorage) void useBattleStore.getState().retry();
