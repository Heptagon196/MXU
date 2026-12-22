import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';
import i18next from 'i18next';
import { useHostReadinessStore } from './hostReadinessStore';

const tf = (key: string, defaultValue: string) =>
  i18next.isInitialized ? i18next.t(key, { ns: 'fgaa', defaultValue }) : defaultValue;

export type UpstreamKind = 'release' | 'raw';
export type AcceleratorMode = 'auto' | 'direct' | 'proxy';
export type ProxyProvider = 'gh_proxy' | 'custom';
export type ComponentLifecycleState =
  | 'missing'
  | 'downloading'
  | 'verifying'
  | 'installed'
  | 'loading'
  | 'ready'
  | 'needs_repair'
  | 'error';

export interface GitHubAcceleratorConfig {
  mode: AcceleratorMode;
  proxyProvider: ProxyProvider;
  customUrl: string;
}

export interface EndpointProbeResult {
  kind: UpstreamKind;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  testedUrl: string;
  error: string | null;
}

export interface AcceleratorTestReport {
  routeLabel: string;
  isThirdParty: boolean;
  release: EndpointProbeResult;
  raw: EndpointProbeResult;
}

export interface ComponentFailureItem {
  fileId: string;
  label: string;
  upstreamUrl: string;
  reason: string;
}

export interface AutomationComponentProgress {
  state: ComponentLifecycleState;
  phase: string;
  currentFileId: string | null;
  currentFileLabel: string | null;
  currentRoute: string | null;
  currentRouteThirdParty: boolean;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  completedFiles: number;
  totalFiles: number;
  message: string | null;
}

export interface AutomationComponentStatus {
  componentId: string;
  state: ComponentLifecycleState;
  platform: string;
  arch: string;
  targetVersion: string;
  maaVersion: string;
  ocrRevision: string;
  installedVersion: string | null;
  previousVersion: string | null;
  canRollback: boolean;
  maaDir: string | null;
  ocrResourceDir: string | null;
  downloadTotalBytes: number;
  installedDiskBytes: number;
  maaLoaded: boolean;
  maaLoadedVersion: string | null;
  requiresRestart: boolean;
  activeRouteLabel: string | null;
  activeRouteThirdParty: boolean;
  missingFiles: string[];
  corruptFiles: string[];
  lastError: string | null;
  failures: ComponentFailureItem[];
  accelerator: GitHubAcceleratorConfig;
  hasResumableCache: boolean;
}

export interface ComponentActionResult {
  ok: boolean;
  requiresRestart: boolean;
  message: string;
  status: AutomationComponentStatus;
}

export const DEFAULT_ACCELERATOR_CONFIG: GitHubAcceleratorConfig = {
  mode: 'auto',
  proxyProvider: 'gh_proxy',
  customUrl: '',
};

const isTauriRuntime = () =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export const AUTOMATION_STATUS_TIMEOUT_MS = 5000;

/**
 * Condenses verbose multi-file component error strings (such as 10-URL offline walls)
 * so startup splash cards and status banners remain readable without pushing action
 * buttons off-screen.
 */
export function summarizeComponentErrorMessage(
  raw: string | null | undefined,
  maxChars = 280,
): string {
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;

  const segments = normalized
    .split(/[;；]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length > 2) {
    const head = segments.slice(0, 2).join('; ');
    const suffix = ` (+${segments.length - 2})`;
    const budget = Math.max(40, maxChars - suffix.length - 1);
    return head.length > budget ? `${head.slice(0, budget).trimEnd()}…${suffix}` : `${head}${suffix}`;
  }
  return `${normalized.slice(0, Math.max(40, maxChars - 1)).trimEnd()}…`;
}

