import { create } from 'zustand';
import { nativeDocument, nativeStorage } from './nativeStorage';
import {
  loadLibrary,
  saveLibrary,
  updateEntry,
  validateFga,
  decodeLibrary,
  libraryKey,
  type BattleLibrary,
  type FgaConfig,
} from './battleLibrary';

interface BattleState {
  library: BattleLibrary;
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
const repository = nativeDocument('library');
const initial = nativeStorage
  ? { library: { version: 1 as const, entries: [] }, error: null, blocked: true }
  : read();
export const useBattleStore = create<BattleState>((set, get) => ({
  ...initial,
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
    const library = get().library;
    set({ saving: true });
    try {
      if (nativeStorage) {
        const source = JSON.stringify(library);
        decodeLibrary(source);
        await repository.save(source);
      } else saveLibrary(localStorage, library);
      set({ dirty: get().library !== library, error: null });
    } catch (error) {
      set({ error: String(error) });
    } finally {
      set({ saving: false });
    }
  },
  retry: async () => {
    if (get().loading || get().saving) return;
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
}));
if (nativeStorage) void useBattleStore.getState().retry();
