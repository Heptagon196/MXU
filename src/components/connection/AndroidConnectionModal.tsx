import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Info,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tv,
} from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import {
  SwitchButton,
  formButtonClass,
  formInputClass,
  primaryButtonClass,
} from '@/components/FormControls';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import {
  classifyAndroidConnectionError,
  isLocalAccessibilityReady,
  isLocalShizukuReady,
  isPresetVirtualDisplayResolution,
  isShizukuUsable,
  isVirtualCaptureReady,
  resolveActiveAndroidBackend,
  resolveVirtualDisplayResolution,
  type AndroidOrchestrationStep,
  type AndroidRepairAction,
  type AndroidScreenMode,
  type LocalAndroidBackend,
  type LocalShizukuStatus,
  type NativeCapture,
  type NativeInput,
  type OverlayPermissionStatus,
  type ShizukuAccess,
  type VirtualCapture,
} from '@/fgaa/androidConnection';

export interface ResourcePackOption {
  name: string;
  label: string;
  disabled?: boolean;
}

export interface AndroidConnectionModalProps {
  open: boolean;
  onClose: () => void;
  instanceId: string;
  running: boolean;
  connected: boolean;
  busy: boolean;
  activeStep: AndroidOrchestrationStep | null;
  justSucceeded: boolean;
  source: AndroidScreenMode;
  localBackend: LocalAndroidBackend;
  onSelectSource: (next: AndroidScreenMode) => void;
  onSelectLocalBackend: (next: LocalAndroidBackend) => void;
  capture: NativeCapture | null;
  input: NativeInput | null;
  virtual: VirtualCapture | null;
  localShizuku: LocalShizukuStatus | null;
  shizuku: ShizukuAccess | null;
  overlay: OverlayPermissionStatus | null;
  overlayFallbackRequired: boolean;
  rawError: string;
  highlightError: boolean;
  resolution: string;
  onChangeResolution: (next: string) => void;
  compatibleFocusOnly: boolean;
  onChangeCompatibleFocusOnly: (next: boolean) => void;
  foregroundAppGuardEnabled: boolean;
  onChangeForegroundAppGuardEnabled: (next: boolean) => void;
  onRefreshAll: () => void;
  onRequestShizuku: () => void;
  onOpenShizukuApp?: () => void;
  onGrantOverlay: () => void;
  onOpenOverlaySettings: () => void;
  onOpenAccessibilitySettings: () => void;
  onPrimaryAction: () => void;
  onDisconnect: () => void;
  resources?: ResourcePackOption[];
  currentResourceName?: string;
  onSelectResource?: (name: string) => void;
  resourceError?: string | null;
  resourceDisabled?: boolean;
}

