import { useSyncExternalStore } from 'react';
import { notifySyncDirty } from './sync/syncCoordinator';

export const editorPreferencesStorageKey = 'fgaa.editor-preferences.v1';

export type BattleEditorView = 'stage' | 'laplace';
export type BattleStageTheme = 'default' | 'classic';

export interface EditorPreferences {
  /** Color theme applied to the FGO Battle Stage editor ('default' follows MXU theme; 'classic' uses classic FGA palette). */
  stageTheme: BattleStageTheme;
  /** Preferred battle editor mode: FGAA 'stage' (horizontal tree editor) or Chaldea 'laplace' (vertical simulator). */
  battleEditorView: BattleEditorView;
  /** FGO-style "Skill Use Confirmation" toggle (default false: non-targeted skills cast immediately). */
  skillConfirm: boolean;
}

export const defaultEditorPreferences: EditorPreferences = {
  stageTheme: 'default',
  battleEditorView: 'stage',
  skillConfirm: false,
};

let cachedRaw: string | null | undefined;
let cachedSnapshot: EditorPreferences = defaultEditorPreferences;
const listeners = new Set<() => void>();

function safeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadEditorPreferences(
  storage: Pick<Storage, 'getItem'> | null = safeStorage(),
): EditorPreferences {
  if (!storage) return { ...defaultEditorPreferences };
  try {
    const raw = storage.getItem(editorPreferencesStorageKey);
    if (!raw) return { ...defaultEditorPreferences };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...defaultEditorPreferences };
    }
    const record = parsed as Record<string, unknown>;
    const rawView = record.battleEditorView;
    const legacyClassic = record.classicSkillEditor === true || rawView === 'classic';
    const stageTheme: BattleStageTheme =
      record.stageTheme === 'default' || record.stageTheme === 'classic'
        ? record.stageTheme
        : legacyClassic
          ? 'classic'
          : defaultEditorPreferences.stageTheme;
    const battleEditorView: BattleEditorView =
      rawView === 'laplace' ? 'laplace' : 'stage';
    return {
      stageTheme,
      battleEditorView,
      skillConfirm:
        typeof record.skillConfirm === 'boolean'
          ? record.skillConfirm
          : defaultEditorPreferences.skillConfirm,
    };
  } catch {
    return { ...defaultEditorPreferences };
  }
}

export function saveEditorPreferences(
  next: Partial<EditorPreferences>,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage(),
): EditorPreferences {
  const current = loadEditorPreferences(storage);
  const merged: EditorPreferences = {
    stageTheme:
      next.stageTheme === 'default' || next.stageTheme === 'classic'
        ? next.stageTheme
        : current.stageTheme,
    battleEditorView:
      next.battleEditorView === 'stage' || next.battleEditorView === 'laplace'
        ? next.battleEditorView
        : current.battleEditorView,
    skillConfirm:
      typeof next.skillConfirm === 'boolean' ? next.skillConfirm : current.skillConfirm,
  };
  const serialized = JSON.stringify(merged);
  if (storage) {
    try {
      storage.setItem(editorPreferencesStorageKey, serialized);
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
  }
  cachedRaw = serialized;
  cachedSnapshot = merged;
  for (const listener of listeners) listener();
  notifySyncDirty('global_settings');
  return merged;
}

function getSnapshot(): EditorPreferences {
  const storage = safeStorage();
  const raw = storage ? storage.getItem(editorPreferencesStorageKey) : null;
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedSnapshot = loadEditorPreferences(storage);
  }
  return cachedSnapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === editorPreferencesStorageKey) {
      cachedRaw = undefined;
      listener();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
    }
  };
}

export function useEditorPreferences(): [
  EditorPreferences,
  (patch: Partial<EditorPreferences>) => void,
] {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, () => defaultEditorPreferences);
  return [prefs, (patch) => void saveEditorPreferences(patch)];
}
