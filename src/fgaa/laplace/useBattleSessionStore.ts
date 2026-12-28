import { create } from 'zustand';
import type { FgaConfig } from '../battleLibrary';
import { readChaldeaConfig, type ChaldeaRegion } from '../chaldeaConfig';
import type { SimulationState } from '../chaldeaSimulation';
import type { Formation } from '../formation';
import {
  chaldeaBuildBattleBundle,
  getLaplaceWorkerClient,
  type LaplaceWorkerClient,
} from './laplaceWorkerClient';
import type {
  BattleEnvironmentConfig,
  BattleInputBundle,
  BattleQuestRef,
  BattleSnapshot,
  BattleStepAction,
  BattleTraceEntry,
  ExportShareDataResult,
} from './types';

export const DEFAULT_BATTLE_ENVIRONMENT: BattleEnvironmentConfig = {
  random: 900,
  threshold: 1000,
  simulateAi: false,
  simulateEnemy: false,
  autoTarget: true,
  disableEvent: false,
  commandSpells: 3,
};

export interface StartBattleSessionParams {
  configuration?: FgaConfig;
  region?: ChaldeaRegion;
  formation?: Formation;
  questRef?: BattleQuestRef;
  bundle?: BattleInputBundle;
  environment?: Partial<BattleEnvironmentConfig>;
  seed?: unknown;
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}

export interface ReplayShareSessionParams {
  region: ChaldeaRegion;
  formation?: Formation;
  questRef: BattleQuestRef;
  bundle?: BattleInputBundle;
  shareData: string | Record<string, unknown>;
  environmentOverride?: Partial<BattleEnvironmentConfig>;
  configuration?: FgaConfig;
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}

export interface CounterexampleHighlight {
  clusterId: string;
  wave: number;
  turn: number;
  category: string;
  deficitMetric: 'hp' | 'np' | 'stars' | 'cards';
  deficitValue: number;
  seedHash: string;
  rngMode: 'min_0.9' | 'sampled';
  randomRoll?: number;
  handsByTurn: unknown[][];
  suggestedRemedyHint?: string;
}

export interface ReplayCounterexampleParams {
  highlight: CounterexampleHighlight;
  configuration?: FgaConfig;
  region?: ChaldeaRegion;
  formation?: Formation;
  questRef?: BattleQuestRef;
  bundle?: BattleInputBundle;
  skillCommand?: string;
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}

export interface BattleSessionStoreState {
  sessionId: string | null;
  active: boolean;
  busy: boolean;
  error: string | null;
  inputFingerprint: string | null;
  region: ChaldeaRegion;
  configuration: FgaConfig | null;
  formation: Formation | null;
  questRef: BattleQuestRef | null;
  bundle: BattleInputBundle | null;
  environment: BattleEnvironmentConfig;
  snapshot: BattleSnapshot | null;
  trace: BattleTraceEntry[];
  traceLength: number;
  exportData: ExportShareDataResult | null;
  replayLogs: string[];
  replayWarnings: string[];
  convertedPlan: Record<string, unknown> | null;
  counterexampleHighlight: CounterexampleHighlight | null;
  targetSelectionMode: 'manual' | 'preset';
  presetAllySlot: number; // 0..2
  selectedEnemySlot: number; // 0..5

  startSession(params: StartBattleSessionParams): Promise<BattleSnapshot | null>;
  step(action: BattleStepAction, client?: LaplaceWorkerClient): Promise<BattleSnapshot | null>;
  undo(client?: LaplaceWorkerClient): Promise<BattleSnapshot | null>;
  rewind(toStepIndex: number, client?: LaplaceWorkerClient): Promise<BattleSnapshot | null>;
  reset(client?: LaplaceWorkerClient): Promise<BattleSnapshot | null>;
  replayShareData(params: ReplayShareSessionParams): Promise<BattleSnapshot | null>;
  replayCounterexample(params: ReplayCounterexampleParams): Promise<BattleSnapshot | null>;
  clearCounterexampleHighlight(): void;
  exportShareData(client?: LaplaceWorkerClient): Promise<ExportShareDataResult | null>;
  setEnvironment(patch: Partial<BattleEnvironmentConfig>, client?: LaplaceWorkerClient): Promise<void>;
  setTargetSelectionMode(mode: 'manual' | 'preset'): void;
  setPresetAllySlot(slot: number): void;
  setSelectedEnemySlot(slot: number): void;
  hydrateExternalSnapshot(params: {
    sessionId?: string | null;
    snapshot: BattleSnapshot;
    configuration?: FgaConfig | null;
    formation?: Formation | null;
    questRef?: BattleQuestRef | null;
    region?: ChaldeaRegion;
  }): void;
  clearError(): void;
  dispose(client?: LaplaceWorkerClient): Promise<void>;
}

