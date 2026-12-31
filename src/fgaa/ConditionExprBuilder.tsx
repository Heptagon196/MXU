import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import {
  ArrowLeftRight,
  Check,
  Clock,
  Crosshair,
  Layers,
  Pencil,
  Repeat,
  Sparkles,
  Zap,
} from 'lucide-react';
import { CheckboxInput } from '@/components/FormControls';
import {
  LogicExprEditor,
  type LogicExprEditorLabels,
} from '@/components/ui/LogicExprEditor';
import {
  createDefaultBooleanSymbols,
  insertOperandsIntoLogicTokens,
  parseLogicTokens,
  type LogicExprToken,
  type LogicParseErrorCode,
} from '@/components/ui/logicExpression';
import type {
  AtomicCondition,
  ComparisonOp,
  ConditionExpr,
  MemberRef,
} from './conditionalBattle';
import {
  COMPARISON_OPS,
  P0_SUBJECTS,
  P0_SUBJECT_ATTRIBUTES,
  conditionContainsQuantifier,
  conditionExprToLogicTokens,
  createDefaultP0Condition,
  decodeMemberRef,
  encodeMemberRef,
  formatConditionReadable,
  logicAstToConditionExpr,
  type ConditionalFormatContext,
  type ConditionalFormatT,
  type P0Subject,
} from './conditionalBattleEditor';
import { FgoAssetImage } from './FgoAssetImage';
export interface MemberOption {
  value: string;
  label: string;
  group: 'front' | 'slot' | 'special';
  icon?: string | null;
}

const COMPACT_SELECT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 transition-colors';

const COMPACT_INPUT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-secondary px-2 py-0.5 text-xs text-text-primary focus:outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 disabled:cursor-not-allowed transition-colors';


export interface ConditionQuickTemplate {
  id: 'main_cards_gte_2' | 'main_np_usable' | 'current_wave_3' | 'enemies_lte_1';
  labelKey: string;
  labelParams?: Record<string, string | number>;
  condition: AtomicCondition;
}

export function buildConditionQuickTemplates(maxWaves = 3): ConditionQuickTemplate[] {
  const targetWave = Math.min(3, Math.max(1, maxWaves));
  return [
    {
      id: 'main_cards_gte_2',
      labelKey: 'conditionalBattle.logicEditor.templates.mainCardsGte2',
      condition: {
        kind: 'atomic',
        subject: 'command_cards',
        attribute: 'usable',
        member: { kind: 'frontSlot', slot: 1 },
        op: 'gte',
        value: 2,
      },
    },
    {
      id: 'main_np_usable',
      labelKey: 'conditionalBattle.logicEditor.templates.mainNpUsable',
      condition: {
        kind: 'atomic',
        subject: 'np',
        attribute: 'memberNpUsable',
        member: { kind: 'frontSlot', slot: 1 },
        op: 'eq',
        value: true,
      },
    },
    {
      id: 'current_wave_3',
      labelKey: 'conditionalBattle.logicEditor.templates.currentWave3',
      labelParams: { wave: targetWave },
      condition: {
        kind: 'atomic',
        subject: 'battle_progress',
        attribute: 'wave',
        op: 'eq',
        value: targetWave,
      },
    },
    {
      id: 'enemies_lte_1',
      labelKey: 'conditionalBattle.logicEditor.templates.enemiesLte1',
      condition: {
        kind: 'atomic',
        subject: 'enemy_roster',
        attribute: 'remainingCount',
        op: 'lte',
        value: 1,
      },
    },
  ];
}

