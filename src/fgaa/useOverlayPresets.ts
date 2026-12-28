import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';
import type { Instance, ProjectInterface, SelectedTask } from '@/types/interface';
import type { ConnectionStatus } from '@/types/maa';
import { useAppStore } from '@/stores/appStore';
import { useBattleStore } from './battleStore';
import type { BattleLibrary } from './battleLibrary';
import type { GlobalServerOverrides, GlobalSettings } from './globalSettings';
import { snapshotGlobalsDocument, useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import {
  useAndroidServerStore,
  type AndroidInstalledGame,
} from '@/stores/androidServerStore';
import { isAndroidNativeHost, useAndroidConnectionStore } from './androidConnection';
import { currentFgaTaskSnapshot } from './taskSnapshot';
import i18n from '@/i18n';
import { ensureFgaaLocaleLoaded } from './i18n';
import { onThemeApplied } from '@/themes';
import { buildOverlayAppearance } from './overlayAppearance';
import { collectOverlayPresetsWithReport } from './overlayPresets';
import { collectOverlayLaunchersWithReport } from './overlayLaunchers';
import { useNavigationCatalogStore } from './navigation/navigationCatalogStore';
import type { NavigationCatalogSnapshot } from './navigation/types';
import { fgaTaskOverride, normalizeFgaServerName, taskOptionKey } from './taskInterface';

const DEFAULT_DEBOUNCE_MS = 120;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_BASE_RETRY_DELAY_MS = 250;

export interface OverlaySyncStatus {
  lastPresetsPublishedAt: number | null;
  lastPresetsRevision: number | null;
  presetsPublishedCount: number;
  presetsSkippedCount: number;
  launchersPublishedCount: number;
  launchersSkippedCount: number;
  truncationWarnings: string[];
  presetsError: string | null;
  presetsRetrying: boolean;
  appearanceError: string | null;
  appearanceRetrying: boolean;
}

const INITIAL_OVERLAY_SYNC_STATUS: OverlaySyncStatus = {
  lastPresetsPublishedAt: null,
  lastPresetsRevision: null,
  presetsPublishedCount: 0,
  presetsSkippedCount: 0,
  launchersPublishedCount: 0,
  launchersSkippedCount: 0,
  truncationWarnings: [],
  presetsError: null,
  presetsRetrying: false,
  appearanceError: null,
  appearanceRetrying: false,
};

export const useOverlaySyncStatusStore = create<OverlaySyncStatus>(() => ({
  ...INITIAL_OVERLAY_SYNC_STATUS,
}));

export function resetOverlaySyncStatusForTests(): void {
  useOverlaySyncStatusStore.setState({ ...INITIAL_OVERLAY_SYNC_STATUS });
}

export interface OverlayPublishQueueOptions<TResult = unknown> {
  send: (payload: string) => Promise<TResult>;
  onSuccess?: (payload: string, result: TResult) => void;
  onError?: (error: unknown, retrying: boolean, attempt: number) => void;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  scheduleTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Single-flight publication queue that:
 * 1. Never drops a newer `desired` snapshot when an older in-flight publish rejects.
 * 2. Applies bounded exponential backoff retries for transient failures on the latest snapshot.
 * 3. Cancels pending retries immediately when a newer snapshot supersedes them or on `stop()`.
 */
export class OverlayPublishQueue<TResult = unknown> {
  private desired = '';
  private sent = '';
  private sending = false;
  private stopped = false;
  private consecutiveFailures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private idleWaiters: Array<() => void> = [];

  private readonly send: (payload: string) => Promise<TResult>;
  private readonly onSuccess?: (payload: string, result: TResult) => void;
  private readonly onError?: (error: unknown, retrying: boolean, attempt: number) => void;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly scheduleTimer: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  constructor(options: OverlayPublishQueueOptions<TResult>) {
    this.send = options.send;
    this.onSuccess = options.onSuccess;
    this.onError = options.onError;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseRetryDelayMs = Math.max(1, options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS);
    this.scheduleTimer = options.scheduleTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));
  }

  enqueue(payload: string): void {
    if (this.stopped) return;
    const changed = payload !== this.desired;
    this.desired = payload;
    if (changed) {
      this.consecutiveFailures = 0;
      this.cancelRetry();
    }
    if (!this.sending && this.desired !== this.sent) {
      void this.drain();
    }
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry();
    this.resolveIdleWaiters();
  }

  isPending(): boolean {
    return this.sending || this.retryTimer !== null || (!this.stopped && this.desired !== this.sent);
  }

  whenIdle(): Promise<void> {
    if (this.stopped || (!this.sending && this.desired === this.sent)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private resolveIdleWaiters(): void {
    if (this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private cancelRetry(): void {
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private async drain(): Promise<void> {
    if (this.sending || this.stopped) return;
    this.sending = true;
    this.cancelRetry();
    try {
      while (!this.stopped && this.desired !== this.sent) {
        const attemptPayload = this.desired;
        try {
          const result = await this.send(attemptPayload);
          if (this.stopped) return;
          this.sent = attemptPayload;
          this.consecutiveFailures = 0;
          this.onSuccess?.(attemptPayload, result);
        } catch (error) {
          if (this.stopped) return;
          // If a newer desired state arrived while this request failed, immediately continue to send it.
          if (this.desired !== attemptPayload) {
            this.consecutiveFailures = 0;
            this.onError?.(error, true, 0);
            continue;
          }
          this.consecutiveFailures += 1;
          const willRetry = this.consecutiveFailures <= this.maxRetries;
          this.onError?.(error, willRetry, this.consecutiveFailures);
          if (willRetry) {
            const delayMs = this.baseRetryDelayMs * 2 ** (this.consecutiveFailures - 1);
            this.retryTimer = this.scheduleTimer(() => {
              this.retryTimer = null;
              if (!this.stopped && this.desired !== this.sent) {
                void this.drain();
              }
            }, delayMs);
          }
          break;
        }
      }
    } finally {
      this.sending = false;
      // Defensive re-entry if a newer payload arrived right as we exited the loop.
      if (
        !this.stopped &&
        this.desired !== this.sent &&
        this.retryTimer === null &&
        this.consecutiveFailures === 0
      ) {
        void this.drain();
      } else {
        this.resolveIdleWaiters();
      }
    }
  }
}

export interface OverlayInstanceProjection {
  id: string;
  name: string;
  resourceName: string | undefined;
  selectedTasks: readonly SelectedTask[];
}

export interface OverlayPresetDeps {
  projectInterface: ProjectInterface | null;
  configPersistenceReady: boolean;
  rawInstances: readonly Instance[];
  instances: readonly OverlayInstanceProjection[];
  battleLibrary: BattleLibrary;
  battleDirty?: boolean;
  battleBlocked: boolean;
  battleLoading: boolean;
  globalsValues: GlobalSettings;
  globalsServerOverrides: GlobalServerOverrides;
  globalsBlocked: boolean;
  globalsLoading: boolean;
  ownerId: string | null;
  activeServer: string;
  installedGames: readonly AndroidInstalledGame[];
  navCatalogSnapshot: NavigationCatalogSnapshot | null;
}

/**
 * Resolves the authoritative Android overlay connection owner ID (Issue #7).
 *
 * Ensures that even if `useAndroidConnectionStore.ownerId` is null or points to a stale/deleted
 * instance while Home already reports `● 已连接` (`instanceConnectionStatus[id] === 'Connected'`),
 * the connected instance is immediately recognized so saved presets and page detection stay in sync.
 */
export function resolveEffectiveOverlayOwnerId(
  instances: readonly Pick<Instance, 'id'>[],
  storedOwnerId: string | null,
  instanceConnectionStatus: Readonly<Record<string, ConnectionStatus | undefined>>,
): string | null {
  const connectedInstance = instances.find(
    (inst) => instanceConnectionStatus[inst.id] === 'Connected',
  );
  if (storedOwnerId && instances.some((inst) => inst.id === storedOwnerId)) {
    const storedStatus = instanceConnectionStatus[storedOwnerId];
    if (storedStatus === 'Connected') {
      return storedOwnerId;
    }
    if (connectedInstance) {
      return connectedInstance.id;
    }
    if (storedStatus === 'Disconnected') {
      return null;
    }
    return storedOwnerId;
  }
  return connectedInstance?.id ?? null;
}

let activeFlushOverlayPresets: (() => Promise<void>) | null = null;

/**
 * Immediately builds and publishes the current overlay preset & launcher snapshot to Rust,
 * resolving once the active publish attempt completes (Issue #7).
 */
export async function flushOverlayPresetsSync(): Promise<void> {
  if (!activeFlushOverlayPresets) return;
  await activeFlushOverlayPresets();
}

export function projectOverlayInstances(
  instances: readonly Instance[],
): OverlayInstanceProjection[] {
  return instances.map((inst) => ({
    id: inst.id,
    name: inst.name,
    resourceName: inst.resourceName,
    selectedTasks: inst.selectedTasks,
  }));
}

export function captureOverlayPresetDeps(prev?: OverlayPresetDeps | null): OverlayPresetDeps {
  const appState = useAppStore.getState();
  const battleState = useBattleStore.getState();
  const settingsState = useFgaaSettingsStore.getState();
  const connState = useAndroidConnectionStore.getState();
  const serverState = useAndroidServerStore.getState();
  const navState = useNavigationCatalogStore.getState();

  const instances =
    prev && prev.rawInstances === appState.instances
      ? prev.instances
      : projectOverlayInstances(appState.instances);

  const effectiveOwnerId = resolveEffectiveOverlayOwnerId(
    appState.instances,
    connState.ownerId,
    appState.instanceConnectionStatus,
  );

  return {
    projectInterface: appState.projectInterface,
    configPersistenceReady: appState.configPersistenceReady,
    rawInstances: appState.instances,
    instances,
    battleLibrary: battleState.library,
    battleDirty: battleState.dirty,
    battleBlocked: battleState.blocked,
    battleLoading: battleState.loading,
    globalsValues: settingsState.values,
    globalsServerOverrides: settingsState.serverOverrides,
    globalsBlocked: settingsState.blocked,
    globalsLoading: settingsState.loading,
    ownerId: effectiveOwnerId,
    activeServer: serverState.server,
    installedGames: serverState.installedGames,
    navCatalogSnapshot: navState.snapshot,
  };
}

function areInstanceProjectionsEqual(
  a: readonly OverlayInstanceProjection[],
  b: readonly OverlayInstanceProjection[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].name !== b[i].name ||
      a[i].resourceName !== b[i].resourceName ||
      a[i].selectedTasks !== b[i].selectedTasks
    ) {
      return false;
    }
  }
  return true;
}

function areInstalledGamesEqual(
  a: readonly AndroidInstalledGame[],
  b: readonly AndroidInstalledGame[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].server !== b[i].server || a[i].packageName !== b[i].packageName) {
      return false;
    }
  }
  return true;
}

export function areOverlayPresetDepsEqual(
  prev: OverlayPresetDeps | null,
  next: OverlayPresetDeps,
): boolean {
  if (!prev) return false;
  return (
    prev.projectInterface === next.projectInterface &&
    prev.configPersistenceReady === next.configPersistenceReady &&
    prev.battleLibrary === next.battleLibrary &&
    Boolean(prev.battleDirty) === Boolean(next.battleDirty) &&
    prev.battleBlocked === next.battleBlocked &&
    prev.battleLoading === next.battleLoading &&
    prev.globalsValues === next.globalsValues &&
    prev.globalsServerOverrides === next.globalsServerOverrides &&
    prev.globalsBlocked === next.globalsBlocked &&
    prev.globalsLoading === next.globalsLoading &&
    prev.ownerId === next.ownerId &&
    prev.activeServer === next.activeServer &&
    prev.navCatalogSnapshot === next.navCatalogSnapshot &&
    areInstalledGamesEqual(prev.installedGames, next.installedGames) &&
    areInstanceProjectionsEqual(prev.instances, next.instances)
  );
}

function hasHideSqChanged(prev: OverlayPresetDeps, next: OverlayPresetDeps): boolean {
  if (prev.globalsValues.hide_sq_in_ap_resources !== next.globalsValues.hide_sq_in_ap_resources) {
    return true;
  }
  const prevOv = prev.globalsServerOverrides;
  const nextOv = next.globalsServerOverrides;
  if (prevOv === nextOv) return false;
  const servers = new Set([
    ...Object.keys(prevOv),
    ...Object.keys(nextOv),
  ]) as Set<keyof GlobalServerOverrides>;
  for (const server of servers) {
    if (prevOv[server]?.hide_sq_in_ap_resources !== nextOv[server]?.hide_sq_in_ap_resources) {
      return true;
    }
  }
  return false;
}

function hasBattleOrTaskDeletion(prev: OverlayPresetDeps, next: OverlayPresetDeps): boolean {
  if (prev.battleLibrary !== next.battleLibrary) {
    if (next.battleLibrary.entries.length < prev.battleLibrary.entries.length) {
      return true;
    }
    const nextIds = new Set(next.battleLibrary.entries.map((entry) => entry.id));
    for (const entry of prev.battleLibrary.entries) {
      if (!nextIds.has(entry.id)) return true;
    }
  }
  if (!areInstanceProjectionsEqual(prev.instances, next.instances)) {
    const nextTasks = new Set<string>();
    for (const inst of next.instances) {
      for (const task of inst.selectedTasks) {
        nextTasks.add(`${inst.id}/${task.id}`);
      }
    }
    for (const inst of prev.instances) {
      for (const task of inst.selectedTasks) {
        if (!nextTasks.has(`${inst.id}/${task.id}`)) return true;
      }
    }
  }
  return false;
}

/**
 * Security-sensitive and readiness/task-configuration changes bypass debounce so:
 * - Stale Rust snapshots (SQ policy flips, deletions, disconnect, settings/library block, server switches)
 *   are invalidated immediately.
 * - Connection readiness, initial project/store hydration, and saved task edits sync immediately
 *   before Android can suspend the WebView when switching back to FGO (Issue #7).
 */
export function isUrgentOverlayUpdate(
  prev: OverlayPresetDeps | null,
  next: OverlayPresetDeps,
): boolean {
  if (!prev) return true;
  if (prev.ownerId !== next.ownerId) return true;
  if (prev.activeServer !== next.activeServer) return true;
  if (prev.projectInterface !== next.projectInterface && next.projectInterface !== null) {
    return true;
  }
  if (!prev.configPersistenceReady && next.configPersistenceReady) {
    return true;
  }
  if (
    prev.globalsBlocked !== next.globalsBlocked ||
    prev.globalsLoading !== next.globalsLoading ||
    prev.battleBlocked !== next.battleBlocked ||
    prev.battleLoading !== next.battleLoading
  ) {
    return true;
  }
  if (hasHideSqChanged(prev, next)) return true;
  if (hasBattleOrTaskDeletion(prev, next)) return true;
  if (next.ownerId && !areInstanceProjectionsEqual(prev.instances, next.instances)) {
    return true;
  }
  return false;
}

/**
 * Prevents cold-boot / WebView-reload mounts from overwriting Rust's live overlay preset
 * snapshot with an empty `{ presets: [], context: null }` payload before `projectInterface`,
 * `configPersistenceReady` (importConfig + restoreBackendStates), `battleStore`, and
 * `fgaaSettingsStore` finish hydrating.
 *
 * Note: On Android/Tauri (`nativeStorage === true`), `battleStore` and `fgaaSettingsStore`
 * initialize with `blocked: true, loading: false` before `retry()` starts; deferring while
 * `!projectInterface || !configPersistenceReady || battleLoading || globalsLoading` avoids
 * clobbering live presets during boot/reload while still immediately invalidating genuinely
 * failed (`blocked: true, loading: false`) stores once config hydration settles.
 */
export function shouldDeferInitialOverlayPublish(
  deps: OverlayPresetDeps,
  hasPublishedOnce: boolean,
): boolean {
  if (hasPublishedOnce) return false;
  if (!deps.projectInterface) return true;
  if (!deps.configPersistenceReady) return true;
  if (deps.battleLoading || deps.globalsLoading) return true;
  return false;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error);
}

