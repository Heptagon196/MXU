import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  Filter,
  Layers,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { ModalDialog } from '@/components/ui/Modal';
import { useCompactLandscape } from './useCompactLandscape';
import type { MemberInstance } from './actionRoster';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import type { ChaldeaRegion } from './chaldeaConfig';
import type {
  CardChainGoal,
  CardPickDefault,
  CardPickRule,
  CardPickSelection,
  MemberRef,
  PickCardsInstruction,
} from './conditionalBattle';
import {
  buildEffectiveConditionalRoster,
  createDefaultCardPickRule,
  createDefaultCardPickSelection,
  createDefaultP0Condition,
  formatCardSlotReadable,
  type ConditionalFormatContext,
  type ConditionalFormatT,
} from './conditionalBattleEditor';
import { CardPickEditorPanel } from './CardPickEditorPanel';
import {
  BranchLogicConditionEditor,
  type MemberOption,
} from './ConditionExprBuilder';
import type { Formation } from './formation';
import type { PartySlotMeta } from './partyEditorConfig';

export interface CardPickProgramModalProps {
  open: boolean;
  onClose: () => void;
  initialProgram: PickCardsInstruction;
  formation?: Formation | null;
  slotMeta?: PartySlotMeta[] | null;
  entries?: Record<string, CatalogEntry>;
  region?: ChaldeaRegion;
  maxWaves?: number;
  zIndexClass?: string;
  onConfirm: (nextProgram: PickCardsInstruction) => void;
}

type SelectedTarget = { kind: 'rule'; ruleId: string } | { kind: 'default' };

const COMPACT_SELECT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 transition-colors';

const COMPACT_INPUT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-secondary px-2 py-0.5 text-xs text-text-primary focus:outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 disabled:cursor-not-allowed transition-colors';

const ICON_BTN_CLASS =
  'inline-flex h-8 w-8 sm:h-7 sm:w-7 shrink-0 items-center justify-center rounded-lg border border-transparent text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40';

const DESKTOP_SPLIT_QUERY = '(min-width: 768px)';

function matchesDesktopSplit(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(DESKTOP_SPLIT_QUERY).matches;
  }
  return window.innerWidth >= 768;
}

function useDesktopSplit(): boolean {
  const [wide, setWide] = useState<boolean>(matchesDesktopSplit);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setWide(matchesDesktopSplit());
    sync();
    const mql =
      typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP_SPLIT_QUERY) : null;
    mql?.addEventListener?.('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mql?.removeEventListener?.('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);
  return wide;
}

function normalizeProgram(program: PickCardsInstruction): PickCardsInstruction {
  const cloned = structuredClone(program);
  return {
    ...cloned,
    rules: Array.isArray(cloned.rules) ? cloned.rules : [],
    defaultPick: cloned.defaultPick ?? { kind: 'standard_auto' },
  };
}