function MemberRefSelect({
  value,
  options,
  t,
  allowEmpty = false,
  emptyLabel,
  ariaLabel,
  className,
  onChange,
}: {
  value: MemberRef | null | undefined;
  options: MemberOption[];
  t: ConditionalFormatT;
  allowEmpty?: boolean;
  emptyLabel?: string;
  ariaLabel: string;
  className?: string;
  onChange(next: MemberRef | null): void;
}) {
  const encoded = encodeMemberRef(value);
  const hasCurrent = encoded !== '' && options.some((o) => o.value === encoded);
  const trackServantOptions = options.filter((o) => o.group === 'slot' || o.group === 'special');
  const fixedFrontOptions = options.filter((o) => o.group === 'front');
  return (
    <select
      aria-label={ariaLabel}
      value={encoded}
      onChange={(e) => onChange(decodeMemberRef(e.target.value))}
      className={clsx(COMPACT_SELECT_CLASS, 'max-w-full min-w-0', className)}
    >
      {allowEmpty && <option value="">{emptyLabel ?? '—'}</option>}
      {encoded !== '' && !hasCurrent && <option value={encoded}>{encoded}</option>}
      {trackServantOptions.length > 0 && (
        <optgroup label={t('conditionalBattle.member.groupTrackServant')}>
          {trackServantOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </optgroup>
      )}
      {fixedFrontOptions.length > 0 && (
        <optgroup label={t('conditionalBattle.member.groupFixedFrontSlot')}>
          {fixedFrontOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

function BooleanTogglePills({
  value,
  t,
  onChange,
}: {
  value: boolean;
  t: ConditionalFormatT;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="inline-flex rounded-xl border border-border bg-bg-primary p-0.5">
      {([true, false] as const).map((boolVal) => {
        const active = value === boolVal;
        return (
          <button
            key={String(boolVal)}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(boolVal)}
            className={clsx(
              'min-h-[34px] sm:min-h-[30px] rounded-lg px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              active
                ? 'accent-action'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            )}
          >
            {boolVal ? t('conditionalBattle.logic.yes') : t('conditionalBattle.logic.no')}
          </button>
        );
      })}
    </div>
  );
}

function AtomicSentenceEditor({
  atomic,
  memberOptions,
  advancedMode,
  maxWaves = 3,
  t,
  onChange,
}: {
  atomic: AtomicCondition;
  memberOptions: MemberOption[];
  advancedMode: boolean;
  maxWaves?: number;
  t: ConditionalFormatT;
  onChange(next: AtomicCondition): void;
}) {
  const isP0Subject = P0_SUBJECTS.includes(atomic.subject as P0Subject);
  const subject: P0Subject = isP0Subject ? (atomic.subject as P0Subject) : 'command_cards';
  const attrList = P0_SUBJECT_ATTRIBUTES[subject];
  const spec = attrList.find((a) => a.attribute === atomic.attribute) ?? attrList[0];

  const patchAtomic = (patch: Partial<AtomicCondition>) => {
    const next = structuredClone(atomic);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    onChange(next);
  };

  const switchSubject = (nextSub: P0Subject) => {
    const first = P0_SUBJECT_ATTRIBUTES[nextSub][0];
    const next: AtomicCondition = {
      kind: 'atomic',
      subject: nextSub,
      attribute: first.attribute,
      op: first.defaultOp,
      value: first.defaultValue,
    };
    if (first.usesMember) {
      next.member = atomic.member ?? { kind: 'frontSlot', slot: 1 };
    }
    if (first.usesColor) next.color = atomic.color ?? 'quick';
    if (first.usesFrontSlot) next.frontSlot = 1;
    if (first.usesGroupId) next.groupId = 'group-1';
    if (first.usesBranchId) next.branchId = 'branch-1';
    if (first.usesActionId) next.actionId = 'skill-1';
    onChange(next);
  };

  const switchAttribute = (attrName: string, extra?: Partial<AtomicCondition>) => {
    const chosen = attrList.find((a) => a.attribute === attrName);
    if (!chosen) return;
    const next: AtomicCondition = {
      kind: 'atomic',
      subject,
      attribute: chosen.attribute,
      op: chosen.defaultOp,
      value: chosen.defaultValue,
    };
    if (chosen.usesMember) {
      next.member = atomic.member ?? { kind: 'frontSlot', slot: 1 };
    }
    if (chosen.usesColor) next.color = extra?.color ?? atomic.color ?? 'quick';
    if (chosen.attribute === 'critCards') {
      next.minCritRate = typeof atomic.minCritRate === 'number' ? atomic.minCritRate : 80;
    }
    if (chosen.attribute === 'canBraveChain') {
      next.includeNp = atomic.includeNp !== false;
    }
    if (chosen.usesFrontSlot) next.frontSlot = atomic.frontSlot ?? 1;
    if (chosen.usesGroupId) next.groupId = atomic.groupId ?? 'group-1';
    if (chosen.usesBranchId) next.branchId = atomic.branchId ?? 'branch-1';
    if (chosen.usesActionId) next.actionId = atomic.actionId ?? 'skill-1';
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) next[k] = v;
      }
    }
    onChange(next);
  };

  const categories: Array<{ key: P0Subject; icon: typeof Layers; label: string }> = [
    { key: 'command_cards', icon: Layers, label: t('conditionalBattle.subjects.command_cards') },
    { key: 'np', icon: Zap, label: t('conditionalBattle.subjects.np') },
    {
      key: 'battle_progress',
      icon: Clock,
      label: t('conditionalBattle.subjects.battle_progress'),
    },
    { key: 'ally_roster', icon: ArrowLeftRight, label: t('conditionalBattle.subjects.ally_roster') },
    { key: 'enemy_roster', icon: Crosshair, label: t('conditionalBattle.subjects.enemy_roster') },
    ...(advancedMode || subject === 'execution_log'
      ? [
          {
            key: 'execution_log' as const,
            icon: Repeat,
            label: t('conditionalBattle.subjects.execution_log'),
          },
        ]
      : []),
  ];

  const selectedMemberOption = memberOptions.find(
    (opt) => opt.value === encodeMemberRef(atomic.member),
  );

  const numericVal = typeof atomic.value === 'number' ? atomic.value : 0;

  return (
    <div className="space-y-2.5 min-w-0">
      {/* Category Pill Switcher */}
      <div className="flex flex-wrap items-center gap-1.5">
        {categories.map(({ key, icon: CatIcon, label }) => {
          const active = subject === key;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => switchSubject(key)}
              className={clsx(
                'inline-flex min-h-[34px] sm:min-h-[30px] items-center gap-1.5 rounded-full border px-2.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                active
                  ? 'accent-action border-transparent'
                  : 'border-border bg-bg-primary text-text-secondary hover:border-accent/40 hover:bg-bg-hover hover:text-text-primary',
              )}
            >
              <CatIcon className="h-3.5 w-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* Category 1: Command Cards (Fill-in-the-blank sentence + 0..5 slider) */}
      {subject === 'command_cards' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {(spec.usesMember ||
              atomic.attribute === 'critCards' ||
              atomic.attribute === 'canBraveChain') && (
              <div className="inline-flex min-w-0 items-center gap-1.5">
                {selectedMemberOption?.icon && (
                  <FgoAssetImage
                    src={selectedMemberOption.icon}
                    className="h-7 w-7 shrink-0 rounded-lg border border-border object-cover"
                  />
                )}
                <MemberRefSelect
                  ariaLabel={t('formation.workspace.turns.memberRef')}
                  value={atomic.member}
                  options={memberOptions}
                  t={t}
                  allowEmpty
                  emptyLabel={t('conditionalBattle.member.any')}
                  onChange={(member) => {
                    const next = { ...atomic };
                    if (member) next.member = member;
                    else delete next.member;
                    onChange(next);
                  }}
                />
              </div>
            )}

            <select
              aria-label={t('formation.workspace.turns.attribute')}
              value={
                atomic.attribute === 'nonColor' &&
                (atomic.color === 'buster' || atomic.color === 'arts' || atomic.color === 'quick')
                  ? `nonColor:${atomic.color}`
                  : atomic.attribute
              }
              className={COMPACT_SELECT_CLASS}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw.startsWith('nonColor:')) {
                  const excluded = raw.slice('nonColor:'.length) as 'buster' | 'arts' | 'quick';
                  switchAttribute('nonColor', { color: excluded });
                } else {
                  switchAttribute(raw);
                }
              }}
            >
              <option value="usable">{t('conditionalBattle.attrs.usable')}</option>
              <option value="total">{t('conditionalBattle.attrs.total')}</option>
              <option value="buster">{t('conditionalBattle.attrs.buster')}</option>
              <option value="arts">{t('conditionalBattle.attrs.arts')}</option>
              <option value="quick">{t('conditionalBattle.attrs.quick')}</option>
              <option value="nonColor:buster">
                {t('conditionalBattle.card.nonColor', {
                  color: t('conditionalBattle.card.buster'),
                })}
              </option>
              <option value="nonColor:arts">
                {t('conditionalBattle.card.nonColor', {
                  color: t('conditionalBattle.card.arts'),
                })}
              </option>
              <option value="nonColor:quick">
                {t('conditionalBattle.card.nonColor', {
                  color: t('conditionalBattle.card.quick'),
                })}
              </option>
              <option value="effective">{t('conditionalBattle.attrs.effective')}</option>
              <option value="critCards">{t('conditionalBattle.attrs.critCards')}</option>
              <option value="canBraveChain">{t('conditionalBattle.attrs.canBraveChain')}</option>
              <option value="canColorChain">{t('conditionalBattle.attrs.canColorChain')}</option>
              {(advancedMode ||
                atomic.attribute === 'immobilized' ||
                atomic.attribute === 'sameServantChain' ||
                atomic.attribute === 'colorChain') && (
                <>
                  <option value="immobilized">{t('conditionalBattle.attrs.immobilized')}</option>
                  <option value="sameServantChain">
                    {t('conditionalBattle.attrs.sameServantChain')}
                  </option>
                  <option value="colorChain">{t('conditionalBattle.attrs.colorChain')}</option>
                </>
              )}
            </select>

            {(atomic.attribute === 'critCards' || atomic.attribute === 'canColorChain') ? (
              <select
                aria-label={t('formation.workspace.turns.cardColor')}
                value={
                  atomic.color === 'buster' || atomic.color === 'arts' || atomic.color === 'quick'
                    ? atomic.color
                    : ''
                }
                className={COMPACT_SELECT_CLASS}
                onChange={(e) => {
                  const val = e.target.value;
                  patchAtomic({
                    color:
                      val === 'buster' || val === 'arts' || val === 'quick' ? val : undefined,
                  });
                }}
              >
                <option value="">{t('conditionalBattle.cardPick.anyColor')}</option>
                <option value="buster">{t('conditionalBattle.card.buster')}</option>
                <option value="arts">{t('conditionalBattle.card.arts')}</option>
                <option value="quick">{t('conditionalBattle.card.quick')}</option>
              </select>
            ) : spec.usesColor && atomic.attribute !== 'nonColor' ? (
              <select
                aria-label={t('formation.workspace.turns.cardColor')}
                value={atomic.color ?? 'quick'}
                className={COMPACT_SELECT_CLASS}
                onChange={(e) =>
                  patchAtomic({ color: e.target.value as 'buster' | 'arts' | 'quick' })
                }
              >
                <option value="buster">{t('conditionalBattle.card.buster')}</option>
                <option value="arts">{t('conditionalBattle.card.arts')}</option>
                <option value="quick">{t('conditionalBattle.card.quick')}</option>
              </select>
            ) : null}
          </div>

          {atomic.attribute === 'critCards' && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-bg-primary/70 px-2.5 py-2">
              <span className="shrink-0 text-xs font-medium text-text-secondary">
                {t('conditionalBattle.cardPick.minCritRate')}
              </span>
              <span className="inline-flex h-7 min-w-[44px] items-center justify-center rounded-lg bg-accent/12 px-2 font-mono tabular-nums text-xs font-bold text-accent">
                {typeof atomic.minCritRate === 'number' ? atomic.minCritRate : 80}%
              </span>
              <input
                type="range"
                min={0}
                max={100}
                step={10}
                aria-label={t('conditionalBattle.cardPick.minCritRate')}
                value={Math.max(
                  0,
                  Math.min(100, typeof atomic.minCritRate === 'number' ? atomic.minCritRate : 80),
                )}
                onChange={(e) => patchAtomic({ minCritRate: Number(e.target.value) })}
                className="h-2 min-w-[96px] flex-1 cursor-pointer accent-accent"
              />
            </div>
          )}

          {spec.valueType === 'boolean' ? (
            <div className="flex flex-wrap items-center gap-2.5">
              {atomic.attribute === 'canBraveChain' && (
                <label className="inline-flex min-h-[34px] sm:min-h-[30px] cursor-pointer items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-2.5 text-xs font-medium text-text-primary">
                  <CheckboxInput
                    checked={atomic.includeNp !== false}
                    onChange={(e) => patchAtomic({ includeNp: e.target.checked })}
                  />
                  <span>{t('conditionalBattle.cardPick.includeNp')}</span>
                </label>
              )}
              <BooleanTogglePills
                value={Boolean(atomic.value)}
                t={t}
                onChange={(val) => patchAtomic({ op: 'eq', value: val })}
              />
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-bg-primary/70 px-2.5 py-2">
              <select
                aria-label={t('formation.workspace.turns.operator')}
                value={atomic.op}
                className={clsx(COMPACT_SELECT_CLASS, 'w-auto')}
                onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
              >
                {COMPARISON_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`conditionalBattle.op.${op}`)}
                  </option>
                ))}
              </select>

              <span className="inline-flex h-7 min-w-[28px] items-center justify-center rounded-lg bg-accent/12 px-2 font-mono tabular-nums text-sm font-bold text-accent">
                {numericVal}
              </span>

              <input
                type="range"
                min={0}
                max={5}
                step={1}
                aria-label={t('formation.workspace.turns.value')}
                value={Math.max(0, Math.min(5, numericVal))}
                onChange={(e) => patchAtomic({ value: Number(e.target.value) })}
                className="h-2 min-w-[96px] flex-1 cursor-pointer accent-accent"
              />

              {atomic.op === 'between' && (
                <div className="inline-flex items-center gap-1">
                  <span className="text-xs text-text-muted">~</span>
                  <input
                    type="number"
                    min={0}
                    max={5}
                    aria-label={t('formation.workspace.turns.valueMax')}
                    className={clsx(COMPACT_INPUT_CLASS, 'w-14 font-mono text-center')}
                    value={typeof atomic.valueMax === 'number' ? atomic.valueMax : 5}
                    onChange={(e) => patchAtomic({ valueMax: Number(e.target.value) || 0 })}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Category 2: NP Readiness */}
      {subject === 'np' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                'memberNpUsable',
                'usableNpCount',
                ...(advancedMode || atomic.attribute === 'canChainOrderedNp'
                  ? (['canChainOrderedNp'] as const)
                  : []),
              ] as const
            ).map((attr) => {
              const active = atomic.attribute === attr;
              return (
                <button
                  key={attr}
                  type="button"
                  aria-pressed={active}
                  onClick={() => switchAttribute(attr)}
                  className={clsx(
                    'min-h-[34px] sm:min-h-[30px] rounded-lg border px-2.5 text-xs font-medium transition-colors',
                    active
                      ? 'border-accent/50 bg-accent/12 text-accent font-semibold'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                  )}
                >
                  {t(`conditionalBattle.attrs.${attr}`)}
                </button>
              );
            })}
          </div>

          {atomic.attribute === 'memberNpUsable' ? (
            <div className="flex flex-wrap items-center gap-2">
              {selectedMemberOption?.icon && (
                <FgoAssetImage
                  src={selectedMemberOption.icon}
                  className="h-7 w-7 shrink-0 rounded-lg border border-border object-cover"
                />
              )}
              <MemberRefSelect
                ariaLabel={t('formation.workspace.turns.memberRef')}
                value={atomic.member}
                options={memberOptions}
                t={t}
                onChange={(member) => {
                  if (!member) return;
                  patchAtomic({ member });
                }}
              />
              <BooleanTogglePills
                value={Boolean(atomic.value)}
                t={t}
                onChange={(val) => patchAtomic({ op: 'eq', value: val })}
              />
            </div>
          ) : atomic.attribute === 'usableNpCount' ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-bg-primary/70 px-2.5 py-2">
              <select
                aria-label={t('formation.workspace.turns.operator')}
                value={atomic.op}
                className={clsx(COMPACT_SELECT_CLASS, 'w-auto')}
                onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
              >
                {COMPARISON_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`conditionalBattle.op.${op}`)}
                  </option>
                ))}
              </select>
              <span className="inline-flex h-7 min-w-[28px] items-center justify-center rounded-lg bg-accent/12 px-2 font-mono tabular-nums text-sm font-bold text-accent">
                {numericVal}
              </span>
              <input
                type="range"
                min={0}
                max={3}
                step={1}
                aria-label={t('formation.workspace.turns.value')}
                value={Math.max(0, Math.min(3, numericVal))}
                onChange={(e) => patchAtomic({ value: Number(e.target.value) })}
                className="h-2 min-w-[84px] flex-1 cursor-pointer accent-accent"
              />
            </div>
          ) : (
            <BooleanTogglePills
              value={Boolean(atomic.value)}
              t={t}
              onChange={(val) => patchAtomic({ op: 'eq', value: val })}
            />
          )}
        </div>
      )}

      {/* Category 3: Battle Progress (Wave / Total Waves / Turn) */}
      {subject === 'battle_progress' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                'wave',
                'totalWaves',
                'waveTurn',
                'totalTurn',
                ...(advancedMode ||
                atomic.attribute === 'justChangedWave' ||
                atomic.attribute === 'stillInPrevWave' ||
                atomic.attribute === 'followUpTurn'
                  ? (['justChangedWave', 'stillInPrevWave', 'followUpTurn'] as const)
                  : []),
              ] as const
            ).map((attr) => {
              const active = atomic.attribute === attr;
              return (
                <button
                  key={attr}
                  type="button"
                  aria-pressed={active}
                  onClick={() => switchAttribute(attr)}
                  className={clsx(
                    'min-h-[34px] sm:min-h-[30px] rounded-lg border px-2.5 text-xs font-medium transition-colors',
                    active
                      ? 'border-accent/50 bg-accent/12 text-accent font-semibold'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                  )}
                >
                  {t(`conditionalBattle.attrs.${attr}`)}
                </button>
              );
            })}
          </div>

          {spec.valueType === 'boolean' ? (
            <BooleanTogglePills
              value={Boolean(atomic.value)}
              t={t}
              onChange={(val) => patchAtomic({ op: 'eq', value: val })}
            />
          ) : atomic.attribute === 'wave' || atomic.attribute === 'totalWaves' ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-bg-primary/70 px-2.5 py-2">
              <select
                aria-label={t('formation.workspace.turns.operator')}
                value={atomic.op}
                className={clsx(COMPACT_SELECT_CLASS, 'w-auto')}
                onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
              >
                {COMPARISON_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`conditionalBattle.op.${op}`)}
                  </option>
                ))}
              </select>
              <span className="inline-flex h-7 min-w-[28px] items-center justify-center rounded-lg bg-accent/12 px-2 font-mono tabular-nums text-sm font-bold text-accent">
                {Math.max(1, numericVal || 1)}
              </span>
              <input
                type="range"
                min={1}
                max={
                  atomic.attribute === 'wave'
                    ? Math.max(1, maxWaves)
                    : Math.max(9, maxWaves)
                }
                step={1}
                aria-label={t('formation.workspace.turns.value')}
                value={Math.max(
                  1,
                  Math.min(
                    atomic.attribute === 'wave'
                      ? Math.max(1, maxWaves)
                      : Math.max(9, maxWaves),
                    numericVal || 1,
                  ),
                )}
                onChange={(e) => patchAtomic({ value: Number(e.target.value) })}
                className="h-2 min-w-[96px] flex-1 cursor-pointer accent-accent"
              />
              {atomic.op === 'between' && (
                <>
                  <span className="text-xs text-text-muted">~</span>
                  <input
                    type="number"
                    min={1}
                    max={atomic.attribute === 'wave' ? Math.max(1, maxWaves) : 15}
                    aria-label={t('formation.workspace.turns.valueMax')}
                    className={clsx(COMPACT_INPUT_CLASS, 'w-16 font-mono text-center')}
                    value={typeof atomic.valueMax === 'number' ? atomic.valueMax : Math.max(1, numericVal || 1)}
                    onChange={(e) =>
                      patchAtomic({ valueMax: Math.max(1, Number(e.target.value) || 1) })
                    }
                  />
                </>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-bg-primary/70 px-2.5 py-2">
              <select
                aria-label={t('formation.workspace.turns.operator')}
                value={atomic.op}
                className={clsx(COMPACT_SELECT_CLASS, 'w-auto')}
                onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
              >
                {COMPARISON_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`conditionalBattle.op.${op}`)}
                  </option>
                ))}
              </select>
              <input
                type="range"
                min={1}
                max={12}
                step={1}
                aria-label={t('formation.workspace.turns.value')}
                value={Math.max(1, Math.min(12, numericVal || 1))}
                onChange={(e) => patchAtomic({ value: Number(e.target.value) })}
                className="h-2 min-w-[96px] flex-1 cursor-pointer accent-accent"
              />
              <input
                type="number"
                min={1}
                max={99}
                aria-label={t('formation.workspace.turns.value')}
                className={clsx(COMPACT_INPUT_CLASS, 'w-16 font-mono text-center')}
                value={numericVal}
                onChange={(e) => patchAtomic({ value: Math.max(1, Number(e.target.value) || 1) })}
              />
              {atomic.op === 'between' && (
                <>
                  <span className="text-xs text-text-muted">~</span>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    aria-label={t('formation.workspace.turns.valueMax')}
                    className={clsx(COMPACT_INPUT_CLASS, 'w-16 font-mono text-center')}
                    value={typeof atomic.valueMax === 'number' ? atomic.valueMax : numericVal}
                    onChange={(e) =>
                      patchAtomic({ valueMax: Math.max(1, Number(e.target.value) || 1) })
                    }
                  />
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Category 4: Ally Roster / Position */}
      {subject === 'ally_roster' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                'memberOnFrontline',
                'slotOf',
                'orderChanged',
                'isSupport',
                ...(advancedMode ||
                atomic.attribute === 'memberAtSlot' ||
                atomic.attribute === 'backlineAvailable'
                  ? (['memberAtSlot', 'backlineAvailable'] as const)
                  : []),
              ] as const
            ).map((attr) => {
              const active = atomic.attribute === attr;
              return (
                <button
                  key={attr}
                  type="button"
                  aria-pressed={active}
                  onClick={() => switchAttribute(attr)}
                  className={clsx(
                    'min-h-[34px] sm:min-h-[30px] rounded-lg border px-2.5 text-xs font-medium transition-colors',
                    active
                      ? 'border-accent/50 bg-accent/12 text-accent font-semibold'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                  )}
                >
                  {t(`conditionalBattle.attrs.${attr}`)}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {spec.usesMember && (
              <>
                {selectedMemberOption?.icon && (
                  <FgoAssetImage
                    src={selectedMemberOption.icon}
                    className="h-7 w-7 shrink-0 rounded-lg border border-border object-cover"
                  />
                )}
                <MemberRefSelect
                  ariaLabel={t('formation.workspace.turns.memberRef')}
                  value={atomic.member}
                  options={memberOptions}
                  t={t}
                  onChange={(member) => {
                    if (!member) return;
                    patchAtomic({ member });
                  }}
                />
              </>
            )}

            {spec.usesFrontSlot && (
              <div className="inline-flex rounded-xl border border-border bg-bg-primary p-0.5">
                {([1, 2, 3] as const).map((slot) => {
                  const active = (atomic.frontSlot ?? 1) === slot;
                  return (
                    <button
                      key={slot}
                      type="button"
                      aria-pressed={active}
                      onClick={() => patchAtomic({ frontSlot: slot })}
                      className={clsx(
                        'min-h-[34px] sm:min-h-[30px] rounded-lg px-2.5 text-xs font-semibold',
                        active ? 'accent-action' : 'text-text-secondary hover:bg-bg-hover',
                      )}
                    >
                      {t('conditionalBattle.flow.slotFront', { slot })}
                    </button>
                  );
                })}
              </div>
            )}

            {atomic.attribute === 'slotOf' ? (
              <>
                <select
                  aria-label={t('formation.workspace.turns.operator')}
                  value={atomic.op}
                  className={COMPACT_SELECT_CLASS}
                  onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
                >
                  {COMPARISON_OPS.map((op) => (
                    <option key={op} value={op}>
                      {t(`conditionalBattle.op.${op}`)}
                    </option>
                  ))}
                </select>
                <div className="inline-flex items-center gap-1">
                  {([1, 2, 3] as const).map((slotNum) => {
                    const active = numericVal === slotNum;
                    return (
                      <button
                        key={slotNum}
                        type="button"
                        aria-pressed={active}
                        onClick={() => patchAtomic({ value: slotNum })}
                        className={clsx(
                          'inline-flex min-h-[34px] sm:min-h-[30px] items-center rounded-lg border px-2.5 text-xs font-semibold transition-colors',
                          active
                            ? 'accent-action border-transparent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                        )}
                      >
                        #{slotNum}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : spec.valueType === 'boolean' ? (
              <BooleanTogglePills
                value={Boolean(atomic.value)}
                t={t}
                onChange={(val) => patchAtomic({ op: 'eq', value: val })}
              />
            ) : (
              <input
                type="text"
                aria-label={t('formation.workspace.turns.value')}
                className={clsx(COMPACT_INPUT_CLASS, 'w-28 font-mono')}
                value={typeof atomic.value === 'string' ? atomic.value : ''}
                onChange={(e) => patchAtomic({ value: e.target.value })}
              />
            )}
          </div>
        </div>
      )}

      {/* Category 5: Enemy Roster */}
      {subject === 'enemy_roster' && (() => {
        const maxEnemyCount = atomic.attribute === 'visibleCount' ? 6 : 12;
        const clampedEnemyVal = Math.max(0, Math.min(maxEnemyCount, numericVal));
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <select
                aria-label={t('formation.workspace.turns.attribute')}
                value={
                  atomic.attribute === 'visibleCount' || atomic.attribute === 'unspawnedCount'
                    ? atomic.attribute
                    : 'remainingCount'
                }
                className={COMPACT_SELECT_CLASS}
                onChange={(e) => switchAttribute(e.target.value)}
              >
                <option value="remainingCount">
                  {t('conditionalBattle.attrs.remainingCount')}
                </option>
                <option value="visibleCount">
                  {t('conditionalBattle.attrs.visibleCount')}
                </option>
                <option value="unspawnedCount">
                  {t('conditionalBattle.attrs.unspawnedCount')}
                </option>
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-bg-primary/70 px-2.5 py-2">
              <select
                aria-label={t('formation.workspace.turns.operator')}
                value={atomic.op}
                className={clsx(COMPACT_SELECT_CLASS, 'w-auto')}
                onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
              >
                {COMPARISON_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`conditionalBattle.op.${op}`)}
                  </option>
                ))}
              </select>

              <span className="inline-flex h-7 min-w-[28px] items-center justify-center rounded-lg bg-accent/12 px-2 font-mono tabular-nums text-sm font-bold text-accent">
                {clampedEnemyVal}
              </span>

              <input
                type="range"
                min={0}
                max={maxEnemyCount}
                step={1}
                aria-label={t('formation.workspace.turns.value')}
                value={clampedEnemyVal}
                onChange={(e) => patchAtomic({ value: Number(e.target.value) })}
                className="h-2 min-w-[96px] flex-1 cursor-pointer accent-accent"
              />

              {atomic.op === 'between' && (
                <div className="inline-flex items-center gap-1">
                  <span className="text-xs text-text-muted">~</span>
                  <input
                    type="number"
                    min={0}
                    max={maxEnemyCount}
                    aria-label={t('formation.workspace.turns.valueMax')}
                    className={clsx(COMPACT_INPUT_CLASS, 'w-14 font-mono text-center')}
                    value={typeof atomic.valueMax === 'number' ? atomic.valueMax : maxEnemyCount}
                    onChange={(e) =>
                      patchAtomic({ valueMax: Math.max(0, Number(e.target.value) || 0) })
                    }
                  />
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Category 6: Execution Log (Advanced) */}
      {subject === 'execution_log' && (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={t('formation.workspace.turns.attribute')}
            value={atomic.attribute}
            className={COMPACT_SELECT_CLASS}
            onChange={(e) => switchAttribute(e.target.value)}
          >
            {attrList.map((a) => (
              <option key={a.attribute} value={a.attribute}>
                {t(`conditionalBattle.attrs.${a.attribute}`)}
              </option>
            ))}
          </select>

          {spec.usesGroupId && (
            <input
              type="text"
              aria-label={t('formationTurnAria.groupId')}
              value={atomic.groupId ?? ''}
              placeholder={t('formationTurnAria.groupIdPlaceholder')}
              className={clsx(COMPACT_INPUT_CLASS, 'w-28')}
              onChange={(e) => patchAtomic({ groupId: e.target.value })}
            />
          )}
          {spec.usesBranchId && (
            <input
              type="text"
              aria-label={t('formationTurnAria.branchId')}
              value={atomic.branchId ?? ''}
              placeholder={t('formationTurnAria.branchIdPlaceholder')}
              className={clsx(COMPACT_INPUT_CLASS, 'w-28')}
              onChange={(e) => patchAtomic({ branchId: e.target.value })}
            />
          )}
          {spec.usesActionId && (
            <input
              type="text"
              aria-label={t('formationTurnAria.actionId')}
              value={atomic.actionId ?? ''}
              placeholder={t('formationTurnAria.actionIdPlaceholder')}
              className={clsx(COMPACT_INPUT_CLASS, 'w-28')}
              onChange={(e) => patchAtomic({ actionId: e.target.value })}
            />
          )}

          {spec.valueType === 'boolean' ? (
            <BooleanTogglePills
              value={Boolean(atomic.value)}
              t={t}
              onChange={(val) => patchAtomic({ op: 'eq', value: val })}
            />
          ) : spec.valueType === 'number' ? (
            <>
              <select
                aria-label={t('formation.workspace.turns.operator')}
                value={atomic.op}
                className={COMPACT_SELECT_CLASS}
                onChange={(e) => patchAtomic({ op: e.target.value as ComparisonOp })}
              >
                {COMPARISON_OPS.map((op) => (
                  <option key={op} value={op}>
                    {t(`conditionalBattle.op.${op}`)}
                  </option>
                ))}
              </select>
              <input
                type="number"
                aria-label={t('formation.workspace.turns.value')}
                className={clsx(COMPACT_INPUT_CLASS, 'w-16 font-mono text-center')}
                value={numericVal}
                onChange={(e) => patchAtomic({ value: Number(e.target.value) || 0 })}
              />
            </>
          ) : (
            <input
              type="text"
              aria-label={t('formation.workspace.turns.value')}
              className={clsx(COMPACT_INPUT_CLASS, 'w-28')}
              value={typeof atomic.value === 'string' ? atomic.value : ''}
              onChange={(e) => patchAtomic({ value: e.target.value })}
            />
          )}
        </div>
      )}
    </div>
  );
}

export function BranchLogicConditionEditor({
  condition,
  memberOptions,
  formatCtx,
  advancedMode,
  maxWaves = 3,
  compact = false,
  inspectorHost = null,
  inspectorActive = true,
  autoSelectFirst = false,
  onActivateInspector,
  onHasSelectedAtomChange,
  onChange,
}: {
  condition: ConditionExpr;
  memberOptions: MemberOption[];
  formatCtx: ConditionalFormatContext;
  advancedMode: boolean;
  maxWaves?: number;
  compact?: boolean;
  inspectorHost?: HTMLElement | null;
  inspectorActive?: boolean;
  autoSelectFirst?: boolean;
  onActivateInspector?: () => void;
  onHasSelectedAtomChange?: (hasSelected: boolean) => void;
  onChange(next: ConditionExpr): void;
}) {
  const { t } = formatCtx;

  const andLabel = t('conditionalBattle.logic.and');
  const orLabel = t('conditionalBattle.logic.or');
  const notLabel = t('conditionalBattle.logic.not', { expr: '' })
    .replace(/[()（）]/g, '')
    .trim();

  const symbols = useMemo(
    () =>
      createDefaultBooleanSymbols({
        and: andLabel,
        or: orLabel,
        not: notLabel,
        lparen: '(',
        rparen: ')',
      }),
    [andLabel, orLabel, notLabel],
  );

  const formatAtomLabel = useCallback(
    (atom: AtomicCondition) => formatConditionReadable(atom, formatCtx),
    [formatCtx],
  );

  const hasQuantifier = conditionContainsQuantifier(condition);

  const [tokens, setTokens] = useState<LogicExprToken<AtomicCondition>[]>(() =>
    hasQuantifier ? [] : conditionExprToLogicTokens(condition, formatAtomLabel),
  );
  const [cursor, setCursor] = useState<number>(() => tokens.length);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(() => {
    if (!autoSelectFirst || hasQuantifier) return null;
    const firstOperand = tokens.find((tok) => tok.kind === 'operand');
    return firstOperand?.id ?? null;
  });
  const autoSelectedRef = useRef(Boolean(selectedTokenId));
  const lastCommittedJsonRef = useRef<string>(JSON.stringify(condition));
  const chipPointerDownRef = useRef<{ x: number; y: number } | null>(null);

  // Clear local selection when another route takes ownership of the shared right-hand inspector
  useEffect(() => {
    if (inspectorHost && !inspectorActive) {
      setSelectedTokenId(null);
    }
  }, [inspectorHost, inspectorActive]);

  // In split desktop / compact-landscape mode, auto-select the first operand once so the right inspector opens ready to edit
  useEffect(() => {
    if (!inspectorHost || !inspectorActive || !autoSelectFirst) {
      autoSelectedRef.current = false;
      return;
    }
    if (autoSelectedRef.current || selectedTokenId) return;
    const firstOperand = tokens.find((tok) => tok.kind === 'operand');
    if (firstOperand) {
      autoSelectedRef.current = true;
      setSelectedTokenId(firstOperand.id);
    }
  }, [inspectorHost, inspectorActive, autoSelectFirst, selectedTokenId, tokens]);

  // Sync from external ConditionExpr changes (Undo/Redo, template load, external mutation)
  // without wiping mid-edit incomplete token sequences.
  const externalJson = JSON.stringify(condition);
  useEffect(() => {
    if (hasQuantifier) return;
    if (externalJson === lastCommittedJsonRef.current) return;
    lastCommittedJsonRef.current = externalJson;
    const rebuilt = conditionExprToLogicTokens(condition, formatAtomLabel);
    setTokens(rebuilt);
    setCursor(rebuilt.length);
    autoSelectedRef.current = false;
    setSelectedTokenId((prev) =>
      prev && rebuilt.some((tok) => tok.kind === 'operand' && tok.id === prev) ? prev : null,
    );
  }, [externalJson, condition, formatAtomLabel, hasQuantifier]);

  // Keep operand chip labels fresh when servant catalog loads or locale switches
  useEffect(() => {
    if (hasQuantifier) return;
    setTokens((prev) => {
      let changed = false;
      const next = prev.map((tok) => {
        if (tok.kind !== 'operand') return tok;
        const nextLabel = formatAtomLabel(tok.value);
        if (nextLabel === tok.label) return tok;
        changed = true;
        return { ...tok, label: nextLabel };
      });
      return changed ? next : prev;
    });
  }, [formatAtomLabel, hasQuantifier]);

  const parseResult = useMemo(() => parseLogicTokens(tokens, symbols), [tokens, symbols]);

  const commitTokens = useCallback(
    (nextTokens: LogicExprToken<AtomicCondition>[], nextCursor: number) => {
      setTokens(nextTokens);
      setCursor(nextCursor);
      setSelectedTokenId((prev) =>
        prev && nextTokens.some((tok) => tok.kind === 'operand' && tok.id === prev) ? prev : null,
      );
      const parsed = parseLogicTokens(nextTokens, symbols);
      if (parsed.ok && parsed.ast) {
        const nextExpr = logicAstToConditionExpr(parsed.ast);
        lastCommittedJsonRef.current = JSON.stringify(nextExpr);
        onChange(nextExpr);
      }
    },
    [symbols, onChange],
  );

  const insertAtomCondition = useCallback(
    (atom: AtomicCondition) => {
      const res = insertOperandsIntoLogicTokens(
        tokens,
        [{ label: formatAtomLabel(atom), value: atom }],
        {
          cursor,
          symbols,
          autoJoinSymbolKey: 'and',
        },
      );
      const inserted = res.tokens[res.cursor - 1];
      commitTokens(res.tokens, res.cursor);
      if (inserted?.kind === 'operand') {
        onActivateInspector?.();
        setSelectedTokenId(inserted.id);
      }
    },
    [tokens, cursor, symbols, formatAtomLabel, commitTokens, onActivateInspector],
  );

  const handleAddCondition = useCallback(() => {
    const atom = createDefaultP0Condition('command_cards');
    atom.member = { kind: 'frontSlot', slot: 1 };
    insertAtomCondition(atom);
  }, [insertAtomCondition]);

  const quickTemplates = useMemo(() => buildConditionQuickTemplates(maxWaves), [maxWaves]);

  const handleUpdateSelectedAtom = useCallback(
    (nextAtom: AtomicCondition) => {
      if (!selectedTokenId) return;
      const nextTokens = tokens.map((tok) =>
        tok.kind === 'operand' && tok.id === selectedTokenId
          ? { ...tok, value: nextAtom, label: formatAtomLabel(nextAtom) }
          : tok,
      );
      commitTokens(nextTokens, cursor);
    },
    [selectedTokenId, tokens, cursor, formatAtomLabel, commitTokens],
  );

  const editorLabels = useMemo<LogicExprEditorLabels>(
    () => ({
      formulaAriaLabel: t('conditionalBattle.logicEditor.formulaAriaLabel'),
      placeholder: t('conditionalBattle.logicEditor.placeholder'),
      addOperand: t('conditionalBattle.logicEditor.addCondition'),
      collapse: t('conditionalBattle.logicEditor.collapse'),
      expand: t('conditionalBattle.logicEditor.expand'),
      moveCursorLeft: t('conditionalBattle.logicEditor.moveCursorLeft'),
      moveCursorRight: t('conditionalBattle.logicEditor.moveCursorRight'),
      backspace: t('conditionalBattle.logicEditor.backspace'),
      clear: t('conditionalBattle.logicEditor.clear'),
      removeToken: (label: string) => t('conditionalBattle.logicEditor.removeToken', { label }),
      toggleSymbolHint: (current: string, target: string) =>
        t('conditionalBattle.logicEditor.toggleSymbolHint', { current, target }),
      dragSymbolHint: t('conditionalBattle.logicEditor.dragSymbolHint'),
      symbolSyntaxWarnHint: t('conditionalBattle.logicEditor.symbolSyntaxWarnHint'),
      dragToDelete: t('conditionalBattle.logicEditor.dragToDelete'),
      formatError: (code: LogicParseErrorCode) =>
        t(`conditionalBattle.logicEditor.errors.${code}`),
    }),
    [t],
  );

  if (hasQuantifier) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-secondary/70 px-3 py-2 text-xs text-text-secondary">
        <span className="min-w-0 break-words">{formatConditionReadable(condition, formatCtx)}</span>
      </div>
    );
  }

  const selectedOperand = selectedTokenId
    ? tokens.find(
        (tok): tok is Extract<LogicExprToken<AtomicCondition>, { kind: 'operand' }> =>
          tok.kind === 'operand' && tok.id === selectedTokenId,
      ) ?? null
    : null;

  useEffect(() => {
    if (inspectorHost && inspectorActive) {
      onHasSelectedAtomChange?.(Boolean(selectedOperand));
    }
  }, [inspectorHost, inspectorActive, selectedOperand, onHasSelectedAtomChange]);

  const atomEditorNode = selectedOperand ? (
    <div
      data-testid="conditional-atom-editor"
      className={clsx(
        'rounded-xl border border-accent/35 bg-bg-secondary/95',
        compact ? 'space-y-2 p-2.5' : 'space-y-2.5 p-3',
      )}
    >
      <div
        className={clsx(
          'flex flex-wrap items-center justify-between gap-2 border-b border-border/60',
          compact ? 'pb-1.5' : 'pb-2',
        )}
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold text-accent">
          <Pencil className="h-3.5 w-3.5 shrink-0" />
          <span>{t('conditionalBattle.logicEditor.editingChip')}</span>
        </div>
        <button
          type="button"
          onClick={() => setSelectedTokenId(null)}
          className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <Check className="h-3.5 w-3.5 text-accent" />
          <span>{t('conditionalBattle.logicEditor.doneEditingChip')}</span>
        </button>
      </div>

      <AtomicSentenceEditor
        atomic={selectedOperand.value}
        memberOptions={memberOptions}
        advancedMode={advancedMode}
        maxWaves={maxWaves}
        t={t}
        onChange={handleUpdateSelectedAtom}
      />
    </div>
  ) : null;

  return (
    <div className={clsx('min-w-0', compact ? 'space-y-1.5' : 'space-y-2')}>
      <LogicExprEditor<AtomicCondition>
        tokens={tokens}
        cursor={cursor}
        symbols={symbols}
        parseResult={parseResult}
        autoJoinSymbolKey="and"
        collapsible
        compact={compact}
        defaultExpanded={!compact && autoSelectFirst}
        onTokensChange={commitTokens}
        onCursorChange={setCursor}
        onAddOperand={handleAddCondition}
        leadingActions={
          <div
            role="group"
            data-testid="condition-quick-templates"
            aria-label={t('conditionalBattle.logicEditor.templatesLabel')}
            className="inline-flex flex-wrap items-center gap-1"
          >
            {quickTemplates.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                data-testid={`condition-template-${tpl.id}`}
                onClick={() => insertAtomCondition(structuredClone(tpl.condition))}
                className="inline-flex min-h-8 items-center gap-1 rounded-full border border-border bg-bg-primary px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Sparkles className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                <span>{t(tpl.labelKey, tpl.labelParams)}</span>
              </button>
            ))}
          </div>
        }
        onClear={() => {
          setSelectedTokenId(null);
          commitTokens([], 0);
        }}
        labels={editorLabels}
        renderOperand={(token) => {
          const isSelected = selectedTokenId === token.id && (!inspectorHost || inspectorActive);
          return (
            <button
              type="button"
              onPointerDown={(e) => {
                chipPointerDownRef.current = { x: e.clientX, y: e.clientY };
              }}
              onClick={(e) => {
                const down = chipPointerDownRef.current;
                chipPointerDownRef.current = null;
                if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 6) {
                  return;
                }
                if (inspectorHost) {
                  if (inspectorActive && selectedTokenId === token.id) {
                    setSelectedTokenId(null);
                  } else {
                    onActivateInspector?.();
                    setSelectedTokenId(token.id);
                  }
                } else {
                  setSelectedTokenId((prev) => (prev === token.id ? null : token.id));
                }
              }}
              className={clsx(
                'inline-flex max-w-full items-center gap-1 rounded px-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                isSelected
                  ? 'font-semibold text-accent underline decoration-accent/60 underline-offset-2'
                  : 'text-text-primary hover:text-accent',
              )}
            >
              <Pencil
                className={clsx(
                  'h-3 w-3 shrink-0',
                  isSelected ? 'text-accent' : 'text-text-muted',
                )}
              />
              <span className="truncate">{token.label}</span>
            </button>
          );
        }}
      />

      {atomEditorNode &&
        (inspectorHost
          ? inspectorActive
            ? createPortal(atomEditorNode, inspectorHost)
            : null
          : atomEditorNode)}
    </div>
  );
}
