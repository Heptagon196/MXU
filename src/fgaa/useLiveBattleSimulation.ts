import { useCallback, useMemo } from 'react';
import type { FgaConfig } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import type { SimulationState } from './chaldeaSimulation';
import type { LiveSimulationHookProps } from './FgoBattleStageEditor';
import { convertBattleTraceToDraft } from './laplace/battleDraftBridge';
import {
  snapshotToLegacySimulationState,
  useBattleSessionStore,
} from './laplace/useBattleSessionStore';
import type { BattleStepAction } from './laplace/types';
import { nextSimulationStep, type SimulationCard } from './simulationPlan';
import type { Action } from './skillPlan';

function legacyDecisionToV2Action(raw: Record<string, unknown>): BattleStepAction {
  const type = String(raw.type ?? '');
  if (type === 'target') {
    return {
      kind: 'target',
      ...(typeof raw.enemy === 'number' ? { enemy: raw.enemy } : {}),
      ...(typeof raw.ally === 'number' ? { ally: raw.ally } : {}),
    };
  }
  if (type === 'orderChange') {
    return {
      kind: 'orderChange',
      starting: Number(raw.starting ?? 0),
      backup: Number(raw.backup ?? 0),
    };
  }
  if (type === 'commandSpell') {
    return {
      kind: 'commandSpell',
      effect: (raw.effect as 'np' | 'hp' | 'revive') ?? 'np',
      ally: Number(raw.ally ?? 0),
    };
  }
  if (type === 'skill') {
    if (raw.actor === null || raw.actor === undefined) {
      return {
        kind: 'masterSkill',
        skill: Number(raw.skill ?? 0),
        ...(typeof raw.ally === 'number' ? { ally: raw.ally } : {}),
      };
    }
    return {
      kind: 'skill',
      actor: Number(raw.actor),
      skill: Number(raw.skill ?? 0),
      ...(typeof raw.ally === 'number' ? { ally: raw.ally } : {}),
      ...(Array.isArray(raw.targets) ? { targets: raw.targets as number[] } : {}),
    };
  }
  if (type === 'attack') {
    return {
      kind: 'attack',
      cards: Array.isArray(raw.cards)
        ? (raw.cards as Array<{ actor: number; card: number | 'np'; critical: boolean }>)
        : [],
    };
  }
  return { kind: 'setEnv' };
}

/**
 * Thin adapter over the SINGLE unified `useBattleSessionStore`.
 * Guarantees 100% shared live battle state, undo stack, and trace across
 * `FgoBattleStageEditor` (horizontal) and `LaplaceVerticalEditor` (vertical).
 */
export function useLiveBattleSimulation({
  configuration,
  onWriteBackCommand,
}: {
  configuration?: FgaConfig;
  onWriteBackCommand(command: string): void;
}): LiveSimulationHookProps | undefined {
  const store = useBattleSessionStore();

  const canLink = useMemo(() => {
    if (store.active && store.snapshot) return true;
    if (!configuration) return false;
    const state = readChaldeaConfig(configuration);
    if (state.kind !== 'ready') return false;
    const c = state.value;
    return Boolean(
      c.region &&
        c.quest?.id &&
        c.quest?.phase &&
        c.formation &&
        c.formation.slots.some((s) => s.svtId !== null),
    );
  }, [configuration, store.active, store.snapshot]);

  const legacyState = useMemo(
    () => snapshotToLegacySimulationState(store.snapshot, store.sessionId ?? 'laplace-session'),
    [store.snapshot, store.sessionId],
  );

  const start = useCallback(() => {
    if (!configuration && !store.formation) return;
    void store.startSession({
      configuration: configuration ?? store.configuration ?? undefined,
    });
  }, [configuration, store]);

  const stop = useCallback(() => {
    void store.dispose();
  }, [store]);

  const stepSkill = useCallback(
    async (action: Action) => {
      if (!store.active || !legacyState) return;
      const decision = nextSimulationStep(
        [{ wave: legacyState.wave, turn: legacyState.turn, action }],
        0,
        legacyState,
      );
      if (decision.kind !== 'step') return;
      await store.step(legacyDecisionToV2Action(decision.action));
    },
    [store, legacyState],
  );

  const stepAttack = useCallback(
    async (
      nps: string[],
      cards: SimulationCard[],
      beforeNP: number,
    ): Promise<SimulationState | null> => {
      if (!store.active || !legacyState) return null;
      const action: Action = { type: 'attack', nps, cardsBeforeNP: beforeNP };
      const decision = nextSimulationStep(
        [{ wave: legacyState.wave, turn: legacyState.turn, action }],
        0,
        legacyState,
        cards,
      );
      if (decision.kind !== 'step') return null;
      const nextSnap = await store.step(legacyDecisionToV2Action(decision.action));
      return snapshotToLegacySimulationState(nextSnap, store.sessionId ?? 'laplace-session');
    },
    [store, legacyState],
  );

  const conversion = useMemo(
    () =>
      store.trace.length > 0
        ? convertBattleTraceToDraft({
            trace: store.trace,
            baseConfig: configuration ?? store.configuration,
            formation: store.formation,
            questRef: store.questRef,
            region: store.region,
          })
        : null,
    [store.trace, configuration, store.configuration, store.formation, store.questRef, store.region],
  );

  const importTrace = useCallback(() => {
    if (conversion?.autoskillCmd) {
      onWriteBackCommand(conversion.autoskillCmd);
    }
  }, [conversion, onWriteBackCommand]);

  if (!canLink) return undefined;

  return {
    active: store.active,
    busy: store.busy,
    error: store.error ?? '',
    state: legacyState,
    onStart: start,
    onStop: stop,
    onStepSkill: stepSkill,
    onStepAttack: stepAttack,
    onImportTrace: importTrace,
    canImportTrace: Boolean(conversion?.autoskillCmd),
  };
}
