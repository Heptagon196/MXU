import { invoke } from '@tauri-apps/api/core';
import { notifySyncDirty } from './sync/syncDirtyBus';
import {
  CHALDEA_SUB_ROUTES,
  useShellNavigationStore,
  type ChaldeaDataPhase,
  type ChaldeaSubRoute,
} from './shellNavigationStore';
import { getStartupBootId, markStartup, recordChaldeaMetric } from './startupMetrics';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';

export const chaldeaDefaults = {
  autoUpdateData: true,
  updateDataBeforeStart: true,
  checkDataHash: true,
  forceOnline: false,
  alertUploadUserData: false,
  api: true,
  worker: true,
  data: true,
  atlasApi: true,
  atlasAsset: true,
  autoResetFilter: false,
  enableMouseDrag: true,
  globalSelection: true,
  forceEdgeSwipePopGesture: false,
} as const;

export type ChaldeaKey = keyof typeof chaldeaDefaults;
export type ChaldeaSettings = Record<ChaldeaKey, boolean>;
export const chaldeaKeys = Object.keys(chaldeaDefaults) as ChaldeaKey[];

/**
 * Active mirror settings actually consumed by the native Rust backend
 * (`chaldea_data.rs`, `atlas_cache.rs`, `chaldea_account.rs`).
 */
export const chaldeaMirrorKeys = [
  'data',
  'atlasApi',
  'atlasAsset',
  'api',
] as const satisfies readonly ChaldeaKey[];
export type ChaldeaMirrorKey = (typeof chaldeaMirrorKeys)[number];

/**
 * Legacy Flutter-era keys kept in JSON defaults, wire validation, and WebDAV sync
 * for backwards compatibility, but hidden from the user-facing Chaldea Settings UI
 * because the native engine no longer reads them.
 */
export const hiddenChaldeaKeys = [
  'autoUpdateData',
  'updateDataBeforeStart',
  'checkDataHash',
  'forceOnline',
  'alertUploadUserData',
  'worker',
  'autoResetFilter',
  'enableMouseDrag',
  'globalSelection',
  'forceEdgeSwipePopGesture',
] as const satisfies readonly ChaldeaKey[];

/** User-facing Chaldea settings groups (also consumed by settings search indexing). */
export const chaldeaGroups = {
  mirrors: chaldeaMirrorKeys,
} as const;

export type ChaldeaMirrorSummary = {
  enabledCount: number;
  totalCount: number;
  mode: 'all' | 'partial' | 'none';
};

export function getChaldeaMirrorSummary(values: ChaldeaSettings): ChaldeaMirrorSummary {
  const totalCount = chaldeaMirrorKeys.length;
  const enabledCount = chaldeaMirrorKeys.filter((key) => values[key]).length;
  const mode = enabledCount === totalCount ? 'all' : enabledCount === 0 ? 'none' : 'partial';
  return { enabledCount, totalCount, mode };
}

export function setAllChaldeaMirrors(
  values: ChaldeaSettings,
  enabled: boolean,
): ChaldeaSettings {
  const next = { ...values };
  for (const key of chaldeaMirrorKeys) {
    next[key] = enabled;
  }
  return next;
}

export function validateChaldeaSettings(value: unknown): ChaldeaSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid settings');
  const data = value as Record<string, unknown>;
  if (
    Object.keys(data).length !== chaldeaKeys.length ||
    chaldeaKeys.some((key) => typeof data[key] !== 'boolean')
  )
    throw new Error('Invalid settings');
  return data as ChaldeaSettings;
}
let moduleWindow: Window | null = null;
let pendingRoute: ChaldeaSubRoute | null = null;
export function getChaldeaWindow(): Window | null { return moduleWindow; }

/** Immediately promotes Chaldea iframe mounting when deferred under C5 idle/on-demand preload. */
export function ensureChaldeaWarmup(): void {
  useShellNavigationStore.getState().requestChaldeaWarmup();
}

export function navigateChaldeaRoute(route: ChaldeaSubRoute) {
  useShellNavigationStore.getState().setChaldeaRoute(route);
  pendingRoute = route;
  if (!moduleWindow) return;
  moduleWindow.postMessage(
    JSON.stringify({
      type: 'fgaa.chaldea.navigate',
      version: 1,
      route,
    }),
    window.location.origin,
  );
}

export function sendChaldeaDataAction(
  action: 'refresh' | 'skip' | 'cancel' | 'setMirror',
  mirror?: boolean,
) {
  if (action === 'skip') {
    useShellNavigationStore.getState().skipChaldeaStartupDownload();
    useChaldeaDataStore.getState().skipBootDownload();
  } else if (action === 'cancel') {
    void useChaldeaDataStore.getState().cancelSync();
  } else if (action === 'refresh') {
    void useChaldeaDataStore.getState().syncData({ force: true });
  } else if (action === 'setMirror' && typeof mirror === 'boolean') {
    void useChaldeaDataStore.getState().syncData({ force: false, mirrorCn: mirror });
  }
  if (!moduleWindow) return;
  moduleWindow.postMessage(
    JSON.stringify({
      type: 'fgaa.chaldea.data.action',
      version: 1,
      action,
      ...(typeof mirror === 'boolean' ? { mirror } : {}),
    }),
    window.location.origin,
  );
}

const validDataPhases = new Set<ChaldeaDataPhase>([
  'idle',
  'checking',
  'downloading',
  'ready',
  'offline',
  'error',
  'paused',
]);

