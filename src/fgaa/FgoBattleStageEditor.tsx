import './fgoBattleStage.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeftRight,
  Check,
  FastForward,
  Play,
  Redo2,
  RotateCcw,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { CheckboxInput } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
import {
  describeActionVisual,
  getClassAffinity,
  getTimelineSeparator,
  useBattleVisualContext,
  type BattleSkillVisual,
} from './battleVisualContext';
import { useEditorPreferences } from './editorPreferences';
import { CARD_META, FgoAssetImage } from './FgoAssetImage';
import {
  actionCommand,
  insertAction,
  insertAttack,
  parseCommand,
  planCommand,
  servantTargets,
  type Action,
} from './skillPlan';
import type { SimulationState } from './chaldeaSimulation';
import type { SimulationCard } from './simulationPlan';
import type { BattleEditorViewMode } from './laplace/types';

const servantAccentColors = ['#dc2626', '#2563eb', '#d97706'];

const actionChipColor = (action: Action) =>
  action.type === 'servantSkill'
    ? servantAccentColors[Math.floor('abcdefghi'.indexOf(action.skill) / 3)]
    : action.type === 'masterSkill'
      ? '#0f766e'
      : action.type === 'enemyTarget'
        ? '#16a34a'
        : action.type === 'commandSpell'
          ? '#be123c'
          : action.type === 'orderChange'
            ? '#b45309'
            : '#475569';

type SkillChoice = {
  type: 'servantSkill' | 'masterSkill' | 'commandSpell';
  skill: string;
  visual?: BattleSkillVisual;
  actorName?: string;
};

export interface LiveSimulationHookProps {
  active: boolean;
  busy: boolean;
  error: string;
  state: SimulationState | null;
  onStart(): void;
  onStop(): void;
  onStepSkill?(action: Action): Promise<void>;
  onStepAttack?(nps: string[], cards: SimulationCard[], beforeNP: number): Promise<SimulationState | null>;
  onImportTrace?(): void;
  canImportTrace?: boolean;
}

