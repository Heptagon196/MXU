import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FgaConfig } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import {
  prepareSimulation,
  simulationRequest,
  validateSimulationState,
  type SimulationEnvironment,
  type SimulationState,
} from './chaldeaSimulation';
import type { LiveSimulationHookProps } from './FgoBattleStageEditor';
import { convertSimulationTrace } from './simulationImport';
import { nextSimulationStep, type SimulationCard } from './simulationPlan';
import type { Action } from './skillPlan';

const DEFAULT_LIVE_ENV: SimulationEnvironment = {
  random: 900,
  threshold: 1000,
  simulateAi: false,
  simulateEnemy: false,
  disableEvent: false,
  commandSpells: 3,
};

export function useLiveBattleSimulation({
  configuration,
  onWriteBackCommand,
}: {
  configuration?: FgaConfig;
  onWriteBackCommand(command: string): void;
}): LiveSimulationHookProps | undefined {
  const canLink = useMemo(() => {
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
  }, [configuration]);

  const controllerRef = useRef<AbortController | null>(null);
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [state, setState] = useState<SimulationState | null>(null);

  const stop = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setActive(false);
    setBusy(false);
    setState(null);
    setError('');
    void simulationRequest('cancel', {}).catch(() => {});
  }, []);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
      void simulationRequest('cancel', {}).catch(() => {});
    },
    [],
  );

  const start = useCallback(async () => {
    if (!configuration || !canLink) return;
    stop();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setBusy(true);
    setError('');
    try {
      const prepared = await prepareSimulation(configuration, DEFAULT_LIVE_ENV, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (!prepared.ready || !prepared.snapshotId) {
        const firstIssue = prepared.issues[0];
        setError(firstIssue ? `${firstIssue.code}` : 'simulation_failed');
        return;
      }
      const started = validateSimulationState(
        await simulationRequest(
          'start',
          {
            snapshotId: prepared.snapshotId,
            acceptedAssumptions: (prepared.assumptions ?? []).map((a) => a.code),
          },
          ctrl.signal,
        ),
        prepared.snapshotId,
      );
      if (ctrl.signal.aborted) return;
      setState(started);
      setActive(true);
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
        setError(reason instanceof Error ? reason.message : 'simulation_failed');
      }
    } finally {
      if (controllerRef.current === ctrl) setBusy(false);
    }
  }, [configuration, canLink, stop]);

  const stepSkill = useCallback(
    async (action: Action) => {
      const ctrl = controllerRef.current;
      if (!active || !state || !ctrl) return;
      const decision = nextSimulationStep(
        [{ wave: state.wave, turn: state.turn, action }],
        0,
        state,
      );
      if (decision.kind !== 'step') {
        if (decision.kind === 'error') setError(decision.code);
        return;
      }
      setBusy(true);
      setError('');
      try {
        const next = validateSimulationState(
          await simulationRequest(
            'step',
            { snapshotId: state.snapshotId, action: decision.action },
            ctrl.signal,
          ),
          state.snapshotId,
        );
        if (!ctrl.signal.aborted) setState(next);
      } catch (reason) {
        if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
          setError(reason instanceof Error ? reason.message : 'simulation_failed');
        }
      } finally {
        if (controllerRef.current === ctrl) setBusy(false);
      }
    },
    [active, state],
  );

  const stepAttack = useCallback(
    async (nps: string[], cards: SimulationCard[], beforeNP: number): Promise<SimulationState | null> => {
      const ctrl = controllerRef.current;
      if (!active || !state || !ctrl) return null;
      const action: Action = { type: 'attack', nps, cardsBeforeNP: beforeNP };
      const decision = nextSimulationStep(
        [{ wave: state.wave, turn: state.turn, action }],
        0,
        state,
        cards,
      );
      if (decision.kind !== 'step') {
        if (decision.kind === 'error') setError(decision.code);
        return null;
      }
      setBusy(true);
      setError('');
      try {
        const next = validateSimulationState(
          await simulationRequest(
            'step',
            { snapshotId: state.snapshotId, action: decision.action },
            ctrl.signal,
          ),
          state.snapshotId,
        );
        if (!ctrl.signal.aborted) {
          setState(next);
          return next;
        }
        return null;
      } catch (reason) {
        if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
          setError(reason instanceof Error ? reason.message : 'simulation_failed');
        }
        return null;
      } finally {
        if (controllerRef.current === ctrl) setBusy(false);
      }
    },
    [active, state],
  );

  const conversion = useMemo(
    () => (state?.trace.length ? convertSimulationTrace(state.trace) : null),
    [state],
  );

  const importTrace = useCallback(() => {
    if (conversion?.command) {
      onWriteBackCommand(conversion.command);
    }
  }, [conversion, onWriteBackCommand]);

  if (!canLink) return undefined;

  return {
    active,
    busy,
    error,
    state,
    onStart: () => void start(),
    onStop: stop,
    onStepSkill: stepSkill,
    onStepAttack: stepAttack,
    onImportTrace: importTrace,
    canImportTrace: Boolean(conversion?.command),
  };
}
