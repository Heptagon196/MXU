import type { SyncObjectCategory } from './types';

// ============================================================================
// Sync Dirty Bus (stores call notifySyncDirty without pulling syncCoordinator)
// ============================================================================

type DirtyListener = (category: SyncObjectCategory) => void;
const dirtyListeners = new Set<DirtyListener>();

export function notifySyncDirty(category: SyncObjectCategory): void {
  for (const listener of dirtyListeners) {
    try {
      listener(category);
    } catch {
      // Never block store saves on sync listener errors.
    }
  }
}

export function subscribeSyncDirty(listener: DirtyListener): () => void {
  dirtyListeners.add(listener);
  return () => {
    dirtyListeners.delete(listener);
  };
}
