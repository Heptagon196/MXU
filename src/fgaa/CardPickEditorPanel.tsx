import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { ChevronDown, RotateCcw, SlidersHorizontal, Sparkles } from 'lucide-react';
import type { MemberInstance } from './actionRoster';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import type { ChaldeaRegion } from './chaldeaConfig';
import {
  DEFAULT_CARD_PREFERENCES,
  type CardChainGoal,
  type CardColor,
  type CardPickSelection,
  type CardPreference,
  type CardSlotRequirement,
  type MemberRef,
} from './conditionalBattle';
import {
  buildEffectiveConditionalRoster,
  decodeMemberRef,
  encodeMemberRef,
  updateCardSlotRequirement,
} from './conditionalBattleEditor';
import { FgoAssetImage } from './FgoAssetImage';
import type { Formation } from './formation';
import type { PartySlotMeta } from './partyEditorConfig';

export type CardPickSlot = CardSlotRequirement;

export interface CardPickEditorPanelProps {
  selection: CardPickSelection;
  onChange: (next: CardPickSelection) => void;
  formation?: Formation | null;
  slotMeta?: PartySlotMeta[] | null;
  entries?: Record<string, CatalogEntry>;
  region?: ChaldeaRegion;
  compact?: boolean;
  initialAdvancedOpen?: boolean;
  onResetToStandard?: () => void;
}

const COMPACT_SELECT_CLASS =
  'min-h-[30px] rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-xs text-text-primary focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 transition-colors';

const CARD_COLORS: readonly ('buster' | 'arts' | 'quick')[] = ['buster', 'arts', 'quick'];
type FaceCardColor = 'buster' | 'arts' | 'quick';

const ALL_PREFERENCES: readonly CardPreference[] = [
  'crit',
  'effective',
  'buster',
  'arts',
  'quick',
  'left_to_right',
];

const CHAIN_GOALS: readonly CardChainGoal[] = [
  'none',
  'brave_chain',
  'color_chain',
  'mighty_chain',
];

/** Counts non-default advanced card-pick settings across all 3 slots, chain goal, and tie-break order. */
export function countCardPickAdvancedSettings(selection: CardPickSelection): number {
  let count = 0;
  for (const slot of selection.slots.slice(0, 3)) {
    if (slot?.kind === 'face') {
      if (typeof slot.minCritRate === 'number' && slot.minCritRate > 0) count += 1;
      if (slot.requireEffective) count += 1;
      if (slot.avoidResist) count += 1;
    }
  }
  if (selection.chainGoal && selection.chainGoal !== 'none') {
    count += 1;
  }
  const prefs =
    selection.preferences && selection.preferences.length > 0
      ? selection.preferences
      : DEFAULT_CARD_PREFERENCES;
  if (prefs.join(',') !== DEFAULT_CARD_PREFERENCES.join(',')) {
    count += 1;
  }
  return count;
}

/** FGO domain color tokens used strictly for command-card / NP visual indicators (§2.2.4). */
function cardColorChipClasses(
  color: CardColor | 'np' | 'auto' | 'multi',
  active = true,
): string {
  if (!active) {
    return 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover';
  }
  switch (color) {
    case 'buster':
      return 'border-[#dc2626]/45 bg-[#dc2626]/14 text-[#b91c1c] dark:text-[#fca5a5]';
    case 'arts':
      return 'border-[#2563eb]/45 bg-[#2563eb]/14 text-[#1d4ed8] dark:text-[#93c5fd]';
    case 'quick':
      return 'border-[#16a34a]/45 bg-[#16a34a]/14 text-[#15803d] dark:text-[#86efac]';
    case 'np':
      return 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:text-amber-300';
    case 'multi':
      return 'border-accent/45 bg-accent/12 text-accent';
    default:
      return 'border-border bg-bg-tertiary text-text-secondary';
  }
}

function normalizeThreeSlots(
  slots: readonly CardPickSlot[],
): [CardPickSlot, CardPickSlot, CardPickSlot] {
  return [
    slots[0] ? structuredClone(slots[0]) : { kind: 'auto' },
    slots[1] ? structuredClone(slots[1]) : { kind: 'auto' },
    slots[2] ? structuredClone(slots[2]) : { kind: 'auto' },
  ];
}

