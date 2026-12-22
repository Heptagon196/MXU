import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertCircle, ChevronRight, Smartphone, Tv } from 'lucide-react';
import { maaService } from '@/services/maaService';
import { useAppStore } from '@/stores/appStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { startGlobalCallbackListener, waitForCtrlResult } from './callbackCache';
import {
  androidControllerConfig,
  chooseDefaultLocalBackend,
  classifyAndroidConnectionError,
  getLocalShizukuStatus,
  getOverlayPermissionStatus,
  getShizukuStatus,
  grantOverlayViaShizuku,
  isLocalAccessibilityReady,
  isLocalShizukuReady,
  isVirtualCaptureReady,
  openOverlaySettings,
  orchestrateLocalAccessibilityConnect,
  orchestrateLocalShizukuConnect,
  orchestrateVirtualShizukuConnect,
  requestShizukuPermission,
  resolveActiveAndroidBackend,
  stopLocalShizuku,
  type AndroidOrchestrationStep,
  type AndroidScreenMode,
  type LocalAndroidBackend,
  type LocalShizukuStatus,
  type NativeCapture,
  type NativeInput,
  type OverlayPermissionStatus,
  type ShizukuAccess,
  type VirtualCapture,
} from '@/fgaa/androidConnection';
import {
  AndroidConnectionModal,
  type ResourcePackOption,
} from './AndroidConnectionModal';
import { AndroidServerBar } from '@/fgaa/AndroidServerBar';

const LOCAL_BACKEND_STORAGE_KEY = 'fgaa-android-local-backend';
const DISPLAY_MODE_STORAGE_KEY = 'fgaa-android-display-mode';
const COMPAT_FOCUS_STORAGE_KEY = 'fgaa-android-virtual-compat-focus';
const FOREGROUND_GUARD_STORAGE_KEY = 'fgaa-android-local-fg-guard';
const AUTO_CLOSE_MS = 600;

