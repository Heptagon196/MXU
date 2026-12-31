import type {
  ActiveAndroidBackend,
  AndroidOrchestrationStep,
  AndroidScreenMode,
} from './androidConnection';

export type AndroidSmartStartActionKind =
  | 'stopping'
  | 'running'
  | 'starting'
  | 'run_tasks'
  | 'connect_and_run'
  | 'guide_and_run'
  | 'start_overlay'
  | 'guide_overlay'
  | 'start_virtual'
  | 'guide_virtual'
  | 'quick_run_sheet';

export type AndroidSmartStartTone = 'accent' | 'error' | 'warning' | 'success';

export type AndroidSmartStartIcon = 'play' | 'stop' | 'loader' | 'overlay' | 'virtual' | 'swords' | 'shield';

export interface AndroidSmartStartInput {
  isRunning: boolean;
  isStarting: boolean;
  isStopping: boolean;
  canRunTasks: boolean;
  enabledTaskCount: number;
  source: AndroidScreenMode;
  activeBackend: ActiveAndroidBackend;
  connected: boolean;
  connectionBusy: boolean;
  activeStep: AndroidOrchestrationStep | null;
  permissionsReady: boolean;
  hasConnectionError: boolean;
}

export interface AndroidSmartStartResolution {
  kind: AndroidSmartStartActionKind;
  /** Translation key in the `fgaa` namespace (under `androidSmartStart.*`). */
  labelKey: string;
  tone: AndroidSmartStartTone;
  icon: AndroidSmartStartIcon;
  disabled: boolean;
  /** Whether the companion button beside Start/Stop should switch to Live View. */
  showLiveViewShortcut: boolean;
}

/**
 * Pure state machine driving the single smart primary launch button on the Android Tasks page.
 * Guarantees the button always reflects the real execution mode (Current Screen / Virtual Screen),
 * connection readiness, permission state, and task queue status without ever becoming a dead disabled button.
 */
export function resolveAndroidSmartStartState(
  input: AndroidSmartStartInput,
): AndroidSmartStartResolution {
  if (input.isStopping) {
    return {
      kind: 'stopping',
      labelKey: 'androidSmartStart.stopping',
      tone: 'warning',
      icon: 'loader',
      disabled: true,
      showLiveViewShortcut: true,
    };
  }

  if (input.isRunning) {
    return {
      kind: 'running',
      labelKey: 'androidSmartStart.stopTasks',
      tone: 'error',
      icon: 'stop',
      disabled: false,
      showLiveViewShortcut: true,
    };
  }

  if (input.isStarting || input.connectionBusy) {
    return {
      kind: 'starting',
      labelKey:
        input.activeStep === 'disconnecting'
          ? 'androidSmartStart.disconnecting'
          : input.connectionBusy
            ? 'androidSmartStart.connecting'
            : 'androidSmartStart.starting',
      tone: 'success',
      icon: 'loader',
      disabled: true,
      showLiveViewShortcut: false,
    };
  }

  const effectiveConnected = input.connected || input.activeBackend !== 'NONE';
  const needsPermissionOrRepair = !input.permissionsReady || input.hasConnectionError;

  // Case 1: Enabled tasks exist in the queue -> direct run or 1-tap connect & run
  if (input.canRunTasks && input.enabledTaskCount > 0) {
    if (effectiveConnected) {
      return {
        kind: 'run_tasks',
        labelKey: 'androidSmartStart.startTasks',
        tone: 'accent',
        icon: 'play',
        disabled: false,
        showLiveViewShortcut: false,
      };
    }
    if (needsPermissionOrRepair) {
      return {
        kind: 'guide_and_run',
        labelKey: 'androidSmartStart.guideAndRun',
        tone: 'accent',
        icon: 'shield',
        disabled: false,
        showLiveViewShortcut: false,
      };
    }
    return {
      kind: 'connect_and_run',
      labelKey: 'androidSmartStart.connectAndRun',
      tone: 'accent',
      icon: 'play',
      disabled: false,
      showLiveViewShortcut: false,
    };
  }

  // Case 2: No enabled tasks + already connected (Overlay or Virtual Screen standby) -> Quick Run sheet
  if (effectiveConnected) {
    return {
      kind: 'quick_run_sheet',
      labelKey: 'androidSmartStart.quickRun',
      tone: 'accent',
      icon: 'swords',
      disabled: false,
      showLiveViewShortcut: false,
    };
  }

  // Case 3: No enabled tasks + disconnected -> 1-tap start Overlay (local) or Virtual Screen (virtual)
  if (input.source === 'virtual') {
    if (needsPermissionOrRepair) {
      return {
        kind: 'guide_virtual',
        labelKey: 'androidSmartStart.guideVirtual',
        tone: 'accent',
        icon: 'shield',
        disabled: false,
        showLiveViewShortcut: false,
      };
    }
    return {
      kind: 'start_virtual',
      labelKey: 'androidSmartStart.startVirtual',
      tone: 'accent',
      icon: 'virtual',
      disabled: false,
      showLiveViewShortcut: false,
    };
  }

  if (needsPermissionOrRepair) {
    return {
      kind: 'guide_overlay',
      labelKey: 'androidSmartStart.guideOverlay',
      tone: 'accent',
      icon: 'shield',
      disabled: false,
      showLiveViewShortcut: false,
    };
  }

  return {
    kind: 'start_overlay',
    labelKey: 'androidSmartStart.startOverlay',
    tone: 'accent',
    icon: 'overlay',
    disabled: false,
    showLiveViewShortcut: false,
  };
}