/**
 * Projects unified `BattleSnapshot` into the legacy `SimulationState` shape consumed by
 * `FgoBattleStageEditor` & `battleVisualContext` so horizontal and vertical views share
 * 100% identical runtime state without duplicate stores.
 */
export function snapshotToLegacySimulationState(
  snapshot: BattleSnapshot | null,
  fallbackId = 'laplace-session',
): SimulationState | null {
  if (!snapshot) return null;
  return {
    snapshotId: snapshot.snapshotId ?? snapshot.sessionId ?? fallbackId,
    dataVersion:
      typeof snapshot.dataVersion === 'number' && snapshot.dataVersion > 0
        ? snapshot.dataVersion
        : 1,
    wave: Math.max(1, snapshot.wave),
    turn: Math.max(1, snapshot.turn),
    failed: Boolean(snapshot.failed),
    finished: Boolean(snapshot.finished),
    won: Boolean(snapshot.won),
    stars: Number.isFinite(snapshot.stars) ? snapshot.stars : 0,
    enemyCounts: snapshot.enemyCounts,
    commandSpells: Math.max(0, Math.min(3, snapshot.commandSpells ?? 3)),
    masterSkillCooldowns: snapshot.mysticCode?.skills?.map((s) => s.cd) ?? [0, 0, 0],
    cards: (snapshot.cards ?? []).map((c) => ({
      actor: c.actor,
      card: c.cardIndex,
      cardType: c.cardType,
      available: c.available,
    })),
    allies: (snapshot.frontline ?? []).map((a) =>
      a
        ? {
            id: a.svtId,
            hp: a.hp,
            np: Math.round(a.np),
            maxHp: a.maxHp,
            skillCooldowns: a.skills.map((s) => s.cd),
            buffIcons: a.buffs.map((b) => b.icon).filter((ic): ic is string => Boolean(ic)),
          }
        : null,
    ),
    enemies: (snapshot.enemies ?? []).map((e) =>
      e
        ? {
            id: e.svtId,
            hp: e.hp,
            maxHp: e.maxHp,
            charge: e.charge,
            maxCharge: e.maxCharge,
            classId: e.classId,
            hpBars: e.hpBars,
            buffIcons: e.buffs.map((b) => b.icon).filter((ic): ic is string => Boolean(ic)),
          }
        : null,
    ),
    trace: snapshot.trace ?? [],
    logs: snapshot.logs ?? [],
  };
}

function resolveParamsFromConfiguration(params: StartBattleSessionParams): {
  region: ChaldeaRegion;
  formation: Formation | null;
  questRef: BattleQuestRef | null;
} {
  let region: ChaldeaRegion = params.region ?? 'cn';
  let formation: Formation | null = params.formation ?? null;
  let questRef: BattleQuestRef | null = params.questRef ?? null;

  if (params.configuration) {
    const parsed = readChaldeaConfig(params.configuration);
    if (parsed.kind === 'ready') {
      if (!params.region && parsed.value.region) region = parsed.value.region;
      if (!formation && parsed.value.formation) formation = parsed.value.formation;
      if (!questRef && parsed.value.quest?.id && parsed.value.quest.phase) {
        questRef = {
          questId: parsed.value.quest.id,
          phase: parsed.value.quest.phase,
          enemyHash: parsed.value.quest.enemyHash ?? null,
        };
      }
    }
  }
  return { region, formation, questRef };
}