/** Publish immutable launch data and live appearance while editing; native clicks do not wake the WebView. */
export function useOverlayPresets() {
  useEffect(() => {
    if (!isAndroidNativeHost()) return;
    let stopped = false;
    let hasPublishedOnce = false;
    let lastDeps: OverlayPresetDeps | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const presetsQueue = new OverlayPublishQueue<number>({
      send: async (payload) => {
        const parsed = JSON.parse(payload) as {
          presets: unknown;
          context: unknown;
          invalidateOnError: boolean;
          battleLibraryDirty?: boolean;
        };
        return invoke<number>('fgaa_set_overlay_presets', parsed);
      },
      onSuccess: (_payload, revision) => {
        useOverlaySyncStatusStore.setState({
          lastPresetsPublishedAt: Date.now(),
          lastPresetsRevision: typeof revision === 'number' ? revision : null,
          presetsError: null,
          presetsRetrying: false,
        });
      },
      onError: (error, retrying, attempt) => {
        const msg = errorMessage(error);
        console.warn(
          `Could not publish overlay tasks (attempt ${attempt}, retrying=${retrying})`,
          error,
        );
        useOverlaySyncStatusStore.setState({
          presetsError: msg,
          presetsRetrying: retrying,
        });
      },
    });

    const appearanceQueue = new OverlayPublishQueue<void>({
      send: async (payload) => {
        await invoke('fgaa_android_set_overlay_appearance', { payload });
      },
      onSuccess: () => {
        useOverlaySyncStatusStore.setState({
          appearanceError: null,
          appearanceRetrying: false,
        });
      },
      onError: (error, retrying, attempt) => {
        const msg = errorMessage(error);
        console.warn(
          `Could not publish overlay appearance (attempt ${attempt}, retrying=${retrying})`,
          error,
        );
        useOverlaySyncStatusStore.setState({
          appearanceError: msg,
          appearanceRetrying: retrying,
        });
      },
    });

    const clearDebounce = () => {
      if (debounceTimer !== null) {
        globalThis.clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };

    const updateAppearance = () => {
      if (stopped) return;
      try {
        const appearance = buildOverlayAppearance();
        appearanceQueue.enqueue(JSON.stringify(appearance));
      } catch (error) {
        console.warn('Could not build overlay appearance', error);
        useOverlaySyncStatusStore.setState({
          appearanceError: errorMessage(error),
          appearanceRetrying: false,
        });
      }
    };

    const buildAndEnqueuePresets = () => {
      if (stopped) return;
      const currentDeps = captureOverlayPresetDeps(lastDeps);
      if (shouldDeferInitialOverlayPublish(currentDeps, hasPublishedOnce)) {
        return;
      }
      hasPublishedOnce = true;
      const state = useAppStore.getState();
      const project = state.projectInterface;
      const ownerId = resolveEffectiveOverlayOwnerId(
        state.instances,
        useAndroidConnectionStore.getState().ownerId,
        state.instanceConnectionStatus,
      );
      const serverState = useAndroidServerStore.getState();
      const activeServer = normalizeFgaServerName(serverState.server);
      const preferredServers = serverState.installedGames
        .map((game) => game.server)
        .filter((srv): srv is string => typeof srv === 'string' && srv.length > 0);
      const battles = useBattleStore.getState();
      const readyLibrary = !battles.blocked && !battles.loading ? battles.library : undefined;

      const translateWithFallback = (
        key: string,
        fallback: string,
        params?: Record<string, string | number>,
      ) => i18n.t(key, { ns: 'fgaa', defaultValue: fallback, ...params });

      const navCatalog = useNavigationCatalogStore.getState().snapshot;
      const snapshotForOverlayPreset = (
        task: SelectedTask,
        pi: ProjectInterface,
        sourceResourceName?: string,
      ): string => {
        try {
          return currentFgaTaskSnapshot(task, pi, sourceResourceName);
        } catch (primaryErr) {
          // On Android, a saved Battle preset may target a server other than the currently
          // selected top-bar server (the overlay workbench displays server badges and a
          // foreground-mismatch confirmation guard for cross-server presets).
          if (task.taskName === 'FGAA.Battle' && readyLibrary) {
            const cfgOpt = task.optionValues[taskOptionKey('Battle', 'battle_config')];
            const cfgId = cfgOpt?.type === 'select' ? cfgOpt.caseName : '';
            const cfgData = cfgId
              ? readyLibrary.entries.find((entry) => entry.id === cfgId)?.data
              : undefined;
            const cfgServerRaw =
              typeof cfgData?.battle_config_server === 'string'
                ? cfgData.battle_config_server.trim()
                : '';
            const fallbackServer =
              normalizeFgaServerName(cfgServerRaw) ?? normalizeFgaServerName(sourceResourceName);
            if (fallbackServer && fallbackServer !== activeServer) {
              const { values, serverOverrides } = snapshotGlobalsDocument();
              const catalogRev = navCatalog?.catalogRev ?? 0;
              return fgaTaskOverride(
                task,
                pi,
                values,
                readyLibrary,
                serverOverrides,
                fallbackServer,
                undefined,
                catalogRev > 0 ? { navigation_catalog_rev: catalogRev } : undefined,
              );
            }
          }
          throw primaryErr;
        }
      };

      const presetsReport = collectOverlayPresetsWithReport(
        state.instances,
        ownerId,
        project,
        snapshotForOverlayPreset,
        translateWithFallback,
        {
          library: readyLibrary,
          activeServer,
          navigationCatalog: navCatalog,
        },
      );

      let context = null;
      let launchersPublishedCount = 0;
      let launchersSkippedCount = 0;
      const truncationWarnings = [...presetsReport.warnings];

      if (
        project?.name === 'FGAA' &&
        ownerId &&
        state.instances.some((item) => item.id === ownerId)
      ) {
        try {
          const { values: globals, serverOverrides } = snapshotGlobalsDocument();
          if (battles.blocked || battles.loading) throw new Error('Battle library is not ready');
          const launchersReport = collectOverlayLaunchersWithReport(
            project,
            battles.library,
            globals,
            (key, fallback, params) =>
              i18n.t(key, { ns: 'fgaa', defaultValue: fallback ?? key, ...params }),
            serverOverrides,
            { activeServer, preferredServers },
          );
          launchersPublishedCount = launchersReport.publishedCount;
          launchersSkippedCount =
            launchersReport.skippedOversizedCount +
            launchersReport.skippedBudgetCount +
            launchersReport.skippedCountLimitCount +
            launchersReport.skippedInvalidCount;
          truncationWarnings.push(...launchersReport.warnings);
          context = {
            instanceId: ownerId,
            ...(activeServer ? { activeServer } : {}),
            globals,
            launchers: launchersReport.launchers,
          };
        } catch {
          /* Unreadable settings must not silently fall back to defaults; null context invalidates stale Rust snapshot. */
        }
      }

      const presetsSkippedCount =
        presetsReport.skippedOversizedCount +
        presetsReport.skippedBudgetCount +
        presetsReport.skippedCountLimitCount +
        presetsReport.skippedInvalidCount;

      if (truncationWarnings.length > 0) {
        console.warn('Overlay sync skipped entries to stay within limits', truncationWarnings);
      }

      useOverlaySyncStatusStore.setState({
        presetsPublishedCount: presetsReport.publishedCount,
        presetsSkippedCount,
        launchersPublishedCount,
        launchersSkippedCount,
        truncationWarnings,
      });

      presetsQueue.enqueue(
        JSON.stringify({
          presets: presetsReport.presets,
          context,
          invalidateOnError: true,
          battleLibraryDirty: battles.dirty,
        }),
      );
    };

    const schedulePresetsUpdate = (forceImmediate = false) => {
      if (stopped) return;
      const nextDeps = captureOverlayPresetDeps(lastDeps);
      if (!forceImmediate && areOverlayPresetDepsEqual(lastDeps, nextDeps)) {
        return;
      }
      const urgent = forceImmediate || isUrgentOverlayUpdate(lastDeps, nextDeps);
      lastDeps = nextDeps;
      clearDebounce();
      if (urgent) {
        buildAndEnqueuePresets();
      } else {
        debounceTimer = globalThis.setTimeout(() => {
          debounceTimer = null;
          buildAndEnqueuePresets();
        }, DEFAULT_DEBOUNCE_MS);
      }
    };

    const handleStoreMutation = () => {
      schedulePresetsUpdate(false);
    };

    const handleLanguageChange = () => {
      updateAppearance();
      schedulePresetsUpdate(true);
      void ensureFgaaLocaleLoaded(i18n.language)
        .then(() => {
          if (stopped) return;
          updateAppearance();
          schedulePresetsUpdate(true);
        })
        .catch(() => {
          /* Fallback English strings remain active if bundle fails to load. */
        });
    };

    const flushNow = async () => {
      if (stopped) return;
      clearDebounce();
      lastDeps = captureOverlayPresetDeps(lastDeps);
      buildAndEnqueuePresets();
      await presetsQueue.whenIdle();
    };
    activeFlushOverlayPresets = flushNow;

    const handleVisibilityOrPageHide = () => {
      if (stopped) return;
      if (document.visibilityState === 'hidden') {
        // Flush any pending debounced update synchronously before Android freezes WebView timers.
        clearDebounce();
        lastDeps = captureOverlayPresetDeps(lastDeps);
        buildAndEnqueuePresets();
      } else if (document.visibilityState === 'visible') {
        void useBattleStore.getState().reloadFromDiskIfChanged();
        schedulePresetsUpdate(true);
      }
    };

    const handleWindowFocus = () => {
      if (stopped) return;
      void useBattleStore.getState().reloadFromDiskIfChanged();
    };

    let unlistenDiskReload: (() => void) | null = null;
    if ('__TAURI_INTERNALS__' in window) {
      void listen('fgaa-battle-library-disk-updated', () => {
        if (!stopped) {
          void useBattleStore.getState().reloadFromDiskIfChanged();
        }
      })
        .then((fn) => {
          if (stopped) fn();
          else unlistenDiskReload = fn;
        })
        .catch(() => {});
    }

    const off = [
      useAppStore.subscribe(handleStoreMutation),
      useBattleStore.subscribe(handleStoreMutation),
      useFgaaSettingsStore.subscribe(handleStoreMutation),
      useAndroidConnectionStore.subscribe(handleStoreMutation),
      useAndroidServerStore.subscribe(handleStoreMutation),
      useNavigationCatalogStore.subscribe(handleStoreMutation),
      onThemeApplied(updateAppearance),
    ];
    i18n.on('languageChanged', handleLanguageChange);
    document.addEventListener('visibilitychange', handleVisibilityOrPageHide);
    window.addEventListener('pagehide', handleVisibilityOrPageHide);
    window.addEventListener('focus', handleWindowFocus);
    handleLanguageChange();

    return () => {
      stopped = true;
      if (activeFlushOverlayPresets === flushNow) {
        activeFlushOverlayPresets = null;
      }
      clearDebounce();
      presetsQueue.stop();
      appearanceQueue.stop();
      unlistenDiskReload?.();
      document.removeEventListener('visibilitychange', handleVisibilityOrPageHide);
      window.removeEventListener('pagehide', handleVisibilityOrPageHide);
      window.removeEventListener('focus', handleWindowFocus);
      off.forEach((unsubscribe) => unsubscribe());
      i18n.off('languageChanged', handleLanguageChange);
    };
  }, []);
}
