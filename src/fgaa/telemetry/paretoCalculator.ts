import type {
  ParetoBaselineEstimationInput,
  ParetoComparisonResult,
  ParetoPlanEvaluation,
  ParetoPlanInput,
  TelemetryDeviceClass,
} from './types';

const EPS = 1e-6;

/**
 * Estimates baseline run duration (seconds) from structural plan properties
 * when no real telemetry exists yet (explicit `'estimated'` mode).
 */
export function estimateBaselineRunDurationSec(est?: ParetoBaselineEstimationInput): {
  baseDurationSec: number;
  expectedRefreshSec: number;
  expectedFollowupSec: number;
} {
  const turns = Math.max(1, est?.turnsPlanned ?? 3);
  const skills = Math.max(0, est?.skillCount ?? 6);
  const orderChanges = Math.max(0, est?.orderChangeCount ?? 0);
  const nps = Math.max(0, est?.npCount ?? turns);

  // Calibrated baseline timings:
  // Settlement + load overhead ~18s, turn cycle ~12s/turn, skill ~2.4s, order change ~7.5s, NP ~11.5s
  const baseDurationSec = 18 + turns * 12 + skills * 2.4 + orderChanges * 7.5 + nps * 11.5;
  const expectedRefreshSec = Math.max(0, est?.expectedRefreshSec ?? 4);
  const expectedFollowupSec = Math.max(0, est?.expectedFollowupSec ?? 0);

  return {
    baseDurationSec,
    expectedRefreshSec,
    expectedFollowupSec,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round(value: number, decimals = 4): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

/**
 * Evaluates a set of candidate battle plans across the 3 Phase 4 P4-3 Pareto axes:
 * 1. Drop / AP (per-apple yield)
 * 2. Runs / Hour & Boxes / Hour (time throughput)
 * 3. Unattended Rate (stability without manual intervention)
 *
 * Also computes configurable sprint projections (default: 2-hour sprint).
 */
export function evaluateParetoPlans(
  plans: ParetoPlanInput[],
  options?: {
    sprintHours?: number;
    defaultDeviceClass?: TelemetryDeviceClass;
  },
): ParetoComparisonResult {
  const sprintHours = Math.max(0.25, options?.sprintHours ?? 2);
  const defaultDeviceClass = options?.defaultDeviceClass ?? 'windows_emu';

  const evaluations: ParetoPlanEvaluation[] = plans.map((plan) => {
    const apCost = Math.max(1, Number.isFinite(plan.apCost) && plan.apCost > 0 ? plan.apCost : 40);
    const baseDrops =
      plan.baseDropsPerRun !== undefined && Number.isFinite(plan.baseDropsPerRun)
        ? Math.max(0, plan.baseDropsPerRun)
        : 1;
    const multiplier =
      plan.dropBonusMultiplier !== undefined && Number.isFinite(plan.dropBonusMultiplier)
        ? Math.max(0, plan.dropBonusMultiplier)
        : plan.bonusCeCount !== undefined && Number.isFinite(plan.bonusCeCount)
          ? Math.max(0, 1 + plan.bonusCeCount * 0.25)
          : 1;
    const dropsPerRun = baseDrops * multiplier;
    const boxesPerRun =
      plan.boxesPerRun !== undefined && Number.isFinite(plan.boxesPerRun)
        ? Math.max(0, plan.boxesPerRun)
        : dropsPerRun;
    const bondPerRun =
      plan.bondPerRun !== undefined && Number.isFinite(plan.bondPerRun)
        ? Math.max(0, plan.bondPerRun)
        : 0;

    const hasTelemetry = Boolean(plan.telemetry && plan.telemetry.cleanSampleCount > 0);
    let avgDurationSec: number;
    let amortizedRefreshSec: number;
    let followupExpectedSec: number;
    let effectiveDurationSec: number;
    let unattendedRate: number;
    let deviceClass: TelemetryDeviceClass;
    let sampleCount: number;

    if (hasTelemetry && plan.telemetry) {
      const tel = plan.telemetry;
      deviceClass = tel.deviceClass;
      sampleCount = tel.sampleCount;
      const meanTotalSec = tel.meanDurationMs / 1000;
      const measuredSupportSec = tel.meanPhasesMs.supportSearch / 1000;
      followupExpectedSec = tel.avgFollowupExtraMs / 1000;
      const coreWithoutSupportAndFollowup = Math.max(
        1,
        meanTotalSec - measuredSupportSec - followupExpectedSec,
      );
      amortizedRefreshSec =
        plan.supportEstimate?.status === 'ready' &&
        plan.supportEstimate.amortizedSupportCostSec !== null
          ? plan.supportEstimate.amortizedSupportCostSec
          : measuredSupportSec;
      avgDurationSec = coreWithoutSupportAndFollowup;
      effectiveDurationSec = Math.max(
        1,
        avgDurationSec + amortizedRefreshSec + followupExpectedSec,
      );
      unattendedRate = clamp01(tel.unattendedRate);
    } else {
      deviceClass = plan.deviceClass ?? defaultDeviceClass;
      sampleCount = 0;
      const est = estimateBaselineRunDurationSec(plan.estimation);
      avgDurationSec = est.baseDurationSec;
      amortizedRefreshSec =
        plan.supportEstimate?.status === 'ready' &&
        plan.supportEstimate.amortizedSupportCostSec !== null
          ? plan.supportEstimate.amortizedSupportCostSec
          : est.expectedRefreshSec;
      followupExpectedSec = est.expectedFollowupSec;
      effectiveDurationSec = Math.max(
        1,
        avgDurationSec + amortizedRefreshSec + followupExpectedSec,
      );
      unattendedRate = clamp01(plan.estimatedUnattendedRate ?? 0.95);
    }

    const dropPerAp = dropsPerRun / apCost;
    const runsPerHour = 3600 / effectiveDurationSec;
    const boxesPerHour = runsPerHour * boxesPerRun;
    const bondPerHour = runsPerHour * bondPerRun;

    return {
      planId: plan.planId,
      name: plan.name,
      dataSource: hasTelemetry ? 'telemetry' : 'estimated',
      sampleCount,
      deviceClass,
      avgDurationSec: round(avgDurationSec, 2),
      amortizedRefreshSec: round(amortizedRefreshSec, 2),
      followupExpectedSec: round(followupExpectedSec, 2),
      effectiveDurationSec: round(effectiveDurationSec, 2),
      dropPerAp: round(dropPerAp, 6),
      runsPerHour: round(runsPerHour, 4),
      boxesPerHour: round(boxesPerHour, 4),
      bondPerHour: round(bondPerHour, 2),
      unattendedRate: round(unattendedRate, 4),
      isParetoFrontier: true,
      dominatedByIds: [],
      highlights: [],
      sprintProjection: {
        hours: sprintHours,
        expectedRuns: round(runsPerHour * sprintHours, 2),
        expectedBoxes: round(boxesPerHour * sprintHours, 2),
        expectedDrops: round(runsPerHour * dropsPerRun * sprintHours, 2),
        expectedBond: round(bondPerHour * sprintHours, 1),
      },
    };
  });

  // Compute strict Pareto dominance across (dropPerAp, boxesPerHour, runsPerHour, unattendedRate)
  for (let i = 0; i < evaluations.length; i += 1) {
    const a = evaluations[i];
    const dominators: string[] = [];
    for (let j = 0; j < evaluations.length; j += 1) {
      if (i === j) continue;
      const b = evaluations[j];
      const geDrop = b.dropPerAp >= a.dropPerAp - EPS;
      const geBoxes = b.boxesPerHour >= a.boxesPerHour - EPS;
      const geRuns = b.runsPerHour >= a.runsPerHour - EPS;
      const geStable = b.unattendedRate >= a.unattendedRate - EPS;
      const strictlyBetter =
        b.dropPerAp > a.dropPerAp + EPS ||
        b.boxesPerHour > a.boxesPerHour + EPS ||
        b.runsPerHour > a.runsPerHour + EPS ||
        b.unattendedRate > a.unattendedRate + EPS;
      if (geDrop && geBoxes && geRuns && geStable && strictlyBetter) {
        dominators.push(b.planId);
      }
    }
    a.dominatedByIds = dominators;
    a.isParetoFrontier = dominators.length === 0;
  }

  let bestByDropPerApId: string | null = null;
  let bestByThroughputId: string | null = null;
  let bestByRunsId: string | null = null;
  let bestByUnattendedId: string | null = null;

  if (evaluations.length > 0) {
    const maxDrop = Math.max(...evaluations.map((e) => e.dropPerAp));
    const maxBoxes = Math.max(...evaluations.map((e) => e.boxesPerHour));
    const maxRuns = Math.max(...evaluations.map((e) => e.runsPerHour));
    const maxStable = Math.max(...evaluations.map((e) => e.unattendedRate));

    for (const ev of evaluations) {
      if (ev.dropPerAp >= maxDrop - EPS) {
        ev.highlights.push('best_drop_per_ap');
        if (!bestByDropPerApId) bestByDropPerApId = ev.planId;
      }
      if (ev.boxesPerHour >= maxBoxes - EPS) {
        ev.highlights.push('best_boxes_per_hour');
        if (!bestByThroughputId) bestByThroughputId = ev.planId;
      }
      if (ev.runsPerHour >= maxRuns - EPS) {
        ev.highlights.push('best_runs_per_hour');
        if (!bestByRunsId) bestByRunsId = ev.planId;
      }
      if (ev.unattendedRate >= maxStable - EPS) {
        ev.highlights.push('best_unattended');
        if (!bestByUnattendedId) bestByUnattendedId = ev.planId;
      }
    }
  }

  return {
    sprintHours,
    evaluations,
    frontierIds: evaluations.filter((e) => e.isParetoFrontier).map((e) => e.planId),
    dominatedIds: evaluations.filter((e) => !e.isParetoFrontier).map((e) => e.planId),
    bestByDropPerApId,
    bestByThroughputId: bestByThroughputId ?? bestByRunsId,
    bestByUnattendedId,
  };
}
