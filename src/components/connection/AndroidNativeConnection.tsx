import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertCircle, ChevronRight, Smartphone, Tv } from 'lucide-react';
import { maaService } from '@/services/maaService';
import { useAppStore } from '@/stores/appStore';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { startGlobalCallbackListener, waitForCtrlResult, waitForResResult } from './callbackCache';
import { computeResourcePaths } from '@/utils/resourcePath';
import { isPageVisible, startVisibilityAwarePolling } from '@/utils/visibilityPolling';
import { flushOverlayPresetsSync } from '@/fgaa/useOverlayPresets';
import {
  INITIAL_ANDROID_CONNECTION_MEMORY,
  VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY,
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
  openShizukuApp,
  orchestrateLocalAccessibilityConnect,
  orchestrateLocalShizukuConnect,
  orchestrateVirtualShizukuConnect,
  prewarmAndroidInstanceResource,
  reconcileAndroidConnectionPoll,
  requestShizukuPermission,
  resolveActiveAndroidBackend,
  resolveVirtualDisplayResolution,
  stopLocalShizuku,
  useAndroidConnectionStore,
  type AndroidConnectionSessionMemory,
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
const COMPAT_FOCUS_STORAGE_KEY = 'fgaa-android-virtual-compat-focus';
const FOREGROUND_GUARD_STORAGE_KEY = 'fgaa-android-local-fg-guard';
const AUTO_CLOSE_MS = 600;
const persistedSessionMemory = new Map<string, AndroidConnectionSessionMemory>();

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

  const [resolution, setResolution] = useState(() =>
    resolveVirtualDisplayResolution(localStorage.getItem(VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY)),
  );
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
  const rebindInFlight = useRef(false);
  const disconnectEpoch = useRef(0);
  const runningRef = useRef(running);
  const alive = useRef(true);
  const queryCounter = useRef(0);
  const autoCloseTimer = useRef<number | null>(null);
  const settleRetryTimer = useRef<number | null>(null);
  const capsuleRef = useRef<HTMLButtonElement>(null);
  const prevModalOpen = useRef(false);
  const autoOverlayGrantAttemptedRef = useRef(false);

  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  const clearAutoClose = useCallback(() => {
    if (autoCloseTimer.current !== null) {
      window.clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = null;
    }
  }, []);

  const clearSettleRetry = useCallback(() => {
    if (settleRetryTimer.current !== null) {
      window.clearTimeout(settleRetryTimer.current);
      settleRetryTimer.current = null;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearAutoClose();
      clearSettleRetry();
    };
  }, [clearAutoClose, clearSettleRetry]);

  useEffect(() => {
    disconnectEpoch.current += 1;
    clearSettleRetry();
  }, [instanceId, clearSettleRetry]);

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

  const warmInstanceResource = useCallback(
    (targetInstanceId: string) => {
      if (!targetInstanceId) return;
      const appState = useAppStore.getState();
      const pi = appState.projectInterface;
      const basePath = appState.basePath;
      if (!pi || !basePath) return;
      const preferredResourceName =
        appState.selectedResource[targetInstanceId] ||
        appState.instances.find((inst) => inst.id === targetInstanceId)?.resourceName ||
        pi.resource?.[0]?.name;
      const resource =
        pi.resource?.find((item) => item.name === preferredResourceName) ?? pi.resource?.[0];
      if (!resource) return;
      const ctrlName = appState.selectedController[targetInstanceId] || pi.controller?.[0]?.name;
      const controller = pi.controller?.find((item) => item.name === ctrlName) ?? pi.controller?.[0];
      const resourcePaths = computeResourcePaths(resource, controller, basePath);
      if (resourcePaths.length === 0) return;

      // Issue #23: Non-blocking resource prewarm so switching immediately to FGO after
      // "开启悬浮按钮并连接" already has MAA Resource Bundle mounted (with Rust auto-prewarm as fallback).
      void prewarmAndroidInstanceResource({
        instanceId: targetInstanceId,
        resourcePaths,
        isResourceLoaded: (id) => maaService.isResourceLoaded(id),
        loadResource: (id, paths) => maaService.loadResource(id, paths),
        waitForResourceResult: (resId) => waitForResResult(resId, 60000),
        onLoaded: () => {
          useAppStore.getState().setInstanceResourceLoaded(targetInstanceId, true);
        },
      });
    },
    [],
  );

  const connectController = useCallback(
    async (expandScreenshot: boolean, expectedEpoch?: number) => {
      const config = await androidControllerConfig(shortSide);
      try {
        await maaService.getVersion();
      } catch {
        await maaService.init();
      }
      await maaService.createInstance(instanceId);
      await startGlobalCallbackListener();
      if (expectedEpoch !== undefined && expectedEpoch !== disconnectEpoch.current) {
        return;
      }
      if (expectedEpoch === undefined) {
        setConnection(instanceId, 'Connecting');
      }
      try {
        const id = await maaService.connectController(instanceId, config);
        registerName(instanceId, id, t('nativeConnection.title'), 'device');
        if ((await waitForCtrlResult(id)) !== 'succeeded') {
          throw new Error(t('nativeConnection.failed'));
        }
        if (expectedEpoch !== undefined && expectedEpoch !== disconnectEpoch.current) {
          return;
        }
        const status = await maaService.getConnectionStatus(instanceId);
        if (status !== 'Connected') {
          throw new Error(t('nativeConnection.captureRequired'));
        }
        if (expectedEpoch !== undefined && expectedEpoch !== disconnectEpoch.current) {
          return;
        }
        // Issue #7: Guarantee ownerId + Connected status are recorded and immediately flushed to
        // Rust overlay registry BEFORE resolving so overlay "运行预设任务" is ready immediately.
        useAndroidConnectionStore.setState({ ownerId: instanceId });
        setConnection(instanceId, 'Connected');
        await flushOverlayPresetsSync().catch(() => {});
        // Issue #23: Kick off non-blocking MAA Resource Bundle prewarm right on connect.
        warmInstanceResource(instanceId);
        if (expandScreenshot && !compactMobile) {
          useAppStore.getState().setScreenshotPanelExpanded(true);
        }
        if (alive.current) setConnected(true);
      } catch (cause) {
        if (expectedEpoch === undefined || expectedEpoch === disconnectEpoch.current) {
          setConnection(instanceId, 'Disconnected');
        }
        throw cause;
      }
    },
    [compactMobile, instanceId, registerName, setConnection, shortSide, t, warmInstanceResource],
  );

  const refreshStatus = useCallback(
    async (force = false) => {
      if (operation.current || rebindInFlight.current || (!force && !isPageVisible())) {
        return;
      }
      const id = ++queryCounter.current;
      const epoch = disconnectEpoch.current;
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
        if (
          !alive.current ||
          id !== queryCounter.current ||
          operation.current ||
          rebindInFlight.current ||
          epoch !== disconnectEpoch.current
        ) {
          return;
        }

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

        const prevMemory =
          persistedSessionMemory.get(instanceId) ?? INITIAL_ANDROID_CONNECTION_MEMORY;
        const decision = reconcileAndroidConnectionPoll({
          connectionStatus: connection,
          virtual: nextVirtual,
          localShizuku: nextLocalShizuku,
          capture: nextCapture,
          input: nextInput,
          running: runningRef.current,
          memory: prevMemory,
          nowMs: Date.now(),
        });
        persistedSessionMemory.set(instanceId, decision.nextMemory);

        if (decision.kind === 'connected') {
          clearSettleRetry();
          if (nextVirtual.active) {
            setSource('virtual');
          }
          const currentOwner = useAndroidConnectionStore.getState().ownerId;
          const instances = useAppStore.getState().instances;
          if (
            instanceId &&
            (!currentOwner ||
              currentOwner !== instanceId ||
              !instances.some((item) => item.id === currentOwner))
          ) {
            useAndroidConnectionStore.setState({ ownerId: instanceId });
          }
          setConnected(true);
          setConnection(instanceId, 'Connected');
          if (!useAppStore.getState().instanceResourceLoaded[instanceId]) {
            warmInstanceResource(instanceId);
          }
          return;
        }

        if (decision.kind === 'settling') {
          setConnected(true);
          clearSettleRetry();
          settleRetryTimer.current = window.setTimeout(() => {
            settleRetryTimer.current = null;
            void refreshStatus(false);
          }, decision.retryDelayMs);
          return;
        }

        const clearOwnedDisconnect = () => {
          if (useAndroidConnectionStore.getState().ownerId === instanceId) {
            useAndroidConnectionStore.setState({ ownerId: null });
          }
        };

        if (decision.kind === 'rebind') {
          clearSettleRetry();
          setConnected(true);
          rebindInFlight.current = true;
          void connectController(false, epoch)
            .catch(() => {
              if (alive.current && !operation.current && epoch === disconnectEpoch.current) {
                clearOwnedDisconnect();
                setConnected(false);
                setConnection(instanceId, 'Disconnected');
              }
            })
            .finally(() => {
              rebindInFlight.current = false;
              if (alive.current && !operation.current && epoch === disconnectEpoch.current) {
                void refreshStatus(true);
              }
            });
          return;
        }

        clearSettleRetry();
        clearOwnedDisconnect();
        setConnected(false);
        setConnection(instanceId, 'Disconnected');
      } catch {
        if (
          !alive.current ||
          id !== queryCounter.current ||
          operation.current ||
          rebindInFlight.current
        ) {
          return;
        }
        clearSettleRetry();
        if (useAndroidConnectionStore.getState().ownerId === instanceId) {
          useAndroidConnectionStore.setState({ ownerId: null });
        }
        persistedSessionMemory.delete(instanceId);
        setCapture(null);
        setInput(null);
        setVirtual(null);
        setLocalShizuku(null);
        setConnected(false);
        setConnection(instanceId, 'Disconnected');
        setQueryFailed(true);
      }
    },
    [clearSettleRetry, connectController, instanceId, setConnection, warmInstanceResource],
  );

  useEffect(
    () =>
      startVisibilityAwarePolling({
        intervalMs: 2000,
        onPoll: () => {
          void refreshStatus(false);
        },
      }),
    [refreshStatus],
  );

  // Immediately reconcile local Tasks tab status, Android connection ownership, and Live Screenshot
  // readiness whenever Rust emits `state-changed` (e.g. external Agent launching Virtual Display).
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    const handleStateChanged = (changedInstanceId: string, kind: string) => {
      if (!active) return;
      if (changedInstanceId !== instanceId && changedInstanceId !== 'default') return;
      if (
        kind === 'connected' ||
        kind === 'disconnected' ||
        kind === 'task-started' ||
        kind === 'task-stopped'
      ) {
        void refreshStatus(true);
      }
    };

    const inTauri =
      typeof window !== 'undefined' &&
      ('__TAURI__' in window || '__TAURI_INTERNALS__' in window);

    if (inTauri) {
      void import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<{ instance_id: string; kind: string }>('state-changed', (event) => {
            handleStateChanged(event.payload.instance_id, event.payload.kind);
          }),
        )
        .then((fn) => {
          if (!active) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
    } else {
      void import('@/services/wsService')
        .then((ws) => {
          const fn = ws.onStateChanged(handleStateChanged);
          if (!active) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
      unlisten?.();
    };
  }, [instanceId, refreshStatus]);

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

  const runPrimaryConnect = (): Promise<boolean> =>
    perform(async () => {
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

  const handlePrimaryAction = () => {
    void runPrimaryConnect();
  };

  const runDisconnect = (): Promise<boolean> => {
    if (running) return Promise.resolve(false);
    disconnectEpoch.current += 1;
    clearSettleRetry();
    persistedSessionMemory.set(instanceId, INITIAL_ANDROID_CONNECTION_MEMORY);
    return perform(async () => {
      const activeBackend = resolveActiveAndroidBackend({ virtual, localShizuku, capture });
      if (activeBackend === 'VIRTUAL_SHIZUKU' || source === 'virtual') {
        await invoke('fgaa_android_virtual_disconnect');
      } else if (activeBackend === 'LOCAL_SHIZUKU' || effectiveLocalBackend === 'shizuku') {
        await stopLocalShizuku();
      } else {
        await invoke('fgaa_android_capture_stop');
      }
      if (useAndroidConnectionStore.getState().ownerId === instanceId) {
        useAndroidConnectionStore.setState({ ownerId: null });
      }
      if (alive.current) {
        setConnected(false);
      }
      setConnection(instanceId, 'Disconnected');
    }, 'disconnecting');
  };

  const handleDisconnect = () => {
    void runDisconnect();
  };

  const handleRequestShizuku = () => {
    void perform(async () => {
      const next = await requestShizukuPermission();
      if (alive.current) setShizuku(next);
    });
  };

  const handleOpenShizukuApp = () => {
    void perform(async () => {
      const result = await openShizukuApp();
      if (!result.installed) {
        throw new Error('SHIZUKU_NOT_INSTALLED');
      }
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
    const resolved = resolveVirtualDisplayResolution(next);
    setResolution(resolved);
    localStorage.setItem(VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY, resolved);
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

  const permissionsReady =
    source === 'virtual'
      ? shizukuGrantedReady
      : effectiveLocalBackend === 'shizuku'
        ? shizukuGrantedReady && overlayGranted
        : Boolean(input?.enabled && !input.fault);

  const runPrimaryConnectRef = useRef(runPrimaryConnect);
  runPrimaryConnectRef.current = runPrimaryConnect;
  const runDisconnectRef = useRef(runDisconnect);
  runDisconnectRef.current = runDisconnect;

  useEffect(() => {
    useAndroidConnectionStore.setState({
      source,
      localBackend: effectiveLocalBackend,
      activeBackend,
      connected,
      busy,
      activeStep,
      overlayShowing: Boolean(localShizuku?.overlayShowing),
      permissionsReady,
      hasError: Boolean(displayedBannerError),
      triggerConnect: () => runPrimaryConnectRef.current(),
      triggerDisconnect: () => runDisconnectRef.current(),
      openConnectionModal: (highlight?: boolean) => {
        setHighlightError(Boolean(highlight));
        setModalOpen(true);
      },
    });
  }, [
    source,
    effectiveLocalBackend,
    activeBackend,
    connected,
    busy,
    activeStep,
    localShizuku?.overlayShowing,
    permissionsReady,
    displayedBannerError,
  ]);

  useEffect(
    () => () => {
      useAndroidConnectionStore.setState({
        triggerConnect: null,
        triggerDisconnect: null,
        openConnectionModal: null,
      });
    },
    [],
  );

  const showTapToConnectCta = !connected && !busy && !displayedBannerError;

  const statusDotClass = connected
    ? 'bg-success'
    : displayedBannerError
      ? 'bg-error'
      : ready
        ? 'bg-amber-500'
        : 'bg-accent';

  const modeShortLabel =
    source === 'virtual' ? t('connectionBar.virtualShort') : t('connectionBar.localShort');

  const capsuleStatusLabel = connected
    ? t('connectionBar.connectedBadge')
    : busy
      ? t('connectionBar.connectingBadge')
      : displayedBannerError
        ? t('connectionBar.authLost')
        : t('connectionBar.tapToConnect');

  return (
    <section className="space-y-2" aria-label={t('nativeConnection.title')}>
      {/* Unified 2-row control card: Row 1 (mode switcher + status/config), Row 2 (game client/server) */}
      <div
        data-testid="android-control-card"
        className="divide-y divide-border/70 overflow-hidden rounded-2xl border border-border bg-bg-secondary"
      >
        {/* Row 1: Mode Segmented Control + Status / One-Tap Connect Capsule */}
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
            data-cta={showTapToConnectCta ? 'tap-to-connect' : 'status'}
            aria-label={`${modeShortLabel} · ${capsuleStatusLabel} · ${t('connectionBar.configureAndConnect')}`}
            aria-haspopup="dialog"
            aria-expanded={modalOpen}
            onClick={() => {
              setHighlightError(false);
              setModalOpen(true);
            }}
            className="inline-flex min-h-[40px] min-w-0 flex-1 items-center justify-end rounded-xl text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span
              className={clsx(
                'inline-flex max-w-full items-center gap-1.5 transition-colors',
                showTapToConnectCta
                  ? 'rounded-full border border-accent/25 bg-accent/12 px-2.5 py-1.5 text-accent hover:bg-accent/18'
                  : 'rounded-xl px-2 py-1 hover:bg-bg-hover/70',
              )}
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
                      : showTapToConnectCta
                        ? 'text-accent'
                        : 'text-text-secondary',
                )}
              >
                {capsuleStatusLabel}
              </span>
              <ChevronRight
                size={15}
                className={clsx(
                  'shrink-0',
                  showTapToConnectCta ? 'text-accent' : 'text-text-muted',
                )}
                aria-hidden="true"
              />
            </span>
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
        onOpenShizukuApp={handleOpenShizukuApp}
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
