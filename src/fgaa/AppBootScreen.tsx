import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Cpu,
  Download,
  Globe,
  RefreshCw,
  SkipForward,
} from 'lucide-react';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { useHostReadinessStore } from './hostReadinessStore';
import {
  formatAcceleratorModeLabel,
  formatBytesMiB,
  formatSpeed,
  isAutomationComponentReadyForBoot,
  nextBootAcceleratorConfig,
  summarizeComponentErrorMessage,
  useAutomationComponentStore,
} from './automationComponent';

export const KNOWN_BOOT_PHASES = [
  'checking',
  'missing',
  'downloading',
  'compiling',
  'ready',
  'error',
  'skipped',
  'preparing',
] as const;

export type KnownBootPhase = (typeof KNOWN_BOOT_PHASES)[number];

/**
 * Maps internal Chaldea / automation boot phase enums to player-friendly localized labels
 * so raw English enum tokens (e.g. `checking`, `downloading`) never leak into the UI.
 */
export function formatBootPhaseLabel(
  phase: string | null | undefined,
  t: TFunction<'fgaa'>,
): string {
  const normalized = (phase ?? '').trim().toLowerCase();
  if ((KNOWN_BOOT_PHASES as readonly string[]).includes(normalized)) {
    return t(`boot.phases.${normalized}`);
  }
  return t('boot.phases.preparing');
}

/**
 * Normalizes raw download route strings (such as `gh-proxy.com` or `GitHub Direct`)
 * into player-friendly localized route labels without exposing raw proxy domains.
 */
export function formatFriendlyRouteLabel(
  route: string | null | undefined,
  isThirdParty: boolean,
  t: TFunction<'fgaa'>,
): string {
  const normalized = (route ?? '').trim();
  if (!normalized) return t('automationComponent.modeLabels.auto');
  if (/gh-proxy/i.test(normalized) || (isThirdParty && /proxy/i.test(normalized))) {
    return t('automationComponent.modeLabels.ghProxy');
  }
  if (isThirdParty) {
    return t('automationComponent.modeLabels.custom');
  }
  if (/direct|github/i.test(normalized)) {
    return t('automationComponent.modeLabels.direct');
  }
  return normalized;
}

/**
 * Unified App Startup Screen that seamlessly continues `#fgaa-boot-screen` from `index.html`.
 * Handles initial preparation & parallel download of BOTH:
 * 1. Chaldea Wiki data
 * 2. Core Recognition & Runtime components
 *
 * Each item supports independent retry, source/route switching on error, and individual skip
 * (1 click skips 1 item). Offline or download failures always allow skipping into the app.
 */