export function AndroidConnectionModal({
  open,
  onClose,
  instanceId,
  running,
  connected,
  busy,
  activeStep,
  justSucceeded,
  source,
  localBackend,
  onSelectSource,
  onSelectLocalBackend,
  capture,
  input,
  virtual,
  localShizuku,
  shizuku,
  overlay,
  overlayFallbackRequired,
  rawError,
  highlightError,
  resolution,
  onChangeResolution,
  compatibleFocusOnly,
  onChangeCompatibleFocusOnly,
  foregroundAppGuardEnabled,
  onChangeForegroundAppGuardEnabled,
  onRefreshAll,
  onRequestShizuku,
  onOpenShizukuApp,
  onGrantOverlay,
  onOpenOverlaySettings,
  onOpenAccessibilitySettings,
  onPrimaryAction,
  onDisconnect,
  resources = [],
  currentResourceName,
  onSelectResource,
  resourceError,
  resourceDisabled = false,
}: AndroidConnectionModalProps) {
  const { t } = useTranslation('fgaa');
  const titleId = useId();
  const virtualResolutionSelectId = useId();
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const games = useAndroidServerStore((s) => s.installedGames);
  const selectedPackage = useAndroidServerStore((s) => s.packageName);
  const gamesLoaded = useAndroidServerStore((s) => s.gamesLoaded);
  const gamesFailed = useAndroidServerStore((s) => s.gamesFailed);
  const setPackageName = useAndroidServerStore((s) => s.setPackageName);
  const refreshInstalledGames = useAndroidServerStore((s) => s.refreshInstalledGames);

  const handleRequestClose = () => {
    if (busy) return;
    onClose();
  };

  const onRefreshAllRef = useRef(onRefreshAll);
  useEffect(() => {
    onRefreshAllRef.current = onRefreshAll;
  }, [onRefreshAll]);

  // Auto-refresh permissions and installed games on modal open and app focus/visibility return.
  useEffect(() => {
    if (!open) return;
    onRefreshAllRef.current();
    void refreshInstalledGames();
    const handleReturn = () => {
      if (document.visibilityState === 'visible') {
        onRefreshAllRef.current();
        void refreshInstalledGames();
      }
    };
    window.addEventListener('focus', handleReturn);
    document.addEventListener('visibilitychange', handleReturn);
    return () => {
      window.removeEventListener('focus', handleReturn);
      document.removeEventListener('visibilitychange', handleReturn);
    };
  }, [open, refreshInstalledGames]);

  if (!open) return null;

  const activeBackend = resolveActiveAndroidBackend({ virtual, localShizuku, capture });
  const shizukuUsable = isShizukuUsable(shizuku);
  const shizukuGranted = Boolean(shizukuUsable && shizuku?.granted);
  const overlayGranted = Boolean(overlay?.granted ?? localShizuku?.overlayGranted);
  const accessibilityReady = Boolean(input?.enabled && !input.fault);
  const localAccessibilityCaptureReady = isLocalAccessibilityReady(capture, input);
  const virtualReady = isVirtualCaptureReady(virtual);
  const localShizukuReady = isLocalShizukuReady(localShizuku);

  const modeDisabled =
    connected ||
    busy ||
    running ||
    activeBackend !== 'NONE';

  const effectiveSelectedPackage = games.some((game) => game.packageName === selectedPackage)
    ? selectedPackage
    : (games[0]?.packageName ?? '');
  const normalizedResolution = resolveVirtualDisplayResolution(resolution);
  const isCustomResolution = !isPresetVirtualDisplayResolution(normalizedResolution);

  const classifiedError = rawError ? classifyAndroidConnectionError(rawError) : null;
  const friendlyErrorText = classifiedError
    ? classifiedError.messageKey
      ? t(classifiedError.messageKey, { defaultValue: classifiedError.fallbackText })
      : classifiedError.fallbackText
    : '';

  const handleRepairAction = (action: AndroidRepairAction) => {
    if (busy || !action) return;
    if (action === 'requestShizuku') onRequestShizuku();
    else if (action === 'openOverlaySettings') onOpenOverlaySettings();
    else if (action === 'openAccessibilitySettings') onOpenAccessibilitySettings();
  };

  // Header status badge
  const anyReady = virtualReady || localShizukuReady || localAccessibilityCaptureReady;
  const headerBadge = connected
    ? { label: t('connectionBar.connectedBadge'), cls: 'bg-success/15 text-success' }
    : busy
      ? { label: t('connectionBar.connectingBadge'), cls: 'bg-accent/15 text-accent' }
      : anyReady
        ? {
            label: t('connectionBar.readyBadge'),
            cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
          }
        : { label: t('connectionBar.disconnected'), cls: 'bg-bg-tertiary text-text-secondary' };

  // Running card details (when connected)
  const runningModeLabel =
    activeBackend === 'VIRTUAL_SHIZUKU'
      ? t('connectionModal.modeVirtualShizuku')
      : activeBackend === 'LOCAL_SHIZUKU'
        ? t('connectionModal.modeLocalShizuku')
        : t('connectionModal.modeLocalAccessibility');

  const captureMethodText =
    activeBackend === 'VIRTUAL_SHIZUKU'
      ? t('connectionModal.captureTiers.VIRTUAL_SHIZUKU')
      : activeBackend === 'LOCAL_SHIZUKU'
        ? t(`connectionModal.captureTiers.${localShizuku?.captureTier ?? 'NONE'}`, {
            defaultValue: localShizuku?.captureTier ?? 'NONE',
          })
        : t('connectionModal.captureTiers.LOCAL_ACCESSIBILITY');

  const activeResolutionText =
    activeBackend === 'VIRTUAL_SHIZUKU' && virtual && virtual.width > 0 && virtual.height > 0
      ? `${virtual.width} × ${virtual.height}`
      : activeBackend === 'LOCAL_SHIZUKU' &&
          localShizuku &&
          localShizuku.width > 0 &&
          localShizuku.height > 0
        ? `${localShizuku.width} × ${localShizuku.height}`
        : capture && capture.width > 0 && capture.height > 0
          ? `${capture.width} × ${capture.height}`
          : '—';

  const overlayStatusText = (() => {
    if (activeBackend === 'LOCAL_SHIZUKU') {
      if (!overlayGranted) return t('connectionModal.overlayHosts.APPLICATION_OVERLAY_PENDING');
      if (localShizuku?.overlayShowing || overlay?.showing) {
        return t('connectionModal.overlayHosts.APPLICATION_OVERLAY');
      }
      return t('connectionModal.overlayHosts.APPLICATION_OVERLAY_HIDDEN');
    }
    if (activeBackend === 'LOCAL_ACCESSIBILITY') {
      return t('connectionModal.overlayHosts.ACCESSIBILITY_OVERLAY');
    }
    return t('connectionModal.overlayHosts.NONE');
  })();

  // Primary CTA label & disabled state
  const stepText = activeStep ? t(`connectionModal.steps.${activeStep}`) : t('nativeConnection.working');

  const disconnectLabel =
    activeBackend === 'VIRTUAL_SHIZUKU' || source === 'virtual'
      ? t('connectionModal.cta.disconnectVirtual')
      : t('connectionModal.cta.disconnectLocal');

  const primaryCta = (() => {
    if (source === 'virtual') {
      return {
        label: t('connectionModal.cta.virtualConnect'),
        disabled:
          busy ||
          running ||
          !instanceId ||
          (!virtualReady && (!shizukuGranted || !gamesLoaded || !effectiveSelectedPackage || gamesFailed)),
      };
    }
    if (localBackend === 'shizuku') {
      return {
        label: t('connectionModal.cta.localShizukuConnect'),
        disabled: busy || running || !instanceId || (!localShizukuReady && !shizukuGranted),
      };
    }
    if (!accessibilityReady) {
      return {
        label: t('connectionModal.cta.openAccessibility'),
        disabled: busy || running,
      };
    }
    return {
      label: t('connectionModal.cta.localAccessibilityConnect'),
      disabled: busy || running || !instanceId,
    };
  })();

  const showAdvancedSection =
    source === 'virtual' ||
    (source === 'local' && localBackend === 'shizuku') ||
    resources.length > 0;

  const renderShizukuRow = () => {
    const isChecking = shizuku === null;
    const isUnavailable = Boolean(shizuku && !shizuku.available);
    const isUnsupported = Boolean(shizuku?.available && !shizuku.supported);
    const isRequesting = Boolean(shizuku?.requesting);
    const isDenied = Boolean(
      shizuku &&
        (shizuku.outcome === 'denied' || (shizukuUsable && !shizuku.granted && !shizuku.canRequest)),
    );

    const showShizukuGuidance =
      !isChecking && !shizukuGranted && !isRequesting && (isUnavailable || isDenied);

    return (
      <div className="space-y-2 px-3 py-2.5" data-testid="checklist-shizuku">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {shizukuGranted ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
            ) : isChecking || isRequesting ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
            ) : (
              <AlertCircle
                className={clsx(
                  'h-4 w-4 shrink-0',
                  isUnavailable || isUnsupported || isDenied
                    ? 'text-error'
                    : 'text-amber-600 dark:text-amber-400',
                )}
                aria-hidden="true"
              />
            )}
            <div className="min-w-0">
              <div className="text-xs font-medium text-text-primary">
                {t('connectionModal.shizukuLabel')}
              </div>
              <div className="text-[11px] text-text-secondary">
                {shizukuGranted
                  ? t('connectionModal.shizukuReady')
                  : isRequesting
                    ? t('connectionModal.shizukuRequesting')
                    : isChecking
                      ? t('androidPrivilege.checking')
                      : isUnavailable
                        ? t('connectionModal.shizukuUnavailable')
                        : isUnsupported
                          ? t('connectionModal.shizukuUnsupported')
                          : isDenied
                            ? t('connectionModal.shizukuDenied')
                            : t('connectionModal.shizukuNotGranted')}
              </div>
            </div>
          </div>
          {shizukuGranted ? (
            <span className="shrink-0 text-[11px] font-medium text-success">
              {t('connectionModal.shizukuReady')}
            </span>
          ) : shizukuUsable && !isRequesting && !isDenied ? (
            <button
              type="button"
              data-testid="checklist-shizuku-grant"
              disabled={busy || !shizuku?.canRequest}
              onClick={onRequestShizuku}
              className="shrink-0 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
            >
              {t('connectionModal.grantAction')}
            </button>
          ) : !isChecking && !isRequesting ? (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {onOpenShizukuApp && (isUnavailable || isDenied) && (
                <button
                  type="button"
                  data-testid="checklist-shizuku-open"
                  disabled={busy}
                  onClick={onOpenShizukuApp}
                  className="inline-flex items-center gap-1 rounded-lg border border-accent/40 bg-accent/10 px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                >
                  <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t('connectionModal.openShizukuAction')}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="checklist-shizuku-check"
                disabled={busy}
                onClick={onRefreshAll}
                className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t('connectionModal.checkStatusAction')}</span>
              </button>
            </div>
          ) : null}
        </div>
        {showShizukuGuidance && (
          <div
            data-testid="checklist-shizuku-guide"
            className="rounded-lg border border-border/70 bg-bg-tertiary/60 px-2.5 py-2 text-[11px] leading-relaxed text-text-secondary"
          >
            {isDenied
              ? t('connectionModal.shizukuDeniedHint')
              : t('connectionModal.shizukuStartupHint')}
          </div>
        )}
      </div>
    );
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleRequestClose}
      ariaLabelledBy={titleId}
      mobileVariant="sheet"
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      initialFocusRef={closeBtnRef}
      id="fgaa-connection-modal"
      data-testid="android-connection-modal"
      backdropId="fgaa-connection-modal-backdrop"
      backdropTestId="android-connection-modal-backdrop"
      panelClassName="sm:max-w-md"
    >
      <ModalHeader
        titleId={titleId}
        title={t('connectionModal.title')}
        rightSlot={
          <span
            role="status"
            data-testid="modal-connection-badge"
            className={clsx('rounded-full px-2 py-0.5 text-[11px] font-medium', headerBadge.cls)}
          >
            {headerBadge.label}
          </span>
        }
        onClose={handleRequestClose}
        closeDisabled={busy}
        closeButtonRef={closeBtnRef}
        closeLabel={t('connectionModal.close')}
        closeTestId="android-connection-modal-close"
      />

      {/* Scrollable Body */}
      <ModalBody className="space-y-3.5 bg-bg-primary py-3.5">
            {/* Dual Mode Cards */}
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-text-secondary">
                {t('connectionModal.chooseMode')}
              </div>
              <div
                role="radiogroup"
                aria-label={t('connectionModal.chooseMode')}
                className="grid grid-cols-2 gap-2.5"
              >
                <button
                  type="button"
                  id="fgaa-modal-mode-local"
                  data-testid="modal-mode-local"
                  role="radio"
                  aria-checked={source === 'local'}
                  disabled={modeDisabled}
                  onClick={() => onSelectSource('local')}
                  className={clsx(
                    'flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                    source === 'local'
                      ? 'border-accent bg-accent/10 text-text-primary'
                      : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover',
                  )}
                >
                  <div className="flex w-full items-center gap-1.5">
                    <Smartphone
                      className={clsx(
                        'h-4 w-4 shrink-0',
                        source === 'local' ? 'text-accent' : 'text-text-secondary',
                      )}
                    />
                    <span className="truncate text-xs font-semibold text-text-primary">
                      {t('connectionModal.localTitle')}
                    </span>
                  </div>
                  <span className="text-[11px] leading-snug text-text-secondary">
                    {t('connectionModal.localSubtitle')}
                  </span>
                </button>

                <button
                  type="button"
                  id="fgaa-modal-mode-virtual"
                  data-testid="modal-mode-virtual"
                  role="radio"
                  aria-checked={source === 'virtual'}
                  disabled={modeDisabled}
                  onClick={() => onSelectSource('virtual')}
                  className={clsx(
                    'flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                    source === 'virtual'
                      ? 'border-accent bg-accent/10 text-text-primary'
                      : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover',
                  )}
                >
                  <div className="flex w-full items-center gap-1.5">
                    <Tv
                      className={clsx(
                        'h-4 w-4 shrink-0',
                        source === 'virtual' ? 'text-accent' : 'text-text-secondary',
                      )}
                    />
                    <span className="truncate text-xs font-semibold text-text-primary">
                      {t('connectionModal.virtualTitle')}
                    </span>
                  </div>
                  <span className="text-[11px] leading-snug text-text-secondary">
                    {t('connectionModal.virtualSubtitle')}
                  </span>
                </button>
              </div>
            </div>

            {connected ? (
              /* Connected State: Compact Running Status Card */
              <div
                data-testid="connected-status-card"
                className="space-y-2.5 rounded-xl border border-border bg-bg-secondary p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-success" aria-hidden="true" />
                    <span className="text-xs font-semibold text-text-primary">
                      {t('connectionModal.runningCardTitle')}
                    </span>
                  </div>
                  <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
                    {t('connectionModal.runningBadge')}
                  </span>
                </div>

                <dl className="space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-text-secondary">{t('connectionModal.modeLabel')}</dt>
                    <dd className="font-medium text-text-primary">{runningModeLabel}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-text-secondary">{t('connectionModal.captureMethodLabel')}</dt>
                    <dd className="font-medium text-text-primary">{captureMethodText}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-text-secondary">{t('connectionModal.resolutionLabel')}</dt>
                    <dd className="font-mono text-text-primary">{activeResolutionText}</dd>
                  </div>
                  {activeBackend !== 'VIRTUAL_SHIZUKU' && (
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-text-secondary">
                        {t('connectionModal.overlayStatusLabel')}
                      </dt>
                      <dd className="text-right font-medium text-text-primary">
                        {overlayStatusText}
                      </dd>
                    </div>
                  )}
                  {activeBackend === 'LOCAL_SHIZUKU' && localShizuku && (
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-text-secondary">{t('connectionModal.guardStatusLabel')}</dt>
                      <dd className="font-medium text-text-primary">
                        {t(
                          `connectionModal.guardStates.${localShizuku.foregroundAppGuardState}`,
                          { defaultValue: localShizuku.foregroundAppGuardState },
                        )}
                      </dd>
                    </div>
                  )}
                  {activeBackend === 'VIRTUAL_SHIZUKU' && virtual?.focusMode && (
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-text-secondary">{t('connectionModal.focusModeLabel')}</dt>
                      <dd className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-primary">
                        {t(`androidRuntimePanel.focusModes.${virtual.focusMode}`, {
                          defaultValue: virtual.focusMode,
                        })}
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            ) : (
              /* Setup State: Minimal Readiness Checklist + Backend Switcher + Collapsible Advanced */
              <>
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-text-secondary">
                    {t('connectionModal.readinessTitle')}
                  </div>
                  <div className="divide-y divide-border rounded-xl border border-border bg-bg-secondary">
                    {source === 'local' && localBackend === 'shizuku' && (
                      <>
                        {renderShizukuRow()}
                        <div
                          className="flex items-center justify-between gap-2.5 px-3 py-2.5"
                          data-testid="checklist-overlay"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            {overlayGranted ? (
                              <CheckCircle2
                                className="h-4 w-4 shrink-0 text-success"
                                aria-hidden="true"
                              />
                            ) : (
                              <AlertCircle
                                className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
                                aria-hidden="true"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-text-primary">
                                {t('connectionModal.overlayLabel')}
                              </div>
                              <div className="text-[11px] text-text-secondary">
                                {overlayGranted
                                  ? t('connectionModal.overlayReady')
                                  : t('connectionModal.overlayOptionalHint')}
                              </div>
                            </div>
                          </div>
                          {overlayGranted ? (
                            <span className="shrink-0 text-[11px] font-medium text-success">
                              {t('connectionModal.overlayReady')}
                            </span>
                          ) : overlayFallbackRequired || !shizukuGranted ? (
                            <button
                              type="button"
                              data-testid="checklist-overlay-settings"
                              disabled={busy}
                              onClick={onOpenOverlaySettings}
                              className="shrink-0 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover disabled:opacity-50"
                            >
                              {t('connectionModal.overlaySettingsAction')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-testid="checklist-overlay-grant"
                              disabled={busy}
                              onClick={onGrantOverlay}
                              className="shrink-0 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-50"
                            >
                              {t('connectionModal.grantAction')}
                            </button>
                          )}
                        </div>
                      </>
                    )}

                    {source === 'local' && localBackend === 'accessibility' && (
                      <>
                        <div
                          className="flex items-center justify-between gap-2.5 px-3 py-2.5"
                          data-testid="checklist-accessibility"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            {accessibilityReady ? (
                              <CheckCircle2
                                className="h-4 w-4 shrink-0 text-success"
                                aria-hidden="true"
                              />
                            ) : (
                              <AlertCircle
                                className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
                                aria-hidden="true"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-text-primary">
                                {t('connectionModal.accessibilityLabel')}
                              </div>
                              <div className="text-[11px] text-text-secondary">
                                {accessibilityReady
                                  ? t('connectionModal.accessibilityReady')
                                  : input?.fault
                                    ? t('connectionModal.accessibilityFault')
                                    : t('connectionModal.accessibilityDisabled')}
                              </div>
                            </div>
                          </div>
                          {accessibilityReady ? (
                            <span className="shrink-0 text-[11px] font-medium text-success">
                              {t('connectionModal.accessibilityReady')}
                            </span>
                          ) : (
                            <button
                              type="button"
                              data-testid="checklist-accessibility-open"
                              disabled={busy || running}
                              onClick={onOpenAccessibilitySettings}
                              className="shrink-0 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-50"
                            >
                              {t('connectionModal.openSettingsAction')}
                            </button>
                          )}
                        </div>

                        <div
                          className="flex items-center justify-between gap-2.5 px-3 py-2.5"
                          data-testid="checklist-screen-capture"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            {localAccessibilityCaptureReady ? (
                              <CheckCircle2
                                className="h-4 w-4 shrink-0 text-success"
                                aria-hidden="true"
                              />
                            ) : capture?.requesting ? (
                              <Loader2
                                className="h-4 w-4 shrink-0 animate-spin text-accent"
                                aria-hidden="true"
                              />
                            ) : (
                              <Info
                                className="h-4 w-4 shrink-0 text-text-muted"
                                aria-hidden="true"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-text-primary">
                                {t('connectionModal.screenCaptureLabel')}
                              </div>
                              <div className="text-[11px] text-text-secondary">
                                {localAccessibilityCaptureReady
                                  ? t('connectionModal.screenCaptureReady')
                                  : capture?.requesting
                                    ? t('connectionModal.screenCaptureRequesting')
                                    : t('connectionModal.screenCaptureHint')}
                              </div>
                            </div>
                          </div>
                          {localAccessibilityCaptureReady && (
                            <span className="shrink-0 text-[11px] font-medium text-success">
                              {t('connectionModal.screenCaptureReady')}
                            </span>
                          )}
                        </div>
                      </>
                    )}

                    {source === 'virtual' && (
                      <>
                        {renderShizukuRow()}
                        <div className="space-y-2 px-3 py-2.5" data-testid="checklist-virtual-game">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              {gamesLoaded && !gamesFailed && games.length > 0 ? (
                                <CheckCircle2
                                  className="h-4 w-4 shrink-0 text-success"
                                  aria-hidden="true"
                                />
                              ) : !gamesLoaded ? (
                                <Loader2
                                  className="h-4 w-4 shrink-0 animate-spin text-accent"
                                  aria-hidden="true"
                                />
                              ) : (
                                <AlertCircle
                                  className="h-4 w-4 shrink-0 text-error"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="text-xs font-medium text-text-primary">
                                {t('connectionModal.targetGameLabel')}
                              </span>
                            </div>
                            <button
                              type="button"
                              data-testid="virtual-refresh-games"
                              aria-label={t('virtualConnection.refresh')}
                              title={t('virtualConnection.refresh')}
                              disabled={busy || running}
                              onClick={() => void refreshInstalledGames()}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                            >
                              <RefreshCw className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          {!gamesLoaded ? (
                            <p className="pl-6 text-[11px] text-text-secondary">
                              {t('virtualConnection.loading')}
                            </p>
                          ) : gamesFailed ? (
                            <p className="pl-6 text-[11px] text-error">
                              {t('virtualConnection.gamesFailed')}
                            </p>
                          ) : games.length === 0 ? (
                            <p className="pl-6 text-[11px] text-text-secondary">
                              {t('virtualConnection.noGames')}
                            </p>
                          ) : games.length === 1 ? (
                            <div
                              data-testid="virtual-single-game"
                              className="flex items-center justify-between gap-2 pl-6 text-xs text-text-primary"
                            >
                              <span className="truncate font-medium">
                                {games[0].label} ·{' '}
                                {t(`settings.options.${games[0].server}`, {
                                  defaultValue: games[0].server,
                                })}
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-text-muted">
                                {games[0].packageName}
                              </span>
                            </div>
                          ) : (
                            <div className="pl-6">
                              <select
                                aria-label={t('connectionModal.targetGameLabel')}
                                data-testid="virtual-game-select"
                                className={`${formInputClass} w-full text-xs`}
                                value={effectiveSelectedPackage}
                                disabled={busy || running}
                                onChange={(event) => setPackageName(event.target.value)}
                              >
                                {games.map((game) => (
                                  <option key={game.packageName} value={game.packageName}>
                                    {game.label} ·{' '}
                                    {t(`settings.options.${game.server}`, {
                                      defaultValue: game.server,
                                    })}{' '}
                                    · {game.packageName}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </div>
                        <div className="space-y-2 px-3 py-2.5" data-testid="virtual-resolution-row">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <Monitor
                                className="h-4 w-4 shrink-0 text-text-secondary"
                                aria-hidden="true"
                              />
                              <label
                                htmlFor={virtualResolutionSelectId}
                                className="truncate text-xs font-medium text-text-primary"
                              >
                                {t('virtualConnection.resolution')}
                              </label>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] text-text-muted">
                              {normalizedResolution === 'auto'
                                ? t('virtualConnection.matchDeviceShort')
                                : normalizedResolution.replace('x', ' × ')}
                            </span>
                          </div>
                          <div className="space-y-1 pl-6">
                            <select
                              id={virtualResolutionSelectId}
                              aria-label={t('virtualConnection.resolution')}
                              data-testid="virtual-resolution-select"
                              className={`${formInputClass} w-full text-xs`}
                              value={normalizedResolution}
                              disabled={busy || running}
                              onChange={(event) => onChangeResolution(event.target.value)}
                            >
                              <option value="1280x720">
                                {t('virtualConnection.resolutionPreset720p')}
                              </option>
                              <option value="1920x1080">
                                {t('virtualConnection.resolutionPreset1080p')}
                              </option>
                              <option value="auto">{t('virtualConnection.matchDevice')}</option>
                              {isCustomResolution && (
                                <option value={normalizedResolution}>
                                  {normalizedResolution.replace('x', ' × ')}
                                </option>
                              )}
                            </select>
                            <p className="text-[11px] leading-snug text-text-muted">
                              {t('virtualConnection.resolutionHint')}
                            </p>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Secondary Backend Switcher Link (Current Screen only) */}
                {source === 'local' && (
                  <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-text-secondary">
                    <span className="truncate">
                      {localBackend === 'shizuku'
                        ? t('connectionModal.currentMethodShizuku')
                        : t('connectionModal.currentMethodAccessibility')}
                    </span>
                    <button
                      type="button"
                      data-testid="switch-local-backend"
                      disabled={modeDisabled}
                      onClick={() =>
                        onSelectLocalBackend(
                          localBackend === 'shizuku' ? 'accessibility' : 'shizuku',
                        )
                      }
                      className="inline-flex shrink-0 items-center gap-0.5 font-medium text-accent transition-colors hover:underline disabled:opacity-50"
                    >
                      <span>
                        {localBackend === 'shizuku'
                          ? t('connectionModal.switchToAccessibility')
                          : t('connectionModal.switchToShizuku')}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {/* Collapsible Advanced Options */}
                {showAdvancedSection && (
                  <div className="rounded-xl border border-border bg-bg-secondary/60">
                    <button
                      type="button"
                      data-testid="modal-advanced-toggle"
                      aria-expanded={advancedOpen}
                      onClick={() => setAdvancedOpen((prev) => !prev)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:text-text-primary"
                    >
                      <span>{t('connectionModal.advancedOptions')}</span>
                      {advancedOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                    </button>
                    {advancedOpen && (
                      <div className="space-y-3 border-t border-border px-3 py-2.5 text-xs">
                        {source === 'virtual' && (
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="font-medium text-text-primary">
                                {t('connectionModal.compatibleFocusLabel')}
                              </div>
                              <p className="text-[11px] text-text-muted">
                                {t('connectionModal.compatibleFocusHint')}
                              </p>
                            </div>
                            <SwitchButton
                              value={compatibleFocusOnly}
                              onChange={onChangeCompatibleFocusOnly}
                              disabled={busy || running}
                              aria-label={t('connectionModal.compatibleFocusLabel')}
                            />
                          </div>
                        )}

                        {source === 'local' && localBackend === 'shizuku' && (
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="font-medium text-text-primary">
                                {t('connectionModal.foregroundGuardLabel')}
                              </div>
                              <p className="text-[11px] text-text-muted">
                                {t('connectionModal.foregroundGuardHint')}
                              </p>
                            </div>
                            <SwitchButton
                              value={foregroundAppGuardEnabled}
                              onChange={onChangeForegroundAppGuardEnabled}
                              disabled={busy || running}
                              aria-label={t('connectionModal.foregroundGuardLabel')}
                            />
                          </div>
                        )}

                        {resources.length > 0 && (
                          <div className="space-y-1">
                            <label className="block space-y-1 text-text-primary">
                              <span className="text-text-secondary">
                                {t('connectionModal.resourcePackLabel')}
                              </span>
                              <select
                                aria-label={t('connectionModal.resourcePackLabel')}
                                className={`${formInputClass} w-full text-xs`}
                                value={currentResourceName ?? resources[0]?.name ?? ''}
                                disabled={busy || running || resourceDisabled || !onSelectResource}
                                onChange={(event) => onSelectResource?.(event.target.value)}
                              >
                                {resources.map((item) => (
                                  <option
                                    key={item.name}
                                    value={item.name}
                                    disabled={item.disabled}
                                  >
                                    {item.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            {resourceError && (
                              <p className="text-[11px] text-error">{resourceError}</p>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* Human-readable localized Error Alert */}
            {friendlyErrorText && (
              <div
                role="alert"
                data-testid="modal-error-alert"
                className={clsx(
                  'space-y-2 rounded-xl border border-error/30 bg-error/10 p-3 text-xs text-error',
                  highlightError && 'ring-2 ring-error/40',
                )}
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 break-words leading-relaxed">
                    {friendlyErrorText}
                  </span>
                </div>
                {classifiedError?.repairAction && (
                  <div>
                    <button
                      type="button"
                      data-testid="modal-error-repair"
                      disabled={busy}
                      onClick={() => handleRepairAction(classifiedError.repairAction)}
                      className="rounded-lg border border-error/40 bg-bg-primary px-2.5 py-1 text-xs font-medium text-error transition-colors hover:bg-error/10 disabled:opacity-50"
                    >
                      {t(`connectionModal.repairs.${classifiedError.repairAction}`)}
                    </button>
                  </div>
                )}
              </div>
            )}
      </ModalBody>

      {/* Fixed Footer: Primary CTA (plus secondary disconnect when backend is alive but Maa disconnected) */}
      <ModalFooter className="flex-col items-stretch justify-start gap-2 bg-bg-secondary/95">
            {(connected || activeBackend !== 'NONE') && running && (
              <p
                data-testid="modal-task-running-hint"
                className="text-center text-[11px] text-amber-600 dark:text-amber-400"
              >
                {t('connectionModal.stopTaskFirstHint')}
              </p>
            )}

            {connected ? (
              <button
                type="button"
                id="fgaa-modal-primary-cta"
                data-testid="modal-primary-cta"
                disabled={busy || running}
                onClick={onDisconnect}
                className={clsx(
                  formButtonClass,
                  'w-full border-error/30 bg-error/10 text-error enabled:hover:bg-error/15',
                )}
              >
                {busy ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>{stepText}</span>
                  </>
                ) : (
                  <span>{disconnectLabel}</span>
                )}
              </button>
            ) : justSucceeded ? (
              <button
                type="button"
                id="fgaa-modal-primary-cta"
                data-testid="modal-primary-cta"
                disabled
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-transparent bg-success px-4 py-2.5 text-sm font-medium text-on-accent"
              >
                <CheckCircle2 className="h-4 w-4" />
                <span>{t('connectionModal.cta.connectedSuccess')}</span>
              </button>
            ) : activeBackend !== 'NONE' ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="modal-disconnect-secondary"
                  disabled={busy || running}
                  onClick={onDisconnect}
                  className={clsx(
                    formButtonClass,
                    'min-h-[42px] min-w-0 flex-1 border-error/30 bg-error/10 px-2.5 py-2.5 text-xs text-error enabled:hover:bg-error/15',
                  )}
                >
                  {busy && activeStep === 'disconnecting' ? (
                    <>
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                      <span className="truncate">{stepText}</span>
                    </>
                  ) : (
                    <span className="truncate">{disconnectLabel}</span>
                  )}
                </button>
                <button
                  type="button"
                  id="fgaa-modal-primary-cta"
                  data-testid="modal-primary-cta"
                  disabled={primaryCta.disabled}
                  onClick={onPrimaryAction}
                  className={clsx(
                    primaryButtonClass,
                    'min-h-[42px] min-w-0 flex-1 px-2.5 py-2.5 text-xs',
                  )}
                >
                  {busy && activeStep !== 'disconnecting' ? (
                    <>
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                      <span className="truncate">{stepText}</span>
                    </>
                  ) : (
                    <span className="truncate">{primaryCta.label}</span>
                  )}
                </button>
              </div>
            ) : (
              <button
                type="button"
                id="fgaa-modal-primary-cta"
                data-testid="modal-primary-cta"
                disabled={primaryCta.disabled}
                onClick={onPrimaryAction}
                className={clsx(primaryButtonClass, 'w-full')}
              >
                {busy ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>{stepText}</span>
                  </>
                ) : (
                  <span>{primaryCta.label}</span>
                )}
              </button>
            )}
      </ModalFooter>
    </ModalDialog>
  );
}