export function formatBytesMiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MiB';
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MiB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KiB/s`;
}

/**
 * Validate and normalize a custom GitHub acceleration prefix:
 * - Must be non-empty HTTPS URL
 * - Rejects embedded username/password credentials, query params, or fragments
 * - Appends trailing slash '/'
 */
export function validateCustomProxyUrl(raw: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: tf('automationComponent.proxyErrors.empty', 'Custom accelerator URL cannot be empty') };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: tf('automationComponent.proxyErrors.invalidUrl', 'Invalid URL format; enter a full https:// prefix') };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: tf('automationComponent.proxyErrors.httpsRequired', 'Custom accelerator URL must use https://') };
  }
  if (!parsed.hostname) {
    return { ok: false, error: tf('automationComponent.proxyErrors.missingHost', 'Custom accelerator URL is missing a hostname') };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: tf('automationComponent.proxyErrors.noCredentials', 'Custom accelerator URL must not contain credentials') };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: tf('automationComponent.proxyErrors.noQueryOrHash', 'Custom accelerator URL must not contain query parameters or fragments') };
  }
  const normalized = parsed.toString().endsWith('/') ? parsed.toString() : `${parsed.toString()}/`;
  return { ok: true, normalized };
}

export type ComponentGateOutcome = 'ready' | 'prompt_install' | 'defer_pending';
export type AutomationBootPhase = 'checking' | 'downloading' | 'ready' | 'error' | 'skipped';

export function isAutomationComponentReadyForBoot(
  status:
    | (Pick<AutomationComponentStatus, 'state'> &
        Partial<Pick<AutomationComponentStatus, 'installedVersion'>>)
    | null,
): boolean {
  if (!status) return false;
  if (status.state === 'ready' || status.state === 'installed') {
    return true;
  }
  return Boolean(status.installedVersion) && status.state !== 'missing';
}

export function resolveUnifiedBootGate(input: {
  chaldeaGateActive: boolean;
  automationGateActive: boolean;
}): boolean {
  return input.chaldeaGateActive || input.automationGateActive;
}

export function nextBootAcceleratorConfig(
  current: GitHubAcceleratorConfig | null | undefined,
): GitHubAcceleratorConfig {
  const base = current ?? DEFAULT_ACCELERATOR_CONFIG;
  if (base.mode === 'auto') {
    return {
      mode: 'proxy',
      proxyProvider: 'gh_proxy',
      customUrl: base.customUrl,
    };
  }
  if (base.mode === 'proxy' && base.proxyProvider === 'gh_proxy') {
    return {
      mode: 'direct',
      proxyProvider: 'gh_proxy',
      customUrl: base.customUrl,
    };
  }
  return {
    mode: 'auto',
    proxyProvider: 'gh_proxy',
    customUrl: base.customUrl,
  };
}

export function formatAcceleratorModeLabel(
  config: GitHubAcceleratorConfig | null | undefined,
): string {
  const cfg = config ?? DEFAULT_ACCELERATOR_CONFIG;
  if (cfg.mode === 'direct') return tf('automationComponent.modeLabels.direct', 'Direct GitHub only');
  if (cfg.mode === 'proxy') {
    return cfg.proxyProvider === 'custom'
      ? tf('automationComponent.modeLabels.custom', 'Custom proxy')
      : tf('automationComponent.modeLabels.ghProxy', 'gh-proxy.com');
  }
  return tf('automationComponent.modeLabels.auto', 'Auto (Direct -> Proxy)');
}

/**
 * Decide how automation entry points and scheduled tasks should react to component availability.
 * - Interactive actions (connect / run / schedule_save) prompt once to install/repair.
 * - Scheduled task fire time (`scheduled_fire`) marks the task pending without auto-downloading
 *   and never runs an expired task after a delayed download.
 */
export function evaluateAutomationComponentGate(
  status: Pick<AutomationComponentStatus, 'state'> | null,
  trigger: 'connect' | 'run' | 'schedule_save' | 'scheduled_fire',
): ComponentGateOutcome {
  if (status && (status.state === 'ready' || status.state === 'installed')) {
    return 'ready';
  }
  if (trigger === 'scheduled_fire') {
    return 'defer_pending';
  }
  return 'prompt_install';
}

interface AutomationComponentStoreState {
  status: AutomationComponentStatus | null;
  progress: AutomationComponentProgress | null;
  loading: boolean;
  busy: boolean;
  promptOpen: boolean;
  promptReason: string | null;
  lastMessage: string | null;
  testReport: AcceleratorTestReport | null;
  testingAccelerator: boolean;
  /** Startup boot-gate lifecycle for MaaFramework + OCR. */
  bootPhase: AutomationBootPhase;
  bootGateActive: boolean;
  bootSkipped: boolean;
  bootStarted: boolean;
  bootError: string | null;
  initAtAppBoot: () => Promise<void>;
  retryBootInstall: () => Promise<void>;
  switchBootAcceleratorAndRetry: (config: GitHubAcceleratorConfig) => Promise<void>;
  markBootError: (message: string) => void;
  skipBootDownload: () => void;
  refreshStatus: () => Promise<AutomationComponentStatus | null>;
  startInstall: () => Promise<ComponentActionResult | null>;
  cancelInstall: () => Promise<boolean>;
  importOffline: (maaZipPath: string, ocrDirPath: string) => Promise<ComponentActionResult | null>;
  verifyComponent: () => Promise<ComponentActionResult | null>;
  rollbackComponent: () => Promise<ComponentActionResult | null>;
  saveAccelerator: (config: GitHubAcceleratorConfig) => Promise<GitHubAcceleratorConfig>;
  testAccelerator: (config?: GitHubAcceleratorConfig) => Promise<AcceleratorTestReport>;
  openPrompt: (reason?: string) => void;
  closePrompt: () => void;
  resetForTests: (overrides?: Partial<AutomationComponentStoreState>) => void;
}

let progressUnlisten: UnlistenFn | null = null;
let inFlightBoot: Promise<void> | null = null;
let inFlightInstall: Promise<ComponentActionResult | null> | null = null;

function isPreHostReadyError(message: string | null | undefined): boolean {
  if (!message) return false;
  return (
    message.includes('Mobile paths not initialized') ||
    message.includes('IPC_TIMEOUT')
  );
}

function syncHostReadinessFromComponent(status: AutomationComponentStatus) {
  const readiness = useHostReadinessStore.getState();
  if (status.state === 'ready' || (status.state === 'installed' && status.maaLoaded)) {
    readiness.setMaaStateLocal('ready', null);
  } else if (status.state === 'installed') {
    readiness.setMaaStateLocal('not_loaded', null);
  } else if (status.state === 'missing' || status.state === 'needs_repair') {
    readiness.setMaaStateLocal(
      'missing',
      status.lastError ??
        tf(
          'automationComponent.errors.required',
          'AUTOMATION_COMPONENT_REQUIRED: Automation component (MaaFramework + OCR) is missing or needs repair',
        ),
    );
  } else if (status.state === 'error') {
    readiness.setMaaStateLocal(
      'error',
      status.lastError ?? tf('automationComponent.errors.installFailed', 'Automation component installation failed'),
    );
  }
}

async function ensureProgressListener(): Promise<void> {
  if (!isTauriRuntime() || progressUnlisten) return;
  try {
    const listenPromise = listen<AutomationComponentProgress>(
      'automation-component-progress',
      (event) => {
        const progress = event.payload;
        const st = useAutomationComponentStore.getState();
        useAutomationComponentStore.setState({ progress });
        if (progress.state === 'ready' && st.bootGateActive && !st.bootSkipped) {
          useAutomationComponentStore.setState({
            bootPhase: 'ready',
            bootGateActive: false,
            bootError: null,
          });
          if (!st.busy) {
            void st.refreshStatus();
          }
        } else if (
          progress.phase === 'error' &&
          st.bootGateActive &&
          !st.bootSkipped &&
          !st.busy
        ) {
          useAutomationComponentStore.setState({
            bootPhase: 'error',
            bootError:
              progress.message ||
              tf('automationComponent.errors.downloadFailed', 'Automation component download failed'),
          });
        }
      },
    );
    void listenPromise.then(
      (unlisten) => {
        if (!progressUnlisten) {
          progressUnlisten = unlisten;
        } else {
          try {
            unlisten();
          } catch {
            // ignore duplicate unlisten
          }
        }
      },
      () => {},
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      listenPromise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 500);
      }),
    ]);
    clearTimeout(timer);
  } catch {
    // Non-fatal in test/browser environments.
  }
}

export const useAutomationComponentStore = create<AutomationComponentStoreState>((set, get) => ({
  status: null,
  progress: null,
  loading: false,
  busy: false,
  promptOpen: false,
  promptReason: null,
  lastMessage: null,
  testReport: null,
  testingAccelerator: false,
  bootPhase: isTauriRuntime() ? 'checking' : 'ready',
  bootGateActive: isTauriRuntime(),
  bootSkipped: false,
  bootStarted: false,
  bootError: null,

  initAtAppBoot: async () => {
    if (inFlightBoot) return inFlightBoot;
    if (get().bootStarted) return;
    set({ bootStarted: true });

    const run = (async () => {
      if (!isTauriRuntime()) {
        set({ bootPhase: 'ready', bootGateActive: false, bootError: null });
        return;
      }

      if (get().bootSkipped) return;
      set({ bootPhase: 'checking', bootError: null });

      const status = await get().refreshStatus();
      if (get().bootSkipped) return;

      if (!status) {
        const lastMsg = get().lastMessage;
        // On Android cold start, init_mobile_paths may still be extracting embedded assets.
        // Defer cleanly instead of getting stuck in an error state so ProductShell retries once pathsReady flips true.
        if (!useHostReadinessStore.getState().pathsReady) {
          set({ bootStarted: false, bootPhase: 'checking', bootError: null });
          return;
        }
        set({
          bootPhase: 'error',
          bootError:
            lastMsg ||
            tf(
              'automationComponent.errors.statusCheckFailed',
              'Unable to check automation component status. Retry or skip to enter the app.',
            ),
          bootGateActive: true,
        });
        return;
      }

      if (isAutomationComponentReadyForBoot(status)) {
        set({ bootPhase: 'ready', bootGateActive: false, bootError: null });
        return;
      }

      // Missing, needs_repair, or previous error: download right on the startup screen.
      set({ bootPhase: 'downloading', bootError: null, bootGateActive: true });
      await ensureProgressListener();

      // If an install was already running in Rust (e.g. Android Activity recreation), wait for it to finish
      // instead of scheduling a duplicate install after the lock releases.
      if (
        status.state === 'downloading' ||
        status.state === 'verifying' ||
        status.state === 'loading'
      ) {
        return;
      }

      const result = await get().startInstall();
      if (get().bootSkipped) return;

      if (result?.ok || isAutomationComponentReadyForBoot(get().status)) {
        set({ bootPhase: 'ready', bootGateActive: false, bootError: null });
        return;
      }

      const errMsg =
        result?.message ||
        get().lastMessage ||
        get().status?.lastError ||
        tf(
          'automationComponent.errors.downloadRetryHint',
          'Automation component download failed. Check network, switch accelerator, or skip to enter the app.',
        );
      set({ bootPhase: 'error', bootError: errMsg, bootGateActive: true });
    })().finally(() => {
      inFlightBoot = null;
    });

    inFlightBoot = run;
    return run;
  },

  retryBootInstall: async () => {
    if (!isTauriRuntime()) return;
    set({
      bootStarted: true,
      bootSkipped: false,
      bootPhase: 'downloading',
      bootError: null,
      bootGateActive: true,
    });
    if (inFlightInstall) {
      await inFlightInstall.catch(() => null);
    }
    if (get().bootSkipped) return;
    if (isAutomationComponentReadyForBoot(get().status)) {
      set({ bootPhase: 'ready', bootGateActive: false, bootError: null });
      return;
    }
    const result = await get().startInstall();
    if (get().bootSkipped) return;

    if (result?.ok || isAutomationComponentReadyForBoot(get().status)) {
      set({ bootPhase: 'ready', bootGateActive: false, bootError: null });
      return;
    }

    const errMsg =
      result?.message ||
      get().lastMessage ||
      get().status?.lastError ||
      tf(
        'automationComponent.errors.downloadRetryHint',
        'Automation component download failed. Check network, switch accelerator, or skip to enter the app.',
      );
    set({ bootPhase: 'error', bootError: errMsg, bootGateActive: true });
  },

  switchBootAcceleratorAndRetry: async (config) => {
    if (!isTauriRuntime()) return;
    try {
      await get().saveAccelerator(config);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      set({ bootPhase: 'error', bootError: msg, lastMessage: msg });
      return;
    }
    if (get().bootSkipped) return;

    if (get().busy || inFlightInstall) {
      await get().cancelInstall();
      if (inFlightInstall) {
        await inFlightInstall.catch(() => null);
      }
    }
    if (get().bootSkipped) return;
    await get().retryBootInstall();
  },

  markBootError: (message) => {
    if (get().bootSkipped || !get().bootGateActive) return;
    set({ bootPhase: 'error', bootError: message, lastMessage: message });
  },

  skipBootDownload: () => {
    set({ bootSkipped: true, bootPhase: 'skipped', bootGateActive: false });
    if (get().busy || inFlightInstall) {
      void get().cancelInstall();
    }
  },

  refreshStatus: async () => {
    if (!isTauriRuntime()) return null;
    set({ loading: true });
    try {
      let status: AutomationComponentStatus | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const p = invoke<AutomationComponentStatus>('automation_component_status');
          void p.catch(() => {});
          status = await Promise.race([
            p,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      tf(
                        'automationComponent.errors.statusTimeout',
                        'Timed out checking automation component status',
                      ),
                    ),
                  ),
                AUTOMATION_STATUS_TIMEOUT_MS,
              );
            }),
          ]);
          break;
        } catch (err) {
          lastErr = err;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!useHostReadinessStore.getState().pathsReady && isPreHostReadyError(errMsg)) {
            break;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 150));
          }
        } finally {
          clearTimeout(timer);
        }
      }
      if (!status) {
        throw (
          lastErr ??
          new Error(
            tf(
              'automationComponent.errors.statusTimeout',
              'Timed out checking automation component status',
            ),
          )
        );
      }
      syncHostReadinessFromComponent(status);
      set({ status, loading: false });
      if (
        status.state === 'downloading' ||
        status.state === 'verifying' ||
        status.state === 'loading'
      ) {
        await ensureProgressListener();
      }
      return status;
    } catch (error) {
      set({
        loading: false,
        lastMessage: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  startInstall: async () => {
    if (!isTauriRuntime()) return null;
    if (inFlightInstall) return inFlightInstall;
    await ensureProgressListener();
    set({ busy: true, lastMessage: null });
    inFlightInstall = (async () => {
      try {
        const result = await invoke<ComponentActionResult>('automation_component_install');
        syncHostReadinessFromComponent(result.status);
        const readyNow = result.ok || isAutomationComponentReadyForBoot(result.status);
        set({
          status: result.status,
          busy: false,
          lastMessage: result.message,
          promptOpen: result.ok ? false : get().promptOpen,
          ...(readyNow ? { bootPhase: 'ready', bootGateActive: false, bootError: null } : {}),
        });
        return result;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set({ busy: false, lastMessage: msg });
        return null;
      } finally {
        inFlightInstall = null;
      }
    })();
    return inFlightInstall;
  },

  cancelInstall: async () => {
    if (!isTauriRuntime()) return false;
    try {
      return await invoke<boolean>('automation_component_cancel');
    } catch {
      return false;
    }
  },

  importOffline: async (maaZipPath, ocrDirPath) => {
    if (!isTauriRuntime()) return null;
    set({ busy: true, lastMessage: null });
    try {
      const result = await invoke<ComponentActionResult>('automation_component_import_offline', {
        maaZipPath,
        ocrDirPath,
      });
      syncHostReadinessFromComponent(result.status);
      set({
        status: result.status,
        busy: false,
        lastMessage: result.message,
        promptOpen: result.ok ? false : get().promptOpen,
      });
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      set({ busy: false, lastMessage: msg });
      return null;
    }
  },

  verifyComponent: async () => {
    if (!isTauriRuntime()) return null;
    set({ busy: true, lastMessage: null });
    try {
      const result = await invoke<ComponentActionResult>('automation_component_verify');
      syncHostReadinessFromComponent(result.status);
      set({ status: result.status, busy: false, lastMessage: result.message });
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      set({ busy: false, lastMessage: msg });
      return null;
    }
  },

  rollbackComponent: async () => {
    if (!isTauriRuntime()) return null;
    set({ busy: true, lastMessage: null });
    try {
      const result = await invoke<ComponentActionResult>('automation_component_rollback');
      syncHostReadinessFromComponent(result.status);
      set({ status: result.status, busy: false, lastMessage: result.message });
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      set({ busy: false, lastMessage: msg });
      return null;
    }
  },

  saveAccelerator: async (config) => {
    const saved = await invoke<GitHubAcceleratorConfig>('github_accelerator_set_config', {
      config,
    });
    const current = get().status;
    if (current) {
      set({ status: { ...current, accelerator: saved } });
    }
    return saved;
  },

  testAccelerator: async (config) => {
    set({ testingAccelerator: true });
    try {
      const report = await invoke<AcceleratorTestReport>('github_accelerator_test', {
        config: config ?? null,
      });
      set({ testReport: report, testingAccelerator: false });
      return report;
    } catch (error) {
      set({ testingAccelerator: false });
      throw error;
    }
  },

  openPrompt: (reason) => set({ promptOpen: true, promptReason: reason ?? null }),
  closePrompt: () => set({ promptOpen: false, promptReason: null }),
  resetForTests: (overrides) => {
    inFlightBoot = null;
    inFlightInstall = null;
    const unlisten = progressUnlisten;
    progressUnlisten = null;
    if (unlisten) {
      try {
        void Promise.resolve(unlisten()).catch(() => {});
      } catch {
        // Ignore cleanup errors in mocked test environments.
      }
    }
    const tauri = isTauriRuntime();
    set({
      status: null,
      progress: null,
      loading: false,
      busy: false,
      promptOpen: false,
      promptReason: null,
      lastMessage: null,
      testReport: null,
      testingAccelerator: false,
      bootPhase: tauri ? 'checking' : 'ready',
      bootGateActive: tauri,
      bootSkipped: false,
      bootStarted: false,
      bootError: null,
      ...(overrides ?? {}),
    });
  },
}));