export function AppBootScreen({
  initialSlowCheckElapsed = false,
}: {
  initialSlowCheckElapsed?: boolean;
} = {}) {
  const { t } = useTranslation('fgaa');
  const chaldeaStatus = useChaldeaDataStore((s) => s.status);
  const chaldeaGateActive = useChaldeaDataStore((s) => s.bootGateActive);
  const chaldeaSkipped = useChaldeaDataStore((s) => s.bootSkipped);
  const syncChaldeaData = useChaldeaDataStore((s) => s.syncData);
  const skipChaldeaBoot = useChaldeaDataStore((s) => s.skipBootDownload);

  const autoStatus = useAutomationComponentStore((s) => s.status);
  const autoProgress = useAutomationComponentStore((s) => s.progress);
  const autoBootPhase = useAutomationComponentStore((s) => s.bootPhase);
  const autoGateActive = useAutomationComponentStore((s) => s.bootGateActive);
  const autoSkipped = useAutomationComponentStore((s) => s.bootSkipped);
  const autoBootError = useAutomationComponentStore((s) => s.bootError);
  const retryAutoBoot = useAutomationComponentStore((s) => s.retryBootInstall);
  const switchAutoAccel = useAutomationComponentStore((s) => s.switchBootAcceleratorAndRetry);
  const skipAutoBoot = useAutomationComponentStore((s) => s.skipBootDownload);

  const chaldeaIsError = chaldeaGateActive && chaldeaStatus.phase === 'error';
  const chaldeaIsDownloading =
    chaldeaGateActive &&
    (chaldeaStatus.phase === 'downloading' || chaldeaStatus.phase === 'compiling');
  const chaldeaPct = Math.max(2, Math.min(100, Math.round((chaldeaStatus.progress || 0) * 100)));
  const chaldeaNeedsAttention =
    chaldeaIsDownloading ||
    chaldeaIsError ||
    (chaldeaGateActive && chaldeaStatus.phase === 'missing');

  const autoIsError = autoGateActive && autoBootPhase === 'error';
  const autoIsDownloading =
    autoGateActive &&
    (autoBootPhase === 'downloading' ||
      autoStatus?.state === 'downloading' ||
      autoStatus?.state === 'verifying' ||
      autoStatus?.state === 'loading');
  const autoPct =
    autoProgress && autoProgress.totalBytes > 0
      ? Math.max(
          2,
          Math.min(100, Math.round((autoProgress.downloadedBytes / autoProgress.totalBytes) * 100)),
        )
      : 0;
  const autoNeedsAttention =
    autoIsDownloading ||
    autoIsError ||
    (autoGateActive && autoStatus !== null && !isAutomationComponentReadyForBoot(autoStatus));

  const showDetailedCards =
    chaldeaNeedsAttention || autoNeedsAttention || chaldeaSkipped || autoSkipped;

  const pathsReady = useHostReadinessStore((s) => s.pathsReady);
  const [slowCheckElapsed, setSlowCheckElapsed] = useState(initialSlowCheckElapsed);
  // Brief guard after switching from compact splash to dual cards to prevent accidental skip taps
  // caused by vertical layout expansion on touch screens.
  const [skipButtonsArmed, setSkipButtonsArmed] = useState(false);

  useEffect(() => {
    if (showDetailedCards) {
      setSlowCheckElapsed(false);
      setSkipButtonsArmed(false);
      const armTimer = window.setTimeout(() => setSkipButtonsArmed(true), 450);
      return () => window.clearTimeout(armTimer);
    }
    setSkipButtonsArmed(false);
    const timer = window.setTimeout(() => setSlowCheckElapsed(true), 3500);
    return () => window.clearTimeout(timer);
  }, [showDetailedCards]);

  const handleForceEnterApp = () => {
    if (chaldeaGateActive) skipChaldeaBoot();
    if (autoGateActive) skipAutoBoot();
  };

  const remainingBlockingCount = (chaldeaGateActive ? 1 : 0) + (autoGateActive ? 1 : 0);

  const handleToggleChaldeaMirror = () => {
    const nextMirror = !chaldeaStatus.mirrorCn;
    void syncChaldeaData({ force: false, mirrorCn: nextMirror });
  };

  const handleRetryChaldea = () => {
    void syncChaldeaData({ force: false, mirrorCn: chaldeaStatus.mirrorCn });
  };

  const handleCycleAutoAccelerator = () => {
    const nextConfig = nextBootAcceleratorConfig(autoStatus?.accelerator);
    void switchAutoAccel(nextConfig);
  };

  const autoErrorMessage = summarizeComponentErrorMessage(
    autoBootError ||
      autoStatus?.lastError ||
      t('boot.autoNetworkErrorFallback'),
  );
  const chaldeaErrorMessage = summarizeComponentErrorMessage(
    chaldeaStatus.error ||
      chaldeaStatus.detail ||
      t('boot.chaldeaNetworkErrorFallback'),
  );

  const autoPhaseLabel = (() => {
    if (
      autoProgress?.phase === 'extracting' ||
      autoProgress?.phase === 'verifying' ||
      autoStatus?.state === 'verifying'
    ) {
      return t('boot.autoPhaseVerifying');
    }
    if (autoProgress?.phase === 'self_check' || autoStatus?.state === 'loading') {
      return t('boot.autoPhaseLoading');
    }
    if (autoBootPhase === 'downloading' || autoStatus?.state === 'downloading') {
      return t('boot.autoPhaseDownloading');
    }
    return t('boot.autoPhaseChecking');
  })();

  return (
    <div
      id="fgaa-app-boot-gate"
      role="status"
      aria-live="polite"
      className="flex h-full min-h-0 w-full flex-col items-center overflow-y-auto bg-bg-primary px-4 py-6 sm:px-5 sm:py-8 text-text-primary"
    >
      <div
        className={`my-auto flex w-full flex-col items-center text-center ${
          showDetailedCards ? 'max-w-[420px]' : 'max-w-[340px]'
        }`}
      >
        <img
          src="/fgaa-icon.svg"
          alt="FGAA"
          className="h-[68px] w-[68px] rounded-[18px] border border-border bg-bg-secondary p-2.5 shadow-md"
        />
        <h1 className="mt-3 text-2xl font-bold tracking-wider text-text-primary">FGAA</h1>
        <p className="mt-0.5 text-xs text-text-secondary">{t('boot.brandSubtitle')}</p>

        {/* Fast local-cache check state (typically ~15ms, zero clutter) */}
        {!showDetailedCards && (
          <div className="mt-6 w-full max-w-[280px] space-y-2.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
              <div className="fgaa-boot-bar h-full w-[45%] rounded-full bg-accent" />
            </div>
            <p className="text-[11px] text-text-secondary">{t('boot.checkingLocal')}</p>
            {slowCheckElapsed && (
              <div className="space-y-2 pt-2">
                <p
                  data-testid="fgaa-boot-slow-check-status"
                  className="text-[10px] text-text-muted"
                >
                  {t('boot.slowCheckStatus', {
                    chaldea: chaldeaGateActive
                      ? formatBootPhaseLabel(chaldeaStatus.phase, t)
                      : t('boot.ready'),
                    component: autoGateActive
                      ? formatBootPhaseLabel(autoBootPhase, t)
                      : t('boot.ready'),
                    bridge: pathsReady ? t('boot.bridgeReady') : t('boot.bridgeConnecting'),
                  })}
                </p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => location.reload()}
                    className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                  >
                    <RefreshCw size={12} />
                    <span>{t('retry')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleForceEnterApp}
                    className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-3 py-1.5 text-[11px] font-semibold"
                  >
                    <span>{t('boot.enterAppDirectly')}</span>
                    <ArrowRight size={12} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Detailed dual-item boot preparation cards */}
        {showDetailedCards && (
          <div className="mt-5 w-full space-y-3 text-left">
            {/* 1. Chaldea Wiki Data Card */}
            <section
              id="fgaa-boot-card-chaldea"
              className="rounded-2xl border border-border bg-bg-secondary/80 p-3.5 shadow-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <BookOpen size={15} className="shrink-0 text-accent" />
                  <span className="truncate text-xs font-semibold text-text-primary">
                    {t('boot.chaldeaCardTitle')}
                  </span>
                  <span className="shrink-0 text-[10px] text-text-muted">
                    {t('boot.chaldeaApproxSize')}
                  </span>
                </div>
                {chaldeaStatus.ready || (!chaldeaGateActive && !chaldeaSkipped) ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 size={12} />
                    <span>{t('boot.ready')}</span>
                  </span>
                ) : chaldeaSkipped &&
                  (chaldeaStatus.phase === 'downloading' || chaldeaStatus.phase === 'compiling') ? (
                  <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium text-accent">
                    {t('boot.backgroundDownloading', {
                      pct: chaldeaStatus.progress > 0 ? `${chaldeaPct}%` : '',
                    })}
                  </span>
                ) : chaldeaSkipped ? (
                  <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
                    {t('boot.skipped')}
                  </span>
                ) : chaldeaIsError ? (
                  <span className="shrink-0 rounded-full bg-error/10 px-2 py-0.5 text-[11px] font-medium text-error">
                    {t('boot.downloadFailed')}
                  </span>
                ) : (
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-accent">
                    {chaldeaIsDownloading && chaldeaStatus.progress > 0
                      ? `${chaldeaPct}%`
                      : t('boot.preparing')}
                  </span>
                )}
              </div>

              {chaldeaGateActive && (
                <div className="mt-2.5 space-y-2">
                  {!chaldeaIsError && (
                    <>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        {chaldeaIsDownloading && chaldeaStatus.progress > 0 ? (
                          <div
                            className="h-full rounded-full bg-accent transition-all duration-200 ease-out"
                            style={{ width: `${chaldeaPct}%` }}
                          />
                        ) : (
                          <div className="fgaa-boot-bar h-full w-[45%] rounded-full bg-accent" />
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-text-secondary">
                        <span className="truncate">
                          {chaldeaStatus.detail ||
                            (chaldeaStatus.phase === 'compiling'
                              ? t('boot.chaldeaPhaseCompiling')
                              : chaldeaStatus.phase === 'downloading'
                                ? t('boot.chaldeaPhaseDownloading')
                                : t('boot.chaldeaPhaseChecking'))}
                        </span>
                      </div>
                      {chaldeaIsDownloading && (
                        <p className="min-h-[15px] truncate font-mono text-[10px] text-text-muted">
                          {chaldeaStatus.currentFile || '\u00A0'}
                        </p>
                      )}
                    </>
                  )}

                  {chaldeaIsError && (
                    <div
                      role="alert"
                      className="max-h-28 overflow-y-auto rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-[11px] text-error"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertCircle size={13} className="mt-0.5 shrink-0" />
                        <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                          {chaldeaErrorMessage}
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {chaldeaIsError && (
                      <button
                        type="button"
                        id="fgaa-boot-retry-chaldea"
                        onClick={handleRetryChaldea}
                        className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1.5 text-[11px] font-semibold"
                      >
                        <RefreshCw size={12} />
                        <span>{t('retry')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      id="fgaa-boot-toggle-chaldea-mirror"
                      onClick={handleToggleChaldeaMirror}
                      className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                    >
                      <Globe size={12} className="text-accent" />
                      <span>
                        {chaldeaStatus.mirrorCn ? t('boot.mirrorCn') : t('boot.mirrorGlobal')}
                      </span>
                    </button>
                    <button
                      type="button"
                      id="fgaa-boot-skip-chaldea"
                      disabled={!skipButtonsArmed}
                      onClick={() => skipChaldeaBoot()}
                      className="ml-auto inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {remainingBlockingCount === 1 ? (
                        <>
                          <span>
                            {chaldeaIsDownloading
                              ? t('boot.continueInBackgroundAndEnter')
                              : t('boot.skipAndEnter')}
                          </span>
                          <ArrowRight size={12} />
                        </>
                      ) : (
                        <>
                          <SkipForward size={12} />
                          <span>
                            {chaldeaIsDownloading
                              ? t('boot.continueInBackground')
                              : t('boot.skipItem')}
                          </span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* 2. Automation Component (MaaFramework + OCR) Card */}
            <section
              id="fgaa-boot-card-automation"
              className="rounded-2xl border border-border bg-bg-secondary/80 p-3.5 shadow-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Cpu size={15} className="shrink-0 text-accent" />
                  <span className="truncate text-xs font-semibold text-text-primary">
                    {t('automationComponent.sectionTitle')}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-text-muted">
                    {autoStatus
                      ? formatBytesMiB(autoStatus.downloadTotalBytes)
                      : t('boot.autoApproxSize')}
                  </span>
                </div>
                {!autoGateActive && !autoSkipped ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 size={12} />
                    <span>{t('boot.ready')}</span>
                  </span>
                ) : autoSkipped ? (
                  <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
                    {t('boot.skipped')}
                  </span>
                ) : autoIsError ? (
                  <span className="shrink-0 rounded-full bg-error/10 px-2 py-0.5 text-[11px] font-medium text-error">
                    {t('boot.installFailed')}
                  </span>
                ) : (
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-accent">
                    {autoIsDownloading && autoPct > 0 ? `${autoPct}%` : t('boot.preparing')}
                  </span>
                )}
              </div>

              {autoGateActive && (
                <div className="mt-2.5 space-y-2">
                  {!autoIsError && (
                    <>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        {autoIsDownloading && autoPct > 0 ? (
                          <div
                            className="h-full rounded-full bg-accent transition-all duration-200 ease-out"
                            style={{ width: `${autoPct}%` }}
                          />
                        ) : (
                          <div className="fgaa-boot-bar h-full w-[45%] rounded-full bg-accent" />
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-text-secondary">
                        <span className="truncate">{autoPhaseLabel}</span>
                        {autoProgress && autoProgress.speedBytesPerSec > 0 && (
                          <span className="shrink-0 font-mono text-[10px] text-text-muted">
                            {formatSpeed(autoProgress.speedBytesPerSec)}
                          </span>
                        )}
                      </div>
                      {autoProgress?.currentRoute && (
                        <p className="truncate text-[10px] text-text-muted">
                          {t('boot.currentRoute', {
                            route: formatFriendlyRouteLabel(
                              autoProgress.currentRoute,
                              autoProgress.currentRouteThirdParty,
                              t,
                            ),
                            suffix: '',
                          })}
                        </p>
                      )}
                    </>
                  )}

                  {autoIsError && (
                    <div
                      role="alert"
                      className="max-h-28 overflow-y-auto rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-[11px] text-error"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertCircle size={13} className="mt-0.5 shrink-0" />
                        <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{autoErrorMessage}</p>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {autoIsError && (
                      <>
                        <button
                          type="button"
                          id="fgaa-boot-retry-automation"
                          onClick={() => void retryAutoBoot()}
                          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1.5 text-[11px] font-semibold"
                        >
                          <RefreshCw size={12} />
                          <span>{t('retry')}</span>
                        </button>
                        <button
                          type="button"
                          id="fgaa-boot-toggle-automation-accel"
                          onClick={handleCycleAutoAccelerator}
                          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                        >
                          <Globe size={12} className="text-accent" />
                          <span>
                            {t('boot.switchRoute', {
                              current: formatAcceleratorModeLabel(autoStatus?.accelerator),
                            })}
                          </span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      id="fgaa-boot-skip-automation"
                      disabled={!skipButtonsArmed}
                      onClick={skipAutoBoot}
                      className="ml-auto inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {remainingBlockingCount === 1 ? (
                        <>
                          <span>{t('boot.skipAndEnter')}</span>
                          <ArrowRight size={12} />
                        </>
                      ) : (
                        <>
                          <SkipForward size={12} />
                          <span>{t('boot.skipItem')}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}

              {autoSkipped && (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 text-[11px] text-text-secondary">
                    {t('boot.autoSkippedHint')}
                  </span>
                  <button
                    type="button"
                    id="fgaa-boot-resume-automation"
                    onClick={() => void retryAutoBoot()}
                    className="inline-flex min-h-[40px] sm:min-h-0 shrink-0 items-center gap-1 rounded-lg accent-action px-2.5 py-1.5 text-[11px] font-semibold"
                  >
                    <Download size={12} />
                    <span>{t('boot.resumeDownload')}</span>
                  </button>
                </div>
              )}
            </section>

            <p className="pt-1 text-center text-[10px] text-text-muted">{t('boot.footerHint')}</p>
          </div>
        )}
      </div>
    </div>
  );
}