export function CardPickProgramModal({
  open,
  onClose,
  initialProgram,
  formation,
  slotMeta,
  entries,
  region = 'cn',
  maxWaves = 3,
  zIndexClass = 'z-[1330]',
  onConfirm,
}: CardPickProgramModalProps) {
  const { t } = useTranslation('fgaa');
  const compactLandscape = useCompactLandscape();
  const desktopSplit = useDesktopSplit();
  const splitPane = compactLandscape || desktopSplit;
  const formatT: ConditionalFormatT = (key, options) => t(key, options);

  const [draft, setDraft] = useState<PickCardsInstruction>(() => normalizeProgram(initialProgram));
  const [cachedDefaultSelection, setCachedDefaultSelection] = useState<CardPickSelection>(() =>
    initialProgram.defaultPick.kind === 'pick'
      ? structuredClone(initialProgram.defaultPick.pick)
      : createDefaultCardPickSelection(),
  );
  const [selectedTarget, setSelectedTarget] = useState<SelectedTarget>(() => {
    const firstRule = initialProgram.rules?.[0];
    return firstRule ? { kind: 'rule', ruleId: firstRule.id } : { kind: 'default' };
  });
  const [activeInspectorRuleId, setActiveInspectorRuleId] = useState<string | null>(null);
  const [inspectorHost, setInspectorHost] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const nextDraft = normalizeProgram(initialProgram);
    setDraft(nextDraft);
    if (nextDraft.defaultPick.kind === 'pick') {
      setCachedDefaultSelection(structuredClone(nextDraft.defaultPick.pick));
    } else {
      setCachedDefaultSelection(createDefaultCardPickSelection());
    }
    const firstRule = nextDraft.rules?.[0];
    setSelectedTarget(firstRule ? { kind: 'rule', ruleId: firstRule.id } : { kind: 'default' });
    setActiveInspectorRuleId(firstRule?.when ? firstRule.id : null);
  }, [open, initialProgram]);

  // Lazy catalog fetch for servant avatars/names when `entries` is omitted
  const [fetchedEntries, setFetchedEntries] = useState<Record<string, CatalogEntry>>({});
  const svtSignature = useMemo(() => {
    if (!formation) return '';
    return [
      ...new Set(
        formation.slots
          .flatMap((s) => [s.svtId, s.transformId])
          .filter((id): id is number => typeof id === 'number' && id > 0),
      ),
    ].join(',');
  }, [formation]);

  useEffect(() => {
    if (!open || !svtSignature || !formation) return;
    const ids = svtSignature.split(',').map(Number);
    const missing = ids.filter(
      (id) => !(entries && `servant:${id}` in entries) && !(`servant:${id}` in fetchedEntries),
    );
    if (missing.length === 0) return;

    const controller = new AbortController();
    void queryChaldeaCatalog(
      { kind: 'servant', region, ids: missing, limit: 100 },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setFetchedEntries((prev) => ({
          ...prev,
          ...Object.fromEntries(res.entries.map((entry) => [`servant:${entry.id}`, entry])),
        }));
      })
      .catch(() => {
        // Best-effort servant avatar/name enrichment.
      });
    return () => controller.abort();
  }, [open, svtSignature, formation, region, entries, fetchedEntries]);

  const effectiveEntries = useMemo<Record<string, CatalogEntry>>(
    () => ({ ...fetchedEntries, ...(entries ?? {}) }),
    [fetchedEntries, entries],
  );

  const roster = useMemo(
    () => buildEffectiveConditionalRoster(formation, slotMeta),
    [formation, slotMeta],
  );
  const allMembers = useMemo(
    () => [...roster.frontline, ...roster.backline].filter((m): m is MemberInstance => m !== null),
    [roster],
  );

  const resolveServantEntryForMember = (
    member: MemberInstance | null | undefined,
  ): CatalogEntry | undefined => {
    if (!member?.svtId) return undefined;
    return effectiveEntries[`servant:${member.svtId}`];
  };

  const formatMemberShort = (member: MemberInstance | null | undefined): string => {
    if (!member) return t('formation.empty');
    const slotNum = member.initialSlot + 1;
    const entry = resolveServantEntryForMember(member);
    if (entry?.name) {
      return `#${slotNum} ${entry.name}${member.isSupport ? ` (${t('conditionalBattle.member.support')})` : ''}`;
    }
    if (member.svtId) {
      return `#${slotNum} ID ${member.svtId}${member.isSupport ? ` (${t('conditionalBattle.member.support')})` : ''}`;
    }
    return slotNum <= 3
      ? t('conditionalBattle.member.frontSlot', { slot: slotNum })
      : t('conditionalBattle.member.backSlot', { slot: slotNum });
  };

  const formatCtx: ConditionalFormatContext = useMemo(
    () => ({
      t: formatT,
      resolveMemberLabel: (ref: MemberRef) => {
        if (ref.kind === 'frontSlot') {
          const m = roster.frontline[ref.slot - 1];
          const entry = resolveServantEntryForMember(m);
          const base = t('conditionalBattle.member.frontSlot', { slot: ref.slot });
          return entry?.name ? `${base} · ${entry.name}` : base;
        }
        if (ref.kind === 'instance') {
          const m = allMembers.find((item) => item.instanceId === ref.instanceId);
          if (m) return formatMemberShort(m);
        }
        if (ref.kind === 'support') {
          const m = allMembers.find((item) => item.isSupport);
          const entry = resolveServantEntryForMember(m);
          return entry?.name
            ? `${t('conditionalBattle.member.support')} · ${entry.name}`
            : t('conditionalBattle.member.support');
        }
        return '';
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, roster, allMembers, effectiveEntries],
  );

  const memberOptions = useMemo<MemberOption[]>(() => {
    const opts: MemberOption[] = [];
    for (const slot of [1, 2, 3] as const) {
      const m = roster.frontline[slot - 1];
      const entry = resolveServantEntryForMember(m);
      const base = t('conditionalBattle.member.frontSlot', { slot });
      opts.push({
        value: `frontSlot:${slot}`,
        label: entry?.name ? `${base} · ${entry.name}` : base,
        group: 'front',
        icon: entry?.icon,
      });
    }
    for (const m of allMembers) {
      const entry = resolveServantEntryForMember(m);
      opts.push({
        value: `instance:${m.instanceId}`,
        label: formatMemberShort(m),
        group: 'slot',
        icon: entry?.icon,
      });
    }
    const supportMember = allMembers.find((m) => m.isSupport);
    const supportEntry = resolveServantEntryForMember(supportMember);
    opts.push({
      value: 'support',
      label: supportEntry?.name
        ? `${t('conditionalBattle.member.support')} · ${supportEntry.name}`
        : t('conditionalBattle.member.support'),
      group: 'special',
      icon: supportEntry?.icon,
    });
    return opts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roster, allMembers, effectiveEntries, t]);

  const rules = draft.rules ?? [];

  const chainGoalLabel = (goal: CardChainGoal | undefined): string | null => {
    if (!goal || goal === 'none') return null;
    switch (goal) {
      case 'brave_chain':
        return t('conditionalBattle.cardPick.chainGoalBrave');
      case 'color_chain':
        return t('conditionalBattle.cardPick.chainGoalColor');
      case 'mighty_chain':
        return t('conditionalBattle.cardPick.chainGoalMighty');
    }
  };

  const formatSelectionSummary = (selection: CardPickSelection): string => {
    const cardsText = selection.slots
      .map((slot) => formatCardSlotReadable(slot, formatCtx))
      .join(' / ');
    const goalText = chainGoalLabel(selection.chainGoal);
    return goalText ? `${cardsText} · ${goalText}` : cardsText;
  };

  const defaultModeLabel = (def: CardPickDefault): string => {
    switch (def.kind) {
      case 'pick':
        return t('conditionalBattle.cardPick.defaultPickCustom');
      case 'auto_max_damage':
        return t('conditionalBattle.cardPick.defaultPickAutoMaxDamage');
      case 'standard_auto':
        return t('conditionalBattle.cardPick.defaultPickStandardAuto');
      case 'pause':
        return t('conditionalBattle.cardPick.defaultPickPause');
    }
  };

  const defaultSummaryText = (def: CardPickDefault): string => {
    switch (def.kind) {
      case 'pick':
        return formatSelectionSummary(def.pick);
      case 'auto_max_damage':
        return t('conditionalBattle.attackAdvanced.autoMaxDamageRuntimeHint');
      case 'standard_auto':
        return t('conditionalBattle.readable.pickCardsStandardAuto');
      case 'pause':
        return def.reason?.trim() || t('conditionalBattle.readable.pickCardsPause');
    }
  };

  const handleAddRule = () => {
    const nextRule = createDefaultCardPickRule(
      t('conditionalBattle.cardPick.ruleDefaultName', { index: rules.length + 1 }),
    );
    setDraft((prev) => ({
      ...prev,
      rules: [...(prev.rules ?? []), nextRule],
    }));
    setSelectedTarget({ kind: 'rule', ruleId: nextRule.id });
    setActiveInspectorRuleId(nextRule.id);
  };

  const handleUpdateRule = (ruleId: string, updater: (rule: CardPickRule) => CardPickRule) => {
    setDraft((prev) => ({
      ...prev,
      rules: (prev.rules ?? []).map((r) => (r.id === ruleId ? updater(r) : r)),
    }));
  };

  const handleMoveRule = (fromIdx: number, toIdx: number) => {
    setDraft((prev) => {
      const list = prev.rules ?? [];
      if (
        fromIdx < 0 ||
        fromIdx >= list.length ||
        toIdx < 0 ||
        toIdx >= list.length ||
        fromIdx === toIdx
      ) {
        return prev;
      }
      const next = [...list];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return { ...prev, rules: next };
    });
  };

  const handleRemoveRule = (ruleId: string) => {
    const remaining = rules.filter((r) => r.id !== ruleId);
    setDraft((prev) => ({
      ...prev,
      rules: (prev.rules ?? []).filter((r) => r.id !== ruleId),
    }));
    if (selectedTarget.kind === 'rule' && selectedTarget.ruleId === ruleId) {
      const fallback = remaining[0];
      setSelectedTarget(fallback ? { kind: 'rule', ruleId: fallback.id } : { kind: 'default' });
    }
    if (activeInspectorRuleId === ruleId) {
      setActiveInspectorRuleId(null);
    }
  };

  const handleSwitchDefaultKind = (kind: CardPickDefault['kind']) => {
    setDraft((prev) => {
      if (prev.defaultPick.kind === kind) return prev;
      if (prev.defaultPick.kind === 'pick') {
        setCachedDefaultSelection(structuredClone(prev.defaultPick.pick));
      }
      const nextDefault: CardPickDefault =
        kind === 'pick'
          ? { kind: 'pick', pick: structuredClone(cachedDefaultSelection) }
          : kind === 'auto_max_damage'
            ? { kind: 'auto_max_damage', objective: 'max_min_damage' }
            : kind === 'pause'
              ? { kind: 'pause' }
              : { kind: 'standard_auto' };
      return {
        ...prev,
        defaultPick: nextDefault,
      };
    });
  };

  const handleConfirm = () => {
    const sanitized: PickCardsInstruction = {
      ...structuredClone(draft),
      rules: (draft.rules ?? []).map((r) => {
        const cleaned = structuredClone(r);
        if (cleaned.label !== undefined && cleaned.label.trim() === '') {
          delete cleaned.label;
        }
        return cleaned;
      }),
    };
    onConfirm(sanitized);
  };

  const selectedRuleIndex =
    selectedTarget.kind === 'rule'
      ? rules.findIndex((r) => r.id === selectedTarget.ruleId)
      : -1;
  const selectedRule = selectedRuleIndex >= 0 ? rules[selectedRuleIndex] : null;
  const effectiveTargetKind: 'rule' | 'default' = selectedRule ? 'rule' : 'default';

  const title = t('conditionalBattle.cardPick.programTitle');
  const confirmLabel = t('conditionalBattle.cardPick.saveProgram');

  const renderRuleParameters = (rule: CardPickRule, ruleIdx: number, showHeader: boolean) => {
    const hasCondition = Boolean(rule.when);
    const displayName =
      rule.label?.trim() || t('conditionalBattle.cardPick.ruleDefaultName', { index: ruleIdx + 1 });
    return (
      <section
        className={clsx(
          'rounded-2xl border border-border bg-bg-secondary min-w-0',
          compactLandscape ? 'space-y-2 p-2.5' : 'space-y-3 p-3.5',
        )}
      >
        {showHeader && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={clsx(
                  'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
                  !hasCondition
                    ? 'border border-border bg-bg-tertiary text-text-secondary'
                    : ruleIdx === 0
                      ? 'accent-action'
                      : 'border border-accent/30 bg-accent/12 text-accent',
                )}
              >
                {!hasCondition
                  ? t('conditionalBattle.cardPick.unconditionalRule')
                  : ruleIdx === 0
                    ? t('conditionalBattle.flow.ifLabel')
                    : t('conditionalBattle.flow.elseIfLabel')}
              </span>
              <span className="truncate text-xs font-semibold text-text-primary">
                {displayName}
              </span>
            </div>
          </div>
        )}

        <CardPickEditorPanel
          selection={rule.pick}
          onChange={(nextPick) =>
            handleUpdateRule(rule.id, (prev) => ({ ...prev, pick: nextPick }))
          }
          formation={formation}
          slotMeta={slotMeta}
          entries={effectiveEntries}
          region={region}
          compact
        />

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
          <span className="text-[11px] font-medium text-text-secondary">
            {t('conditionalBattle.cardPick.onUnmatched')}
          </span>
          <select
            aria-label={t('conditionalBattle.cardPick.onUnmatched')}
            value={rule.onUnmatched ?? 'fallthrough'}
            className={clsx(COMPACT_SELECT_CLASS, 'min-h-[28px] text-[11px]')}
            onChange={(e) =>
              handleUpdateRule(rule.id, (prev) => ({
                ...prev,
                onUnmatched: e.target.value as 'fallthrough' | 'pause',
              }))
            }
          >
            <option value="fallthrough">
              {t('conditionalBattle.cardPick.onUnmatchedFallthrough')}
            </option>
            <option value="pause">{t('conditionalBattle.cardPick.onUnmatchedPause')}</option>
          </select>
        </div>
      </section>
    );
  };

  const renderDefaultPickParameters = () => (
    <section
      className={clsx(
        'rounded-2xl border border-border bg-bg-secondary min-w-0',
        compactLandscape ? 'space-y-2 p-2.5' : 'space-y-3 p-3.5',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
            {t('conditionalBattle.flow.elseLabel')}
          </span>
          <h3 className="text-xs font-semibold text-text-primary">
            {t('conditionalBattle.cardPick.defaultPickHeading')}
          </h3>
        </div>

        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-border bg-bg-primary p-0.5">
          {(
            [
              { kind: 'pick' as const, label: t('conditionalBattle.cardPick.defaultPickCustom') },
              {
                kind: 'auto_max_damage' as const,
                label: t('conditionalBattle.cardPick.defaultPickAutoMaxDamage'),
              },
              {
                kind: 'standard_auto' as const,
                label: t('conditionalBattle.cardPick.defaultPickStandardAuto'),
              },
              { kind: 'pause' as const, label: t('conditionalBattle.cardPick.defaultPickPause') },
            ] as const
          ).map((opt) => {
            const active = draft.defaultPick.kind === opt.kind;
            return (
              <button
                key={opt.kind}
                type="button"
                aria-pressed={active}
                onClick={() => handleSwitchDefaultKind(opt.kind)}
                className={clsx(
                  'rounded-lg px-2.5 text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  compactLandscape ? 'min-h-[26px]' : 'min-h-[30px]',
                  active
                    ? 'accent-action'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {draft.defaultPick.kind === 'pick' && (
        <CardPickEditorPanel
          selection={draft.defaultPick.pick}
          onChange={(nextPick) => {
            setCachedDefaultSelection(structuredClone(nextPick));
            setDraft((prev) => ({
              ...prev,
              defaultPick: { kind: 'pick', pick: nextPick },
            }));
          }}
          formation={formation}
          slotMeta={slotMeta}
          entries={effectiveEntries}
          region={region}
          compact
        />
      )}

      {draft.defaultPick.kind === 'auto_max_damage' && (
        <p className="rounded-xl border border-accent/35 bg-accent/10 px-3 py-2 text-xs text-text-primary">
          {t('conditionalBattle.attackAdvanced.autoMaxDamageRuntimeHint')}
        </p>
      )}

      {draft.defaultPick.kind === 'standard_auto' && (
        <p className="rounded-xl border border-border/70 bg-bg-primary/60 px-3 py-2 text-xs text-text-secondary">
          {t('conditionalBattle.readable.pickCardsStandardAuto')}
        </p>
      )}

      {draft.defaultPick.kind === 'pause' && (
        <div className="space-y-1">
          <label className="block text-[11px] font-medium text-text-secondary">
            {t('conditionalBattle.cardPick.defaultPickPauseReason')}
          </label>
          <input
            type="text"
            aria-label={t('conditionalBattle.cardPick.defaultPickPauseReason')}
            value={draft.defaultPick.reason ?? ''}
            placeholder={t('conditionalBattle.readable.pickCardsPause')}
            onChange={(e) => {
              const reason = e.target.value;
              const nextDefault: CardPickDefault = reason
                ? { kind: 'pause', reason }
                : { kind: 'pause' };
              setDraft((prev) => ({
                ...prev,
                defaultPick: nextDefault,
              }));
            }}
            className={clsx(COMPACT_INPUT_CLASS, 'w-full min-h-[34px]')}
          />
        </div>
      )}
    </section>
  );

  const renderLogicList = () => (
    <div className={clsx(compactLandscape ? 'space-y-2.5' : 'space-y-3.5')}>
      {/* Ordered Rules Section */}
      <section
        className={clsx(
          'rounded-2xl border border-border bg-bg-secondary min-w-0',
          compactLandscape ? 'space-y-2 p-2.5' : 'space-y-3 p-3.5',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
              {t('conditionalBattle.cardPick.rulesHeading')}
            </h3>
            {rules.length > 0 && (
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono tabular-nums text-[10px] font-semibold text-text-secondary">
                {t('conditionalBattle.cardPick.ruleCount', { count: rules.length })}
              </span>
            )}
          </div>
          <button
            type="button"
            data-testid="card-pick-add-rule-btn"
            onClick={handleAddRule}
            className={clsx(
              'inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-3 text-xs font-semibold text-accent transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              compactLandscape ? 'min-h-[30px]' : 'min-h-[34px]',
            )}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t('conditionalBattle.cardPick.addRule')}</span>
          </button>
        </div>

        {rules.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-bg-primary/50 px-3 py-4 text-center text-xs text-text-secondary">
            {t('conditionalBattle.cardPick.programSubtitle')}
          </div>
        ) : (
          <div className={clsx(compactLandscape ? 'space-y-2' : 'space-y-2.5')}>
            {rules.map((rule, ruleIdx) => {
              const hasCondition = Boolean(rule.when);
              const isSelected =
                splitPane &&
                effectiveTargetKind === 'rule' &&
                selectedRule?.id === rule.id;
              return (
                <div
                  key={rule.id}
                  onClick={() => {
                    if (!splitPane) return;
                    setSelectedTarget({ kind: 'rule', ruleId: rule.id });
                    if (activeInspectorRuleId !== rule.id) {
                      setActiveInspectorRuleId(null);
                    }
                  }}
                  className={clsx(
                    'rounded-xl border transition-colors min-w-0',
                    compactLandscape ? 'space-y-1.5 p-2' : 'space-y-2 p-2.5',
                    splitPane && 'cursor-pointer',
                    isSelected
                      ? 'border-accent bg-accent/8 ring-1 ring-accent/25'
                      : 'border-border bg-bg-primary/75 hover:border-accent/40',
                  )}
                >
                  {/* Rule Header Row */}
                  <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <span
                        className={clsx(
                          'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
                          !hasCondition
                            ? 'border border-border bg-bg-tertiary text-text-secondary'
                            : ruleIdx === 0
                              ? 'accent-action'
                              : 'border border-accent/30 bg-accent/12 text-accent',
                        )}
                      >
                        {!hasCondition
                          ? t('conditionalBattle.cardPick.unconditionalRule')
                          : ruleIdx === 0
                            ? t('conditionalBattle.flow.ifLabel')
                            : t('conditionalBattle.flow.elseIfLabel')}
                      </span>

                      <input
                        type="text"
                        aria-label={t('conditionalBattle.cardPick.ruleNamePlaceholder')}
                        value={rule.label ?? ''}
                        placeholder={t('conditionalBattle.cardPick.ruleDefaultName', {
                          index: ruleIdx + 1,
                        })}
                        onClick={(e) => e.stopPropagation()}
                        onFocus={() => setSelectedTarget({ kind: 'rule', ruleId: rule.id })}
                        onChange={(e) =>
                          handleUpdateRule(rule.id, (prev) => ({ ...prev, label: e.target.value }))
                        }
                        className={clsx(
                          COMPACT_INPUT_CLASS,
                          compactLandscape ? 'min-h-[26px] w-24 py-0.5' : 'w-28 sm:w-36',
                          'min-w-0 font-medium',
                        )}
                      />

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedTarget({ kind: 'rule', ruleId: rule.id });
                          if (hasCondition) {
                            handleUpdateRule(rule.id, (prev) => {
                              const next = { ...prev };
                              delete next.when;
                              return next;
                            });
                            if (activeInspectorRuleId === rule.id) {
                              setActiveInspectorRuleId(null);
                            }
                          } else {
                            handleUpdateRule(rule.id, (prev) => ({
                              ...prev,
                              when: createDefaultP0Condition('command_cards'),
                            }));
                            setActiveInspectorRuleId(rule.id);
                          }
                        }}
                        className="inline-flex min-h-[26px] shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2 text-[11px] font-medium text-text-secondary transition-colors hover:border-accent/40 hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <Filter className="h-3 w-3 shrink-0 text-accent" />
                        <span>
                          {hasCondition
                            ? t('conditionalBattle.cardPick.removeCondition')
                            : t('conditionalBattle.cardPick.addCondition')}
                        </span>
                      </button>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-0.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        aria-label={t('conditionalBattle.actions.moveUp')}
                        disabled={ruleIdx === 0}
                        onClick={() => handleMoveRule(ruleIdx, ruleIdx - 1)}
                        className={ICON_BTN_CLASS}
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={t('conditionalBattle.actions.moveDown')}
                        disabled={ruleIdx === rules.length - 1}
                        onClick={() => handleMoveRule(ruleIdx, ruleIdx + 1)}
                        className={ICON_BTN_CLASS}
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={t('conditionalBattle.actions.remove')}
                        onClick={() => handleRemoveRule(rule.id)}
                        className={clsx(ICON_BTN_CLASS, 'hover:text-error')}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Condition Formula */}
                  {rule.when && (
                    <div onClick={(e) => e.stopPropagation()}>
                      <BranchLogicConditionEditor
                        condition={rule.when}
                        memberOptions={memberOptions}
                        formatCtx={formatCtx}
                        advancedMode={false}
                        maxWaves={maxWaves}
                        compact={compactLandscape}
                        inspectorHost={splitPane ? inspectorHost : null}
                        inspectorActive={
                          !splitPane ||
                          (effectiveTargetKind === 'rule' &&
                            selectedRule?.id === rule.id &&
                            activeInspectorRuleId === rule.id)
                        }
                        autoSelectFirst={false}
                        onActivateInspector={() => {
                          setSelectedTarget({ kind: 'rule', ruleId: rule.id });
                          setActiveInspectorRuleId(rule.id);
                        }}
                        onChange={(nextCondition) =>
                          handleUpdateRule(rule.id, (prev) => ({ ...prev, when: nextCondition }))
                        }
                      />
                    </div>
                  )}

                  {/* Compact 1-Line Return Summary Chip (Split Mode) */}
                  {splitPane ? (
                    <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-bg-secondary/80 px-2 py-1 text-[11px] text-text-secondary">
                      <ArrowRight className="h-3 w-3 shrink-0 text-accent" />
                      <span className="min-w-0 truncate font-medium text-text-primary">
                        {formatSelectionSummary(rule.pick)}
                      </span>
                    </div>
                  ) : (
                    /* Portrait Inline Card Picker + Unmatched Policy */
                    <div className="space-y-2 pt-1">
                      <CardPickEditorPanel
                        selection={rule.pick}
                        onChange={(nextPick) =>
                          handleUpdateRule(rule.id, (prev) => ({ ...prev, pick: nextPick }))
                        }
                        formation={formation}
                        slotMeta={slotMeta}
                        entries={effectiveEntries}
                        region={region}
                        compact
                      />
                      <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
                        <span className="text-[11px] font-medium text-text-secondary">
                          {t('conditionalBattle.cardPick.onUnmatched')}
                        </span>
                        <select
                          aria-label={t('conditionalBattle.cardPick.onUnmatched')}
                          value={rule.onUnmatched ?? 'fallthrough'}
                          className={clsx(COMPACT_SELECT_CLASS, 'min-h-[28px] text-[11px]')}
                          onChange={(e) =>
                            handleUpdateRule(rule.id, (prev) => ({
                              ...prev,
                              onUnmatched: e.target.value as 'fallthrough' | 'pause',
                            }))
                          }
                        >
                          <option value="fallthrough">
                            {t('conditionalBattle.cardPick.onUnmatchedFallthrough')}
                          </option>
                          <option value="pause">
                            {t('conditionalBattle.cardPick.onUnmatchedPause')}
                          </option>
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Bottom Pinned Default Fallback Card (Clickable selector in Split Mode; full editor in Portrait) */}
      {splitPane ? (
        <button
          type="button"
          onClick={() => {
            setSelectedTarget({ kind: 'default' });
            setActiveInspectorRuleId(null);
          }}
          className={clsx(
            'flex w-full flex-col gap-1.5 rounded-2xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent min-w-0',
            compactLandscape ? 'p-2.5' : 'p-3.5',
            effectiveTargetKind === 'default'
              ? 'border-accent bg-accent/8 ring-1 ring-accent/25'
              : 'border-border bg-bg-secondary hover:border-accent/40',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex shrink-0 items-center rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                {t('conditionalBattle.flow.elseLabel')}
              </span>
              <span className="truncate text-xs font-semibold text-text-primary">
                {t('conditionalBattle.cardPick.defaultPickHeading')}
              </span>
            </div>
            <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[10px] font-medium text-text-secondary">
              {defaultModeLabel(draft.defaultPick)}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-bg-primary/70 px-2 py-1 text-[11px] text-text-secondary">
            <ArrowRight className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 truncate font-medium text-text-primary">
              {defaultSummaryText(draft.defaultPick)}
            </span>
          </div>
        </button>
      ) : (
        renderDefaultPickParameters()
      )}
    </div>
  );

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      zIndexClass={zIndexClass}
      mobileVariant={compactLandscape ? 'center' : 'sheet'}
      backdropClassName={compactLandscape ? 'p-0 items-stretch bg-black/55' : undefined}
      panelClassName={
        compactLandscape
          ? 'max-w-none h-dvh max-h-dvh rounded-none border-0'
          : splitPane
            ? 'max-w-5xl h-[min(86vh,720px)] max-h-[90vh]'
            : 'max-w-4xl'
      }
      data-testid="card-pick-program-modal"
    >
      {/* Header */}
      <div
        className={clsx(
          'flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary',
          compactLandscape ? 'min-h-[44px] px-3 py-1.5' : 'px-4 py-3',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {compactLandscape && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('conditionalBattle.actions.close')}
              title={t('conditionalBattle.actions.close')}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <span
            className={clsx(
              'flex shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent',
              compactLandscape ? 'h-7 w-7' : 'h-9 w-9',
            )}
          >
            <Layers className={compactLandscape ? 'h-4 w-4' : 'h-[18px] w-[18px]'} />
          </span>
          <div className="min-w-0 flex-1">
            <h2
              className={clsx(
                'truncate font-semibold text-text-primary',
                compactLandscape ? 'text-[13px]' : 'text-sm',
              )}
            >
              {title}
            </h2>
            {!compactLandscape && (
              <p className="mt-0.5 truncate text-xs text-text-secondary">
                {t('conditionalBattle.cardPick.programSubtitle')}
              </p>
            )}
          </div>
        </div>

        {compactLandscape ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-[32px] items-center justify-center rounded-lg border border-border bg-bg-primary px-3 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t('formation.cancel')}
            </button>
            <button
              type="button"
              data-testid="card-pick-program-confirm-btn"
              onClick={handleConfirm}
              className="inline-flex min-h-[32px] items-center justify-center gap-1 rounded-lg accent-action px-3.5 text-xs font-semibold transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span>{confirmLabel}</span>
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onClose}
            aria-label={t('conditionalBattle.actions.close')}
            title={t('conditionalBattle.actions.close')}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Body: Left Logic / Right Parameters Split on Desktop (>= 768px) & Compact Landscape; Single Column on Narrow Portrait */}
      {splitPane ? (
        <>
          <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)] overflow-hidden bg-bg-primary">
            {/* Left Pane: Logic List */}
            <div
              className={clsx(
                'min-h-0 overflow-y-auto overflow-x-hidden border-r border-border',
                compactLandscape ? 'p-2.5' : 'p-4',
              )}
            >
              {renderLogicList()}
            </div>

            {/* Right Pane: Condition Atom Inspector + Selected Rule / Default Parameters */}
            <div
              className={clsx(
                'flex min-h-0 flex-col overflow-y-auto overflow-x-hidden bg-bg-secondary/35',
                compactLandscape ? 'space-y-2.5 p-2.5' : 'space-y-3.5 p-4',
              )}
            >
              <div ref={setInspectorHost} className="min-w-0 empty:hidden" />
              {effectiveTargetKind === 'rule' && selectedRule
                ? renderRuleParameters(selectedRule, selectedRuleIndex, true)
                : renderDefaultPickParameters()}
            </div>
          </div>

          {!compactLandscape && (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-bg-tertiary/30 px-4 py-2.5">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-border bg-bg-secondary px-4 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('formation.cancel')}
              </button>
              <button
                type="button"
                data-testid="card-pick-program-confirm-btn"
                onClick={handleConfirm}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-5 text-xs font-semibold transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {confirmLabel}
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden bg-bg-primary p-3.5 sm:p-5">
            {renderLogicList()}
          </div>

          {/* Sticky Footer (Portrait) */}
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-bg-tertiary/30 px-4 py-2.5">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-border bg-bg-secondary px-4 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {t('formation.cancel')}
            </button>
            <button
              type="button"
              data-testid="card-pick-program-confirm-btn"
              onClick={handleConfirm}
              className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-5 text-xs font-semibold transition-opacity active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {confirmLabel}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