export function AndroidNativeConnection({
  instanceId,
  running,
  shortSide,
  compactMobile = false,
  onOpenScreenshot: _onOpenScreenshot,
  resources,
  currentResourceName,
  onSelectResource,
  resourceError,
  resourceDisabled,
}: {
  instanceId: string;
  running: boolean;
  shortSide?: number;
  compactMobile?: boolean;
  onOpenScreenshot?: () => void;
  resources?: ResourcePackOption[];
  currentResourceName?: string;
  onSelectResource?: (name: string) => void;
  resourceError?: string | null;
  resourceDisabled?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const setConnection = useAppStore((state) => state.setInstanceConnectionStatus);
  const registerName = useAppStore((state) => state.registerCtrlIdName);

  const [capture, setCapture] = useState<NativeCapture | null>(null);
  const [input, setInput] = useState<NativeInput | null>(null);
  const [virtual, setVirtual] = useState<VirtualCapture | null>(null);
  const [localShizuku, setLocalShizuku] = useState<LocalShizukuStatus | null>(null);
  const [shizuku, setShizuku] = useState<ShizukuAccess | null>(null);
  const [overlay, setOverlay] = useState<OverlayPermissionStatus | null>(null);

  const [source, setSource] = useState<AndroidScreenMode>(() =>
    localStorage.getItem('fgaa-android-screen') === 'virtual' ? 'virtual' : 'local',
  );
  const [savedLocalBackend, setSavedLocalBackend] = useState<LocalAndroidBackend | null>(() => {
    const raw = localStorage.getItem(LOCAL_BACKEND_STORAGE_KEY);
    return raw === 'shizuku' || raw === 'accessibility' ? raw : null;
  });
  const [sessionLocalBackend, setSessionLocalBackend] = useState<LocalAndroidBackend | null>(null);

  const [resolution, setResolution] = useState(() => {
    const saved = localStorage.getItem(DISPLAY_MODE_STORAGE_KEY);
    return saved === '1280x720' || saved === '1920x1080' ? saved : 'auto';
  });
  const [compatibleFocusOnly, setCompatibleFocusOnly] = useState(
    () => localStorage.getItem(COMPAT_FOCUS_STORAGE_KEY) === 'true',
  );
  const [foregroundAppGuardEnabled, setForegroundAppGuardEnabled] = useState(
    () => localStorage.getItem(FOREGROUND_GUARD_STORAGE_KEY) !== 'false',
  );

  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [activeStep, setActiveStep] = useState<AndroidOrchestrationStep | null>(null);
  const [justSucceeded, setJustSucceeded] = useState(false);
  const [error, setError] = useState('');
  const [queryFailed, setQueryFailed] = useState(false);
  const [overlayFallbackRequired, setOverlayFallbackRequired] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [highlightError, setHighlightError] = useState(false);

  const operation = useRef(false);
  const alive = useRef(true);
  const queryCounter = useRef(0);
  const autoCloseTimer = useRef<number | null>(null);
  const capsuleRef = useRef<HTMLButtonElement>(null);
  const prevModalOpen = useRef(false);
  const autoOverlayGrantAttemptedRef = useRef(false);

  const clearAutoClose = useCallback(() => {
    if (autoCloseTimer.current !== null) {
      window.clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = null;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearAutoClose();
    };
  }, [clearAutoClose]);

  useEffect(() => {
    if (prevModalOpen.current && !modalOpen) {
      setSessionLocalBackend(null);
      setHighlightError(false);
      setJustSucceeded(false);
      clearAutoClose();
      if (
        document.activeElement === null ||
        document.activeElement === document.body
      ) {
        capsuleRef.current?.focus();
      }
    }
    prevModalOpen.current = modalOpen;
  }, [modalOpen, clearAutoClose]);

  const refreshStatus = useCallback(
    async (force = false) => {
      if (operation.current || (!force && document.visibilityState !== 'visible')) return;
      const id = ++queryCounter.current;
      try {
        const [
          nextCapture,
          nextInput,
          nextVirtual,
          nextLocalShizuku,
          nextShizuku,
          nextOverlay,
          connection,
        ] = await Promise.all([
          invoke<NativeCapture>('fgaa_android_capture_status'),
          invoke<NativeInput>('fgaa_android_input_status'),
          invoke<VirtualCapture>('fgaa_android_virtual_capture_status'),
          getLocalShizukuStatus().catch(() => null),
          getShizukuStatus().catch(() => null),
          getOverlayPermissionStatus().catch(() => null),
          maaService.getConnectionStatus(instanceId).catch(() => 'Disconnected'),
        ]);
        if (!alive.current || id !== queryCounter.current || operation.current) return;

        setCapture(nextCapture);
        setInput(nextInput);
        setVirtual(nextVirtual);
        setLocalShizuku(nextLocalShizuku);
        setShizuku(nextShizuku);
        setOverlay(nextOverlay);

        if (nextOverlay?.granted || nextLocalShizuku?.overlayGranted) {
          setOverlayFallbackRequired(false);
        }

        if (nextVirtual.active) {
          setSource('virtual');
        } else if (nextLocalShizuku?.active) {
          setSource('local');
          setSavedLocalBackend('shizuku');
        } else if (nextCapture.active) {
          setSource('local');
          setSavedLocalBackend('accessibility');
        }

        setQueryFailed(false);
        const ready =
          connection === 'Connected' &&
          (nextVirtual.active ||
            Boolean(nextLocalShizuku?.active) ||
            (nextCapture.active && nextInput.enabled));
        setConnected(ready);
        setConnection(instanceId, ready ? 'Connected' : 'Disconnected');
      } catch {
        if (!alive.current || id !== queryCounter.current || operation.current) return;
        setCapture(null);
        setInput(null);
        setVirtual(null);
        setLocalShizuku(null);
        setConnected(false);
        setConnection(instanceId, 'Disconnected');
        setQueryFailed(true);
      }
    },
    [instanceId, setConnection],
  );

  useEffect(() => {
    void refreshStatus(true);
    const onRefresh = () => void refreshStatus(false);
    const timer = window.setInterval(onRefresh, 2000);
    window.addEventListener('focus', onRefresh);
    document.addEventListener('visibilitychange', onRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onRefresh);
      document.removeEventListener('visibilitychange', onRefresh);
    };
  }, [refreshStatus]);

  const shizukuGrantedReady = Boolean(shizuku?.available && shizuku?.supported && shizuku?.granted);
  const overlayChecked = overlay !== null;
  const overlayGranted = Boolean(overlay?.granted || localShizuku?.overlayGranted);

  // When Shizuku is granted and overlay permission is missing, silently grant once via Shizuku
  // without blocking UI or polluting the main-screen error banner.
  useEffect(() => {
    if (!shizukuGrantedReady) {
      autoOverlayGrantAttemptedRef.current = false;
      return;
    }
    if (
      !overlayChecked ||
      overlayGranted ||
      running ||
      busy ||
      operation.current ||
      autoOverlayGrantAttemptedRef.current
    ) {
      return;
    }

    autoOverlayGrantAttemptedRef.current = true;
    void grantOverlayViaShizuku()
      .then((result) => {
        if (!alive.current) return;
        if (result.granted) {
          setOverlayFallbackRequired(false);
          void refreshStatus(true);
        } else {
          setOverlayFallbackRequired(true);
        }
      })
      .catch(() => {
        if (alive.current) {
          setOverlayFallbackRequired(true);
        }
      });
  }, [shizukuGrantedReady, overlayChecked, overlayGranted, running, busy, refreshStatus]);

  const handleRefreshAll = useCallback(() => {
    void refreshStatus(true);
    void useAndroidServerStore.getState().refreshInstalledGames();
  }, [refreshStatus]);

  const effectiveLocalBackend: LocalAndroidBackend = localShizuku?.active
    ? 'shizuku'
    : capture?.active && !localShizuku?.active
      ? 'accessibility'
      : (sessionLocalBackend ?? chooseDefaultLocalBackend(shizuku, savedLocalBackend));

  const perform = async (
    action: () => Promise<unknown>,
    step?: AndroidOrchestrationStep,
  ) => {
    if (operation.current) return false;
    operation.current = true;
    clearAutoClose();
    setJustSucceeded(false);
    setBusy(true);
    setActiveStep(step ?? null);
    setError('');
    try {
      await action();
      return true;
    } catch (cause) {
      if (alive.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
      return false;
    } finally {
      operation.current = false;
      if (alive.current) {
        setBusy(false);
        setActiveStep(null);
        void refreshStatus(true);
      }
    }
  };

  const connectController = async (expandScreenshot: boolean) => {
    const config = await androidControllerConfig(shortSide);
    try {
      await maaService.getVersion();
    } catch {
      await maaService.init();
    }
    await maaService.createInstance(instanceId);
    await startGlobalCallbackListener();
    setConnection(instanceId, 'Connecting');
    try {
      const id = await maaService.connectController(instanceId, config);
      registerName(instanceId, id, t('nativeConnection.title'), 'device');
      if ((await waitForCtrlResult(id)) !== 'succeeded') {
        throw new Error(t('nativeConnection.failed'));
      }
      const status = await maaService.getConnectionStatus(instanceId);
      if (status !== 'Connected') {
        throw new Error(t('nativeConnection.captureRequired'));
      }
      setConnection(instanceId, 'Connected');
      if (expandScreenshot && !compactMobile) {
        useAppStore.getState().setScreenshotPanelExpanded(true);
      }
      if (alive.current) setConnected(true);
    } catch (cause) {
      setConnection(instanceId, 'Disconnected');
      throw cause;
    }
  };

  const scheduleAutoClose = () => {
    if (!alive.current) return;
    setJustSucceeded(true);
    clearAutoClose();
    autoCloseTimer.current = window.setTimeout(() => {
      autoCloseTimer.current = null;
      if (alive.current) {
        setJustSucceeded(false);
        setModalOpen(false);
      }
    }, AUTO_CLOSE_MS);
  };

  const handlePrimaryAction = () => {
    void perform(async () => {
      const onStep = (step: AndroidOrchestrationStep) => {
        if (alive.current) setActiveStep(step);
      };

      if (source === 'virtual') {
        const serverStore = useAndroidServerStore.getState();
        const pkg =
          serverStore.installedGames.find((g) => g.packageName === serverStore.packageName)
            ?.packageName ??
          serverStore.installedGames[0]?.packageName ??
          serverStore.packageName;
        await orchestrateVirtualShizukuConnect({
          packageName: pkg,
          resolution,
          compatibleOnly: compatibleFocusOnly,
          virtualAlreadyReady: isVirtualCaptureReady(virtual),
          connectMaa: () => connectController(true),
          options: { onStep },
        });
        scheduleAutoClose();
        return;
      }

      if (effectiveLocalBackend === 'shizuku') {
        const targetPackage = useAndroidServerStore.getState().packageName || undefined;
        await orchestrateLocalShizukuConnect({
          startArgs: {
            preferredTier: 0,
            foregroundAppGuardEnabled,
            targetPackage,
          },
          connectMaa: () => connectController(false),
          options: { onStep },
        });
        scheduleAutoClose();
        return;
      }

      const result = await orchestrateLocalAccessibilityConnect({
        input,
        capture,
        connectMaa: () => connectController(false),
        options: { onStep },
      });
      if (!result.openedSettings) {
        scheduleAutoClose();
      }
    });
  };

  const handleDisconnect = () => {
    if (running) return;
    void perform(async () => {
      const activeBackend = resolveActiveAndroidBackend({ virtual, localShizuku, capture });
      if (activeBackend === 'VIRTUAL_SHIZUKU' || source === 'virtual') {
        await invoke('fgaa_android_virtual_disconnect');
      } else if (activeBackend === 'LOCAL_SHIZUKU' || effectiveLocalBackend === 'shizuku') {
        await stopLocalShizuku();
      } else {
        await invoke('fgaa_android_capture_stop');
      }
      if (alive.current) {
        setConnected(false);
      }
      setConnection(instanceId, 'Disconnected');
    }, 'disconnecting');
  };

  const handleRequestShizuku = () => {
    void perform(async () => {
      const next = await requestShizukuPermission();
      if (alive.current) setShizuku(next);
    });
  };

  const handleGrantOverlay = () => {
    void perform(async () => {
      if (shizuku?.granted) {
        const result = await grantOverlayViaShizuku();
        if (result.granted) {
          if (alive.current) setOverlayFallbackRequired(false);
          return;
        }
        if (alive.current) setOverlayFallbackRequired(true);
        throw new Error(result.error || 'OVERLAY_FALLBACK_REQUIRED');
      }
      await openOverlaySettings();
    });
  };

  const handleOpenOverlaySettings = () => {
    void perform(async () => {
      const result = await openOverlaySettings();
      if (result.granted && alive.current) {
        setOverlayFallbackRequired(false);
      }
    });
  };

  const handleOpenAccessibilitySettings = () => {
    void perform(async () => {
      await invoke('fgaa_android_input_settings');
    });
  };

  const activeBackend = resolveActiveAndroidBackend({ virtual, localShizuku, capture });
  const modeDisabled = connected || busy || running || activeBackend !== 'NONE';

  const handleSelectSource = (next: AndroidScreenMode) => {
    if (modeDisabled || next === source) return;
    setSource(next);
    setError('');
    localStorage.setItem('fgaa-android-screen', next);
  };

  const handleSelectLocalBackend = (next: LocalAndroidBackend) => {
    if (modeDisabled) return;
    setSessionLocalBackend(next);
    setSavedLocalBackend(next);
    setError('');
    localStorage.setItem(LOCAL_BACKEND_STORAGE_KEY, next);
  };

  const handleChangeResolution = (next: string) => {
    setResolution(next);
    localStorage.setItem(DISPLAY_MODE_STORAGE_KEY, next);
  };

  const handleChangeCompatibleFocusOnly = (next: boolean) => {
    setCompatibleFocusOnly(next);
    localStorage.setItem(COMPAT_FOCUS_STORAGE_KEY, String(next));
  };

  const handleChangeForegroundAppGuardEnabled = (next: boolean) => {
    setForegroundAppGuardEnabled(next);
    localStorage.setItem(FOREGROUND_GUARD_STORAGE_KEY, String(next));
  };

  const ready =
    source === 'virtual'
      ? isVirtualCaptureReady(virtual)
      : effectiveLocalBackend === 'shizuku'
        ? isLocalShizukuReady(localShizuku)
        : isLocalAccessibilityReady(capture, input);

  const rawError =
    (source === 'virtual' ? virtual?.error : localShizuku?.error) ||
    error ||
    (queryFailed ? t('nativeConnection.queryFailed') : '');

  const classifiedError = rawError ? classifyAndroidConnectionError(rawError) : null;
  const displayedBannerError = classifiedError
    ? classifiedError.messageKey
      ? t(classifiedError.messageKey, { defaultValue: classifiedError.fallbackText })
      : classifiedError.fallbackText
    : '';

  const statusDotClass = connected
    ? 'bg-success'
    : displayedBannerError
      ? 'bg-error'
      : ready
        ? 'bg-amber-500'
        : 'bg-text-muted/40';

  const modeShortLabel =
    source === 'virtual' ? t('connectionBar.virtualShort') : t('connectionBar.localShort');

  const capsuleStatusLabel = connected
    ? t('connectionBar.connectedBadge')
    : busy
      ? t('connectionBar.connectingBadge')
      : displayedBannerError
        ? t('connectionBar.authLost')
        : ready
          ? t('connectionBar.readyBadge')
          : t('connectionBar.disconnected');

  return (
    <section className="space-y-2" aria-label={t('nativeConnection.title')}>
      {/* Unified 2-row control card: Row 1 (mode switcher + status/config), Row 2 (game client/server) */}
      <div
        data-testid="android-control-card"
        className="divide-y divide-border/70 overflow-hidden rounded-2xl border border-border bg-bg-secondary"
      >
        {/* Row 1: Mode Segmented Control + Borderless Status & Config Trigger */}
        <div className="flex min-h-[50px] flex-nowrap items-center justify-between gap-2 px-3 py-1.5">
          <div
            role="group"
            aria-label={t('connectionModal.chooseMode')}
            data-testid="android-mode-switcher"
            className="inline-flex shrink-0 items-center rounded-xl bg-bg-tertiary p-0.5"
          >
            <button
              type="button"
              id="fgaa-bar-mode-local"
              data-testid="bar-mode-local"
              aria-pressed={source === 'local'}
              disabled={modeDisabled}
              onClick={() => handleSelectSource('local')}
              className={clsx(
                'inline-flex min-h-[38px] items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
                source === 'local'
                  ? 'bg-bg-secondary font-medium text-accent shadow-xs'
                  : 'text-text-secondary hover:text-text-primary',
              )}
            >
              <Smartphone size={14} className="shrink-0" aria-hidden="true" />
              <span>{t('connectionBar.localShort')}</span>
            </button>
            <button
              type="button"
              id="fgaa-bar-mode-virtual"
              data-testid="bar-mode-virtual"
              aria-pressed={source === 'virtual'}
              disabled={modeDisabled}
              onClick={() => handleSelectSource('virtual')}
              className={clsx(
                'inline-flex min-h-[38px] items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
                source === 'virtual'
                  ? 'bg-bg-secondary font-medium text-accent shadow-xs'
                  : 'text-text-secondary hover:text-text-primary',
              )}
            >
              <Tv size={14} className="shrink-0" aria-hidden="true" />
              <span>{t('connectionBar.virtualShort')}</span>
            </button>
          </div>

          <button
            ref={capsuleRef}
            type="button"
            id="fgaa-connection-capsule"
            data-testid="android-connection-capsule"
            aria-label={`${modeShortLabel} · ${capsuleStatusLabel} · ${t('connectionBar.configureAndConnect')}`}
            aria-haspopup="dialog"
            aria-expanded={modalOpen}
            onClick={() => {
              setHighlightError(false);
              setModalOpen(true);
            }}
            className="inline-flex min-h-[40px] min-w-0 flex-1 items-center justify-end gap-1.5 rounded-xl px-2 text-xs transition-colors hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span
              data-testid="connection-capsule-dot"
              className={clsx('h-2 w-2 shrink-0 rounded-full', statusDotClass)}
              aria-hidden="true"
            />
            <span
              data-testid="connection-capsule-status"
              className={clsx(
                'truncate font-medium',
                connected
                  ? 'text-success'
                  : displayedBannerError
                    ? 'text-error'
                    : ready
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-text-secondary',
              )}
            >
              {capsuleStatusLabel}
            </span>
            <ChevronRight size={15} className="shrink-0 text-text-muted" aria-hidden="true" />
          </button>
        </div>

        {/* Row 2: Borderless Full-Width Game Client / Server Selector */}
        <div className="flex min-h-[46px] items-center gap-2 px-3 py-1">
          <AndroidServerBar embedded variant="cardRow" />
        </div>
      </div>

      {/* Compact error banner below card — clicking opens modal & highlights fault */}
      {displayedBannerError && (
        <button
          type="button"
          id="fgaa-connection-error-banner"
          data-testid="connection-error-banner"
          role="alert"
          onClick={() => {
            setHighlightError(true);
            setModalOpen(true);
          }}
          className="flex min-h-[40px] w-full items-center justify-between gap-2 rounded-2xl border border-error/30 bg-error/10 px-3 py-1.5 text-left text-xs text-error transition-colors hover:bg-error/15"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{displayedBannerError}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-0.5 font-medium">
            <span>{t('connectionBar.viewAndFix')}</span>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        </button>
      )}

      <AndroidConnectionModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        instanceId={instanceId}
        running={running}
        connected={connected}
        busy={busy}
        activeStep={activeStep}
        justSucceeded={justSucceeded}
        source={source}
        localBackend={effectiveLocalBackend}
        onSelectSource={handleSelectSource}
        onSelectLocalBackend={handleSelectLocalBackend}
        capture={capture}
        input={input}
        virtual={virtual}
        localShizuku={localShizuku}
        shizuku={shizuku}
        overlay={overlay}
        overlayFallbackRequired={overlayFallbackRequired}
        rawError={rawError}
        highlightError={highlightError}
        resolution={resolution}
        onChangeResolution={handleChangeResolution}
        compatibleFocusOnly={compatibleFocusOnly}
        onChangeCompatibleFocusOnly={handleChangeCompatibleFocusOnly}
        foregroundAppGuardEnabled={foregroundAppGuardEnabled}
        onChangeForegroundAppGuardEnabled={handleChangeForegroundAppGuardEnabled}
        onRefreshAll={handleRefreshAll}
        onRequestShizuku={handleRequestShizuku}
        onGrantOverlay={handleGrantOverlay}
        onOpenOverlaySettings={handleOpenOverlaySettings}
        onOpenAccessibilitySettings={handleOpenAccessibilitySettings}
        onPrimaryAction={handlePrimaryAction}
        onDisconnect={handleDisconnect}
        resources={resources}
        currentResourceName={currentResourceName}
        onSelectResource={onSelectResource}
        resourceError={resourceError}
        resourceDisabled={resourceDisabled}
      />
    </section>
  );
}