function normalizeColorList(
  colors: readonly FaceCardColor[] | undefined,
): FaceCardColor[] | undefined {
  if (!colors || colors.length === 0) return undefined;
  const ordered = CARD_COLORS.filter((c) => colors.includes(c));
  if (ordered.length === 0 || ordered.length === CARD_COLORS.length) return undefined;
  return ordered;
}

export function CardPickEditorPanel({
  selection,
  onChange,
  formation,
  slotMeta,
  entries,
  region = 'cn',
  compact = false,
  initialAdvancedOpen = false,
  onResetToStandard,
}: CardPickEditorPanelProps) {
  const { t } = useTranslation('fgaa');
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);
  const normalizedSlots = useMemo(() => normalizeThreeSlots(selection.slots), [selection.slots]);
  const activePreferences: readonly CardPreference[] =
    selection.preferences && selection.preferences.length > 0
      ? selection.preferences
      : DEFAULT_CARD_PREFERENCES;
  const activeChainGoal: CardChainGoal = selection.chainGoal ?? 'none';
  const advancedCount = useMemo(
    () => countCardPickAdvancedSettings(selection),
    [selection],
  );

  // Detect if current selection matches an explicit single-color 3-card chain preset
  const activeColorChain: FaceCardColor | null =
    activeChainGoal === 'color_chain' &&
    normalizedSlots.every(
      (s) =>
        s.kind === 'face' &&
        s.colors?.length === 1 &&
        s.colors[0] === normalizedSlots[0].colors?.[0],
    )
      ? (normalizedSlots[0].colors?.[0] ?? null)
      : null;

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
    if (!svtSignature || !formation) return;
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
        // Best-effort enrichment; slot fallback remains usable offline.
      });
    return () => controller.abort();
  }, [svtSignature, formation, region, entries, fetchedEntries]);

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

  const resolveServantEntryForRef = (ref: MemberRef | null | undefined): CatalogEntry | undefined => {
    if (!ref) return undefined;
    if (ref.kind === 'frontSlot') {
      return resolveServantEntryForMember(roster.frontline[ref.slot - 1]);
    }
    if (ref.kind === 'instance') {
      const m = allMembers.find((item) => item.instanceId === ref.instanceId);
      return resolveServantEntryForMember(m);
    }
    if (ref.kind === 'support') {
      const m = allMembers.find((item) => item.isSupport);
      return resolveServantEntryForMember(m);
    }
    return undefined;
  };

  const memberOptionGroups = useMemo(() => {
    const trackServant: Array<{ value: string; label: string }> = [];
    const fixedFront: Array<{ value: string; label: string }> = [];
    for (const m of allMembers) {
      const entry = resolveServantEntryForMember(m);
      const slotNum = m.initialSlot + 1;
      const base = entry?.name
        ? `#${slotNum} ${entry.name}${m.isSupport ? ` (${t('conditionalBattle.member.support')})` : ''}`
        : m.svtId
          ? `#${slotNum} ID ${m.svtId}${m.isSupport ? ` (${t('conditionalBattle.member.support')})` : ''}`
          : slotNum <= 3
            ? t('conditionalBattle.member.frontSlot', { slot: slotNum })
            : t('conditionalBattle.member.backSlot', { slot: slotNum });
      trackServant.push({
        value: `instance:${m.instanceId}`,
        label: base,
      });
    }
    const supportMember = allMembers.find((m) => m.isSupport);
    const supportEntry = resolveServantEntryForMember(supportMember);
    trackServant.push({
      value: 'support',
      label: supportEntry?.name
        ? `${t('conditionalBattle.member.support')} · ${supportEntry.name}`
        : t('conditionalBattle.member.support'),
    });
    for (const slot of [1, 2, 3] as const) {
      const m = roster.frontline[slot - 1];
      const entry = resolveServantEntryForMember(m);
      const base = t('conditionalBattle.member.frontSlot', { slot });
      fixedFront.push({
        value: `frontSlot:${slot}`,
        label: entry?.name ? `${base} · ${entry.name}` : base,
      });
    }
    return {
      trackServant,
      fixedFront,
      allValues: new Set([...trackServant, ...fixedFront].map((o) => o.value)),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roster, allMembers, effectiveEntries, t]);

  const emitSelection = (next: Partial<CardPickSelection>) => {
    const merged: CardPickSelection = {
      slots: next.slots ?? normalizedSlots,
      preferences: next.preferences ?? [...activePreferences],
    };
    const nextGoal = next.chainGoal !== undefined ? next.chainGoal : activeChainGoal;
    if (nextGoal && nextGoal !== 'none') {
      merged.chainGoal = nextGoal;
    }
    onChange(merged);
  };

  const updateSlots = (nextSlots: [CardPickSlot, CardPickSlot, CardPickSlot]) => {
    emitSelection({ slots: nextSlots });
  };

  const applyPreset = (preset: 'non_quick_np' | 'np_auto') => {
    if (preset === 'non_quick_np') {
      emitSelection({
        slots: [
          { kind: 'face', member: { kind: 'frontSlot', slot: 1 }, colors: ['buster', 'arts'] },
          { kind: 'face', member: { kind: 'frontSlot', slot: 1 }, colors: ['buster', 'arts'] },
          { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
        ],
      });
      return;
    }
    emitSelection({
      slots: [
        { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
        { kind: 'auto' },
        { kind: 'auto' },
      ],
    });
  };

  const applyColorChainPreset = (color: FaceCardColor) => {
    emitSelection({
      slots: [
        { kind: 'face', colors: [color] },
        { kind: 'face', colors: [color] },
        { kind: 'face', colors: [color] },
      ],
      chainGoal: 'color_chain',
    });
  };

  const togglePreference = (pref: CardPreference) => {
    const exists = activePreferences.includes(pref);
    let nextPrefs: CardPreference[];
    if (exists) {
      nextPrefs = activePreferences.filter((p) => p !== pref);
      if (nextPrefs.length === 0) {
        nextPrefs = [...DEFAULT_CARD_PREFERENCES];
      }
    } else {
      nextPrefs = [...activePreferences, pref];
    }
    emitSelection({ preferences: nextPrefs });
  };

  const preferenceLabel = (pref: CardPreference): string => {
    switch (pref) {
      case 'crit':
        return t('conditionalBattle.cardPick.prefCrit');
      case 'effective':
        return t('conditionalBattle.cardPick.prefEffective');
      case 'buster':
        return t('conditionalBattle.card.buster');
      case 'arts':
        return t('conditionalBattle.card.arts');
      case 'quick':
        return t('conditionalBattle.card.quick');
      case 'left_to_right':
        return t('conditionalBattle.cardPick.prefLeftToRight');
    }
  };

  const chainGoalLabel = (goal: CardChainGoal): string => {
    switch (goal) {
      case 'none':
        return t('conditionalBattle.cardPick.chainGoalNone');
      case 'brave_chain':
        return t('conditionalBattle.cardPick.chainGoalBrave');
      case 'color_chain':
        return t('conditionalBattle.cardPick.chainGoalColor');
      case 'mighty_chain':
        return t('conditionalBattle.cardPick.chainGoalMighty');
    }
  };

  return (
    <div className={clsx('min-w-0', compact ? 'space-y-2' : 'space-y-3')}>
      {/* Quick Presets Bar + Explicit 3-Color Chain Selector + Optional Reset */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {!compact && (
            <span className="mr-1 text-[11px] font-semibold uppercase tracking-wider text-text-muted">
              {t('conditionalBattle.cardPick.presetHeading')}:
            </span>
          )}
          {(
            [
              {
                id: 'non_quick_np' as const,
                label: t('conditionalBattle.cardPick.presetNonQuickNp'),
              },
              {
                id: 'np_auto' as const,
                label: t('conditionalBattle.cardPick.presetNpAuto'),
              },
            ] as const
          ).map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => applyPreset(preset.id)}
              className={clsx(
                'inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                compact ? 'min-h-[28px] px-2.5 text-[11px]' : 'min-h-[34px] px-3 text-xs',
              )}
            >
              <Sparkles className="h-3 w-3 shrink-0 text-accent" />
              <span>{preset.label}</span>
            </button>
          ))}

          {/* Explicit Buster / Arts / Quick 3-Color Chain Switcher */}
          <div
            role="group"
            data-testid="card-pick-color-chain-group"
            aria-label={t('conditionalBattle.cardPick.presetColorChainLabel')}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary p-0.5 pl-2.5"
          >
            <span className="text-[11px] font-medium text-text-secondary">
              {t('conditionalBattle.cardPick.presetColorChainLabel')}
            </span>
            {CARD_COLORS.map((color) => {
              const pressed = activeColorChain === color;
              return (
                <button
                  key={color}
                  type="button"
                  data-testid={`card-pick-preset-color-${color}`}
                  aria-pressed={pressed}
                  onClick={() => applyColorChainPreset(color)}
                  className={clsx(
                    'rounded-full border font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    compact ? 'min-h-[24px] px-2 text-[11px]' : 'min-h-[28px] px-2.5 text-xs',
                    cardColorChipClasses(color, pressed),
                  )}
                >
                  {t(`conditionalBattle.card.${color}`)}
                </button>
              );
            })}
          </div>
        </div>

        {onResetToStandard && (
          <button
            type="button"
            onClick={onResetToStandard}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary font-medium text-text-secondary transition-colors hover:border-error/40 hover:bg-error/10 hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              compact ? 'min-h-[28px] px-2 text-[11px]' : 'min-h-[34px] px-2.5 text-xs',
            )}
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" />
            <span>{t('conditionalBattle.attackAdvanced.resetToStandard')}</span>
          </button>
        )}
      </div>

      {/* 3-Column Visual Card Strip: Default shows ONLY Kind / Owner / Color */}
      <div className="@container min-w-0">
        <div
          className={clsx(
            'grid grid-cols-1',
            compact ? '@[460px]:grid-cols-3 gap-2' : '@[540px]:grid-cols-3 gap-3',
          )}
        >
          {([0, 1, 2] as const).map((slotIdx) => {
            const req = normalizedSlots[slotIdx];
            const ownerEntry = resolveServantEntryForRef(req.member);
            const encodedOwner = encodeMemberRef(req.member);
            const hasOwnerOpt =
              encodedOwner !== '' && memberOptionGroups.allValues.has(encodedOwner);
            const selectedColors = normalizeColorList(req.colors);
            const chipTone: Parameters<typeof cardColorChipClasses>[0] =
              req.kind === 'np'
                ? 'np'
                : req.kind === 'auto'
                  ? 'auto'
                  : selectedColors?.length === 1
                    ? selectedColors[0]
                    : selectedColors && selectedColors.length > 1
                      ? 'multi'
                      : 'auto';
            const slotMinCrit = typeof req.minCritRate === 'number' ? req.minCritRate : 0;

            return (
              <div
                key={slotIdx}
                data-testid={`card-pick-slot-${slotIdx + 1}`}
                className={clsx(
                  'flex min-w-0 flex-col rounded-xl border transition-colors',
                  compact ? 'gap-1.5 p-2' : 'gap-2.5 p-3',
                  cardColorChipClasses(chipTone, true),
                )}
              >
                {/* Slot Header + Avatar + Compact Active-Filter Summary Tags */}
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    <span className="text-xs font-bold tracking-wide">
                      {t('conditionalBattle.cardPick.slotLabel', { index: slotIdx + 1 })}
                    </span>
                    {req.kind === 'face' && slotMinCrit > 0 && (
                      <span className="rounded-full bg-bg-primary/85 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                        ≥{slotMinCrit}%
                      </span>
                    )}
                    {req.kind === 'face' && req.requireEffective && (
                      <span className="rounded-full bg-bg-primary/85 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                        {t('conditionalBattle.cardPick.requireEffective')}
                      </span>
                    )}
                    {req.kind === 'face' && req.avoidResist && (
                      <span className="rounded-full bg-bg-primary/85 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                        {t('conditionalBattle.cardPick.avoidResist')}
                      </span>
                    )}
                  </div>
                  {req.kind !== 'auto' && ownerEntry?.icon && (
                    <FgoAssetImage
                      src={ownerEntry.icon}
                      className={clsx(
                        'shrink-0 rounded-lg border border-border object-cover',
                        compact ? 'h-6 w-6' : 'h-7 w-7',
                      )}
                    />
                  )}
                </div>

                {/* 1. Card Kind Toggle */}
                <div className="space-y-1">
                  {!compact && (
                    <div className="text-[11px] font-medium text-text-secondary">
                      {t('conditionalBattle.cardPick.kindLabel')}
                    </div>
                  )}
                  <div className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-bg-primary p-0.5">
                    {(['face', 'np', 'auto'] as const).map((kind) => {
                      const active = req.kind === kind;
                      return (
                        <button
                          key={kind}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            const patch: Partial<CardSlotRequirement> = { kind };
                            if (kind !== 'face') {
                              patch.colors = undefined;
                              patch.minCritRate = undefined;
                              patch.requireEffective = undefined;
                              patch.avoidResist = undefined;
                            }
                            if (kind === 'auto') {
                              patch.member = undefined;
                            }
                            updateSlots(updateCardSlotRequirement(normalizedSlots, slotIdx, patch));
                          }}
                          className={clsx(
                            'rounded-lg font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                            compact
                              ? 'min-h-[26px] px-1 text-[11px]'
                              : 'min-h-[32px] sm:min-h-[30px] px-2 text-xs',
                            active
                              ? 'accent-action'
                              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                          )}
                        >
                          {t(`conditionalBattle.card.${kind}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 2. Owner Selector (grouped by Follow Servant vs Fixed Frontline Slot) */}
                {req.kind !== 'auto' && (
                  <div className="space-y-1">
                    {!compact && (
                      <div className="text-[11px] font-medium text-text-secondary">
                        {t('conditionalBattle.cardPick.ownerLabel')}
                      </div>
                    )}
                    <select
                      aria-label={`${t('conditionalBattle.cardPick.slotLabel', { index: slotIdx + 1 })} ${t('conditionalBattle.cardPick.ownerLabel')}`}
                      value={encodedOwner}
                      onChange={(e) => {
                        const nextMember = decodeMemberRef(e.target.value);
                        updateSlots(
                          updateCardSlotRequirement(normalizedSlots, slotIdx, {
                            member: nextMember ?? undefined,
                          }),
                        );
                      }}
                      className={clsx(
                        COMPACT_SELECT_CLASS,
                        compact ? 'min-h-[28px] text-[11px]' : 'min-h-[34px]',
                        'w-full min-w-0',
                      )}
                    >
                      <option value="">{t('conditionalBattle.member.any')}</option>
                      {encodedOwner !== '' && !hasOwnerOpt && (
                        <option value={encodedOwner}>{encodedOwner}</option>
                      )}
                      {memberOptionGroups.trackServant.length > 0 && (
                        <optgroup label={t('conditionalBattle.member.groupTrackServant')}>
                          {memberOptionGroups.trackServant.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {memberOptionGroups.fixedFront.length > 0 && (
                        <optgroup label={t('conditionalBattle.member.groupFixedFrontSlot')}>
                          {memberOptionGroups.fixedFront.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </div>
                )}

                {/* 3. Multi-Select Color Toggle Pills (Face Cards Only) */}
                {req.kind === 'face' && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-1 text-[11px] text-text-secondary">
                      <span className="font-medium">{t('conditionalBattle.cardPick.colorLabel')}</span>
                      <span className="truncate text-[10px] text-text-muted">
                        {!selectedColors
                          ? t('conditionalBattle.cardPick.anyColor')
                          : selectedColors.length === 2 &&
                              selectedColors.includes('buster') &&
                              selectedColors.includes('arts')
                            ? t('conditionalBattle.cardPick.nonQuickPreset')
                            : null}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      {CARD_COLORS.map((color) => {
                        const active = Boolean(selectedColors?.includes(color));
                        return (
                          <button
                            key={color}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              const current = selectedColors ?? [];
                              const toggled = active
                                ? current.filter((c) => c !== color)
                                : [...current, color];
                              const normalized = normalizeColorList(toggled);
                              updateSlots(
                                updateCardSlotRequirement(normalizedSlots, slotIdx, {
                                  colors: normalized,
                                }),
                              );
                            }}
                            className={clsx(
                              'rounded-lg border font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                              compact
                                ? 'min-h-[26px] px-1.5 text-[11px]'
                                : 'min-h-[30px] px-2 text-xs',
                              active
                                ? cardColorChipClasses(color, true)
                                : 'border-border bg-bg-primary/90 text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                            )}
                          >
                            {t(`conditionalBattle.card.${color}`)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Default-Collapsed Advanced Conditions (Min Crit Rate, Effective, Avoid Resist, Chain Goal, Tie-Break Preferences) */}
      <div className="overflow-hidden rounded-xl border border-border/80 bg-bg-secondary/75 min-w-0">
        <button
          type="button"
          data-testid="card-pick-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className={clsx(
            'flex w-full items-center justify-between gap-2 text-left transition-colors hover:bg-bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            compact ? 'min-h-[36px] px-2.5 py-1.5' : 'min-h-[42px] px-3 py-2',
          )}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span className="text-xs font-semibold text-text-primary">
              {t('conditionalBattle.cardPick.advancedToggle')}
            </span>
            {advancedCount > 0 ? (
              <span
                data-testid="card-pick-advanced-badge"
                className="inline-flex items-center rounded-full border border-accent/35 bg-accent/12 px-2 py-0.5 text-[10px] font-semibold text-accent"
              >
                {t('conditionalBattle.cardPick.advancedActiveCount', { count: advancedCount })}
              </span>
            ) : (
              <span className="truncate text-[11px] text-text-muted">
                {t('conditionalBattle.cardPick.advancedSubtitle')}
              </span>
            )}
          </div>
          <ChevronDown
            className={clsx(
              'h-4 w-4 shrink-0 text-text-secondary transition-transform duration-150',
              advancedOpen && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </button>

        {advancedOpen && (
          <div
            data-testid="card-pick-advanced-panel"
            className={clsx(
              'space-y-3 border-t border-border/70',
              compact ? 'p-2.5' : 'p-3',
            )}
          >
            {/* Per-Slot Fine Filters (Min Crit Rate, Effective, Avoid Resist) */}
            <div className="space-y-1.5 @container">
              <div className="text-[11px] font-semibold text-text-secondary">
                {t('conditionalBattle.cardPick.perSlotFiltersHeading')}
              </div>
              <div
                className={clsx(
                  'grid grid-cols-1',
                  compact ? '@[460px]:grid-cols-3 gap-2' : '@[540px]:grid-cols-3 gap-2.5',
                )}
              >
                {([0, 1, 2] as const).map((slotIdx) => {
                  const req = normalizedSlots[slotIdx];
                  const minCritRate = typeof req.minCritRate === 'number' ? req.minCritRate : 0;
                  return (
                    <div
                      key={slotIdx}
                      className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/80 bg-bg-primary/80 p-2"
                    >
                      <span className="text-[11px] font-semibold text-text-primary">
                        {t('conditionalBattle.cardPick.slotLabel', { index: slotIdx + 1 })}
                      </span>
                      {req.kind === 'face' ? (
                        <>
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center justify-between gap-1">
                              <span className="truncate text-[10px] font-medium text-text-secondary">
                                {t('conditionalBattle.cardPick.minCritRate')}
                              </span>
                              <span className="shrink-0 font-mono tabular-nums text-[11px] font-semibold text-accent">
                                {minCritRate > 0 ? `${minCritRate}%` : '—'}
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={100}
                              step={10}
                              aria-label={`${t('conditionalBattle.cardPick.slotLabel', { index: slotIdx + 1 })} ${t('conditionalBattle.cardPick.minCritRate')}`}
                              value={minCritRate}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                updateSlots(
                                  updateCardSlotRequirement(normalizedSlots, slotIdx, {
                                    minCritRate: val > 0 ? val : undefined,
                                  }),
                                );
                              }}
                              className="h-1.5 w-full cursor-pointer accent-accent"
                            />
                          </div>

                          <div className="flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              aria-pressed={Boolean(req.requireEffective)}
                              onClick={() =>
                                updateSlots(
                                  updateCardSlotRequirement(normalizedSlots, slotIdx, {
                                    requireEffective: req.requireEffective ? undefined : true,
                                  }),
                                )
                              }
                              className={clsx(
                                'flex-1 rounded-lg border px-2 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                                compact ? 'min-h-[26px] text-[11px]' : 'min-h-[28px] text-[11px]',
                                req.requireEffective
                                  ? 'border-accent/55 bg-accent/15 text-accent font-semibold'
                                  : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                              )}
                            >
                              {t('conditionalBattle.cardPick.requireEffective')}
                            </button>
                            <button
                              type="button"
                              aria-pressed={Boolean(req.avoidResist)}
                              onClick={() =>
                                updateSlots(
                                  updateCardSlotRequirement(normalizedSlots, slotIdx, {
                                    avoidResist: req.avoidResist ? undefined : true,
                                  }),
                                )
                              }
                              className={clsx(
                                'flex-1 rounded-lg border px-2 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                                compact ? 'min-h-[26px] text-[11px]' : 'min-h-[28px] text-[11px]',
                                req.avoidResist
                                  ? 'border-accent/55 bg-accent/15 text-accent font-semibold'
                                  : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                              )}
                            >
                              {t('conditionalBattle.cardPick.avoidResist')}
                            </button>
                          </div>
                        </>
                      ) : (
                        <p className="text-[11px] text-text-muted">
                          {t('conditionalBattle.cardPick.nonFaceSlotHint')}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Chain Goal */}
            <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5 min-w-0">
              <span className="shrink-0 text-[11px] font-semibold text-text-secondary">
                {t('conditionalBattle.cardPick.chainGoal')}
              </span>
              <select
                aria-label={t('conditionalBattle.cardPick.chainGoal')}
                value={activeChainGoal}
                onChange={(e) => emitSelection({ chainGoal: e.target.value as CardChainGoal })}
                className={clsx(COMPACT_SELECT_CLASS, compact ? 'min-h-[28px] text-[11px]' : 'min-h-[32px]')}
              >
                {CHAIN_GOALS.map((goal) => (
                  <option key={goal} value={goal}>
                    {chainGoalLabel(goal)}
                  </option>
                ))}
              </select>
            </div>

            {/* Tie-break Preferences + Plain-Language Hint */}
            <div className="space-y-1.5 border-t border-border/60 pt-2.5 min-w-0">
              <div className="flex flex-wrap items-baseline justify-between gap-1">
                <span className="shrink-0 text-[11px] font-semibold text-text-secondary">
                  {t('conditionalBattle.cardPick.preferencesHeading')}
                </span>
                <span className="text-[11px] text-text-muted">
                  {t('conditionalBattle.cardPick.preferencesHint')}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {ALL_PREFERENCES.map((pref) => {
                  const rankIdx = activePreferences.indexOf(pref);
                  const active = rankIdx >= 0;
                  return (
                    <button
                      key={pref}
                      type="button"
                      aria-pressed={active}
                      onClick={() => togglePreference(pref)}
                      className={clsx(
                        'inline-flex items-center gap-1 rounded-full border font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                        compact ? 'min-h-[26px] px-2 text-[11px]' : 'min-h-[28px] px-2.5 text-[11px]',
                        active
                          ? 'border-accent/50 bg-accent/12 text-accent font-semibold'
                          : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      {active && (
                        <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-accent/20 font-mono tabular-nums text-[10px] font-bold text-accent">
                          {rankIdx + 1}
                        </span>
                      )}
                      <span>{preferenceLabel(pref)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