export function FgoBattleStageEditor({
  command,
  name,
  onChanged,
  onClose,
  onUndo,
  onRedo,
  canUndo,
  canRedo,
  configuration,
  onImportSimulation: _onImportSimulation,
  liveSim,
  onSwitchView,
}: {
  command: string;
  name: string;
  onChanged(command: string): void;
  onClose(): void;
  onUndo(): void;
  onRedo(): void;
  canUndo: boolean;
  canRedo: boolean;
  configuration?: FgaConfig;
  onImportSimulation?(value: FgaConfig): void;
  liveSim?: LiveSimulationHookProps;
  onSwitchView?(mode: BattleEditorViewMode): void;
}) {
  const { t } = useTranslation('fgaa');
  const [editorPrefs, updateEditorPrefs] = useEditorPreferences();

  const parsed = useMemo(() => {
    try {
      return { plan: parseCommand(command), error: false };
    } catch {
      return { plan: null, error: true };
    }
  }, [command]);

  const [waveIndex, setWave] = useState(0);
  const [turnIndex, setTurn] = useState(0);
  const [cursorIndex, setCursor] = useState<number | null>(null);
  const [attackOpen, setAttackOpen] = useState(false);
  const [masterDrawerOpen, setMasterDrawerOpen] = useState(false);
  const [swapOpen, setSwapOpen] = useState(false);
  const [confirmSkill, setConfirmSkill] = useState<SkillChoice | null>(null);
  const [choice, setChoice] = useState<SkillChoice | null>(null);
  const [nps, setNps] = useState<string[]>([]);
  const [cards, setCards] = useState(0);
  const [simSelectedCards, setSimSelectedCards] = useState<SimulationCard[]>([]);
  const [starting, setStarting] = useState('1');
  const [reserve, setReserve] = useState('1');
  const [resetting, setResetting] = useState(false);
  const [special, setSpecial] = useState<'two' | 'three' | 'other' | null>(null);
  const [editError, setEditError] = useState(false);
  const [multiple, setMultiple] = useState(false);
  const [targets, setTargets] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);

  const plan = parsed.plan ?? [[[]]];
  const wave = Math.min(waveIndex, plan.length - 1);
  const turn = Math.min(turnIndex, plan[wave].length - 1);
  const actions = plan[wave][turn];
  const cursor = cursorIndex === null ? actions.length : Math.min(cursorIndex, actions.length);

  const { snapshot } = useBattleVisualContext({
    configuration,
    plan,
    wave,
    turn,
    cursor,
    simulationState: liveSim?.active ? liveSim.state : null,
  });

  // FGA clears enemy targeting at wave boundaries.
  const priorActions = plan[wave].slice(0, turn).flat().concat(actions.slice(0, cursor));
  const enemyTarget = [...priorActions].reverse().find((action) => action.type === 'enemyTarget');
  const activeEnemyIndex = enemyTarget?.type === 'enemyTarget' ? Number(enemyTarget.target) - 1 : 0;
  const activeEnemyClassId = snapshot.enemies[activeEnemyIndex]?.classId ?? null;

  const back = () => {
    if (resetting) setResetting(false);
    else if (confirmSkill) setConfirmSkill(null);
    else if (special) setSpecial(null);
    else if (choice) setChoice(null);
    else if (swapOpen) setSwapOpen(false);
    else if (attackOpen) setAttackOpen(false);
    else if (masterDrawerOpen) setMasterDrawerOpen(false);
    else onClose();
  };

  useModalFocusTrap({ containerRef: root, onEscape: back });

  useEffect(() => {
    root.current
      ?.querySelector<HTMLElement>(resetting ? '[role=alertdialog] button' : '[data-stage-focus]')
      ?.focus();
  }, [attackOpen, swapOpen, choice, confirmSkill, resetting, masterDrawerOpen]);

  const commit = (edit: () => string, after: () => void) => {
    try {
      const next = edit();
      parseCommand(next);
      onChanged(next);
      setEditError(false);
      after();
    } catch {
      setEditError(true);
    }
  };

  const insert = (action: Action) => {
    const next = insertAction(plan, wave, turn, cursor, action);
    onChanged(planCommand(next));
    setEditError(false);
    setCursor(Math.min(cursor + 1, next[wave][turn].length));
    setConfirmSkill(null);
    setChoice(null);
    setSpecial(null);
    setSwapOpen(false);
    setMasterDrawerOpen(false);
    if (liveSim?.active && liveSim.onStepSkill) {
      void liveSim.onStepSkill(action);
    }
  };

  const openTargetSelector = (next: SkillChoice, initialSpecial: 'two' | 'three' | 'other' | null = null) => {
    setTargets([]);
    setSpecial(initialSpecial);
    setMultiple(false);
    setConfirmSkill(null);
    setMasterDrawerOpen(false);
    setChoice(next);
  };

  const executeSkillAfterConfirm = (next: SkillChoice) => {
    const mode = next.visual?.targetMode ?? 'unknown';
    if (mode === 'order_change' || next.visual?.isOrderChange) {
      setConfirmSkill(null);
      setMasterDrawerOpen(false);
      setSwapOpen(true);
      return;
    }
    // Bound formation with known non-targeted skill: instant cast like real FGO!
    if (snapshot.hasFormation && mode === 'none') {
      insert(
        next.type === 'servantSkill'
          ? { type: 'servantSkill', skill: next.skill, targets: [] }
          : { type: next.type, skill: next.skill, target: null },
      );
      return;
    }
    if (snapshot.hasFormation && mode === 'choice2') {
      openTargetSelector(next, 'two');
      return;
    }
    if (snapshot.hasFormation && mode === 'choice3') {
      openTargetSelector(next, 'three');
      return;
    }
    if (snapshot.hasFormation && (mode === 'np_type_change' || mode === 'transform')) {
      openTargetSelector(next, 'other');
      return;
    }
    openTargetSelector(next, null);
  };

  const handleSkillClick = (next: SkillChoice) => {
    if (next.type === 'commandSpell') {
      openTargetSelector(next, null);
      return;
    }
    if (editorPrefs.skillConfirm) {
      setMasterDrawerOpen(false);
      setConfirmSkill(next);
      return;
    }
    executeSkillAfterConfirm(next);
  };

  const applyTargets = (values: string[]) => {
    if (!choice) return;
    insert(
      choice.type === 'servantSkill'
        ? { ...choice, type: 'servantSkill', targets: values }
        : { ...choice, type: choice.type, target: values[0] ?? null },
    );
  };

  const attack = (nextWave: boolean) => {
    commit(
      () =>
        planCommand(
          insertAttack(
            plan,
            wave,
            turn,
            cursor,
            { type: 'attack', nps, cardsBeforeNP: cards },
            nextWave,
          ),
        ),
      () => {
        setWave(nextWave ? wave + 1 : wave);
        setTurn(nextWave ? 0 : turn + 1);
        setCursor(0);
        setNps([]);
        setCards(0);
        setSimSelectedCards([]);
        setAttackOpen(false);
      },
    );
  };

  const executeLiveSimAttack = async () => {
    if (!liveSim?.active || !liveSim.onStepAttack) return;
    const prevWave = liveSim.state?.wave ?? wave + 1;
    const nextState = await liveSim.onStepAttack(nps, simSelectedCards, cards);
    if (!nextState) return;
    const nextWave = nextState.wave > prevWave;
    attack(nextWave);
  };

  const chainPreviewSlots = useMemo(() => {
    const slots: { kind: 'face' | 'np'; label: string }[] = [];
    for (let i = 0; i < cards; i++) {
      slots.push({ kind: 'face', label: t('skill.battleFaceCardAuto') });
    }
    for (const npCode of nps) {
      const idx = '456'.indexOf(npCode);
      const svt = snapshot.frontline[idx];
      slots.push({
        kind: 'np',
        label: svt?.npInfo?.name || svt?.name || t('skill.np', { number: idx + 1 }),
      });
    }
    while (slots.length < 3) {
      slots.push({ kind: 'face', label: t('skill.battleFaceCardAuto') });
    }
    return slots.slice(0, 3);
  }, [cards, nps, snapshot.frontline, t]);

  const targetChoicesList =
    special === 'two'
      ? ['Ch2A', 'Ch2B']
      : special === 'three'
        ? ['Ch3A', 'Ch3B', 'Ch3C']
        : special === 'other'
          ? servantTargets.slice(3, 8)
          : servantTargets.slice(0, 3);

  const liveNormalCardsNeeded = Math.max(0, 3 - nps.length);

  return (
    <ModalPortal>
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-label={t('skill.title')}
        className="fgo-stage"
        data-native-insets={'__FGAA_ANDROID__' in window ? 'true' : undefined}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          back();
        }}
      >
        <div className="fgo-stage-rotate-notice">
          <p className="text-sm text-text-secondary">{t('skill.landscapeHint')}</p>
          <button
            type="button"
            className="fgo-tool-btn fgo-tool-btn-primary px-5"
            aria-label={t('skill.done')}
            onClick={onClose}
          >
            {t('skill.back')}
          </button>
        </div>

        {!parsed.plan ? (
          <div className="fgo-stage-layer items-center justify-center">
            <p role="alert" className="p-4 text-center text-sm text-error">
              {t('skill.unsupported')}
            </p>
            <button
              type="button"
              className="fgo-tool-btn fgo-tool-btn-primary px-5"
              aria-label={t('skill.done')}
              onClick={onClose}
            >
              {t('skill.back')}
            </button>
          </div>
        ) : (
          <div className="fgo-stage-layer" inert={resetting}>
            {/* TOP HUD: Clean FGO Enemy Targets Left + Wave/Turn, Skill Confirm, Command Spell & Done Right */}
            <header className="fgo-top-hud">
              <div className="fgo-enemy-row" role="group" aria-label={t('skill.enemyTargets')}>
                {snapshot.enemies.map((enemy) => {
                  const target = enemy.targetCode;
                  const isTargeted =
                    enemyTarget?.type === 'enemyTarget' && enemyTarget.target === target;
                  const hasRealHp = enemy.hp !== null && enemy.maxHp && enemy.maxHp > 0;
                  const hpPct = hasRealHp
                    ? Math.max(0, Math.min(100, (enemy.hp! / enemy.maxHp!) * 100))
                    : 0;
                  return (
                    <button
                      key={target}
                      type="button"
                      className="fgo-enemy-card"
                      aria-label={t('skill.enemy', { number: target })}
                      aria-pressed={isTargeted}
                      onClick={() => insert({ type: 'enemyTarget', target })}
                    >
                      <div className="fgo-enemy-card-head">
                        {enemy.icon ? (
                          <FgoAssetImage src={enemy.icon} className="fgo-enemy-avatar" />
                        ) : (
                          <span className="fgo-enemy-badge">E{target}</span>
                        )}
                        <span className="fgo-enemy-name">
                          {enemy.name || t('skill.enemyLabel', { number: target })}
                        </span>
                        {isTargeted && (
                          <span className="fgo-enemy-target-tag" aria-hidden="true">
                            {t('skill.battleTargetLock')}
                          </span>
                        )}
                      </div>
                      {hasRealHp && (
                        <div className="fgo-enemy-hp-row">
                          <div className="fgo-enemy-hp-bar">
                            <div className="fgo-enemy-hp-fill" style={{ width: `${hpPct}%` }} />
                          </div>
                          <span className="fgo-enemy-hp-text">{enemy.hp!.toLocaleString()}</span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="fgo-top-right">
                {onSwitchView && (
                  <button
                    type="button"
                    data-testid="stage-switch-to-laplace-btn"
                    className="fgo-tool-btn"
                    onClick={() => onSwitchView('laplace')}
                  >
                    <span>{t('laplace.view.laplace')}</span>
                  </button>
                )}
                <div className="fgo-telemetry-pill" title={snapshot.questName || name}>
                  <span>
                    W{wave + 1}/{snapshot.totalWaves}
                  </span>
                  <span className="fgo-telemetry-muted">·</span>
                  <span>T{turn + 1}</span>
                </div>

                <button
                  type="button"
                  className="fgo-confirm-toggle"
                  aria-pressed={editorPrefs.skillConfirm}
                  title={t('skill.confirmToggleHint')}
                  onClick={() => updateEditorPrefs({ skillConfirm: !editorPrefs.skillConfirm })}
                >
                  <span className="fgo-confirm-dot" aria-hidden="true" />
                  <span>{t('skill.confirmToggle')}</span>
                </button>

                {!attackOpen && (
                  <button
                    type="button"
                    className="fgo-cs-btn"
                    aria-label={t('skill.commandSpell')}
                    onClick={() => handleSkillClick({ type: 'commandSpell', skill: 'o' })}
                  >
                    <span>{t('skill.commandSpell')}</span>
                    <span className="fgo-cs-count">{snapshot.commandSpellsRemaining}/3</span>
                  </button>
                )}

                <button
                  type="button"
                  className="fgo-tool-btn fgo-tool-btn-primary"
                  aria-label={t('skill.done')}
                  onClick={onClose}
                >
                  <Check size={14} />
                  <span>{t('skill.finishLabel')}</span>
                </button>
              </div>
            </header>

            {editError && (
              <p role="alert" className="rounded-lg border border-error/30 bg-error/10 px-3 py-1 text-xs text-error">
                {t('skill.invalidEdit')}
              </p>
            )}
            {liveSim?.error && (
              <p role="alert" className="rounded-lg border border-error/30 bg-error/10 px-3 py-1 text-xs text-error">
                {t(`simulation.errors.${liveSim.error}`, { defaultValue: liveSim.error })}
              </p>
            )}

            {/* MAIN CONTENT: Either Attack Phase OR Timeline + Clean FGO Bottom Control Deck */}
            {attackOpen ? (
              <section className="fgo-attack-stage" aria-label={t('skill.attack')}>
                <div className="fgo-np-row">
                  {'456'.split('').map((npCode, i) => {
                    const svt = snapshot.frontline[i];
                    const orderIdx = nps.indexOf(npCode);
                    const selected = orderIdx >= 0;
                    const affinity = getClassAffinity(svt?.classId, activeEnemyClassId);
                    const npCardMeta = svt?.npInfo?.card ? CARD_META[svt.npInfo.card] : undefined;
                    return (
                      <button
                        key={npCode}
                        type="button"
                        data-stage-focus={i === 0 ? true : undefined}
                        className="fgo-np-card"
                        data-card={svt?.npInfo?.card ?? 0}
                        aria-label={t('skill.np', { number: i + 1 })}
                        aria-pressed={selected}
                        onClick={() =>
                          setNps(
                            selected
                              ? nps.filter((v) => v !== npCode)
                              : nps.length + cards < 3
                                ? [...nps, npCode]
                                : [...nps.slice(0, -1), npCode],
                          )
                        }
                      >
                        <div className="fgo-np-card-top">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="fgo-slot-badge"
                              style={{ backgroundColor: servantAccentColors[i] }}
                            >
                              {i + 1}
                            </span>
                            {npCardMeta && (
                              <span
                                className="fgo-np-card-type"
                                style={{
                                  backgroundColor: `${npCardMeta.color}1a`,
                                  color: npCardMeta.color,
                                }}
                              >
                                {npCardMeta.label}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {affinity !== 'neutral' && (
                              <span className="fgo-affinity-tag" data-affinity={affinity}>
                                {t(
                                  affinity === 'advantage'
                                    ? 'skill.battleAdvantage'
                                    : 'skill.battleDisadvantage',
                                )}
                              </span>
                            )}
                            {selected && (
                              <span className="fgo-np-order-medal" aria-hidden="true">
                                {orderIdx + 1}st
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="fgo-np-visual">
                          <FgoAssetImage
                            src={svt?.commandIcon}
                            fallbackSrc={svt?.faceIcon}
                            alt={svt?.name || t('skill.servant', { number: i + 1 })}
                            className="fgo-np-command-img"
                            fallback={
                              <span
                                className="fgo-np-fallback-emblem"
                                style={{
                                  borderColor: servantAccentColors[i],
                                  color: servantAccentColors[i],
                                }}
                              >
                                NP{i + 1}
                              </span>
                            }
                          />
                        </div>

                        <div className="fgo-np-footer">
                          <div className="fgo-np-name">
                            {svt?.npInfo?.name ||
                              (svt?.name
                                ? `${svt.name} · ${t('skill.npLabel')}`
                                : `${t('skill.servant', { number: i + 1 })} ${t('skill.npLabel')}`)}
                          </div>
                          <div className="fgo-np-sub">
                            {svt?.name || t('skill.servant', { number: i + 1 })}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {liveSim?.active && liveSim.state && liveNormalCardsNeeded > 0 && (
                  <div className="space-y-1.5 text-center">
                    <p className="text-xs font-medium text-text-secondary">
                      {t('skill.battleLiveSimChooseCards', {
                        count: liveNormalCardsNeeded,
                        before: cards,
                      })}
                    </p>
                    <div className="fgo-command-cards-row">
                      {liveSim.state.cards
                        .filter((c) => c.card !== 'np')
                        .slice(0, 5)
                        .map((c) => {
                          const svt = snapshot.frontline[c.actor];
                          const pickIdx = simSelectedCards.findIndex(
                            (x) => x.actor === c.actor && x.card === c.card,
                          );
                          const isPicked = pickIdx >= 0;
                          const cardMeta = CARD_META[c.cardType];
                          return (
                            <button
                              key={`${c.actor}:${c.card}`}
                              type="button"
                              className="fgo-command-card"
                              data-card={c.cardType}
                              disabled={
                                !c.available ||
                                (!isPicked && simSelectedCards.length >= liveNormalCardsNeeded)
                              }
                              aria-pressed={isPicked}
                              onClick={() =>
                                setSimSelectedCards((prev) =>
                                  isPicked
                                    ? prev.filter((_, idx) => idx !== pickIdx)
                                    : [...prev, { actor: c.actor, card: c.card, critical: false }],
                                )
                              }
                            >
                              <FgoAssetImage
                                src={svt?.commandIcon}
                                fallbackSrc={svt?.faceIcon}
                                alt={svt?.name || t('skill.servant', { number: c.actor + 1 })}
                                className="fgo-command-card-img"
                              />
                              <span className="text-[11px] text-text-secondary truncate max-w-full">
                                {svt?.name || t('skill.servant', { number: c.actor + 1 })}
                              </span>
                              <span
                                className="text-xs font-bold"
                                style={{ color: cardMeta?.color ?? 'var(--color-text-primary)' }}
                              >
                                {cardMeta?.labelZh ?? cardMeta?.short ?? String(c.cardType)}
                              </span>
                              {isPicked && (
                                <span className="fgo-np-order-medal" aria-hidden="true">
                                  #{pickIdx + 1}
                                </span>
                              )}
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}

                <div className="fgo-attack-controls-bar">
                  <div className="flex flex-wrap items-center gap-3">
                    <div role="group" aria-label={t('skill.beforeNp')} className="flex items-center gap-1.5">
                      <span className="text-xs text-text-secondary">{t('skill.beforeNp')}</span>
                      {[0, 1, 2].map((n) => (
                        <button
                          key={n}
                          type="button"
                          className="fgo-card-count-btn"
                          disabled={n + nps.length > 3}
                          aria-pressed={cards === n}
                          onClick={() => setCards(n)}
                        >
                          {n}
                        </button>
                      ))}
                    </div>
                    <div className="fgo-chain-slots" aria-label={t('skill.battleChainPreview')}>
                      {chainPreviewSlots.map((slot, idx) => (
                        <span key={idx} className="fgo-chain-slot" data-kind={slot.kind}>
                          {idx + 1}. {slot.label}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setAttackOpen(false)}
                    >
                      {t('skill.back')}
                    </button>
                    {liveSim?.active ? (
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-primary"
                        disabled={liveSim.busy || simSelectedCards.length !== liveNormalCardsNeeded}
                        onClick={() => void executeLiveSimAttack()}
                      >
                        <Play size={14} />
                        {t('skill.battleLiveSimExecuteTurn')}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-label={t('skill.nextTurn')}
                          onClick={() => attack(false)}
                        >
                          {t('skill.nextTurnLabel')}
                        </button>
                        <button
                          type="button"
                          className="fgo-tool-btn fgo-tool-btn-primary"
                          aria-label={t('skill.nextWave')}
                          onClick={() => attack(true)}
                        >
                          <FastForward size={14} />
                          {t('skill.nextWaveLabel')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </section>
            ) : (
              <>
                {/* Action Sequence Timeline + Compact Edit Bar */}
                <div className="fgo-timeline-dock">
                  <div className="fgo-timeline-strip" aria-label={t('skill.history')}>
                    <button
                      type="button"
                      className="fgo-action-chip fgo-action-chip-neutral"
                      aria-label={t('skill.start')}
                      aria-pressed={wave === 0 && turn === 0 && cursor === 0}
                      onClick={() => {
                        setWave(0);
                        setTurn(0);
                        setCursor(0);
                      }}
                    >
                      &gt;
                    </button>
                    {plan.flatMap((waveActions, w) =>
                      waveActions.flatMap((turnActions, tr) => {
                        const separator = getTimelineSeparator(waveActions, w, tr);
                        return [
                          ...(separator
                            ? [
                                <button
                                  key={`${w}-${tr}-sep`}
                                  type="button"
                                  className={
                                    separator.kind === 'wave'
                                      ? 'fgo-action-chip fgo-action-chip-neutral fgo-action-chip-wave'
                                      : 'fgo-action-chip fgo-action-chip-neutral'
                                  }
                                  title={
                                    separator.kind === 'wave'
                                      ? t('skill.wave', { number: separator.number })
                                      : t('skill.turn', { number: separator.number })
                                  }
                                  aria-label={
                                    separator.kind === 'wave'
                                      ? t('skill.wave', { number: separator.number })
                                      : t('skill.turn', { number: separator.number })
                                  }
                                  aria-pressed={wave === w && turn === tr && cursor === 0}
                                  onClick={() => {
                                    setWave(w);
                                    setTurn(tr);
                                    setCursor(0);
                                  }}
                                >
                                  {separator.label}
                                </button>,
                              ]
                            : []),
                          ...turnActions.map((action, i) => {
                            const cmdText = actionCommand(action);
                            const vis = describeActionVisual(action, snapshot, cmdText);
                            return (
                              <button
                                key={`${w}-${tr}-${i}`}
                                type="button"
                                className="fgo-action-chip"
                                style={{ backgroundColor: actionChipColor(action) }}
                                title={vis.tooltip}
                                aria-label={`${i + 1}. ${cmdText}`}
                                aria-pressed={wave === w && turn === tr && cursor === i + 1}
                                onClick={() => {
                                  setWave(w);
                                  setTurn(tr);
                                  setCursor(i + 1);
                                }}
                              >
                                {vis.skillIcon && (
                                  <FgoAssetImage src={vis.skillIcon} className="fgo-chip-mini-img" />
                                )}
                                <span>{cmdText}</span>
                              </button>
                            );
                          }),
                        ];
                      }),
                    )}
                  </div>

                  <div className="fgo-toolbar-row">
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      aria-label={t('skill.delete')}
                      disabled={cursor === 0}
                      onClick={() => {
                        const next = structuredClone(plan);
                        next[wave][turn].splice(cursor - 1, 1);
                        commit(
                          () => planCommand(next),
                          () => setCursor(cursor - 1),
                        );
                      }}
                    >
                      <Trash2 size={14} />
                      <span>{t('skill.deleteLabel')}</span>
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      aria-label={t('skill.undo')}
                      disabled={!canUndo}
                      onClick={onUndo}
                    >
                      <Undo2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      aria-label={t('skill.redo')}
                      disabled={!canRedo}
                      onClick={onRedo}
                    >
                      <Redo2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      disabled={!command}
                      onClick={() => setResetting(true)}
                    >
                      <RotateCcw size={14} />
                      <span>{t('skill.reset')}</span>
                    </button>
                    {configuration && onSwitchView && (
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => onSwitchView('laplace')}
                      >
                        <Sparkles size={14} />
                        <span>{t('simulation.title')}</span>
                      </button>
                    )}
                    {liveSim && (
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-sim"
                        aria-pressed={liveSim.active}
                        disabled={liveSim.busy}
                        onClick={() => (liveSim.active ? liveSim.onStop() : liveSim.onStart())}
                      >
                        <Play size={14} />
                        <span>
                          {liveSim.active ? t('skill.battleLiveSimStop') : t('skill.battleLiveSimToggle')}
                        </span>
                      </button>
                    )}
                    {liveSim?.active && liveSim.canImportTrace && liveSim.onImportTrace && (
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-primary"
                        onClick={liveSim.onImportTrace}
                      >
                        {t('skill.battleLiveSimImport')}
                      </button>
                    )}
                  </div>
                </div>

                {/* BOTTOM FGO CONTROL DECK: 3 Frontline Servants + Right Master/Attack Column */}
                <section className="fgo-bottom-hud" aria-label={t('skill.title')}>
                  <div className="fgo-servants-row">
                    {snapshot.frontline.map((svt, servantIdx) => {
                      const hasHp = svt.hp !== null && svt.maxHp && svt.maxHp > 0;
                      const hpPct = hasHp
                        ? Math.max(0, Math.min(100, (svt.hp! / svt.maxHp!) * 100))
                        : 100;
                      const npPercent = svt.np !== null ? Math.floor(svt.np / 100) : null;
                      const npFillPct = npPercent !== null ? Math.min(100, npPercent) : 0;
                      const showGauges = hasHp || npPercent !== null;

                      return (
                        <article key={servantIdx} className="fgo-servant-card">
                          <div className="fgo-servant-head">
                            {svt.faceIcon ? (
                              <FgoAssetImage src={svt.faceIcon} className="fgo-servant-avatar" />
                            ) : (
                              <span
                                className="fgo-slot-badge"
                                style={{ backgroundColor: servantAccentColors[servantIdx] }}
                              >
                                {servantIdx + 1}
                              </span>
                            )}
                            <div className="fgo-servant-title">
                              <span className="fgo-servant-name">
                                {svt.name || t('skill.servant', { number: servantIdx + 1 })}
                              </span>
                              {svt.lv !== null && (
                                <span className="fgo-servant-sub">Lv.{svt.lv}</span>
                              )}
                            </div>
                            {svt.isSupport && (
                              <span className="fgo-support-badge">
                                {svt.isStoryNpc ? t('skill.battleNpcBadge') : t('skill.battleSupportBadge')}
                              </span>
                            )}
                          </div>

                          <div className="fgo-skill-bar">
                            {svt.skills.map((sk, skIdx) => {
                              const onCd = sk.remainingCooldown > 0;
                              return (
                                <button
                                  key={sk.code}
                                  type="button"
                                  className="fgo-skill-btn"
                                  data-on-cd={onCd}
                                  style={
                                    !sk.icon
                                      ? { borderTopWidth: 3, borderTopColor: servantAccentColors[servantIdx] }
                                      : undefined
                                  }
                                  title={
                                    sk.name
                                      ? `${sk.name}${sk.baseCooldown ? ` (${t('skill.cooldownBase', { turns: sk.baseCooldown })})` : ''}`
                                      : t('skill.servantSkill', {
                                          servant: servantIdx + 1,
                                          skill: skIdx + 1,
                                        })
                                  }
                                  aria-label={t('skill.servantSkill', {
                                    servant: servantIdx + 1,
                                    skill: skIdx + 1,
                                  })}
                                  onClick={() =>
                                    handleSkillClick({
                                      type: 'servantSkill',
                                      skill: sk.code,
                                      visual: sk,
                                      actorName:
                                        svt.name || t('skill.servant', { number: servantIdx + 1 }),
                                    })
                                  }
                                >
                                  <span className="fgo-skill-slot-tag" aria-hidden="true">
                                    {skIdx + 1}
                                  </span>
                                  {sk.icon ? (
                                    <FgoAssetImage src={sk.icon} className="fgo-skill-icon-img" />
                                  ) : (
                                    <span className="fgo-skill-fallback-letter">{sk.code}</span>
                                  )}
                                  {onCd && (
                                    <span className="fgo-skill-cd-overlay">
                                      {t('skill.cooldownRemaining', { turns: sk.remainingCooldown })}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>

                          {showGauges && (
                            <div className="fgo-gauges">
                              {hasHp && (
                                <div className="fgo-gauge-row">
                                  <span className="fgo-gauge-label">{t('skill.battleHp')}</span>
                                  <div className="fgo-gauge-track">
                                    <div className="fgo-hp-fill" style={{ width: `${hpPct}%` }} />
                                  </div>
                                  <span className="fgo-gauge-num">{svt.hp!.toLocaleString()}</span>
                                </div>
                              )}
                              {npPercent !== null && (
                                <div className="fgo-gauge-row">
                                  <span className="fgo-gauge-label">{t('skill.battleNp')}</span>
                                  <div className="fgo-gauge-track">
                                    <div
                                      className="fgo-np-fill"
                                      data-ready={npPercent >= 100}
                                      style={{ width: `${npFillPct}%` }}
                                    />
                                  </div>
                                  <span className="fgo-gauge-num">{npPercent}%</span>
                                </div>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>

                  {/* Right FGO Action Column: Master Skills + Attack */}
                  <div className="fgo-action-column">
                    <button
                      type="button"
                      className="fgo-master-btn"
                      aria-expanded={masterDrawerOpen}
                      aria-label={t('skill.masterSkills')}
                      onClick={() => setMasterDrawerOpen(true)}
                    >
                      <span>{t('skill.masterSkills')}</span>
                      {snapshot.mysticCode.name && (
                        <span className="fgo-master-btn-sub">{snapshot.mysticCode.name}</span>
                      )}
                    </button>

                    <button
                      type="button"
                      className="fgo-attack-btn"
                      aria-label={t('skill.attack')}
                      onClick={() => {
                        setNps([]);
                        setCards(0);
                        setSimSelectedCards([]);
                        setMasterDrawerOpen(false);
                        setAttackOpen(true);
                      }}
                    >
                      <span className="fgo-attack-btn-main">{t('skill.attack')}</span>
                      <span className="fgo-attack-btn-sub">{t('skill.nextWaveLabel')}</span>
                    </button>

                    {liveSim?.active && (
                      <div className="fgo-stars-badge">
                        <span>✦</span>
                        <span>
                          {t('skill.battleCritStars')} {Math.round(snapshot.stars)}
                        </span>
                      </div>
                    )}
                  </div>
                </section>
              </>
            )}

            {/* OVERLAY 0: Master Skills & Order Change Modal (Zero collision with Servant 3!) */}
            {masterDrawerOpen && (
              <div className="fgo-overlay-backdrop" onClick={() => setMasterDrawerOpen(false)}>
                <section
                  className="mxu-overlay-surface fgo-overlay-panel"
                  style={{ width: 'min(480px, 100%)' }}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.masterSkills')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <h2 className="fgo-overlay-title">
                      {snapshot.mysticCode.name || t('skill.masterSkills')}
                    </h2>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.cancel')}
                      onClick={() => setMasterDrawerOpen(false)}
                    >
                      <X size={16} />
                    </button>
                  </div>

                  <div className="fgo-master-skills-grid" role="group" aria-label={t('skill.masterSkills')}>
                    {'jkl'.split('').map((skillCode, i) => {
                      const mcSkill = snapshot.mysticCode.skills[i];
                      const onCd = (mcSkill?.remainingCooldown ?? 0) > 0;
                      return (
                        <button
                          key={skillCode}
                          type="button"
                          data-stage-focus={i === 0 ? true : undefined}
                          className="fgo-master-skill-card"
                          data-on-cd={onCd}
                          title={mcSkill?.name || t('skill.master', { number: i + 1 })}
                          aria-label={t('skill.master', { number: i + 1 })}
                          onClick={() =>
                            handleSkillClick({
                              type: 'masterSkill',
                              skill: skillCode,
                              visual: mcSkill,
                              actorName: snapshot.mysticCode.name || t('skill.masterSkills'),
                            })
                          }
                        >
                          {mcSkill?.icon ? (
                            <FgoAssetImage src={mcSkill.icon} className="fgo-skill-icon-img" />
                          ) : (
                            <span className="fgo-skill-fallback-letter">{skillCode}</span>
                          )}
                          <span className="text-xs font-medium text-text-secondary truncate max-w-full">
                            {mcSkill?.name || t('skill.master', { number: i + 1 })}
                          </span>
                          {onCd && (
                            <span className="fgo-skill-cd-overlay">
                              {t('skill.cooldownRemaining', { turns: mcSkill.remainingCooldown })}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-border">
                    <button
                      type="button"
                      className="fgo-tool-btn fgo-tool-btn-primary"
                      onClick={() => {
                        setMasterDrawerOpen(false);
                        setSwapOpen(true);
                      }}
                    >
                      <ArrowLeftRight size={14} />
                      <span>{t('skill.swap')}</span>
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setMasterDrawerOpen(false)}
                    >
                      {t('skill.cancel')}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* OVERLAY 1: Skill Confirmation Modal */}
            {confirmSkill && (
              <div className="fgo-overlay-backdrop" onClick={() => setConfirmSkill(null)}>
                <section
                  className="mxu-overlay-surface fgo-overlay-panel"
                  style={{ width: 'min(480px, 100%)' }}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.confirmUseTitle')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <h2 className="fgo-overlay-title">{t('skill.confirmUseTitle')}</h2>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.cancel')}
                      onClick={() => setConfirmSkill(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="fgo-confirm-card-head">
                    <FgoAssetImage
                      src={confirmSkill.visual?.icon}
                      className="fgo-confirm-skill-icon"
                      fallback={
                        <div className="fgo-confirm-skill-icon grid place-items-center bg-bg-tertiary text-base font-bold text-text-primary">
                          {confirmSkill.skill}
                        </div>
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-text-primary">
                        {confirmSkill.visual?.name ||
                          t('skill.targetTitle', { skill: confirmSkill.skill })}
                      </div>
                      <div className="text-xs text-text-secondary">
                        {confirmSkill.actorName}
                        {confirmSkill.visual?.level ? ` · Lv.${confirmSkill.visual.level}` : ''}
                        {confirmSkill.visual?.baseCooldown
                          ? ` · ${t('skill.cooldownBase', { turns: confirmSkill.visual.baseCooldown })}`
                          : ''}
                      </div>
                    </div>
                  </div>
                  <div className="fgo-confirm-detail">
                    {confirmSkill.visual?.detail || t('skill.skillDetailEmpty')}
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      className="fgo-tool-btn mr-auto"
                      onClick={() => openTargetSelector(confirmSkill, null)}
                    >
                      {t('skill.battleManualTarget')}
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setConfirmSkill(null)}
                    >
                      {t('skill.cancel')}
                    </button>
                    <button
                      type="button"
                      data-stage-focus
                      className="fgo-tool-btn fgo-tool-btn-primary"
                      onClick={() => executeSkillAfterConfirm(confirmSkill)}
                    >
                      {t('skill.confirmUseAction')}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {/* OVERLAY 2: Ally Target / Special Choice / Command Spell Overlay */}
            {choice && (
              <div className="fgo-overlay-backdrop" onClick={() => setChoice(null)}>
                <section
                  className={`mxu-overlay-surface fgo-overlay-panel ${choice.type === 'commandSpell' ? 'fgo-overlay-panel-crimson' : ''}`}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.targetTitle', { skill: choice.skill })}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <h2 className="fgo-overlay-title">
                      {choice.type === 'commandSpell'
                        ? `${t('skill.commandSpell')} · ${t('skill.battleCommandSpellRemain', { count: snapshot.commandSpellsRemaining })}`
                        : choice.visual?.name
                          ? `${choice.visual.name} · ${t('skill.chooseTarget')}`
                          : t('skill.chooseTarget')}
                    </h2>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.back')}
                      onClick={() => setChoice(null)}
                    >
                      <X size={16} />
                    </button>
                  </div>

                  {choice.type === 'commandSpell' && (
                    <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-text-primary">
                      <strong className="text-rose-600 dark:text-rose-400">
                        {t('skill.battleCommandSpellNpTitle')}
                      </strong>
                      <span className="ml-2 text-text-secondary">
                        {t('skill.battleCommandSpellNpDesc')}
                      </span>
                    </div>
                  )}

                  {special === null ? (
                    <div className="fgo-target-grid">
                      {targetChoicesList.map((target, index) => {
                        const svt = snapshot.frontline[index];
                        return (
                          <button
                            key={target}
                            type="button"
                            data-stage-focus={target === '1' ? true : undefined}
                            className="fgo-target-card"
                            aria-label={t(`skill.targets.${target}`)}
                            style={{ borderTopColor: servantAccentColors[index % 3] }}
                            onClick={() =>
                              multiple
                                ? setTargets([...targets, target])
                                : applyTargets([target])
                            }
                          >
                            {svt?.faceIcon ? (
                              <FgoAssetImage src={svt.faceIcon} className="fgo-servant-avatar" />
                            ) : (
                              <span
                                className="fgo-slot-badge"
                                style={{ backgroundColor: servantAccentColors[index % 3] }}
                              >
                                {target}
                              </span>
                            )}
                            <span className="text-sm font-semibold text-text-primary truncate max-w-full">
                              {svt?.name || t('skill.servant', { number: target })}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="fgo-choice-grid">
                      {targetChoicesList.map((target, index) => {
                        const customOption = choice.visual?.choiceOptions?.[index];
                        return (
                          <button
                            key={target}
                            type="button"
                            data-stage-focus={index === 0 ? true : undefined}
                            className="fgo-choice-btn"
                            aria-label={t(`skill.targets.${target}`)}
                            onClick={() =>
                              multiple
                                ? setTargets([...targets, target])
                                : applyTargets([target])
                            }
                          >
                            <span>{t(`skill.targets.${target}`)}</span>
                            {customOption && (
                              <span className="text-xs font-normal text-text-secondary">
                                {customOption}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => applyTargets([])}
                      >
                        {t('skill.noTarget')}
                      </button>
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => setChoice(null)}
                      >
                        {t('skill.cancel')}
                      </button>
                      {multiple && (
                        <button
                          type="button"
                          className="fgo-tool-btn fgo-tool-btn-primary"
                          disabled={!targets.length}
                          onClick={() => applyTargets(targets)}
                        >
                          {t('skill.apply')}
                        </button>
                      )}
                    </div>

                    {choice.type === 'servantSkill' && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary mr-1">
                          <CheckboxInput
                            checked={multiple}
                            onChange={(e) => {
                              setMultiple(e.target.checked);
                              setTargets([]);
                            }}
                          />
                          <span>{t('skill.multiTarget')}</span>
                        </label>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-pressed={special === 'two'}
                          onClick={() => setSpecial(special === 'two' ? null : 'two')}
                        >
                          {t('skill.twoOptions')}
                        </button>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-pressed={special === 'three'}
                          onClick={() => setSpecial(special === 'three' ? null : 'three')}
                        >
                          {t('skill.threeOptions')}
                        </button>
                        <button
                          type="button"
                          className="fgo-tool-btn"
                          aria-pressed={special === 'other'}
                          onClick={() => setSpecial(special === 'other' ? null : 'other')}
                        >
                          {t('skill.otherOptions')}
                        </button>
                      </div>
                    )}
                  </div>

                  {multiple && targets.length > 0 && (
                    <div
                      className="flex flex-wrap gap-1.5"
                      aria-label={t('skill.selectedTargets')}
                    >
                      {targets.map((target, i) => (
                        <button
                          key={i}
                          type="button"
                          className="fgo-tool-btn"
                          onClick={() => setTargets(targets.filter((_, index) => index !== i))}
                        >
                          {i + 1}. {t(`skill.targets.${target}`)} ×
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* OVERLAY 3: 6-Servant Order Change Modal */}
            {swapOpen && (
              <div className="fgo-overlay-backdrop" onClick={() => setSwapOpen(false)}>
                <section
                  className="mxu-overlay-surface fgo-overlay-panel"
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('skill.swap')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="fgo-overlay-header">
                    <div>
                      <h2 className="fgo-overlay-title">{t('skill.swap')}</h2>
                      <p className="text-xs text-text-secondary">
                        {t('skill.battleSelectOrderChangeHint')}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="fgo-overlay-close"
                      aria-label={t('skill.back')}
                      onClick={() => setSwapOpen(false)}
                    >
                      <X size={16} />
                    </button>
                  </div>

                  <div role="group" aria-label={t('skill.front')} className="space-y-1.5">
                    <h3 className="text-xs font-semibold text-text-secondary">{t('skill.front')}</h3>
                    <div className="fgo-swap-row">
                      {snapshot.frontline.map((svt, i) => {
                        const val = String(i + 1);
                        return (
                          <button
                            key={val}
                            type="button"
                            data-stage-focus={i === 0 ? true : undefined}
                            className="fgo-swap-card"
                            aria-label={t('skill.servant', { number: i + 1 })}
                            aria-pressed={starting === val}
                            onClick={() => setStarting(val)}
                          >
                            {svt.faceIcon ? (
                              <FgoAssetImage src={svt.faceIcon} className="fgo-swap-avatar" />
                            ) : (
                              <span
                                className="fgo-slot-badge"
                                style={{ backgroundColor: servantAccentColors[i] }}
                              >
                                {i + 1}
                              </span>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-semibold text-text-primary">
                                {svt.name || t('skill.servant', { number: i + 1 })}
                              </div>
                              {svt.isSupport && (
                                <span className="text-[10px] font-medium text-accent">
                                  {t('formation.support')}
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div role="group" aria-label={t('skill.reserve')} className="space-y-1.5">
                    <h3 className="text-xs font-semibold text-text-secondary">{t('skill.reserve')}</h3>
                    <div className="fgo-swap-row">
                      {snapshot.backline.map((svt, i) => {
                        const val = String(i + 1);
                        return (
                          <button
                            key={val}
                            type="button"
                            className="fgo-swap-card"
                            aria-label={t('skill.servant', { number: i + 4 })}
                            aria-pressed={reserve === val}
                            onClick={() => setReserve(val)}
                          >
                            {svt.faceIcon ? (
                              <FgoAssetImage src={svt.faceIcon} className="fgo-swap-avatar" />
                            ) : (
                              <span className="fgo-enemy-badge">{i + 4}</span>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-semibold text-text-primary">
                                {svt.name || t('skill.servant', { number: i + 4 })}
                              </div>
                              {svt.isSupport && (
                                <span className="text-[10px] font-medium text-accent">
                                  {t('formation.support')}
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-2 border-t border-border">
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setSwapOpen(false)}
                    >
                      {t('skill.cancel')}
                    </button>
                    <button
                      type="button"
                      className="fgo-tool-btn fgo-tool-btn-primary px-4"
                      onClick={() => insert({ type: 'orderChange', starting, sub: reserve })}
                    >
                      {t('skill.swap')}
                    </button>
                  </div>
                </section>
              </div>
            )}
          </div>
        )}

        {/* Hidden Command Preview preserved for E2E & assistive tech */}
        <footer inert={resetting} className="sr-only">
          <pre aria-label={t('command')}>{command || t('noCommand')}</pre>
        </footer>

        {resetting && (
          <div className="fgo-overlay-backdrop" onClick={() => setResetting(false)}>
            <section
              className="mxu-overlay-surface fgo-overlay-panel"
              style={{ width: 'min(400px, 92vw)' }}
              role="alertdialog"
              aria-modal="true"
              aria-label={t('skill.reset')}
              onClick={(e) => e.stopPropagation()}
            >
              <h2 className="fgo-overlay-title">{t('skill.resetQuestion')}</h2>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="fgo-tool-btn"
                  onClick={() => setResetting(false)}
                >
                  {t('skill.cancel')}
                </button>
                <button
                  type="button"
                  className="fgo-tool-btn fgo-tool-btn-primary"
                  onClick={() => {
                    onChanged('');
                    setWave(0);
                    setTurn(0);
                    setCursor(null);
                    setResetting(false);
                  }}
                >
                  {t('skill.reset')}
                </button>
              </div>
            </section>
          </div>
        )}
      </div>
    </ModalPortal>
  );
}
