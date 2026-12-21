import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Cpu,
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
  useAutomationComponentStore,
} from './automationComponent';

/**
 * Unified App Startup Screen that seamlessly continues `#fgaa-boot-screen` from `index.html`.
 * Handles initial preparation & parallel download of BOTH:
 * 1. Chaldea Wiki data
 * 2. Automation Component (MaaFramework + OCR)
 *
 * Each item supports independent retry, source/accelerator switching, and individual skip
 * (1 click skips 1 item). Offline or download failures always allow skipping into the app.
 */
export function AppBootScreen() {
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
  const [slowCheckElapsed, setSlowCheckElapsed] = useState(false);

  useEffect(() => {
    if (showDetailedCards) {
      setSlowCheckElapsed(false);
      return;
    }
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

  const autoErrorMessage =
    autoBootError ||
    autoStatus?.lastError ||
    '网络连接异常，请重试、切换加速线路或跳过先进入应用。';

  const autoPhaseLabel = (() => {
    if (autoProgress?.currentFileLabel) return autoProgress.currentFileLabel;
    if (autoProgress?.message) return autoProgress.message;
    if (autoProgress?.phase === 'extracting' || autoStatus?.state === 'verifying') {
      return '正在校验 SHA-256 并组装组件…';
    }
    if (autoProgress?.phase === 'self_check' || autoStatus?.state === 'loading') {
      return '正在加载运行库并自检 OCR 模型…';
    }
    if (autoBootPhase === 'downloading') {
      return '正在下载 MaaFramework 与中英文 OCR 模型…';
    }
    return '正在检查自动化组件…';
  })();

  return (
    <div
      id="fgaa-app-boot-gate"
      role="status"
      aria-live="polite"
      className="flex min-h-full w-full flex-col items-center justify-center bg-bg-primary px-5 py-8 text-text-primary"
    >
      <div
        className={`flex w-full flex-col items-center text-center ${
          showDetailedCards ? 'max-w-[420px]' : 'max-w-[340px]'
        }`}
      >
        <img
          src="/fgaa-icon.svg"
          alt="FGAA"
          className="h-[68px] w-[68px] rounded-[18px] border border-border bg-bg-secondary p-2.5 shadow-md"
        />
        <h1 className="mt-3 text-2xl font-bold tracking-wider text-text-primary">FGAA</h1>
        <p className="mt-0.5 text-xs text-text-secondary">FGO Automation &amp; Assistant</p>

        {/* Fast local-cache check state (typically ~15ms, zero clutter) */}
        {!showDetailedCards && (
          <div className="mt-6 w-full max-w-[280px] space-y-2.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
              <div
                className="fgaa-boot-bar h-full w-[45%] rounded-full"
                style={{ backgroundColor: 'var(--color-accent, #2563eb)' }}
              />
            </div>
            <p className="text-[11px] text-text-secondary">正在检查本地图鉴与自动化组件…</p>
            {slowCheckElapsed && (
              <div className="space-y-2 pt-2">
                <p className="text-[10px] text-text-muted">
                  图鉴:{chaldeaGateActive ? chaldeaStatus.phase : '已就绪'} · 组件:
                  {autoGateActive ? autoBootPhase : '已就绪'} · 桥接:{pathsReady ? '就绪' : '连接中'}
                </p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => location.reload()}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                  >
                    <RefreshCw size={12} />
                    <span>重试</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleForceEnterApp}
                    style={{ backgroundColor: 'var(--color-accent, #2563eb)' }}
                    className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[11px] font-semibold text-white hover:opacity-95"
                  >
                    <span>直接进入应用</span>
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
                  <BookOpen
                    size={15}
                    className="shrink-0"
                    style={{ color: 'var(--color-accent, #2563eb)' }}
                  />
                  <span className="truncate text-xs font-semibold text-text-primary">
                    Chaldea 图鉴数据
                  </span>
                  <span className="shrink-0 text-[10px] text-text-muted">约 5 MB</span>
                </div>
                {chaldeaStatus.ready || (!chaldeaGateActive && !chaldeaSkipped) ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 size={12} />
                    <span>已就绪</span>
                  </span>
                ) : chaldeaSkipped &&
                  (chaldeaStatus.phase === 'downloading' || chaldeaStatus.phase === 'compiling') ? (
                  <span
                    className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium"
                    style={{ color: 'var(--color-accent, #2563eb)' }}
                  >
                    后台下载中 {chaldeaStatus.progress > 0 ? `${chaldeaPct}%` : ''}
                  </span>
                ) : chaldeaSkipped ? (
                  <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
                    已跳过
                  </span>
                ) : chaldeaIsError ? (
                  <span className="shrink-0 rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-600 dark:text-red-400">
                    下载失败
                  </span>
                ) : (
                  <span
                    className="shrink-0 font-mono text-[11px] font-semibold"
                    style={{ color: 'var(--color-accent, #2563eb)' }}
                  >
                    {chaldeaIsDownloading && chaldeaStatus.progress > 0 ? `${chaldeaPct}%` : '准备中…'}
                  </span>
                )}
              </div>

              {chaldeaGateActive && (
                <div className="mt-2.5 space-y-2">
                  {!chaldeaIsError && (
                    <>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                        {chaldeaIsDownloading && chaldeaStatus.progress > 0 ? (
                          <div
                            className="h-full rounded-full transition-all duration-200 ease-out"
                            style={{
                              width: `${chaldeaPct}%`,
                              backgroundColor: 'var(--color-accent, #2563eb)',
                            }}
                          />
                        ) : (
                          <div
                            className="fgaa-boot-bar h-full w-[45%] rounded-full"
                            style={{ backgroundColor: 'var(--color-accent, #2563eb)' }}
                          />
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-text-secondary">
                        <span className="truncate">
                          {chaldeaStatus.detail ||
                            (chaldeaStatus.phase === 'compiling'
                              ? '正在构建本地高速图鉴索引…'
                              : chaldeaStatus.phase === 'downloading'
                                ? '正在下载图鉴数据…'
                                : '正在检查本地图鉴缓存…')}
                        </span>
                      </div>
                      {chaldeaIsDownloading && chaldeaStatus.currentFile && (
                        <p className="truncate font-mono text-[10px] text-text-muted">
                          {chaldeaStatus.currentFile}
                        </p>
                      )}
                    </>
                  )}

                  {chaldeaIsError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-600 dark:text-red-400"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertCircle size={13} className="mt-0.5 shrink-0" />
                        <p className="min-w-0 flex-1 break-words">
                          {chaldeaStatus.error ||
                            chaldeaStatus.detail ||
                            '网络连接异常，请重试、切换数据源或跳过先进入应用。'}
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
                        style={{ backgroundColor: 'var(--color-accent, #2563eb)' }}
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-95"
                      >
                        <RefreshCw size={12} />
                        <span>重试</span>
                      </button>
                    )}
                    <button
                      type="button"
                      id="fgaa-boot-toggle-chaldea-mirror"
                      onClick={handleToggleChaldeaMirror}
                      className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                    >
                      <Globe size={12} style={{ color: 'var(--color-accent, #2563eb)' }} />
                      <span>{chaldeaStatus.mirrorCn ? '国内镜像' : '国际源'}</span>
                    </button>
                    <button
                      type="button"
                      id="fgaa-boot-skip-chaldea"
                      onClick={() => skipChaldeaBoot()}
                      className="ml-auto inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                    >
                      {remainingBlockingCount === 1 ? (
                        <>
                          <span>{chaldeaIsDownloading ? '后台下载并进入' : '跳过并进入应用'}</span>
                          <ArrowRight size={12} />
                        </>
                      ) : (
                        <>
                          <SkipForward size={12} />
                          <span>{chaldeaIsDownloading ? '后台继续' : '跳过此项'}</span>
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
                  <Cpu
                    size={15}
                    className="shrink-0"
                    style={{ color: 'var(--color-accent, #2563eb)' }}
                  />
                  <span className="truncate text-xs font-semibold text-text-primary">
                    自动化组件（MaaFramework + OCR）
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-text-muted">
                    {autoStatus ? formatBytesMiB(autoStatus.downloadTotalBytes) : '约 80–117 MiB'}
                  </span>
                </div>
                {!autoGateActive && !autoSkipped ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 size={12} />
                    <span>已就绪</span>
                  </span>
                ) : autoSkipped ? (
                  <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted">
                    已跳过
                  </span>
                ) : autoIsError ? (
                  <span className="shrink-0 rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-600 dark:text-red-400">
                    安装失败
                  </span>
                ) : (
                  <span
                    className="shrink-0 font-mono text-[11px] font-semibold"
                    style={{ color: 'var(--color-accent, #2563eb)' }}
                  >
                    {autoIsDownloading && autoPct > 0 ? `${autoPct}%` : '准备中…'}
                  </span>
                )}
              </div>

              {autoGateActive && (
                <div className="mt-2.5 space-y-2">
                  {!autoIsError && (
                    <>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                        {autoIsDownloading && autoPct > 0 ? (
                          <div
                            className="h-full rounded-full transition-all duration-200 ease-out"
                            style={{
                              width: `${autoPct}%`,
                              backgroundColor: 'var(--color-accent, #2563eb)',
                            }}
                          />
                        ) : (
                          <div
                            className="fgaa-boot-bar h-full w-[45%] rounded-full"
                            style={{ backgroundColor: 'var(--color-accent, #2563eb)' }}
                          />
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
                          当前线路：{autoProgress.currentRoute}
                          {autoProgress.currentRouteThirdParty ? '（第三方加速）' : ''}
                        </p>
                      )}
                    </>
                  )}

                  {autoIsError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-600 dark:text-red-400"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertCircle size={13} className="mt-0.5 shrink-0" />
                        <p className="min-w-0 flex-1 break-words">{autoErrorMessage}</p>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {autoIsError && (
                      <button
                        type="button"
                        id="fgaa-boot-retry-automation"
                        onClick={() => void retryAutoBoot()}
                        style={{ backgroundColor: 'var(--color-accent, #2563eb)' }}
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-95"
                      >
                        <RefreshCw size={12} />
                        <span>重试</span>
                      </button>
                    )}
                    <button
                      type="button"
                      id="fgaa-boot-toggle-automation-accel"
                      onClick={handleCycleAutoAccelerator}
                      className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                    >
                      <Globe size={12} style={{ color: 'var(--color-accent, #2563eb)' }} />
                      <span>{formatAcceleratorModeLabel(autoStatus?.accelerator)}</span>
                    </button>
                    <button
                      type="button"
                      id="fgaa-boot-skip-automation"
                      onClick={skipAutoBoot}
                      className="ml-auto inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                    >
                      {remainingBlockingCount === 1 ? (
                        <>
                          <span>跳过并进入应用</span>
                          <ArrowRight size={12} />
                        </>
                      ) : (
                        <>
                          <SkipForward size={12} />
                          <span>跳过此项</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </section>

            <p className="pt-1 text-center text-[10px] text-text-muted">
              首次启动会自动准备图鉴与自动化组件，可逐项跳过（保留断点）；无网络或失败时也可跳过先进入应用，后续启动将从本地秒开。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