function deriveTraceFromSnapshot(
  prevTrace: BattleTraceEntry[],
  prevSnap: BattleSnapshot | null,
  nextSnap: BattleSnapshot,
  action: BattleStepAction,
): BattleTraceEntry[] {
  if (Array.isArray(nextSnap.trace) && nextSnap.trace.length > 0) {
    return nextSnap.trace;
  }
  return [
    ...prevTrace,
    {
      stepIndex: prevTrace.length,
      wave: prevSnap?.wave ?? nextSnap.wave,
      turn: prevSnap?.turn ?? nextSnap.turn,
      afterWave: nextSnap.wave,
      afterTurn: nextSnap.turn,
      action,
    },
  ];
}

export const useBattleSessionStore = create<BattleSessionStoreState>((set, get) => ({
  sessionId: null,
  active: false,
  busy: false,
  error: null,
  inputFingerprint: null,
  region: 'cn',
  configuration: null,
  formation: null,
  questRef: null,
  bundle: null,
  environment: { ...DEFAULT_BATTLE_ENVIRONMENT },
  snapshot: null,
  trace: [],
  traceLength: 0,
  exportData: null,
  replayLogs: [],
  replayWarnings: [],
  convertedPlan: null,
  counterexampleHighlight: null,
  targetSelectionMode: 'manual',
  presetAllySlot: 0,
  selectedEnemySlot: 0,

  async startSession(params) {
    const worker = params.client ?? getLaplaceWorkerClient();
    const { region, formation, questRef } = resolveParamsFromConfiguration(params);
    const nextEnv: BattleEnvironmentConfig = {
      ...get().environment,
      ...(params.environment ?? {}),
    };

    const existingId = get().sessionId;
    if (existingId) {
      void worker.disposeSession(existingId).catch(() => {});
    }

    set({
      busy: true,
      error: null,
      region,
      configuration: params.configuration ?? get().configuration,
      formation,
      questRef,
      environment: nextEnv,
      exportData: null,
      replayLogs: [],
      replayWarnings: [],
      convertedPlan: null,
      counterexampleHighlight: null,
    });

    try {
      let bundle = params.bundle ?? null;
      if (!bundle) {
        if (!formation || !questRef) {
          throw new Error('battle_session_missing_formation_or_quest');
        }
        bundle = await chaldeaBuildBattleBundle({
          region,
          formation,
          questRef,
        });
      }

      await worker.initKernel(
        {
          constData: bundle.constData,
          mappingData: bundle.mappingData,
          classBoards: bundle.classBoards,
          grandGraphs: bundle.grandGraphs,
        },
        params.signal,
      );

      const created = await worker.createSession(
        {
          bundle,
          formation: formation ?? {},
          environment: nextEnv,
          seed: params.seed,
        },
        params.signal,
      );

      if (params.signal?.aborted) return null;

      const targetedEnemy = created.snapshot.enemies.findIndex((e) => e?.targeted);
      set({
        sessionId: created.sessionId,
        active: true,
        busy: false,
        error: null,
        inputFingerprint: bundle.inputFingerprint,
        bundle,
        snapshot: created.snapshot,
        trace: created.snapshot.trace ?? [],
        traceLength: created.snapshot.trace?.length ?? 0,
        selectedEnemySlot: targetedEnemy >= 0 ? targetedEnemy : 0,
      });
      return created.snapshot;
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') {
        set({ busy: false });
        return null;
      }
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ busy: false, error: message });
      return null;
    }
  },

  async step(action, client) {
    const state = get();
    if (!state.active || !state.sessionId) {
      set({ error: 'no_active_battle_session' });
      return null;
    }
    const worker = client ?? getLaplaceWorkerClient();
    set({ busy: true, error: null });
    try {
      const res = await worker.step(state.sessionId, action);
      const nextTrace = deriveTraceFromSnapshot(state.trace, state.snapshot, res.snapshot, action);
      const targetedEnemy = res.snapshot.enemies.findIndex((e) => e?.targeted);
      set({
        busy: false,
        snapshot: res.snapshot,
        trace: nextTrace,
        traceLength: typeof res.traceLength === 'number' ? res.traceLength : nextTrace.length,
        exportData: null,
        selectedEnemySlot: targetedEnemy >= 0 ? targetedEnemy : state.selectedEnemySlot,
      });
      return res.snapshot;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ busy: false, error: message });
      return null;
    }
  },

  async undo(client) {
    const state = get();
    if (!state.active || !state.sessionId) return null;
    const worker = client ?? getLaplaceWorkerClient();
    set({ busy: true, error: null });
    try {
      const res = await worker.undo(state.sessionId);
      const nextTrace =
        Array.isArray(res.snapshot.trace)
          ? res.snapshot.trace
          : state.trace.slice(0, Math.max(0, res.traceLength));
      set({
        busy: false,
        snapshot: res.snapshot,
        trace: nextTrace,
        traceLength: typeof res.traceLength === 'number' ? res.traceLength : nextTrace.length,
        exportData: null,
      });
      return res.snapshot;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ busy: false, error: message });
      return null;
    }
  },

  async rewind(toStepIndex, client) {
    const state = get();
    if (!state.active || !state.sessionId) return null;
    const worker = client ?? getLaplaceWorkerClient();
    const clamped = Math.max(0, Math.floor(toStepIndex));
    set({ busy: true, error: null });
    try {
      const res = await worker.rewind(state.sessionId, clamped);
      const nextTrace =
        Array.isArray(res.snapshot.trace)
          ? res.snapshot.trace
          : state.trace.slice(0, clamped);
      set({
        busy: false,
        snapshot: res.snapshot,
        trace: nextTrace,
        traceLength: typeof res.traceLength === 'number' ? res.traceLength : nextTrace.length,
        exportData: null,
      });
      return res.snapshot;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ busy: false, error: message });
      return null;
    }
  },

  async reset(client) {
    const state = get();
    set({ counterexampleHighlight: null });
    if (!state.bundle && (!state.formation || !state.questRef)) return null;
    return get().startSession({
      configuration: state.configuration ?? undefined,
      region: state.region,
      formation: state.formation ?? undefined,
      questRef: state.questRef ?? undefined,
      bundle: state.bundle ?? undefined,
      environment: state.environment,
      client,
    });
  },

  async replayCounterexample(params) {
    const { highlight } = params;
    const rngRandom =
      typeof highlight.randomRoll === 'number'
        ? highlight.randomRoll
        : highlight.rngMode === 'min_0.9'
          ? 900
          : 1000;
    const firstHand = Array.isArray(highlight.handsByTurn[0]) ? highlight.handsByTurn[0] : undefined;
    const seedPayload = {
      rngMode: highlight.rngMode,
      seedHash: highlight.seedHash,
      handsByTurn: highlight.handsByTurn,
      ...(firstHand && firstHand.length > 0 ? { forcedHand: firstHand } : {}),
    };

    set({ counterexampleHighlight: highlight });

    const started = await get().startSession({
      configuration: params.configuration,
      region: params.region,
      formation: params.formation,
      questRef: params.questRef,
      bundle: params.bundle,
      environment: { random: rngRandom },
      seed: seedPayload,
      client: params.client,
      signal: params.signal,
    });

    set({ counterexampleHighlight: highlight });

    if (started && params.skillCommand && params.skillCommand.trim()) {
      try {
        const { replayLinearFgaCommandIntoSession } = await import('./battleDraftBridge');
        await replayLinearFgaCommandIntoSession({
          command: params.skillCommand.trim(),
          getSnapshot: () => get().snapshot,
          step: (action) => get().step(action, params.client),
        });
      } catch {
        // Keep the seeded session and counterexample highlight active even if stepping stops early.
      }
    }

    return get().snapshot ?? started;
  },

  clearCounterexampleHighlight() {
    set({ counterexampleHighlight: null });
  },

  async replayShareData(params) {
    const worker = params.client ?? getLaplaceWorkerClient();
    const existingId = get().sessionId;
    if (existingId) {
      void worker.disposeSession(existingId).catch(() => {});
    }
    const nextEnv: BattleEnvironmentConfig = {
      ...get().environment,
      ...(params.environmentOverride ?? {}),
    };

    set({
      busy: true,
      error: null,
      region: params.region,
      formation: params.formation ?? get().formation,
      questRef: params.questRef,
      configuration: params.configuration ?? get().configuration,
      environment: nextEnv,
      exportData: null,
    });

    try {
      let bundle = params.bundle ?? null;
      if (!bundle) {
        if (!params.formation) {
          throw new Error('replay_missing_formation_or_bundle');
        }
        bundle = await chaldeaBuildBattleBundle({
          region: params.region,
          formation: params.formation,
          questRef: params.questRef,
        });
      }

      await worker.initKernel(
        {
          constData: bundle.constData,
          mappingData: bundle.mappingData,
          classBoards: bundle.classBoards,
          grandGraphs: bundle.grandGraphs,
        },
        params.signal,
      );

      const replayed = await worker.replayShareData(
        {
          bundle,
          shareData: params.shareData,
          environmentOverride: nextEnv,
        },
        params.signal,
      );

      if (params.signal?.aborted) return null;

      const trace = replayed.snapshot.trace ?? [];
      set({
        sessionId: replayed.sessionId,
        active: true,
        busy: false,
        error: null,
        inputFingerprint: bundle.inputFingerprint,
        bundle,
        snapshot: replayed.snapshot,
        trace,
        traceLength: trace.length,
        replayLogs: replayed.replayLogs ?? [],
        replayWarnings: replayed.warnings ?? [],
        convertedPlan: replayed.convertedPlan ?? null,
      });
      return replayed.snapshot;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ busy: false, error: message });
      return null;
    }
  },

  async exportShareData(client) {
    const state = get();
    if (!state.active || !state.sessionId) return null;
    const worker = client ?? getLaplaceWorkerClient();
    set({ busy: true, error: null });
    try {
      const exported = await worker.exportShareData(state.sessionId);
      set({ busy: false, exportData: exported });
      return exported;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ busy: false, error: message });
      return null;
    }
  },

  async setEnvironment(patch, client) {
    const nextEnv: BattleEnvironmentConfig = {
      ...get().environment,
      ...patch,
    };
    set({ environment: nextEnv });
    if (get().active && get().sessionId) {
      await get().step(
        {
          kind: 'setEnv',
          random: nextEnv.random,
          threshold: nextEnv.threshold,
          simulateAi: nextEnv.simulateAi,
          simulateEnemy: nextEnv.simulateEnemy,
          autoTarget: nextEnv.autoTarget,
          disableEvent: nextEnv.disableEvent,
        },
        client,
      );
    }
  },

  setTargetSelectionMode(mode) {
    set({ targetSelectionMode: mode });
  },

  setPresetAllySlot(slot) {
    set({ presetAllySlot: Math.max(0, Math.min(2, slot)) });
  },

  setSelectedEnemySlot(slot) {
    set({ selectedEnemySlot: Math.max(0, Math.min(5, slot)) });
  },

  hydrateExternalSnapshot(params) {
    const trace = params.snapshot.trace ?? [];
    set({
      sessionId: params.sessionId ?? params.snapshot.sessionId ?? 'external-session',
      active: true,
      busy: false,
      error: null,
      snapshot: params.snapshot,
      trace,
      traceLength: trace.length,
      configuration: params.configuration !== undefined ? params.configuration : get().configuration,
      formation: params.formation !== undefined ? params.formation : get().formation,
      questRef: params.questRef !== undefined ? params.questRef : get().questRef,
      region: params.region ?? get().region,
    });
  },

  clearError() {
    set({ error: null });
  },

  async dispose(client) {
    const id = get().sessionId;
    const worker = client ?? getLaplaceWorkerClient();
    set({
      sessionId: null,
      active: false,
      busy: false,
      error: null,
      snapshot: null,
      trace: [],
      traceLength: 0,
      exportData: null,
      replayLogs: [],
      replayWarnings: [],
      convertedPlan: null,
      counterexampleHighlight: null,
    });
    if (id) {
      await worker.disposeSession(id).catch(() => {});
    }
  },
}));
