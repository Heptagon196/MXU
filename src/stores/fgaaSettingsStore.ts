import { create } from 'zustand';
import { nativeDocument, nativeStorage } from '@/fgaa/nativeStorage';
import { notifySyncDirty } from '@/fgaa/sync/syncCoordinator';
import {
  globalDefaults,
  loadGlobalsDocument,
  resolveGlobalsForServer,
  saveGlobalsDocument,
  serializeGlobalsDocument,
  settingsKey,
  validateGlobals,
  validateServerOverrides,
  type GlobalServerOverrides,
  type GlobalSettingServer,
  type GlobalSettings,
  type GlobalSettingsOverride,
} from '@/fgaa/globalSettings';
function read() {
  try {
    const doc = loadGlobalsDocument(localStorage);
    return { values: doc.values, serverOverrides: doc.serverOverrides ?? {}, blocked: false };
  } catch {
    return { values: { ...globalDefaults }, serverOverrides: {} as GlobalServerOverrides, blocked: true };
  }
}
interface State {
  values: GlobalSettings;
  serverOverrides: GlobalServerOverrides;
  blocked: boolean;
  saving: boolean;
  loading: boolean;
  save(values: GlobalSettings, serverOverrides?: GlobalServerOverrides): Promise<void>;
  saveServerOverride(server: GlobalSettingServer, overrides: GlobalSettingsOverride): Promise<void>;
  clearServerOverride(server: GlobalSettingServer): Promise<void>;
  retry(): Promise<void>;
  exportForSync(): GlobalSettings;
  applySyncedGlobals(values: GlobalSettings, serverOverrides?: GlobalServerOverrides): Promise<void>;
}
const repository = nativeDocument('globals');
export const useFgaaSettingsStore = create<State>((set, get) => ({
  ...(nativeStorage
    ? { values: { ...globalDefaults }, serverOverrides: {} as GlobalServerOverrides, blocked: true }
    : read()),
  saving: false,
  loading: false,
  async save(values, serverOverrides) {
    if (get().blocked || get().loading || get().saving) throw new Error('FGA storage is not ready');
    const nextOverrides = validateServerOverrides(
      serverOverrides !== undefined ? serverOverrides : get().serverOverrides,
    );
    const doc = serializeGlobalsDocument(values, nextOverrides);
    set({ saving: true });
    try {
      if (nativeStorage) await repository.save(JSON.stringify(doc));
      else saveGlobalsDocument(localStorage, doc.values, doc.serverOverrides);
      set({
        values: { ...doc.values },
        serverOverrides: doc.serverOverrides ? structuredClone(doc.serverOverrides) : {},
        blocked: false,
      });
      notifySyncDirty('global_settings');
    } finally {
      set({ saving: false });
    }
  },
  async saveServerOverride(server, overrides) {
    const nextOverrides: GlobalServerOverrides = {
      ...get().serverOverrides,
      [server]: overrides,
    };
    await get().save(get().values, nextOverrides);
  },
  async clearServerOverride(server) {
    const nextOverrides: GlobalServerOverrides = { ...get().serverOverrides };
    delete nextOverrides[server];
    await get().save(get().values, nextOverrides);
  },
  async retry() {
    if (get().loading || get().saving) return;
    set({ loading: true });
    try {
      if (nativeStorage) {
        const doc = await repository.load(
          () => localStorage.getItem(settingsKey),
          (source) => loadGlobalsDocument({ getItem: () => source }),
        );
        set({
          values: doc.values,
          serverOverrides: doc.serverOverrides ?? {},
          blocked: false,
        });
      } else set(read());
    } catch {
      set({ blocked: true });
    } finally {
      set({ loading: false });
    }
  },
  exportForSync() {
    return validateGlobals(get().values);
  },
  async applySyncedGlobals(values, serverOverrides) {
    const nextOverrides = validateServerOverrides(
      serverOverrides !== undefined ? serverOverrides : get().serverOverrides,
    );
    const doc = serializeGlobalsDocument(values, nextOverrides);
    if (nativeStorage) await repository.save(JSON.stringify(doc));
    else saveGlobalsDocument(localStorage, doc.values, doc.serverOverrides);
    set({
      values: { ...doc.values },
      serverOverrides: doc.serverOverrides ? structuredClone(doc.serverOverrides) : {},
      blocked: false,
    });
  },
}));
if (nativeStorage) void useFgaaSettingsStore.getState().retry();
export function snapshotGlobals(): GlobalSettings {
  const state = useFgaaSettingsStore.getState();
  if (state.blocked || state.loading) throw new Error('FGA global settings could not be loaded');
  return { ...state.values };
}
export function snapshotGlobalsForServer(server?: string | null): GlobalSettings {
  const state = useFgaaSettingsStore.getState();
  if (state.blocked || state.loading) throw new Error('FGA global settings could not be loaded');
  return resolveGlobalsForServer(state.values, server, state.serverOverrides);
}
export function snapshotGlobalsDocument(): {
  values: GlobalSettings;
  serverOverrides: GlobalServerOverrides;
} {
  const state = useFgaaSettingsStore.getState();
  if (state.blocked || state.loading) throw new Error('FGA global settings could not be loaded');
  return {
    values: { ...state.values },
    serverOverrides: structuredClone(state.serverOverrides),
  };
}
