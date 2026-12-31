import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Info,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react';
import { CheckboxInput, formButtonClass } from '@/components/FormControls';
import { sharedLongTaskCenter } from './ai/longTaskCenterSingleton';
import type { ChaldeaRegion } from './chaldeaConfig';
import { readConditionalBattlePlan, type ConditionalBattlePlan } from './conditionalBattle';
import type { Formation } from './formation';
import { chaldeaBuildBattleBundle } from './laplace/laplaceWorkerClient';
import type { BattleInputBundle, BattleQuestRef } from './laplace/types';
import {
  useBattleSessionStore,
  type CounterexampleHighlight,
} from './laplace/useBattleSessionStore';
import type { PartyEditorConfig } from './partyEditorConfig';
import { BranchSynthReviewModal } from './BranchSynthReviewModal';
import {
  computeFingerprintFromPlanInput,
  isStressReportStale,
  sharedStressReportStore,
} from './stress/reportStore';
import {
  BatchStressRunner,
  type StressRunCheckpointState,
} from './stress/runner';
import { synthesizeGuardPatches } from './stress/synthesizer';
import type {
  GuardPatchCandidate,
  GuardSynthesisResult,
  StressFailureCluster,
  StressPlanInput,
  StressProgressUpdate,
  StressReport,
  StressTestProfile,
} from './stress/types';

export interface StressTestPanelProps {
  planId: string;
  formation: Formation;
  partyEditor?: PartyEditorConfig | null;
  skillCommand?: string;
  region?: ChaldeaRegion;
  questRef?: BattleQuestRef | null;
  chaldeaDataVersion?: string | number;
  onReplayCounterexample?: (highlight: CounterexampleHighlight) => void;
  onApplyConditionalBattle?: (nextPlan: ConditionalBattlePlan) => void;
  initialReport?: StressReport | null;
  defaultSynthConstraintsOpen?: boolean;
}

const PROFILES: readonly StressTestProfile[] = ['fast', 'standard', 'exhaustive'];

const STRESS_ACCENT_BTN =
  'accent-action bg-accent! text-on-accent! border-transparent! hover:bg-accent-hover! hover:text-on-accent!';
const STRESS_SOFT_ACCENT_BTN =
  'border-accent/40! bg-accent/12! text-[var(--color-accent-text)]! hover:bg-accent/20!';
const STRESS_GHOST_TAB_BTN =
  'border-transparent! bg-transparent! text-text-secondary! hover:bg-bg-hover! hover:text-text-primary!';

function formatPercent(rate: number): string {
  const clamped = Number.isFinite(rate) ? Math.max(0, Math.min(1, rate)) : 0;
  return `${(clamped * 100).toFixed(1)}%`;
}

function rateColorClass(rate: number): string {
  if (rate >= 0.99) return 'text-success';
  if (rate >= 0.8) return 'text-warning';
  return 'text-error';
}

function hasAnyServant(formation: Formation): boolean {
  return formation.slots.some((s) => s.svtId !== null);
}

