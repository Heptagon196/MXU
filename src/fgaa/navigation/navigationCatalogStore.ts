import { create } from 'zustand';
import {
  listenNavigationCatalogUpdated,
  navCatalogGet,
  navPackInstallFile,
  navPackPreviewFile,
  navPackRemove,
  navPackRollback,
  navPackSelectSource,
  navPackSetEnabled,
} from './navigationPackBridge';
import type {
  NavCatalogConflict,
  NavCatalogEntry,
  NavPackInstallResult,
  NavPackPreviewResult,
  NavigationCatalogSnapshot,
} from './types';

type CatalogListener = (snapshot: NavigationCatalogSnapshot) => void;
const catalogListeners = new Set<CatalogListener>();

export function subscribeNavigationCatalog(listener: CatalogListener): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

function notifyCatalogListeners(snapshot: NavigationCatalogSnapshot): void {
  for (const listener of catalogListeners) {
    try {
      listener(snapshot);
    } catch {
      // Ignore subscriber errors so catalog updates never cascade failures.
    }
  }
}

export interface NavigationCatalogState {
  snapshot: NavigationCatalogSnapshot | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  initialized: boolean;
  lastPreview: NavPackPreviewResult | null;
  hydrate: () => Promise<NavigationCatalogSnapshot | null>;
  refresh: () => Promise<NavigationCatalogSnapshot | null>;
  applySnapshot: (snapshot: NavigationCatalogSnapshot) => void;
  previewFile: (filePath: string) => Promise<NavPackPreviewResult>;
  clearPreview: () => void;
  installFile: (filePath: string, enableAfterInstall?: boolean) => Promise<NavPackInstallResult>;
  setPackEnabled: (packId: string, sha256: string, enabled: boolean) => Promise<NavigationCatalogSnapshot>;
  removePack: (packId: string, sha256: string) => Promise<NavigationCatalogSnapshot>;
  selectSource: (questKey: string, packId: string | null) => Promise<NavigationCatalogSnapshot>;
  rollback: () => Promise<NavigationCatalogSnapshot>;
  getEntryByQuestKey: (questKey: string) => NavCatalogEntry | null;
  getConflictForQuestKey: (questKey: string) => NavCatalogConflict | null;
  getEntriesByRegion: (region: string) => NavCatalogEntry[];
  resetForTests: () => void;
}

let activeUnlisten: (() => void) | null = null;
let listenerStarting: Promise<() => void> | null = null;

export const useNavigationCatalogStore = create<NavigationCatalogState>((set, get) => ({
  snapshot: null,
  loading: false,
  busy: false,
  error: null,
  initialized: false,
  lastPreview: null,

  applySnapshot(snapshot) {
    set({ snapshot, initialized: true, error: null });
    notifyCatalogListeners(snapshot);
  },

  async hydrate() {
    if (get().initialized && get().snapshot) {
      return get().snapshot;
    }
    return get().refresh();
  },

  async refresh() {
    set({ loading: true, error: null });
    try {
      const next = await navCatalogGet();
      set({ snapshot: next, loading: false, initialized: true, error: null });
      notifyCatalogListeners(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ loading: false, error: msg });
      return null;
    }
  },

  async previewFile(filePath) {
    set({ busy: true, error: null });
    try {
      const preview = await navPackPreviewFile(filePath);
      set({ lastPreview: preview, busy: false });
      return preview;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ busy: false, error: msg });
      throw err;
    }
  },

  clearPreview() {
    set({ lastPreview: null });
  },

  async installFile(filePath, enableAfterInstall = true) {
    set({ busy: true, error: null });
    try {
      const res = await navPackInstallFile(filePath, enableAfterInstall);
      if (res.catalog) {
        set({ snapshot: res.catalog, initialized: true, busy: false, lastPreview: null });
        notifyCatalogListeners(res.catalog);
      } else {
        set({ busy: false });
        if (res.status === 'installed' || res.status === 'already_installed') {
          await get().refresh();
        }
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ busy: false, error: msg });
      throw err;
    }
  },

  async setPackEnabled(packId, sha256, enabled) {
    set({ busy: true, error: null });
    try {
      const next = await navPackSetEnabled(packId, sha256, enabled);
      set({ snapshot: next, initialized: true, busy: false });
      notifyCatalogListeners(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ busy: false, error: msg });
      throw err;
    }
  },

  async removePack(packId, sha256) {
    set({ busy: true, error: null });
    try {
      const next = await navPackRemove(packId, sha256);
      set({ snapshot: next, initialized: true, busy: false });
      notifyCatalogListeners(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ busy: false, error: msg });
      throw err;
    }
  },

  async selectSource(questKey, packId) {
    set({ busy: true, error: null });
    try {
      const next = await navPackSelectSource(questKey, packId);
      set({ snapshot: next, initialized: true, busy: false });
      notifyCatalogListeners(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ busy: false, error: msg });
      throw err;
    }
  },

  async rollback() {
    set({ busy: true, error: null });
    try {
      const next = await navPackRollback();
      set({ snapshot: next, initialized: true, busy: false });
      notifyCatalogListeners(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ busy: false, error: msg });
      throw err;
    }
  },

  getEntryByQuestKey(questKey) {
    const snap = get().snapshot;
    if (!snap) return null;
    const normalized = questKey.trim().toUpperCase();
    return snap.entries.find((e) => e.questKey.toUpperCase() === normalized) ?? null;
  },

  getConflictForQuestKey(questKey) {
    const snap = get().snapshot;
    if (!snap) return null;
    const normalized = questKey.trim().toUpperCase();
    return snap.conflicts.find((c) => c.questKey.toUpperCase() === normalized) ?? null;
  },

  getEntriesByRegion(region) {
    const snap = get().snapshot;
    if (!snap) return [];
    const target = region.trim().toLowerCase();
    return snap.entries.filter((e) => String(e.region).toLowerCase() === target);
  },

  resetForTests() {
    if (activeUnlisten) {
      activeUnlisten();
      activeUnlisten = null;
    }
    listenerStarting = null;
    set({
      snapshot: null,
      loading: false,
      busy: false,
      error: null,
      initialized: false,
      lastPreview: null,
    });
  },
}));

/**
 * Starts listening to `navigation-catalog-updated` events from Tauri/WS host.
 * Idempotent: concurrent or repeated calls reuse the same active subscription.
 */
export function startNavigationCatalogEventListener(): Promise<() => void> {
  if (activeUnlisten) {
    return Promise.resolve(activeUnlisten);
  }
  if (listenerStarting) {
    return listenerStarting;
  }
  listenerStarting = listenNavigationCatalogUpdated((snapshot) => {
    useNavigationCatalogStore.getState().applySnapshot(snapshot);
  })
    .then((unlisten) => {
      activeUnlisten = () => {
        unlisten();
        activeUnlisten = null;
      };
      listenerStarting = null;
      return activeUnlisten;
    })
    .catch(() => {
      listenerStarting = null;
      return () => {};
    });
  return listenerStarting;
}