let stopAppearanceSync: (() => void) | undefined;
export function bindChaldeaWindow(value: Window | null) {
  stopAppearanceSync?.();
  moduleWindow = value;
  if (!value) return;
  let lastPayload = '';
  const sendBootContext = () => {
    value.postMessage(
      JSON.stringify({
        type: 'fgaa.chaldea.boot',
        version: 1,
        bootId: getStartupBootId(),
      }),
      window.location.origin,
    );
  };
  const sync = () => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const mobile = '__FGAA_ANDROID__' in window;
    const payload = JSON.stringify({
      type: 'fgaa.chaldea.appearance',
      version: 1,
      mobile,
      hostNavigation: mobile,
      dark: root.classList.contains('dark'),
      accent: style.getPropertyValue('--color-accent').trim(),
      background: style.getPropertyValue('--color-bg-primary').trim(),
      surface: style.getPropertyValue('--color-bg-secondary').trim(),
    });
    if (payload === lastPayload) return;
    lastPayload = payload;
    value.postMessage(payload, window.location.origin);
  };
  const ready = (event: MessageEvent) => {
    if (
      event.source !== value ||
      event.origin !== window.location.origin ||
      typeof event.data !== 'string'
    )
      return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'fgaa.chaldea.ready' && data.version === 1) {
        markStartup('chaldea_bridge_ready', { once: true });
        sendBootContext();
        lastPayload = '';
        sync();
        if (pendingRoute) {
          navigateChaldeaRoute(pendingRoute);
        }
        if (useShellNavigationStore.getState().chaldeaData.skipped) {
          sendChaldeaDataAction('skip');
        }
      } else if (data.type === 'fgaa.chaldea.metric' && data.version === 1 && typeof data.phase === 'string') {
        recordChaldeaMetric({
          phase: data.phase,
          bootId: typeof data.bootId === 'string' ? data.bootId : undefined,
          chaldeaElapsedMs: typeof data.chaldeaElapsedMs === 'number' ? data.chaldeaElapsedMs : undefined,
          durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
          detail: data.detail && typeof data.detail === 'object' ? data.detail : undefined,
        });
      } else if (data.type === 'fgaa.chaldea.openDrawer' && data.version === 1) {
        useShellNavigationStore.getState().setDrawerOpen(true);
      } else if (
        data.type === 'fgaa.chaldea.route' &&
        data.version === 1 &&
        typeof data.route === 'string' &&
        (CHALDEA_SUB_ROUTES as readonly string[]).includes(data.route)
      ) {
        useShellNavigationStore.getState().setChaldeaRoute(data.route as ChaldeaSubRoute);
      } else if (
        data.type === 'fgaa.chaldea.data.state' &&
        data.version === 1 &&
        typeof data.phase === 'string' &&
        validDataPhases.has(data.phase as ChaldeaDataPhase)
      ) {
        useShellNavigationStore.getState().updateChaldeaData({
          phase: data.phase as ChaldeaDataPhase,
          progress: typeof data.progress === 'number' ? data.progress : null,
          detail: typeof data.detail === 'string' ? data.detail : '',
          mirror: typeof data.mirror === 'boolean' ? data.mirror : null,
        });
      }
    } catch {
      /* Ignore unrelated module output. */
    }
  };
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });
  window.addEventListener('message', ready);
  window.addEventListener('resize', sync);
  stopAppearanceSync = () => {
    observer.disconnect();
    window.removeEventListener('message', ready);
    window.removeEventListener('resize', sync);
  };
  sendBootContext();
  sync();
}

export async function requestChaldeaSettings(values?: ChaldeaSettings): Promise<ChaldeaSettings> {
  if (values) validateChaldeaSettings(values);
  // Primary path: Native Rust persisted Chaldea settings (~1ms, zero Flutter).
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && !moduleWindow) {
    const raw = values
      ? await invoke<unknown>('chaldea_save_settings', { values })
      : await invoke<unknown>('chaldea_get_settings');
    const validated = validateChaldeaSettings(raw);
    if (values) notifySyncDirty('global_settings');
    return validated;
  }
  ensureChaldeaWarmup();
  const id = crypto.randomUUID();
  const message = JSON.stringify({
    type: 'fgaa.chaldea.settings',
    version: 1,
    id,
    operation: values ? 'patch' : 'read',
    ...(values ? { values } : {}),
  });
  return new Promise((resolve, reject) => {
    let sent = false;
    const cleanup = () => {
      clearInterval(retry);
      clearTimeout(timeout);
      window.removeEventListener('message', receive);
    };
    const receive = (event: MessageEvent) => {
      if (
        event.source !== moduleWindow ||
        event.origin !== window.location.origin ||
        typeof event.data !== 'string' ||
        event.data.length > 16384
      )
        return;
      let result;
      try {
        result = JSON.parse(event.data);
      } catch {
        return;
      }
      if (
        result?.type !== 'fgaa.chaldea.settings.result' ||
        result.version !== 1 ||
        result.id !== id
      )
        return;
      cleanup();
      try {
        if (result.error) throw new Error('Chaldea save failed');
        resolve(validateChaldeaSettings(result.values));
      } catch (error) {
        reject(error);
      }
    };
    const send = () => {
      if (!moduleWindow || (values && sent)) return;
      moduleWindow.postMessage(message, window.location.origin);
      sent = true;
    };
    const retry = setInterval(send, 500);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Chaldea unavailable'));
    }, 30000);
    window.addEventListener('message', receive);
    send();
  });
}

export async function exportChaldeaSettingsForSync(): Promise<ChaldeaSettings> {
  return requestChaldeaSettings();
}

export async function applySyncedChaldeaSettings(values: ChaldeaSettings): Promise<ChaldeaSettings> {
  const validated = validateChaldeaSettings(values);
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && !moduleWindow) {
    const raw = await invoke<unknown>('chaldea_save_settings', { values: validated });
    return validateChaldeaSettings(raw);
  }
  return requestChaldeaSettings(validated);
}