export function StressTestPanel({
  planId,
  formation,
  partyEditor,
  skillCommand = '',
  region = 'cn',
  questRef,
  chaldeaDataVersion = 0,
  onReplayCounterexample,
  onApplyConditionalBattle,
  initialReport = null,
  defaultSynthConstraintsOpen = false,
}: StressTestPanelProps) {
  const { t } = useTranslation('fgaa');
  const isAndroid = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const sessionBundle = useBattleSessionStore((s) => s.bundle);
  const sessionQuestRef = useBattleSessionStore((s) => s.questRef);

  const [profile, setProfile] = useState<StressTestProfile>('fast');
  const [exhaustiveConfirmed, setExhaustiveConfirmed] = useState(false);

  const [runState, setRunState] = useState<'idle' | 'running' | 'paused'>('idle');
  const [progress, setProgress] = useState<StressProgressUpdate | null>(null);
  const [report, setReport] = useState<StressReport | null>(initialReport);
  const [loadedFromCache, setLoadedFromCache] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const [pausedCheckpoint, setPausedCheckpoint] = useState<StressRunCheckpointState | null>(null);
  const [pausedTaskId, setPausedTaskId] = useState<string | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);
  const activeTaskIdRef = useRef<string | undefined>(undefined);
  const resolvedBundleRef = useRef<BattleInputBundle | null>(null);

  // P4-1b Synthesis constraints & state
  const [allowUnusedSkills, setAllowUnusedSkills] = useState(true);
  const [allowMasterShuffle, setAllowMasterShuffle] = useState(false);
  const [allowFollowupTurn, setAllowFollowupTurn] = useState(false);
  const [p0Only, setP0Only] = useState(true);
  const [synthConstraintsOpen, setSynthConstraintsOpen] = useState(defaultSynthConstraintsOpen);
  const [synthBusy, setSynthBusy] = useState(false);
  const [synthError, setSynthError] = useState<string | null>(null);
  const [synthResult, setSynthResult] = useState<GuardSynthesisResult | null>(null);
  const [synthModalOpen, setSynthModalOpen] = useState(false);

  const conditionalPlan = useMemo<ConditionalBattlePlan | null>(() => {
    const parsed = readConditionalBattlePlan(partyEditor?.conditionalBattle);
    return parsed.kind === 'ready' ? parsed.value : null;
  }, [partyEditor?.conditionalBattle]);

  const baseStressInput = useMemo<StressPlanInput>(
    () => ({
      planId,
      formation,
      skillCommand,
      conditionalPlan,
      partyEditor: partyEditor ?? null,
      bundle: resolvedBundleRef.current ?? sessionBundle ?? null,
      chaldeaDataVersion,
      accountSnapshotVersion: 0,
    }),
    [planId, formation, skillCommand, conditionalPlan, partyEditor, sessionBundle, chaldeaDataVersion],
  );

  const currentFingerprint = useMemo(
    () => computeFingerprintFromPlanInput(baseStressInput, profile),
    [baseStressInput, profile],
  );

  const reportIsStale = useMemo(
    () => (report ? isStressReportStale(report, currentFingerprint) : false),
    [report, currentFingerprint],
  );

  // Load cached report (fresh or stale) when planId / profile / fingerprint changes
  useEffect(() => {
    let alive = true;
    void sharedStressReportStore
      .loadFreshReport(planId, currentFingerprint)
      .then((res) => {
        if (!alive) return;
        if (res.report && !report) {
          setReport(res.report);
          setLoadedFromCache(true);
        } else if (res.report && !res.stale) {
          setReport(res.report);
          setLoadedFromCache(true);
        }
      })
      .catch(() => {
        // Ignore storage errors on initial cache probe.
      });
    return () => {
      alive = false;
    };
    // Intentionally keyed on planId + currentFingerprint.fingerprint
  }, [planId, currentFingerprint.fingerprint]);

  // Abort active run on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const needsAndroidExhaustiveGate =
    isAndroid && profile === 'exhaustive' && !exhaustiveConfirmed && runState === 'idle';

  const resolveOptionalBundle = async (): Promise<BattleInputBundle | null> => {
    if (sessionBundle) {
      resolvedBundleRef.current = sessionBundle;
      return sessionBundle;
    }
    const effectiveQuest = questRef ?? sessionQuestRef;
    if (!effectiveQuest) return null;
    try {
      const built = await chaldeaBuildBattleBundle({
        region,
        formation,
        questRef: effectiveQuest,
      });
      resolvedBundleRef.current = built;
      return built;
    } catch {
      return null;
    }
  };

  const executeRun = async (opts?: { resume?: boolean }) => {
    if (!hasAnyServant(formation)) {
      setRunError(t('stressTest.error.missingFormation'));
      return;
    }

    setRunError(null);
    setSynthError(null);
    setRunState('running');

    const controller = new AbortController();
    abortRef.current = controller;

    const resume = Boolean(opts?.resume && pausedCheckpoint);
    const taskIdToUse = resume
      ? pausedTaskId
      : `stress-${planId}-${profile}-${Date.now().toString(36)}`;
    activeTaskIdRef.current = taskIdToUse;

    try {
      const bundle = await resolveOptionalBundle();
      const inputWithBundle: StressPlanInput = {
        ...baseStressInput,
        bundle,
      };
      const runner = new BatchStressRunner();
      const outcome = await runner.runWithStatus({
        input: inputWithBundle,
        config: {
          profile,
          rngMode: 'min_0.9',
          critPolicy: 'guaranteed_only',
          chunkSize: profile === 'exhaustive' ? 64 : 32,
          allowLongTask: true,
          compareReferenceRolls: profile === 'standard',
          p0Only,
        },
        longTaskCenter: sharedLongTaskCenter,
        longTaskId: taskIdToUse,
        resumeCheckpoint: resume ? (pausedCheckpoint ?? undefined) : undefined,
        signal: controller.signal,
        onProgress: (upd) => {
          setProgress(upd);
        },
        onChunkComplete: async () => {
          // Yield to browser paint loop so progress & pause/cancel buttons stay responsive.
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
      });

      if (outcome.status === 'completed') {
        setReport(outcome.report);
        setLoadedFromCache(false);
        setPausedCheckpoint(null);
        setPausedTaskId(undefined);
        setRunState('idle');
        setProgress(null);
        void sharedStressReportStore.saveReport(outcome.report).catch(() => {});
      } else if (outcome.status === 'paused') {
        setPausedCheckpoint(outcome.checkpoint);
        setPausedTaskId(outcome.longTaskId ?? taskIdToUse);
        setRunState('paused');
      } else {
        setPausedCheckpoint(null);
        setPausedTaskId(undefined);
        setRunState('idle');
        setProgress(null);
      }
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') {
        setRunState('idle');
        setProgress(null);
        return;
      }
      const msg = reason instanceof Error ? reason.message : String(reason);
      setRunError(t('stressTest.error.generic', { message: msg }));
      setRunState('idle');
    } finally {
      abortRef.current = null;
    }
  };

  const handlePause = () => {
    const taskId = activeTaskIdRef.current;
    if (taskId) {
      sharedLongTaskCenter.requestPause(taskId);
    }
  };

  const handleCancel = () => {
    const taskId = activeTaskIdRef.current;
    if (taskId) {
      sharedLongTaskCenter.cancelTask(taskId);
    }
    abortRef.current?.abort();
    setPausedCheckpoint(null);
    setPausedTaskId(undefined);
    setProgress(null);
    setRunState('idle');
  };

  const handleReplayCluster = (cluster: StressFailureCluster) => {
    const highlight: CounterexampleHighlight = {
      clusterId: cluster.clusterId,
      wave: cluster.wave,
      turn: cluster.turn,
      category: cluster.category,
      deficitMetric: cluster.worstDeficit.metric,
      deficitValue: cluster.worstDeficit.value,
      seedHash: cluster.minimalSeed.seedHash,
      rngMode: cluster.minimalSeed.rngMode,
      ...(cluster.minimalSeed.randomRoll !== undefined
        ? { randomRoll: cluster.minimalSeed.randomRoll }
        : {}),
      handsByTurn: cluster.minimalSeed.handsByTurn,
      suggestedRemedyHint: cluster.suggestedRemedyHint,
    };
    onReplayCounterexample?.(highlight);
    toast.info(
      t('stressTest.replay.toastLoaded', {
        wave: cluster.wave,
        turn: cluster.turn,
      }),
    );
  };

  const handleSynthesize = async () => {
    if (!report || synthBusy) return;
    setSynthBusy(true);
    setSynthError(null);
    try {
      const bundle = resolvedBundleRef.current ?? (await resolveOptionalBundle());
      const inputWithBundle: StressPlanInput = {
        ...baseStressInput,
        bundle,
      };
      const res = await synthesizeGuardPatches({
        input: inputWithBundle,
        baselineReport: report,
        constraints: {
          allowUnusedSkills,
          allowMasterShuffle,
          maxFollowupTurns: allowFollowupTurn ? 1 : 0,
          p0Only,
          forbidNewOrderChange: true,
          maxDepth: 2,
          maxAddedSteps: 3,
        },
        stressConfig: {
          profile: 'fast',
          rngMode: 'min_0.9',
          critPolicy: 'guaranteed_only',
        },
      });
      setSynthResult(res);
      setSynthModalOpen(true);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setSynthError(t('stressTest.synth.error', { message: msg }));
    } finally {
      setSynthBusy(false);
    }
  };

  const handleApplyCandidate = (candidate: GuardPatchCandidate) => {
    onApplyConditionalBattle?.(candidate.patchedPlan);
    setSynthModalOpen(false);
    toast.success(t('stressTest.modal.appliedToast'));
  };

  const progressPercent = progress && progress.total > 0
    ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
    : pausedCheckpoint && pausedCheckpoint.totalScenarios > 0
      ? Math.min(
          100,
          Math.round((pausedCheckpoint.completedCount / pausedCheckpoint.totalScenarios) * 100),
        )
      : 0;

  return (
    <section
      data-testid="stress-test-panel"
      aria-label={t('stressTest.title')}
      className="rounded-2xl border border-border bg-bg-secondary p-3.5 sm:p-4 space-y-4 min-w-0"
    >
      {/* Header + Profile Selector + Run CTA */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between min-w-0">
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
            <Activity size={18} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-text-primary">
                {t('stressTest.title')}
              </h3>
              {report && reportIsStale && (
                <span
                  data-testid="stress-stale-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-[11px] font-semibold text-warning"
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  {t('stressTest.stale.badge')}
                </span>
              )}
              {report && !reportIsStale && loadedFromCache && (
                <span className="inline-flex items-center rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                  {t('stressTest.kpi.cachedTag')}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-text-secondary break-words">
              {t('stressTest.subtitle')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Profile Segmented Selector */}
          <div
            role="group"
            aria-label={t('stressTest.title')}
            className="inline-flex max-w-full overflow-x-auto fgaa-no-scrollbar rounded-xl border border-border bg-bg-primary p-0.5"
          >
            {PROFILES.map((item) => {
              const selected = profile === item;
              return (
                <button
                  key={item}
                  type="button"
                  data-testid={`stress-profile-${item}`}
                  aria-pressed={selected}
                  disabled={runState === 'running'}
                  onClick={() => {
                    setProfile(item);
                    setExhaustiveConfirmed(false);
                  }}
                  className={`inline-flex min-h-[40px]! sm:min-h-[32px]! shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
                    selected
                      ? `${STRESS_ACCENT_BTN} font-semibold`
                      : STRESS_GHOST_TAB_BTN
                  }`}
                >
                  <span>{t(`stressTest.profiles.${item}`)}</span>
                  <span className="hidden sm:inline font-mono text-[10px] opacity-80">
                    {t(`stressTest.profiles.${item}Desc`)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Primary Run / Re-run Button */}
          {runState === 'idle' && !needsAndroidExhaustiveGate && (
            <button
              type="button"
              data-testid="stress-run-btn"
              onClick={() => void executeRun()}
              className={`inline-flex min-h-[40px]! sm:min-h-[34px]! items-center justify-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${STRESS_ACCENT_BTN}`}
            >
              {report ? (
                <RefreshCw size={14} aria-hidden="true" />
              ) : (
                <Play size={14} aria-hidden="true" />
              )}
              <span>{report ? t('stressTest.actions.rerun') : t('stressTest.actions.run')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Stale Report Warning Banner */}
      {report && reportIsStale && (
        <div
          role="status"
          data-testid="stress-stale-notice"
          className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{t('stressTest.stale.notice')}</span>
        </div>
      )}

      {/* Android Exhaustive Warning Banner */}
      {needsAndroidExhaustiveGate && (
        <div
          role="alert"
          data-testid="stress-android-exhaustive-warning"
          className="flex flex-col gap-2.5 rounded-xl border border-warning/30 bg-warning/10 p-3 text-xs text-warning sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">
              {t('stressTest.android.exhaustiveWarning')}
            </span>
          </div>
          <button
            type="button"
            data-testid="stress-confirm-exhaustive-btn"
            onClick={() => {
              setExhaustiveConfirmed(true);
              void executeRun();
            }}
            className={`inline-flex min-h-[40px]! sm:min-h-[32px]! shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold ${STRESS_ACCENT_BTN}`}
          >
            <Play size={13} aria-hidden="true" />
            <span>{t('stressTest.actions.confirmExhaustive')}</span>
          </button>
        </div>
      )}

      {/* Error State */}
      {runError && (
        <div
          role="alert"
          data-testid="stress-error-banner"
          className="flex items-start gap-2 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
        >
          <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{runError}</span>
        </div>
      )}

      {/* Long-Task Running / Paused Progress Strip */}
      {(runState === 'running' || runState === 'paused') && (
        <div
          role="status"
          data-testid="stress-progress-card"
          className="rounded-xl border border-border bg-bg-primary/70 p-3 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-text-primary">
              {runState === 'running' ? (
                <Loader2 size={14} className="shrink-0 animate-spin text-accent" aria-hidden="true" />
              ) : (
                <Pause size={14} className="shrink-0 text-warning" aria-hidden="true" />
              )}
              <span className="font-mono tabular-nums break-words">
                {runState === 'paused'
                  ? t('stressTest.progress.paused', { percent: progressPercent })
                  : progress
                    ? t('stressTest.progress.label', {
                        done: progress.completed.toLocaleString(),
                        total: progress.total.toLocaleString(),
                        percent: progressPercent,
                      })
                    : t('stressTest.actions.running')}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {runState === 'running' ? (
                <button
                  type="button"
                  data-testid="stress-pause-btn"
                  onClick={handlePause}
                  className={`${formButtonClass} min-h-[40px]! sm:min-h-[30px]! rounded-lg px-2.5 py-1 text-xs`}
                >
                  <Pause size={13} aria-hidden="true" />
                  <span>{t('stressTest.actions.pause')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="stress-resume-btn"
                  onClick={() => void executeRun({ resume: true })}
                  className={`inline-flex min-h-[40px]! sm:min-h-[30px]! items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold ${STRESS_ACCENT_BTN}`}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{t('stressTest.actions.resume')}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="stress-cancel-btn"
                onClick={handleCancel}
                className={`${formButtonClass} min-h-[40px]! sm:min-h-[30px]! rounded-lg px-2.5 py-1 text-xs`}
              >
                <Square size={12} aria-hidden="true" />
                <span>{t('stressTest.actions.cancel')}</span>
              </button>
            </div>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
            <div
              className="h-full rounded-full bg-accent transition-all duration-200"
              style={{ width: `${Math.max(4, progressPercent)}%` }}
            />
          </div>
        </div>
      )}

      {/* Empty State (before first run) */}
      {!report && runState === 'idle' && (
        <div
          data-testid="stress-empty-state"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-bg-primary/50 px-4 py-6 text-center"
        >
          <Activity size={22} className="text-text-muted" aria-hidden="true" />
          <div className="text-xs font-semibold text-text-primary">
            {t('stressTest.empty.title')}
          </div>
          <p className="max-w-md text-xs text-text-secondary">
            {t('stressTest.empty.description')}
          </p>
        </div>
      )}

      {/* Results: 3-KPI Cards + Failure Pareto + Synthesizer Footer */}
      {report && (
        <div className="space-y-4">
          {/* Top 3 KPI Cards */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div
              data-testid="stress-kpi-sim-pass"
              className="rounded-xl border border-border bg-bg-primary/80 p-3 min-w-0"
            >
              <div className="text-[11px] font-medium text-text-secondary">
                {t('stressTest.kpi.simPassRate')}
              </div>
              <div
                className={`mt-1 font-mono tabular-nums text-lg font-bold ${rateColorClass(report.simPassRate)}`}
              >
                {formatPercent(report.simPassRate)}
              </div>
            </div>

            <div
              data-testid="stress-kpi-exec-pass"
              className="rounded-xl border border-border bg-bg-primary/80 p-3 min-w-0"
            >
              <div className="text-[11px] font-medium text-text-secondary">
                {t('stressTest.kpi.execSafePassRate')}
              </div>
              <div
                className={`mt-1 font-mono tabular-nums text-lg font-bold ${rateColorClass(report.execSafePassRate)}`}
              >
                {formatPercent(report.execSafePassRate)}
              </div>
            </div>

            <div
              data-testid="stress-kpi-worst-turns"
              className="rounded-xl border border-border bg-bg-primary/80 p-3 min-w-0"
            >
              <div className="text-[11px] font-medium text-text-secondary">
                {t('stressTest.kpi.worstTurns')}
              </div>
              <div className="mt-1 font-mono tabular-nums text-lg font-bold text-text-primary">
                {t('stressTest.kpi.turnsUnit', { turns: report.worstTurns })}
              </div>
            </div>
          </div>

          <div
            data-testid="stress-scenarios-meta"
            title={t('stressTest.kpi.scenariosMetaTooltip', {
              total: report.totalScenarios.toLocaleString(),
              unique: report.uniqueKernelExecutions.toLocaleString(),
              elapsed: Math.round(report.elapsedMs).toLocaleString(),
            })}
            className="inline-flex items-center gap-1.5 font-mono tabular-nums text-[11px] text-text-muted"
          >
            <span>
              {t('stressTest.kpi.scenariosSummary', {
                total: report.totalScenarios.toLocaleString(),
              })}
            </span>
            <Info size={12} className="shrink-0 opacity-75" aria-hidden="true" />
          </div>

          {/* Failure Pareto Bar List */}
          <div className="space-y-2.5" data-testid="stress-pareto-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                {t('stressTest.pareto.title')}
              </h4>
              {report.failureClusters.length > 0 && (
                <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                  {t('stressTest.pareto.countBadge', {
                    count: report.failureClusters.length,
                  })}
                </span>
              )}
            </div>

            {report.failureClusters.length === 0 ? (
              <div
                role="status"
                data-testid="stress-zero-failures"
                className="flex items-center gap-2 rounded-xl border border-success/30 bg-success/12 px-3 py-2.5 text-xs font-medium text-success"
              >
                <CheckCircle2 size={15} className="shrink-0" aria-hidden="true" />
                <span>{t('stressTest.empty.noFailures')}</span>
              </div>
            ) : (
              <ul className="space-y-2" data-testid="stress-pareto-list">
                {report.failureClusters.map((cluster, idx) => {
                  const pct = Math.max(4, Math.min(100, Math.round(cluster.probability * 100)));
                  const deficitFormatted = t(
                    `stressTest.deficits.${cluster.worstDeficit.metric}`,
                    {
                      value:
                        cluster.worstDeficit.metric === 'np'
                          ? cluster.worstDeficit.value.toFixed(1)
                          : Math.round(cluster.worstDeficit.value).toLocaleString(),
                    },
                  );
                  return (
                    <li
                      key={cluster.clusterId}
                      data-testid={`stress-cluster-${idx}`}
                      className="rounded-xl border border-border bg-bg-primary/70 p-3 space-y-2 min-w-0"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="rounded-md bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] font-semibold text-text-primary">
                            {t('stressTest.pareto.waveTurn', {
                              wave: cluster.wave,
                              turn: cluster.turn,
                            })}
                          </span>
                          <span className="rounded-full border border-error/30 bg-error/10 px-2 py-0.5 text-[11px] font-semibold text-error">
                            {t(`stressTest.categories.${cluster.category}`, {
                              defaultValue: cluster.category,
                            })}
                          </span>
                          <span className="font-mono tabular-nums text-xs font-semibold text-text-primary">
                            {deficitFormatted}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums text-xs">
                          <span className="font-semibold text-error">
                            {formatPercent(cluster.probability)}
                          </span>
                          <span className="text-[11px] text-text-muted">
                            ({t('stressTest.pareto.samples', { count: cluster.sampleCount })})
                          </span>
                        </div>
                      </div>

                      {/* Probability Bar */}
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        <div
                          className="h-full rounded-full bg-error transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="min-w-0 text-xs text-text-secondary break-words">
                          {cluster.suggestedRemedyHint}
                        </p>
                        {onReplayCounterexample && (
                          <button
                            type="button"
                            data-testid={`stress-replay-cluster-${idx}`}
                            onClick={() => handleReplayCluster(cluster)}
                            className={`inline-flex min-h-[40px]! sm:min-h-[32px]! shrink-0 items-center justify-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${STRESS_SOFT_ACCENT_BTN}`}
                          >
                            <Play size={12} aria-hidden="true" />
                            <span>{t('stressTest.actions.replayCounterexample')}</span>
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Bottom Auto-Synthesize Guard Tree Footer (only shown when failures exist; constraints collapsed by default) */}
          {report.failureClusters.length > 0 && (
            <div
              data-testid="stress-synth-section"
              className="rounded-xl border border-border bg-bg-primary/60 p-3.5 space-y-3"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 items-start gap-2">
                  <Wand2 size={16} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
                  <div className="min-w-0">
                    <h4 className="text-xs font-semibold text-text-primary">
                      {t('stressTest.synth.title')}
                    </h4>
                    <p className="mt-0.5 text-xs text-text-secondary break-words">
                      {t('stressTest.synth.subtitle')}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="stress-synth-run-btn"
                  disabled={synthBusy || runState === 'running'}
                  onClick={() => void handleSynthesize()}
                  className={`inline-flex min-h-[40px]! sm:min-h-[34px]! shrink-0 items-center justify-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50 ${STRESS_ACCENT_BTN}`}
                >
                  {synthBusy ? (
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles size={14} aria-hidden="true" />
                  )}
                  <span>
                    {synthBusy
                      ? t('stressTest.actions.synthesizing')
                      : t('stressTest.actions.synthesize')}
                  </span>
                </button>
              </div>

              <div className="overflow-hidden rounded-xl border border-border bg-bg-secondary/60">
                <button
                  type="button"
                  data-testid="stress-synth-constraints-toggle"
                  aria-expanded={synthConstraintsOpen}
                  onClick={() => setSynthConstraintsOpen((prev) => !prev)}
                  className="flex min-h-[40px] sm:min-h-[34px] w-full items-center justify-between gap-2 px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <SlidersHorizontal size={13} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{t('stressTest.synth.customScopeToggle')}</span>
                    <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] tabular-nums text-text-muted">
                      {t('stressTest.synth.customScopeCount', {
                        count:
                          Number(allowUnusedSkills) +
                          Number(allowMasterShuffle) +
                          Number(allowFollowupTurn) +
                          Number(p0Only),
                      })}
                    </span>
                  </span>
                  {synthConstraintsOpen ? (
                    <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} className="shrink-0" aria-hidden="true" />
                  )}
                </button>

                {synthConstraintsOpen && (
                  <div
                    data-testid="stress-synth-constraints-panel"
                    className="grid grid-cols-1 gap-2 border-t border-border px-3 py-2.5 sm:grid-cols-2"
                  >
                    <label className="inline-flex min-h-[40px] sm:min-h-[28px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                      <CheckboxInput
                        data-testid="synth-constraint-unused-skills"
                        checked={allowUnusedSkills}
                        onChange={(e) => setAllowUnusedSkills(e.target.checked)}
                      />
                      <span className="min-w-0 break-words">
                        {t('stressTest.synth.constraints.allowUnusedSkills')}
                      </span>
                    </label>

                    <label className="inline-flex min-h-[40px] sm:min-h-[28px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                      <CheckboxInput
                        data-testid="synth-constraint-master-shuffle"
                        checked={allowMasterShuffle}
                        onChange={(e) => setAllowMasterShuffle(e.target.checked)}
                      />
                      <span className="min-w-0 break-words">
                        {t('stressTest.synth.constraints.allowMasterShuffle')}
                      </span>
                    </label>

                    <label className="inline-flex min-h-[40px] sm:min-h-[28px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                      <CheckboxInput
                        data-testid="synth-constraint-followup"
                        checked={allowFollowupTurn}
                        onChange={(e) => setAllowFollowupTurn(e.target.checked)}
                      />
                      <span className="min-w-0 break-words">
                        {t('stressTest.synth.constraints.allowFollowupTurn')}
                      </span>
                    </label>

                    <label className="inline-flex min-h-[40px] sm:min-h-[28px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                      <CheckboxInput
                        data-testid="synth-constraint-p0-only"
                        checked={p0Only}
                        onChange={(e) => setP0Only(e.target.checked)}
                      />
                      <span className="min-w-0 break-words">
                        {t('stressTest.synth.constraints.p0Only')}
                      </span>
                    </label>
                  </div>
                )}
              </div>

              {synthError && (
                <div
                  role="alert"
                  className="rounded-lg border border-error/30 bg-error/10 px-3 py-1.5 text-xs text-error"
                >
                  {synthError}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* P4-1b Guard Patch Review Modal */}
      <BranchSynthReviewModal
        open={synthModalOpen}
        candidates={synthResult?.candidates ?? []}
        zIndexClass="z-[1320]"
        onApplyCandidate={handleApplyCandidate}
        onClose={() => setSynthModalOpen(false)}
      />
    </section>
  );
}
