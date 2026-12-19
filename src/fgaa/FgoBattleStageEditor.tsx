import './fgoBattleStage.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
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
import type { FgaConfig } from './battleLibrary';
import {
  describeActionVisual,
  getClassAffinity,
  useBattleVisualContext,
  type BattleSkillVisual,
} from './battleVisualContext';
import { useEditorPreferences } from './editorPreferences';
import { CARD_META, FgoAssetImage } from './FgoAssetImage';
import { SimulationPanel } from './SimulationPanel';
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

const servantAccentColors = ['#c62828', '#0277bd', '#f57f17'];

const actionChipColor = (action: Action) =>
  action.type === 'servantSkill'
    ? servantAccentColors[Math.floor('abcdefghi'.indexOf(action.skill) / 3)]
    : action.type === 'masterSkill'
      ? '#0f766e'
      : action.type === 'enemyTarget'
        ? '#15803d'
        : action.type === 'commandSpell'
          ? '#9f1239'
          : action.type === 'orderChange'
            ? '#b45309'
            : '#334155';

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
  onImportSimulation,
  liveSim,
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
}) {
  const { t } = useTranslation('fgaa');
  const [editorPrefs, updateEditorPrefs] = useEditorPreferences();
  const [simulating, setSimulating] = useState(false);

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
  }, [attackOpen, swapOpen, choice, confirmSkill, resetting]);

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
    // FGO-style "Skill Confirmation" toggle (top-right, default OFF).
    if (editorPrefs.skillConfirm) {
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

  // Build 3-card chain preview for standard FGA Attack screen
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

  // Fan cards behind Attack orb derived from frontline servants' card decks
  const fanColors = useMemo(() => {
    const deck = snapshot.frontline.flatMap((s) => s.cards.slice(0, 2));
    return [0, 1, 2, 3, 4].map((i) => CARD_META[deck[i] ?? (i % 3) + 1]?.color ?? '#ef4444');
  }, [snapshot.frontline]);

  const aliveEnemyCount = snapshot.enemies.filter((e) => !e.isPlaceholder && (e.hp === null || e.hp > 0)).length || 3;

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
      {simulating && configuration && onImportSimulation && (
        <SimulationPanel
          configuration={configuration}
          onClose={() => setSimulating(false)}
          onEditConfiguration={() => {
            setSimulating(false);
            onClose();
          }}
          onImport={onImportSimulation}
        />
      )}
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
        {snapshot.battleBgUrl && (
          <FgoAssetImage src={snapshot.battleBgUrl} className="fgo-stage-bg" />
        )}
        <div className="fgo-stage-vignette" aria-hidden="true" />

        <div className="fgo-stage-rotate-notice">
          <p>{t('skill.landscapeHint')}</p>
          <button className="fgo-back-oval" aria-label={t('skill.done')} onClick={onClose}>
            {t('skill.back')}
          </button>
        </div>

        {!parsed.plan ? (
          <div className="fgo-stage-layer items-center justify-center">
            <p role="alert" className="p-6 text-center">
              {t('skill.unsupported')}
            </p>
            <button className="fgo-back-oval" aria-label={t('skill.done')} onClick={onClose}>
              {t('skill.back')}
            </button>
          </div>
        ) : (
          <div className="fgo-stage-layer" inert={resetting}>
            {/* TOP HUD: Enemies Left + Telemetry & Skill Confirmation & Master Right */}
            <header className="fgo-top-hud">
              <div className="fgo-enemy-row" role="group" aria-label={t('skill.enemyTargets')}>
                {snapshot.enemies.map((enemy, idx) => {
                  const target = enemy.targetCode;
                  const isTargeted =
                    enemyTarget?.type === 'enemyTarget'
                      ? enemyTarget.target === target
                      : idx === 0 && !enemy.isPlaceholder;
                  const hpPct =
                    enemy.hp !== null && enemy.maxHp && enemy.maxHp > 0
                      ? Math.max(0, Math.min(100, (enemy.hp / enemy.maxHp) * 100))
                      : 100;
                  return (
                    <button
                      key={target}
                      type="button"
                      className="fgo-enemy-card"
                      aria-label={t('skill.enemy', { number: target })}
                      aria-pressed={enemyTarget?.type === 'enemyTarget' && enemyTarget.target === target}
                      onClick={() => insert({ type: 'enemyTarget', target })}
                    >
                      <div className="fgo-enemy-card-head">
                        <div className="fgo-enemy-avatar-wrap">
                          <FgoAssetImage
                            src={enemy.icon}
                            className="fgo-enemy-avatar"
                            fallback={<span className="text-xs font-bold text-slate-300">E{target}</span>}
                          />
                          {enemy.classIcon && (
                            <FgoAssetImage src={enemy.classIcon} className="fgo-enemy-class-badge" />
                          )}
                        </div>
                        <div className="fgo-enemy-meta">
                          <div className="fgo-enemy-lv-row">
                            <span>{enemy.lv ? `Lv.${enemy.lv}` : t('skill.enemyLabel', { number: target })}</span>
                            {enemy.hpBars > 1 && (
                              <span className="fgo-break-gems" aria-hidden="true">
                                {Array.from({ length: Math.min(enemy.hpBars, 4) }, (_, gi) => (
                                  <span key={gi} className="fgo-break-gem" />
                                ))}
                              </span>
                            )}
                          </div>
                          <div className="fgo-enemy-name">
                            {enemy.name || t('skill.enemyLabel', { number: target })}
                          </div>
                        </div>
                      </div>
                      <div className="fgo-enemy-hp-bar">
                        <div className="fgo-enemy-hp-fill" style={{ width: `${hpPct}%` }} />
                      </div>
                      <div className="fgo-enemy-foot">
                        <span className="fgo-enemy-hp-text">
                          {enemy.hp !== null ? enemy.hp.toLocaleString() : '—'}
                        </span>
                        {enemy.maxCharge > 0 && (
                          <span className="fgo-charge-pips" aria-label={t('skill.battleCharge')}>
                            {Array.from({ length: Math.min(enemy.maxCharge, 5) }, (_, pi) => (
                              <span
                                key={pi}
                                className="fgo-charge-pip"
                                data-filled={pi < enemy.charge}
                              />
                            ))}
                          </span>
                        )}
                      </div>
                      {isTargeted && (
                        <span className="fgo-target-lock" aria-hidden="true">
                          {t('skill.battleTargetLock')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="fgo-top-right">
                <div className="fgo-telemetry-stack">
                  <div className="fgo-telemetry-box" title={snapshot.questName || name}>
                    <span className="fgo-telemetry-label">{t('skill.battleWaveLabel')}</span>
                    <span className="fgo-telemetry-val">
                      {wave + 1}/{snapshot.totalWaves}
                    </span>
                    <span className="fgo-telemetry-label">{t('skill.battleEnemiesLeft')}</span>
                    <span className="fgo-telemetry-val">
                      {t('skill.battleEnemiesCount', { count: aliveEnemyCount })}
                    </span>
                    <span className="fgo-telemetry-label">{t('skill.battleTurnLabel')}</span>
                    <span className="fgo-telemetry-val">
                      {t('skill.battleTurnValue', { turn: turn + 1 })}
                    </span>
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
                </div>

                {!attackOpen && (
                  <div className="fgo-master-cluster">
                    <button
                      type="button"
                      className="fgo-cs-btn"
                      aria-label={t('skill.commandSpell')}
                      onClick={() =>
                        handleSkillClick({ type: 'commandSpell', skill: 'o' })
                      }
                    >
                      <span className="fgo-cs-label">{t('skill.commandSpell')}</span>
                      <span className="fgo-cs-count">{snapshot.commandSpellsRemaining}/3</span>
                    </button>
                    <div
                      className="fgo-master-portrait-box"
                      title={snapshot.mysticCode.name || t('formation.master')}
                    >
                      <FgoAssetImage
                        src={snapshot.mysticCode.masterFace}
                        fallback={<span className="text-xs font-bold text-amber-200">Master</span>}
                      />
                    </div>
                  </div>
                )}
              </div>
            </header>

            {editError && (
              <p role="alert" className="rounded bg-red-950/90 px-3 py-1 text-xs text-red-200">
                {t('skill.invalidEdit')}
              </p>
            )}
            {liveSim?.error && (
              <p role="alert" className="rounded bg-red-950/90 px-3 py-1 text-xs text-red-200">
                {t(`simulation.errors.${liveSim.error}`, { defaultValue: liveSim.error })}
              </p>
            )}

            {/* MIDDLE STAGE: Either Attack Card Selection or Timeline + Right Master Rail */}
            {attackOpen ? (
              <section className="fgo-attack-stage" aria-label={t('skill.attack')}>
                <div className="fgo-np-row">
                  {'456'.split('').map((npCode, i) => {
                    const svt = snapshot.frontline[i];
                    const orderIdx = nps.indexOf(npCode);
                    const selected = orderIdx >= 0;
                    const affinity = getClassAffinity(svt?.classId, activeEnemyClassId);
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
                        <FgoAssetImage
                          src={svt?.commandIcon}
                          fallbackSrc={svt?.faceIcon}
                          className="fgo-np-card-art"
                        />
                        <div className="fgo-np-card-scrim" aria-hidden="true" />
                        {selected && (
                          <span className="fgo-np-order-medal" aria-hidden="true">
                            {orderIdx + 1}st
                          </span>
                        )}
                        {affinity !== 'neutral' && (
                          <span className="fgo-affinity-tag" data-affinity={affinity}>
                            {t(
                              affinity === 'advantage'
                                ? 'skill.battleAdvantage'
                                : 'skill.battleDisadvantage',
                            )}
                          </span>
                        )}
                        <div className="fgo-np-card-text">
                          {svt?.npInfo?.ruby && <div className="fgo-np-ruby">{svt.npInfo.ruby}</div>}
                          <div className="fgo-np-name">
                            {svt?.npInfo?.name ||
                              (svt?.name ? `${svt.name} · ${t('skill.npLabel')}` : `${t('skill.servant', { number: i + 1 })} ${t('skill.npLabel')}`)}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Live Simulation 5-Card Interactive Hand */}
                {liveSim?.active && liveSim.state && liveNormalCardsNeeded > 0 && (
                  <div className="space-y-2 text-center">
                    <p className="text-xs font-semibold text-amber-200">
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
                              disabled={!c.available || (!isPicked && simSelectedCards.length >= liveNormalCardsNeeded)}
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
                                className="fgo-np-card-art"
                              />
                              <div className="fgo-np-card-scrim" aria-hidden="true" />
                              {isPicked && (
                                <span className="fgo-np-order-medal" aria-hidden="true">
                                  #{pickIdx + 1}
                                </span>
                              )}
                              {svt?.isSupport && (
                                <span className="fgo-support-ribbon">{t('skill.battleSupportBadge')}</span>
                              )}
                              <div className="fgo-command-card-banner">
                                {cardMeta?.labelZh ?? cardMeta?.short ?? String(c.cardType)}
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}

                <div className="fgo-attack-controls-bar">
                  <div className="flex flex-wrap items-center gap-3">
                    <div role="group" aria-label={t('skill.beforeNp')} className="flex items-center gap-2">
                      <span className="text-xs text-slate-300">{t('skill.beforeNp')}</span>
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

                  <div className="flex flex-wrap items-center gap-2">
                    {liveSim?.active ? (
                      <button
                        type="button"
                        className="fgo-tool-btn fgo-tool-btn-sim"
                        disabled={liveSim.busy || simSelectedCards.length !== liveNormalCardsNeeded}
                        onClick={() => void executeLiveSimAttack()}
                      >
                        <Play size={15} />
                        {t('skill.battleLiveSimExecuteTurn')}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="fgo-tool-btn fgo-tool-btn-primary"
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
                          <FastForward size={15} />
                          {t('skill.nextWaveLabel')}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="fgo-back-oval"
                      onClick={() => setAttackOpen(false)}
                    >
                      {t('skill.back')}
                    </button>
                  </div>
                </div>
              </section>
            ) : (
              <div className="fgo-middle-stage">
                {/* Floating Translucent Timeline & Quick Edit Dock */}
                <div className="fgo-timeline-dock">
                  <div className="fgo-timeline-strip" aria-label={t('skill.history')}>
                    <button
                      type="button"
                      className="fgo-action-chip"
                      style={{ backgroundColor: '#334155' }}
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
                      waveActions.flatMap((turnActions, tr) => [
                        ...(w > 0 || tr > 0
                          ? [
                              <button
                                key={`${w}-${tr}-sep`}
                                type="button"
                                className="fgo-action-chip"
                                style={{ backgroundColor: '#475569' }}
                                aria-label={
                                  tr === 0
                                    ? t('skill.wave', { number: w + 1 })
                                    : t('skill.turn', { number: tr + 1 })
                                }
                                aria-pressed={wave === w && turn === tr && cursor === 0}
                                onClick={() => {
                                  setWave(w);
                                  setTurn(tr);
                                  setCursor(0);
                                }}
                              >
                                {tr === 0 ? ',#,' : ','}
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
                              {vis.actorIcon && (
                                <FgoAssetImage src={vis.actorIcon} className="fgo-chip-mini-img" />
                              )}
                              {vis.skillIcon && (
                                <FgoAssetImage src={vis.skillIcon} className="fgo-chip-mini-img" />
                              )}
                              <span>{cmdText}</span>
                              {vis.targetIcon && (
                                <FgoAssetImage src={vis.targetIcon} className="fgo-chip-mini-img" />
                              )}
                            </button>
                          );
                        }),
                      ]),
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
                      {t('skill.deleteLabel')}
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
                      {t('skill.reset')}
                    </button>
                    {configuration && onImportSimulation && (
                      <button
                        type="button"
                        className="fgo-tool-btn"
                        onClick={() => setSimulating(true)}
                      >
                        <Sparkles size={14} />
                        {t('simulation.title')}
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
                        {liveSim.active ? t('skill.battleLiveSimStop') : t('skill.battleLiveSimToggle')}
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
                    <button
                      type="button"
                      className="fgo-tool-btn fgo-tool-btn-primary ml-auto"
                      aria-label={t('skill.done')}
                      onClick={onClose}
                    >
                      <Check size={15} />
                      {t('skill.finishLabel')}
                    </button>
                  </div>
                </div>

                {/* Right-Side FGO Master Skill Slide-Out Drawer */}
                <div className="fgo-right-rail">
                  <div className="fgo-master-drawer-wrap">
                    {masterDrawerOpen && (
                      <div className="fgo-master-drawer" role="group" aria-label={t('skill.masterSkills')}>
                        {'jkl'.split('').map((skillCode, i) => {
                          const mcSkill = snapshot.mysticCode.skills[i];
                          const onCd = (mcSkill?.remainingCooldown ?? 0) > 0;
                          return (
                            <button
                              key={skillCode}
                              type="button"
                              className="fgo-skill-btn"
                              style={{ width: 52, height: 52 }}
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
                              <FgoAssetImage
                                src={mcSkill?.icon}
                                fallback={<span className="fgo-skill-fallback-letter">{skillCode}</span>}
                              />
                              {onCd && (
                                <span className="fgo-skill-cd-overlay">
                                  {t('skill.cooldownRemaining', { turns: mcSkill.remainingCooldown })}
                                </span>
                              )}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          className="fgo-mc-swap-pill"
                          onClick={() => {
                            setMasterDrawerOpen(false);
                            setSwapOpen(true);
                          }}
                        >
                          {t('skill.swap')}
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      className="fgo-diamond-btn"
                      aria-expanded={masterDrawerOpen}
                      aria-label={t('skill.masterSkills')}
                      onClick={() => setMasterDrawerOpen((prev) => !prev)}
                    >
                      <span>{t('skill.masterSkills')}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* BOTTOM HUD: 3 Frontline Servants + Attack Orb */}
            <section className="fgo-bottom-hud" aria-label={t('skill.title')}>
              <div className="fgo-servants-row">
                {snapshot.frontline.map((svt, servantIdx) => {
                  const hpPct =
                    svt.hp !== null && svt.maxHp && svt.maxHp > 0
                      ? Math.max(0, Math.min(100, (svt.hp / svt.maxHp) * 100))
                      : 100;
                  const npPercent = svt.np !== null ? Math.floor(svt.np / 100) : null;
                  const npFillPct = npPercent !== null ? Math.min(100, npPercent) : 0;
                  return (
                    <article
                      key={servantIdx}
                      className="fgo-servant-card"
                      data-compact={attackOpen}
                    >
                      {!attackOpen && (
                        <FgoAssetImage
                          src={svt.statusIcon}
                          fallbackSrc={svt.faceIcon}
                          className="fgo-servant-portrait-bg"
                        />
                      )}
                      {!attackOpen && svt.isSupport && (
                        <span className="fgo-support-ribbon">
                          {svt.isStoryNpc ? t('skill.battleNpcBadge') : t('skill.battleSupportBadge')}
                        </span>
                      )}

                      {!attackOpen && svt.buffIcons.length > 0 && (
                        <div className="fgo-buff-strip" aria-hidden="true">
                          {svt.buffIcons.slice(0, 8).map((url, bi) => (
                            <FgoAssetImage key={bi} src={url} className="fgo-buff-icon" />
                          ))}
                        </div>
                      )}

                      {!attackOpen && (
                        <div className="fgo-skill-bar">
                          {svt.skills.map((sk, skIdx) => {
                            const onCd = sk.remainingCooldown > 0;
                            const fallbackBg = servantAccentColors[servantIdx];
                            return (
                              <button
                                key={sk.code}
                                type="button"
                                className="fgo-skill-btn"
                                data-on-cd={onCd}
                                style={!sk.icon ? { background: fallbackBg } : undefined}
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
                                    actorName: svt.name || t('skill.servant', { number: servantIdx + 1 }),
                                  })
                                }
                              >
                                <FgoAssetImage
                                  src={sk.icon}
                                  fallback={
                                    <span className="fgo-skill-fallback-letter">{sk.code}</span>
                                  }
                                />
                                <span className="fgo-skill-slot-tag" aria-hidden="true">
                                  {skIdx + 1}
                                </span>
                                {onCd && (
                                  <span className="fgo-skill-cd-overlay">
                                    {t('skill.cooldownRemaining', { turns: sk.remainingCooldown })}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div className="fgo-status-footer">
                        <FgoAssetImage
                          src={svt.classIcon}
                          className="fgo-class-icon"
                          fallback={
                            <div
                              className="fgo-class-fallback"
                              style={{ backgroundColor: servantAccentColors[servantIdx] }}
                              aria-hidden="true"
                            >
                              <span>{servantIdx + 1}</span>
                            </div>
                          }
                        />
                        <div className="fgo-gauges">
                          <div className="fgo-gauge-row">
                            <span className="fgo-gauge-label">{t('skill.battleHp')}</span>
                            <div className="fgo-gauge-track">
                              <div className="fgo-hp-fill" style={{ width: `${hpPct}%` }} />
                            </div>
                            <span className="fgo-gauge-num">
                              {svt.hp !== null ? svt.hp.toLocaleString() : '—'}
                            </span>
                          </div>
                          <div className="fgo-gauge-row">
                            <span className="fgo-gauge-label">{t('skill.battleNp')}</span>
                            <div className="fgo-gauge-track">
                              <div
                                className="fgo-np-fill"
                                data-ready={(npPercent ?? 0) >= 100}
                                style={{ width: `${npFillPct}%` }}
                              />
                            </div>
                            <span className="fgo-gauge-num">
                              {npPercent !== null ? `${npPercent}%` : '—'}
                            </span>
                          </div>
                          <div className="fgo-servant-name-row">
                            {svt.lv !== null && <span className="fgo-servant-lv">Lv.{svt.lv}</span>}
                            <span className="fgo-servant-name">
                              {svt.name || t('skill.servant', { number: servantIdx + 1 })}
                            </span>
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              {!attackOpen && (
                <div className="fgo-attack-cluster">
                  <div className="fgo-card-fan" aria-hidden="true">
                    {fanColors.map((color, idx) => (
                      <span
                        key={idx}
                        className="fgo-fan-mini-card"
                        style={{
                          background: color,
                          transform: `rotate(${(idx - 2) * 11}deg) translateY(${Math.abs(idx - 2) * 3}px)`,
                        }}
                      />
                    ))}
                  </div>
                  <button
                    type="button"
                    className="fgo-attack-orb"
                    aria-label={t('skill.attack')}
                    onClick={() => {
                      setNps([]);
                      setCards(0);
                      setSimSelectedCards([]);
                      setMasterDrawerOpen(false);
                      setAttackOpen(true);
                    }}
                  >
                    <span className="fgo-attack-orb-main">{t('skill.attack')}</span>
                    <span className="fgo-attack-orb-sub">Next Phase</span>
                  </button>
                  <div className="fgo-stars-badge">
                    <span>✦</span>
                    <span>
                      {t('skill.battleCritStars')} {Math.round(snapshot.stars)}
                    </span>
                  </div>
                </div>
              )}
            </section>

            {/* OVERLAY 1: Skill Confirmation Modal (when top-right Skill Confirmation is ON) */}
            {confirmSkill && (
              <div className="fgo-overlay-backdrop" onClick={() => setConfirmSkill(null)}>
                <section
                  className="fgo-overlay-panel"
                  role="dialog"
                  aria-label={t('skill.confirmUseTitle')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="fgo-overlay-close"
                    aria-label={t('skill.cancel')}
                    onClick={() => setConfirmSkill(null)}
                  >
                    <X size={18} />
                  </button>
                  <h2 className="fgo-overlay-title">{t('skill.confirmUseTitle')}</h2>
                  <div className="fgo-confirm-card-head">
                    <FgoAssetImage
                      src={confirmSkill.visual?.icon}
                      className="fgo-confirm-skill-icon"
                      fallback={
                        <div className="fgo-confirm-skill-icon grid place-items-center bg-slate-800 text-lg font-bold">
                          {confirmSkill.skill}
                        </div>
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-base font-bold">
                        {confirmSkill.visual?.name || t('skill.targetTitle', { skill: confirmSkill.skill })}
                      </div>
                      <div className="text-xs text-slate-300">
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
                  className={`fgo-overlay-panel ${choice.type === 'commandSpell' ? 'fgo-overlay-panel-crimson' : ''}`}
                  aria-label={t('skill.targetTitle', { skill: choice.skill })}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="fgo-overlay-close"
                    aria-label={t('skill.back')}
                    onClick={() => setChoice(null)}
                  >
                    <X size={18} />
                  </button>
                  <h2 className="fgo-overlay-title">
                    {choice.type === 'commandSpell'
                      ? `${t('skill.commandSpell')} · ${t('skill.battleCommandSpellRemain', { count: snapshot.commandSpellsRemaining })}`
                      : choice.visual?.name
                        ? `${choice.visual.name} · ${t('skill.chooseTarget')}`
                        : t('skill.chooseTarget')}
                  </h2>

                  {choice.type === 'commandSpell' && (
                    <div className="rounded-lg border border-red-400/60 bg-red-950/60 px-4 py-2 text-center text-sm">
                      <strong className="text-amber-200">{t('skill.battleCommandSpellNpTitle')}</strong>
                      <p className="text-xs text-red-100">{t('skill.battleCommandSpellNpDesc')}</p>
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
                            className="fgo-target-portrait-btn"
                            aria-label={t(`skill.targets.${target}`)}
                            style={
                              !svt?.statusIcon && !svt?.faceIcon
                                ? { background: servantAccentColors[index % 3] }
                                : undefined
                            }
                            onClick={() =>
                              multiple
                                ? setTargets([...targets, target])
                                : applyTargets([target])
                            }
                          >
                            <FgoAssetImage src={svt?.statusIcon} fallbackSrc={svt?.faceIcon} />
                            <span className="fgo-target-portrait-label">
                              {svt?.name || t('skill.servantStack', { number: target })}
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
                              <span className="text-xs font-normal text-sky-200">{customOption}</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-center gap-2">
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
                    <div className="flex flex-col items-center gap-2 border-t border-slate-700/80 pt-3">
                      <label className="flex items-center gap-2 text-xs text-slate-200">
                        <input
                          type="checkbox"
                          className="h-4 w-4 accent-sky-400"
                          checked={multiple}
                          onChange={(e) => {
                            setMultiple(e.target.checked);
                            setTargets([]);
                          }}
                        />
                        {t('skill.multiTarget')}
                      </label>
                      {multiple && targets.length > 0 && (
                        <div className="flex flex-wrap justify-center gap-2" aria-label={t('skill.selectedTargets')}>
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
                      <div className="flex flex-wrap justify-center gap-2">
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
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* OVERLAY 3: FGO 6-Servant Order Change Modal */}
            {swapOpen && (
              <div className="fgo-overlay-backdrop" onClick={() => setSwapOpen(false)}>
                <section
                  className="fgo-overlay-panel"
                  aria-label={t('skill.swap')}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="fgo-overlay-close"
                    aria-label={t('skill.back')}
                    onClick={() => setSwapOpen(false)}
                  >
                    <X size={18} />
                  </button>
                  <h2 className="fgo-overlay-title">{t('skill.swap')}</h2>
                  <p className="text-center text-xs text-slate-300">
                    {t('skill.battleSelectOrderChangeHint')}
                  </p>

                  <div role="group" aria-label={t('skill.front')}>
                    <h3 className="mb-2 text-xs font-bold text-sky-300">{t('skill.front')}</h3>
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
                            <FgoAssetImage
                              src={svt.faceIcon}
                              className="fgo-swap-avatar"
                              fallback={
                                <div
                                  className="fgo-swap-avatar grid place-items-center text-sm font-bold"
                                  style={{ background: servantAccentColors[i] }}
                                >
                                  {i + 1}
                                </div>
                              }
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-bold">
                                {svt.name || t('skill.servant', { number: i + 1 })}
                              </div>
                              {svt.isSupport && (
                                <span className="text-[11px] font-semibold text-amber-300">
                                  {t('formation.support')}
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div role="group" aria-label={t('skill.reserve')}>
                    <h3 className="mb-2 text-xs font-bold text-amber-300">{t('skill.reserve')}</h3>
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
                            <FgoAssetImage
                              src={svt.faceIcon}
                              className="fgo-swap-avatar"
                              fallback={
                                <div className="fgo-swap-avatar grid place-items-center bg-slate-700 text-sm font-bold">
                                  {i + 4}
                                </div>
                              }
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-bold">
                                {svt.name || t('skill.servant', { number: i + 4 })}
                              </div>
                              {svt.isSupport && (
                                <span className="text-[11px] font-semibold text-amber-300">
                                  {t('formation.support')}
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex justify-center gap-3 pt-1">
                    <button
                      type="button"
                      className="fgo-tool-btn"
                      onClick={() => setSwapOpen(false)}
                    >
                      {t('skill.cancel')}
                    </button>
                    <button
                      type="button"
                      className="fgo-mc-swap-pill px-6 py-2"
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
          <div className="fgo-overlay-backdrop">
            <section
              className="fgo-overlay-panel"
              style={{ width: 'min(420px, 92vw)' }}
              role="alertdialog"
              aria-label={t('skill.reset')}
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
