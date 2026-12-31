import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { CheckboxInput, SwitchInput } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
import { chaldeaRegionForFga, readChaldeaConfig, type ChaldeaRegion } from './chaldeaConfig';
import type { CatalogEntry, CatalogKind } from './chaldeaCatalog';
import type { Formation } from './formation';
import { FormationChoicePills, FormationSliderControl } from './FormationTouchControls';
import { SupportLiquidityBar } from './telemetry/SupportLiquidityBar';
import type { TelemetryServer, TelemetrySupportClassTab } from './telemetry/types';
import {
  MAX_SUPPORT_CE_CANDIDATES,
  SUPPORT_SCORE_MAX,
  SUPPORT_SCORE_MIN,
  bondCeEffects,
  buildCriteriaFromSimulationSlot,
  clearSupportCeSlot,
  defaultSlotMeta,
  emptyExtendedSupportCriteria,
  extractLegacySupportSummary,
  formatScorePair,
  memberTypes,
  removeSupportCeCandidate,
  resolveEffectiveSupportSummary,
  setSupportCeCandidateMlb,
  setSupportCriteriaServant,
  supportClassTabs,
  type BondCeEffect,
  type ExtendedSupportCriteria,
  type MemberType,
  type PartyEditorConfig,
  type SupportCeCandidate,
  type SupportClassTab,
  type SupportCriteriaDiff,
  type SupportCriteriaSource,
} from './partyEditorConfig';

export type SupportSkillPresetMode = 'any' | '310' | 'custom';

function regionToTelemetryServer(region: ChaldeaRegion | null | undefined): TelemetryServer {
  switch (region) {
    case 'jp':
      return 'JP';
    case 'na':
      return 'NA';
    case 'tw':
      return 'TW';
    case 'kr':
      return 'KR';
    case 'cn':
    default:
      return 'CN';
  }
}

function classIdToSupportTab(classId: number | undefined): TelemetrySupportClassTab | undefined {
  switch (classId) {
    case 1:
      return 'SABER';
    case 2:
      return 'ARCHER';
    case 3:
      return 'LANCER';
    case 4:
      return 'RIDER';
    case 5:
      return 'CASTER';
    case 6:
      return 'ASSASSIN';
    case 7:
      return 'BERSERKER';
    default:
      return typeof classId === 'number' && classId > 0 ? 'EXTRA' : undefined;
  }
}

/**
 * Returns true when the legacy FGA config contains non-default support matching rules
 * that the user has not yet migrated into party-editor extended support criteria.
 */
export function hasUnmigratedLegacySupportRules(legacyConfig?: FgaConfig): boolean {
  if (!legacyConfig) return false;
  const legacy = extractLegacySupportSummary(legacyConfig);
  return (
    legacy.servants.length > 0 ||
    legacy.craftEssences.length > 0 ||
    legacy.friendNames.length > 0 ||
    (legacy.mode !== '' && legacy.mode !== 'Preferred') ||
    (legacy.supportClass !== '' && legacy.supportClass !== 'None') ||
    legacy.alsoCheckAll ||
    legacy.mlb ||
    legacy.maxAscended ||
    legacy.maxSkills.some(Boolean) ||
    legacy.grandServant ||
    (legacy.bondCeEffect !== '' && legacy.bondCeEffect !== 'Ignore') ||
    legacy.requireBothNormalAndRewardMatch ||
    legacy.friendsOnly
  );
}

/**
 * Builds core extended support criteria auto-synced from the formation's support slot
 * (servant, CE + MLB, class tab) without discarding any already-configured criteria fields.
 */
export function buildAutoSyncedSupportCriteria(
  formation: Formation,
  partyEditor: PartyEditorConfig,
  base?: ExtendedSupportCriteria | null,
): ExtendedSupportCriteria {
  const slots = partyEditor.slots ?? defaultSlotMeta(formation.supportSlot);
  const supportMemberType =
    slots[formation.supportSlot]?.memberType === 'story_npc' ? 'story_npc' : 'player_support';
  const next = structuredClone(
    base ?? emptyExtendedSupportCriteria({ memberType: supportMemberType }),
  );
  next.memberType = supportMemberType;
  const supportSlot = formation.slots[formation.supportSlot];
  if (!supportSlot) return next;

  if (next.servantId === null && supportSlot.svtId !== null) {
    next.servantId = supportSlot.svtId;
    if (next.classTab === 'current') {
      next.classTab = 'class';
    }
  }
  if (next.normalCeCandidates.length === 0 && supportSlot.ceId !== null) {
    next.normalCeCandidates = [
      {
        ceId: supportSlot.ceId,
        requireMlb: supportSlot.ceLimitBreak === true,
        recordedMlb: supportSlot.ceLimitBreak,
      },
    ];
  }
  return next;
}

/**
 * Migrates compatible legacy FGA support settings plus core formation support slot data
 * into a valid v1 ExtendedSupportCriteria (never producing blocking validation errors).
 */
export function migrateLegacySupportToCriteria(
  legacyConfig: FgaConfig | undefined,
  formation: Formation,
  partyEditor: PartyEditorConfig,
): ExtendedSupportCriteria {
  const next = buildAutoSyncedSupportCriteria(
    formation,
    partyEditor,
    partyEditor.formationSupportCriteria,
  );
  if (!legacyConfig) return next;

  const legacy = extractLegacySupportSummary(legacyConfig);
  const chaldea = readChaldeaConfig(legacyConfig);
  if (chaldea.kind === 'ready' && chaldea.value.support) {
    if (next.servantId === null && chaldea.value.support.servantIds.length > 0) {
      next.servantId = chaldea.value.support.servantIds[0];
    }
    if (
      next.normalCeCandidates.length === 0 &&
      chaldea.value.support.craftEssenceIds.length > 0
    ) {
      next.normalCeCandidates = chaldea.value.support.craftEssenceIds
        .slice(0, MAX_SUPPORT_CE_CANDIDATES)
        .map((ceId) => ({
          ceId,
          requireMlb: legacy.mlb,
          recordedMlb: legacy.mlb,
        }));
    }
  }

  if (legacy.supportClass === 'All') {
    next.classTab = 'all';
    next.alsoCheckAll = false;
    next.alsoCheckMix = false;
  } else if (legacy.supportClass === 'Mix') {
    next.classTab = 'mix';
    next.alsoCheckAll = false;
    next.alsoCheckMix = false;
  } else if (next.servantId !== null) {
    next.classTab = 'class';
    next.alsoCheckAll = legacy.alsoCheckAll;
  } else if (legacy.alsoCheckAll) {
    next.classTab = 'all';
  } else {
    next.classTab = 'current';
  }

  if (next.servantId !== null) {
    if (legacy.maxAscended) next.maxAscended = true;
    next.minSkillLevels = [
      legacy.maxSkills[0] ? 10 : next.minSkillLevels[0],
      legacy.maxSkills[1] ? 10 : next.minSkillLevels[1],
      legacy.maxSkills[2] ? 10 : next.minSkillLevels[2],
    ];
  }

  if (legacy.grandServant) {
    next.grandSupport = true;
    const rawBond = legacy.bondCeEffect.toLowerCase();
    if (rawBond === 'np' || rawBond === 'np50') {
      next.bondCeEffect = 'np50';
    } else if (rawBond === 'default' || rawBond === 'original') {
      next.bondCeEffect = 'original';
    }
  }

  if (legacy.friendsOnly) {
    next.friendsOnly = true;
  }
  if (legacy.friendNames.length > 0 && next.friendNames.length === 0) {
    next.friendNames = [...legacy.friendNames];
  }
  return next;
}

/** Resolves the active skill preset pill state ('any' | '310' | 'custom'). */
export function resolveSkillPresetMode(
  minSkillLevels: (number | null)[],
  customExpanded: boolean,
): SupportSkillPresetMode {
  const allNull = minSkillLevels.every((v) => v === null);
  const allTen =
    minSkillLevels.length === 3 &&
    minSkillLevels[0] === 10 &&
    minSkillLevels[1] === 10 &&
    minSkillLevels[2] === 10;
  if (customExpanded) return 'custom';
  if (allNull) return 'any';
  if (allTen) return '310';
  return 'custom';
}

/**
 * Counts how many non-default advanced support filter criteria are active inside
 * the collapsed "Advanced filters" section so players notice active constraints at a glance.
 */
export function countActiveAdvancedSupportFilters(criteria: ExtendedSupportCriteria): number {
  let count = 0;
  if (criteria.formId !== null) count += 1;
  if (criteria.minLevel !== null) count += 1;
  if (criteria.minNpLevel !== null) count += 1;
  if (criteria.maxAscended !== null) count += 1;
  for (const appendLv of criteria.minAppendLevels) {
    if (appendLv !== null) count += 1;
  }
  if (criteria.classScore !== null) count += 1;
  if (criteria.grandScore !== null) count += 1;
  if (criteria.grandSupport) count += 1;
  if (criteria.bondCeEffect !== 'any') count += 1;
  if (criteria.extraCeCandidates.length > 0) count += 1;
  if (criteria.allowStoryNpcFallback) count += 1;
  return count;
}

/** Maps raw SupportCriteriaDiff field keys (e.g. minLevel, minSkillLevels.0) to localized labels. */
export function formatSupportDiffField(field: string, t: TFunction<'fgaa'>): string {
  const skillMatch = /^minSkillLevels\.(\d+)$/.exec(field);
  if (skillMatch) {
    return t('formation.supportFilter.diffFields.minSkillLevel', {
      number: Number(skillMatch[1]) + 1,
    });
  }
  const appendMatch = /^minAppendLevels\.(\d+)$/.exec(field);
  if (appendMatch) {
    return t('formation.supportFilter.diffFields.minAppendLevel', {
      number: Number(appendMatch[1]) + 1,
    });
  }
  return t(`formation.supportFilter.diffFields.${field}`, { defaultValue: field });
}

/** Formats raw SupportCriteriaDiff values into readable localized display strings. */
export function formatSupportDiffValue(
  field: string,
  value: SupportCriteriaDiff['before'],
  entries: Record<string, CatalogEntry>,
  t: TFunction<'fgaa'>,
): string {
  const unlimited = t('formation.supportFilter.unlimited');
  if (value === null || value === undefined || value === '') return unlimited;

  if (typeof value === 'boolean') {
    return value ? t('formation.yes') : t('formation.no');
  }

  if (field === 'servantId' && typeof value === 'number') {
    return (
      entries[`servant:${value}`]?.name ??
      t('formation.unresolvedEntry', { kind: t('catalog.kinds.servant') })
    );
  }

  if (field === 'formId' && typeof value === 'number') {
    return value === 0 ? t('formation.baseForm') : t('formation.transformedForm');
  }

  if (field === 'bondCeEffect' && typeof value === 'string') {
    return t(`formation.supportFilter.bondCeEffects.${value}`, { defaultValue: value });
  }

  if (field === 'classTab' && typeof value === 'string') {
    return t(`formation.supportFilter.classTabs.${value}`, { defaultValue: value });
  }

  if (field === 'memberType' && typeof value === 'string') {
    return t(`formation.memberTypes.${value}`, { defaultValue: value });
  }

  if ((field === 'normalCeCandidates' || field === 'extraCeCandidates') && typeof value === 'string') {
    const mlbTag = t('formation.supportFilter.diffMlbTag');
    return value
      .split(',')
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((token) => {
        const [idPart, flag] = token.split(':');
        const idNum = Number(idPart);
        const ceName = Number.isFinite(idNum)
          ? (entries[`craftEssence:${idNum}`]?.name ??
            t('formation.unresolvedEntry', { kind: t('catalog.kinds.craftEssence') }))
          : token;
        return flag === 'MLB' ? `${ceName} (${mlbTag})` : ceName;
      })
      .join(' / ');
  }

  if (
    field === 'minLevel' ||
    field.startsWith('minSkillLevels.') ||
    field.startsWith('minAppendLevels.')
  ) {
    return `Lv.${value}`;
  }

  return String(value);
}

export function FormationSupportFilter({
  slotIndex,
  formation,
  partyEditor,
  legacyConfig,
  entries,
  region,
  onCommit,
  onPickSupportServant,
  onPickSupportCe,
  initialAdvancedOpen = false,
}: {
  slotIndex: number;
  formation: Formation;
  partyEditor: PartyEditorConfig;
  legacyConfig?: FgaConfig;
  entries: Record<string, CatalogEntry>;
  region?: ChaldeaRegion | null;
  onCommit(change: (value: { formation: Formation; partyEditor: PartyEditorConfig }) => void): void;
  onPickSupportServant(): void;
  onPickSupportCe(slot: 'normal' | 'extra'): void;
  initialAdvancedOpen?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const [pendingCopy, setPendingCopy] = useState<{
    next: ExtendedSupportCriteria;
    diffs: SupportCriteriaDiff[];
  } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);
  const [customSkillsOpen, setCustomSkillsOpen] = useState(false);
  const [keptLegacyInSession, setKeptLegacyInSession] = useState(false);
  const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);
  const autoSyncedRef = useRef(false);

  const slots = partyEditor.slots ?? defaultSlotMeta(formation.supportSlot);
  const currentMemberType: MemberType =
    slots[slotIndex]?.memberType ??
    (slotIndex === formation.supportSlot ? 'player_support' : 'own');
  const isSupportSlot = slotIndex === formation.supportSlot;
  const source: SupportCriteriaSource = partyEditor.supportSource ?? 'legacy';
  const hasLegacyRules = hasUnmigratedLegacySupportRules(legacyConfig);
  const isExplicitLegacy = source === 'legacy' && (hasLegacyRules || keptLegacyInSession);

  // Auto-sync clean formations directly into party support criteria (no manual 3-source switch)
  useEffect(() => {
    const needsInitialAutoSync =
      source === 'legacy' && !hasLegacyRules && !keptLegacyInSession;
    const needsSeedFormationCriteria =
      source === 'formation' && !partyEditor.formationSupportCriteria;
    if ((!needsInitialAutoSync && !needsSeedFormationCriteria) || autoSyncedRef.current) {
      return;
    }
    autoSyncedRef.current = true;
    onCommit(({ formation: nextFormation, partyEditor: draft }) => {
      draft.supportSource = 'formation';
      draft.formationSupportCriteria = buildAutoSyncedSupportCriteria(
        nextFormation,
        draft,
        draft.formationSupportCriteria,
      );
    });
  }, [source, hasLegacyRules, keptLegacyInSession, partyEditor.formationSupportCriteria, onCommit]);

  const activeField: 'formationSupportCriteria' | 'customSupportCriteria' =
    source === 'custom' ? 'customSupportCriteria' : 'formationSupportCriteria';

  const activeCriteria: ExtendedSupportCriteria | null = isExplicitLegacy
    ? null
    : source === 'custom'
      ? (partyEditor.customSupportCriteria ?? emptyExtendedSupportCriteria())
      : (partyEditor.formationSupportCriteria ??
        buildAutoSyncedSupportCriteria(formation, partyEditor));

  const effectivePartyEditorForSummary: PartyEditorConfig = isExplicitLegacy
    ? partyEditor
    : {
        ...partyEditor,
        supportSource: source === 'custom' ? 'custom' : 'formation',
        [activeField]: activeCriteria,
      };
  const summary = resolveEffectiveSupportSummary(
    legacyConfig ?? {},
    effectivePartyEditorForSummary,
    formation,
  );
  const legacySummary = extractLegacySupportSummary(legacyConfig ?? {});

  const name = (kind: CatalogKind, id: number | null) =>
    id === null
      ? t('formation.supportFilter.anyServant')
      : (entries[`${kind}:${id}`]?.name ??
        t('formation.unresolvedEntry', { kind: t(`catalog.kinds.${kind}`) }));

  const ensureActiveCriteriaInDraft = (
    nextFormation: Formation,
    draft: PartyEditorConfig,
  ): 'formationSupportCriteria' | 'customSupportCriteria' => {
    const draftSource = draft.supportSource ?? 'legacy';
    if (draftSource === 'custom') {
      if (!draft.customSupportCriteria) {
        draft.customSupportCriteria = emptyExtendedSupportCriteria();
      }
      return 'customSupportCriteria';
    }
    draft.supportSource = 'formation';
    if (!draft.formationSupportCriteria) {
      draft.formationSupportCriteria = buildAutoSyncedSupportCriteria(nextFormation, draft);
    }
    return 'formationSupportCriteria';
  };

  const updateCriteria = (
    mutate: (criteria: ExtendedSupportCriteria) => ExtendedSupportCriteria | void,
  ) => {
    setKeptLegacyInSession(false);
    onCommit(({ formation: nextFormation, partyEditor: draft }) => {
      const targetField = ensureActiveCriteriaInDraft(nextFormation, draft);
      const current = structuredClone(draft[targetField] ?? emptyExtendedSupportCriteria());
      const replaced = mutate(current);
      draft[targetField] = replaced ?? current;
    });
  };

  const handlePickSupportServant = () => {
    if (source === 'legacy') {
      setKeptLegacyInSession(false);
      onCommit(({ formation: nextFormation, partyEditor: draft }) => {
        ensureActiveCriteriaInDraft(nextFormation, draft);
      });
    }
    onPickSupportServant();
  };

  const handlePickSupportCe = (slotKind: 'normal' | 'extra') => {
    if (source === 'legacy') {
      setKeptLegacyInSession(false);
      onCommit(({ formation: nextFormation, partyEditor: draft }) => {
        ensureActiveCriteriaInDraft(nextFormation, draft);
      });
    }
    onPickSupportCe(slotKind);
  };

  const handleMemberTypeChange = (nextType: MemberType) => {
    if (nextType === currentMemberType) return;
    if (nextType === 'own' && isSupportSlot) return;
    onCommit(({ formation: nextFormation, partyEditor: draft }) => {
      const previousSupport = nextFormation.supportSlot;
      if (nextType !== 'own') {
        nextFormation.supportSlot = slotIndex;
      }
      const nextSlots = structuredClone(draft.slots ?? defaultSlotMeta(previousSupport));
      for (let i = 0; i < 6; i++) {
        if (i === slotIndex) {
          nextSlots[i].memberType = nextType;
        } else if (nextType !== 'own' && nextSlots[i].memberType !== 'own') {
          nextSlots[i].memberType = 'own';
        }
      }
      draft.slots = nextSlots;
      if (nextType !== 'own' && draft.formationSupportCriteria) {
        draft.formationSupportCriteria.memberType = nextType;
      }
    });
  };

  const handleMigrateLegacy = () => {
    setPendingCopy(null);
    setKeptLegacyInSession(false);
    setLegacyBannerDismissed(false);
    onCommit(({ formation: nextFormation, partyEditor: draft }) => {
      draft.supportSource = 'formation';
      draft.formationSupportCriteria = migrateLegacySupportToCriteria(
        legacyConfig,
        nextFormation,
        draft,
      );
    });
  };

  const handleSwitchBackToLegacy = () => {
    setPendingCopy(null);
    setKeptLegacyInSession(true);
    setLegacyBannerDismissed(true);
    onCommit(({ partyEditor: draft }) => {
      draft.supportSource = 'legacy';
    });
  };

  const formatLegacySummaryText = () =>
    t('formation.supportFilter.legacyActive', {
      mode: t(`settings.options.${legacySummary.mode}`, { defaultValue: legacySummary.mode }),
      supportClass: t(`settings.options.${legacySummary.supportClass}`, {
        defaultValue: legacySummary.supportClass,
      }),
      servants:
        legacySummary.servants.join(', ') || t('formation.supportFilter.unlimited'),
      ces:
        legacySummary.craftEssences.join(', ') || t('formation.supportFilter.unlimited'),
    });

  const renderCeSlot = (
    slotKind: 'normal' | 'extra',
    title: string,
    candidates: SupportCeCandidate[],
  ) => (
    <div className="formation-ce-slot">
      <div className="formation-tools">
        <strong>{title}</strong>
        <span className="formation-muted">
          {t('formation.supportFilter.candidateCount', { count: candidates.length })}
        </span>
        <button
          type="button"
          disabled={candidates.length >= MAX_SUPPORT_CE_CANDIDATES}
          onClick={() => handlePickSupportCe(slotKind)}
        >
          {t('formation.supportFilter.addCandidate')}
        </button>
        {candidates.length > 0 && (
          <button
            type="button"
            onClick={() => updateCriteria((c) => clearSupportCeSlot(c, slotKind))}
          >
            {t('formation.supportFilter.clearSlot')}
          </button>
        )}
      </div>
      {candidates.length > 0 && (
        <ul className="formation-ce-list">
          {candidates.map((candidate, index) => (
            <li key={candidate.ceId} className="formation-ce-item">
              <span>
                {index === 0 && (
                  <b className="formation-badge">{t('formation.supportFilter.primaryBadge')}</b>
                )}{' '}
                {entries[`craftEssence:${candidate.ceId}`]?.name ??
                  t('formation.unresolvedEntry', { kind: t('catalog.kinds.craftEssence') })}
              </span>
              <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                <CheckboxInput
                  checked={candidate.requireMlb}
                  onChange={(e) =>
                    updateCriteria((c) => {
                      const key =
                        slotKind === 'normal' ? 'normalCeCandidates' : 'extraCeCandidates';
                      c[key] = setSupportCeCandidateMlb(c[key], candidate.ceId, e.target.checked);
                    })
                  }
                />
                <span>
                  {candidate.requireMlb
                    ? t('formation.supportFilter.requireMlb')
                    : t('formation.supportFilter.anyMlb')}
                </span>
              </label>
              <button
                type="button"
                onClick={() =>
                  updateCriteria((c) => {
                    const key = slotKind === 'normal' ? 'normalCeCandidates' : 'extraCeCandidates';
                    c[key] = removeSupportCeCandidate(c[key], candidate.ceId);
                  })
                }
              >
                {t('formation.supportFilter.removeCandidate')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  const skillPresetMode: SupportSkillPresetMode = activeCriteria
    ? resolveSkillPresetMode(activeCriteria.minSkillLevels, customSkillsOpen)
    : 'any';
  const advancedActiveCount = activeCriteria
    ? countActiveAdvancedSupportFilters(activeCriteria)
    : 0;

  return (
    <div className="formation-support-filter">
      {/* Unmigrated legacy FGA rule banner (ONLY when legacy rules exist and source is legacy) */}
      {isExplicitLegacy && hasLegacyRules && !legacyBannerDismissed && (
        <section
          role="region"
          data-testid="support-legacy-migration-banner"
          className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 space-y-2 text-xs text-text-primary"
        >
          <div className="font-semibold text-text-primary">
            {t('formation.supportFilter.legacyBannerTitle')}
          </div>
          <p className="text-text-secondary leading-relaxed">
            {t('formation.supportFilter.legacyBannerDesc')}
          </p>
          <p className="rounded-lg border border-border bg-bg-primary/80 px-2.5 py-1.5 text-text-secondary">
            {formatLegacySummaryText()}
          </p>
          <div className="formation-tools">
            <button
              type="button"
              data-testid="support-migrate-from-legacy-btn"
              className="confirm"
              onClick={handleMigrateLegacy}
            >
              {t('formation.supportFilter.legacyMigrateAction')}
            </button>
            <button
              type="button"
              data-testid="support-keep-legacy-btn"
              onClick={() => {
                setKeptLegacyInSession(true);
                setLegacyBannerDismissed(true);
              }}
            >
              {t('formation.supportFilter.legacyKeepAction')}
            </button>
          </div>
        </section>
      )}

      {/* Compact status bar when user explicitly kept legacy rules */}
      {isExplicitLegacy && (legacyBannerDismissed || !hasLegacyRules) && (
        <section
          data-testid="support-legacy-kept-bar"
          className="formation-panel flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-semibold text-text-primary">
              {t('formation.supportFilter.legacyKeptStatus')}
            </div>
            <p className="formation-muted">{formatLegacySummaryText()}</p>
          </div>
          <button
            type="button"
            data-testid="support-enable-formation-btn"
            className="confirm"
            onClick={handleMigrateLegacy}
          >
            {t('formation.supportFilter.enableFormationFilter')}
          </button>
        </section>
      )}

      {/* Member Role + Effective Summary */}
      <section className="formation-panel space-y-2">
        <div className="formation-stats">
          <label>
            {t('formation.memberType')}
            <select
              aria-label={t('formation.memberType')}
              value={currentMemberType}
              onChange={(e) => handleMemberTypeChange(e.target.value as MemberType)}
            >
              {memberTypes.map((type) => (
                <option key={type} value={type} disabled={type === 'own' && isSupportSlot}>
                  {t(`formation.memberTypes.${type}`)}
                </option>
              ))}
            </select>
          </label>
        </div>

        {activeCriteria && (
          <div
            className="space-y-1 border-t border-border pt-2"
            aria-label={t('formation.supportFilter.effectiveTitle')}
          >
            <p className="formation-notice">{t('formation.supportFilter.autoSyncHint')}</p>
            {summary.activeCriteria && (
              <p className="text-xs text-text-primary">
                {t('formation.supportFilter.extendedActive', {
                  source: t(`formation.supportFilter.sources.${summary.source}`),
                  memberType: t(`formation.memberTypes.${summary.activeCriteria.memberType}`),
                  servant: name('servant', summary.activeCriteria.servantId),
                  tab: t(`formation.supportFilter.classTabs.${summary.activeCriteria.classTab}`),
                })}
                {(summary.activeCriteria.classScore !== null ||
                  summary.activeCriteria.grandScore !== null) && (
                  <span className="ml-2 text-text-secondary">
                    · {t('formation.supportFilter.classScore')} /{' '}
                    {t('formation.supportFilter.grandScore')}:{' '}
                    {formatScorePair(
                      summary.activeCriteria.classScore,
                      summary.activeCriteria.grandScore,
                    )}
                  </span>
                )}
              </p>
            )}
            {summary.requiresExtendedRuntime &&
              summary.unsupportedReasons.length === 0 &&
              !summary.issues.some((i) => i.severity === 'error') && (
                <p role="status" className="formation-ready-badge">
                  {t('formation.supportFilter.hostRuntimeReady')}
                </p>
              )}
            {summary.requiresExtendedRuntime &&
              (summary.unsupportedReasons.length > 0 ||
                summary.issues.some((i) => i.severity === 'error')) && (
                <p role="alert" className="formation-warning">
                  {t('formation.supportFilter.runtimeUnsupported')}
                </p>
              )}
            {summary.issues.length > 0 && (
              <ul className="formation-issue-list" role="alert">
                {summary.issues.map((issue, i) => (
                  <li key={`${issue.field}:${issue.code}:${i}`}>
                    {t(`formation.supportFilter.issues.${issue.code}`, {
                      defaultValue: issue.code,
                    })}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* LAYER 1: High-Frequency Support Criteria (Servant, CE & MLB, Class Tab, Friends Switch, Skill Preset) */}
      {activeCriteria && (
        <section className="formation-panel space-y-3" data-testid="support-primary-form">
          <div className="formation-tools">
            <button
              type="button"
              data-testid="support-choose-servant-btn"
              onClick={handlePickSupportServant}
            >
              {t('formation.supportFilter.chooseServant')} ·{' '}
              {name('servant', activeCriteria.servantId)}
            </button>
            {activeCriteria.servantId !== null && (
              <button
                type="button"
                onClick={() => updateCriteria((c) => setSupportCriteriaServant(c, null))}
              >
                {t('formation.supportFilter.clearServant')}
              </button>
            )}
            <button
              type="button"
              data-testid="support-copy-from-sim-btn"
              onClick={() => {
                const preview = buildCriteriaFromSimulationSlot(
                  formation.slots[formation.supportSlot],
                  activeCriteria,
                );
                setPendingCopy(preview);
              }}
            >
              {t('formation.supportFilter.copyFromSim')}
            </button>
          </div>

          {pendingCopy && (
            <div
              className="formation-confirm-box"
              role="region"
              data-testid="support-copy-diff-box"
            >
              <strong>
                {t('formation.supportFilter.copyConfirmTitle', {
                  count: pendingCopy.diffs.length,
                })}
              </strong>
              {pendingCopy.diffs.length === 0 ? (
                <p className="formation-muted">{t('formation.supportFilter.copyNoDiff')}</p>
              ) : (
                <ul className="formation-diff-list">
                  {pendingCopy.diffs.map((diff) => (
                    <li key={diff.field}>
                      {formatSupportDiffField(diff.field, t)}:{' '}
                      {formatSupportDiffValue(diff.field, diff.before, entries, t)} →{' '}
                      {formatSupportDiffValue(diff.field, diff.after, entries, t)}
                    </li>
                  ))}
                </ul>
              )}
              <div className="formation-tools">
                <button
                  type="button"
                  className="confirm"
                  onClick={() => {
                    const next = pendingCopy.next;
                    setPendingCopy(null);
                    updateCriteria(() => next);
                  }}
                >
                  {t('formation.supportFilter.copyApply')}
                </button>
                <button type="button" onClick={() => setPendingCopy(null)}>
                  {t('formation.supportFilter.copyCancel')}
                </button>
              </div>
            </div>
          )}

          {/* Normal CE Candidates + MLB */}
          {renderCeSlot(
            'normal',
            t('formation.supportFilter.normalCeSlot'),
            activeCriteria.normalCeCandidates,
          )}

          {/* Class Tab Scope & Friends-Only Switch */}
          <div className="formation-stats">
            <label>
              {t('formation.supportFilter.classTab')}
              <select
                aria-label={t('formation.supportFilter.classTab')}
                value={activeCriteria.classTab}
                onChange={(e) =>
                  updateCriteria((c) => {
                    c.classTab = e.target.value as SupportClassTab;
                    if (c.classTab !== 'class') {
                      c.alsoCheckAll = false;
                      c.alsoCheckMix = false;
                    }
                  })
                }
              >
                {supportClassTabs.map((tab) => (
                  <option
                    key={tab}
                    value={tab}
                    disabled={
                      (tab === 'class' && activeCriteria.servantId === null) ||
                      (tab === 'current' && activeCriteria.servantId !== null)
                    }
                  >
                    {t(`formation.supportFilter.classTabs.${tab}`)}
                  </option>
                ))}
              </select>
            </label>

            {activeCriteria.classTab === 'class' && (
              <div className="flex flex-wrap items-center gap-3 self-end py-1">
                <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                  <CheckboxInput
                    checked={activeCriteria.alsoCheckAll === true}
                    onChange={(e) =>
                      updateCriteria((c) => {
                        c.alsoCheckAll = e.target.checked;
                      })
                    }
                  />
                  <span>{t('formation.supportFilter.alsoCheckAll')}</span>
                </label>
                <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs text-text-primary">
                  <CheckboxInput
                    checked={activeCriteria.alsoCheckMix === true}
                    onChange={(e) =>
                      updateCriteria((c) => {
                        c.alsoCheckMix = e.target.checked;
                      })
                    }
                  />
                  <span>{t('formation.supportFilter.alsoCheckMix')}</span>
                </label>
              </div>
            )}
          </div>

          {/* Intuitive Friends-Only Switch (replaces 3-state select) */}
          <label
            data-testid="support-friends-only-row"
            className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs text-text-primary"
          >
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block font-medium text-text-primary">
                {t('formation.supportFilter.friendsOnly')}
              </span>
              <span className="block text-[11px] text-text-muted">
                {t('formation.supportFilter.friendsOnlyHint')}
              </span>
            </span>
            <SwitchInput
              data-testid="support-friends-only-switch"
              aria-label={t('formation.supportFilter.friendsOnly')}
              checked={activeCriteria.friendsOnly === true}
              onChange={(e) =>
                updateCriteria((c) => {
                  c.friendsOnly = e.target.checked ? true : null;
                })
              }
            />
          </label>

          {/* Skill Level Preset (Any / 310 / Custom) */}
          <div className="space-y-2" data-testid="support-skill-preset-section">
            <FormationChoicePills
              label={t('formation.supportFilter.skillPresetLabel')}
              value={skillPresetMode}
              disabled={activeCriteria.servantId === null}
              compact
              options={[
                { value: 'any', label: t('formation.supportFilter.skillPresets.any') },
                { value: '310', label: t('formation.supportFilter.skillPresets.max310') },
                { value: 'custom', label: t('formation.supportFilter.skillPresets.custom') },
              ]}
              onChange={(val) => {
                if (val === 'any') {
                  setCustomSkillsOpen(false);
                  updateCriteria((c) => {
                    c.minSkillLevels = [null, null, null];
                  });
                } else if (val === '310') {
                  setCustomSkillsOpen(false);
                  updateCriteria((c) => {
                    c.minSkillLevels = [10, 10, 10];
                  });
                } else {
                  setCustomSkillsOpen(true);
                }
              }}
            />
            {activeCriteria.servantId === null && (
              <p className="formation-muted">{t('formation.supportFilter.skillPresetNeedServant')}</p>
            )}
            {activeCriteria.servantId !== null && skillPresetMode === 'custom' && (
              <div className="formation-stats formation-stats-3col" data-testid="support-custom-skills-panel">
                {[0, 1, 2].map((index) => (
                  <FormationSliderControl
                    key={`s:${index}`}
                    label={t('formation.supportFilter.minSkill', { number: index + 1 })}
                    value={activeCriteria.minSkillLevels[index]}
                    min={1}
                    max={10}
                    step={1}
                    compact
                    placeholder={t('formation.supportFilter.unlimited')}
                    onChange={(parsed) =>
                      updateCriteria((c) => {
                        c.minSkillLevels[index] = parsed;
                      })
                    }
                  />
                ))}
              </div>
            )}
          </div>

          {/* LAYER 2: Default-Collapsed Advanced Filters (16+ high-order controls, zero omission) */}
          <div className="rounded-xl border border-border bg-bg-primary/60">
            <button
              type="button"
              data-testid="support-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="!flex !min-h-[44px] !w-full !items-center !justify-between !gap-2 !rounded-xl !border-0 !bg-transparent !px-3 !py-2.5 !text-left !whitespace-normal hover:!bg-bg-hover/60"
            >
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center gap-2 text-xs font-semibold text-text-primary">
                  <span>{t('formation.supportFilter.advancedTitle')}</span>
                  {advancedActiveCount > 0 && (
                    <span
                      data-testid="support-advanced-active-count"
                      className="rounded-full border border-accent/35 bg-accent/12 px-2 py-0.5 text-[11px] font-semibold text-accent"
                    >
                      {t('formation.supportFilter.advancedActiveCount', {
                        count: advancedActiveCount,
                      })}
                    </span>
                  )}
                </span>
                <span className="block text-[11px] font-normal text-text-muted">
                  {t('formation.supportFilter.advancedSubtitle')}
                </span>
              </span>
              {advancedOpen ? (
                <ChevronDown size={16} className="shrink-0 text-text-secondary" aria-hidden="true" />
              ) : (
                <ChevronRight
                  size={16}
                  className="shrink-0 text-text-secondary"
                  aria-hidden="true"
                />
              )}
            </button>

            {advancedOpen && (
              <div
                data-testid="support-advanced-panel"
                className="space-y-3 border-t border-border p-3"
              >
                <div className="formation-stats">
                  <label>
                    {t('formation.supportFilter.form')}
                    <select
                      aria-label={t('formation.supportFilter.form')}
                      disabled={activeCriteria.servantId === null}
                      value={activeCriteria.formId === null ? '' : String(activeCriteria.formId)}
                      onChange={(e) => {
                        const val = e.target.value === '' ? null : Number(e.target.value);
                        updateCriteria((c) => {
                          c.formId = val;
                        });
                      }}
                    >
                      <option value="">{t('formation.supportFilter.formAny')}</option>
                      <option value="0">{t('formation.baseForm')}</option>
                      {!!entries[`servant:${activeCriteria.servantId}`]?.transformId && (
                        <option value={entries[`servant:${activeCriteria.servantId}`].transformId}>
                          {t('formation.transformedForm')}
                        </option>
                      )}
                      {activeCriteria.formId != null &&
                        activeCriteria.formId > 0 &&
                        activeCriteria.formId !==
                          entries[`servant:${activeCriteria.servantId}`]?.transformId && (
                          <option value={activeCriteria.formId}>
                            {t('formation.transformedForm')}
                          </option>
                        )}
                    </select>
                  </label>

                  <FormationSliderControl
                    label={t('formation.supportFilter.minLevel')}
                    value={activeCriteria.minLevel}
                    min={1}
                    max={120}
                    step={1}
                    showStepper
                    compact
                    disabled={activeCriteria.servantId === null}
                    placeholder={t('formation.supportFilter.unlimited')}
                    onChange={(parsed) =>
                      updateCriteria((c) => {
                        c.minLevel = parsed;
                      })
                    }
                  />

                  <FormationSliderControl
                    label={t('formation.supportFilter.minNpLevel')}
                    value={activeCriteria.minNpLevel}
                    min={1}
                    max={5}
                    step={1}
                    compact
                    disabled={activeCriteria.servantId === null}
                    placeholder={t('formation.supportFilter.unlimited')}
                    onChange={(parsed) =>
                      updateCriteria((c) => {
                        c.minNpLevel = parsed;
                      })
                    }
                  />

                  <FormationChoicePills
                    label={t('formation.supportFilter.maxAscended')}
                    value={
                      activeCriteria.maxAscended === null
                        ? ''
                        : String(activeCriteria.maxAscended)
                    }
                    disabled={activeCriteria.servantId === null}
                    compact
                    options={[
                      { value: '', label: t('formation.supportFilter.unlimited') },
                      { value: 'true', label: t('formation.yes') },
                      { value: 'false', label: t('formation.no') },
                    ]}
                    onChange={(val) =>
                      updateCriteria((c) => {
                        c.maxAscended = val === '' ? null : val === 'true';
                      })
                    }
                  />
                </div>

                {/* Append Skills 1-5 */}
                <div className="formation-stats">
                  {[0, 1, 2, 3, 4].map((index) => (
                    <FormationSliderControl
                      key={`a:${index}`}
                      label={t('formation.supportFilter.minAppend', { number: index + 1 })}
                      value={activeCriteria.minAppendLevels[index]}
                      min={1}
                      max={10}
                      step={1}
                      compact
                      disabled={activeCriteria.servantId === null}
                      placeholder={t('formation.supportFilter.unlimited')}
                      onChange={(parsed) =>
                        updateCriteria((c) => {
                          c.minAppendLevels[index] = parsed;
                        })
                      }
                    />
                  ))}
                </div>

                {/* Class Score & Grand Score */}
                <div className="formation-stats">
                  <FormationSliderControl
                    label={t('formation.supportFilter.classScore')}
                    value={activeCriteria.classScore}
                    min={SUPPORT_SCORE_MIN}
                    max={Math.min(SUPPORT_SCORE_MAX, 100)}
                    step={1}
                    showStepper
                    compact
                    placeholder={t('formation.supportFilter.unlimited')}
                    onChange={(parsed) =>
                      updateCriteria((c) => {
                        c.classScore = parsed;
                      })
                    }
                  />

                  <FormationSliderControl
                    label={t('formation.supportFilter.grandScore')}
                    value={activeCriteria.grandScore}
                    min={SUPPORT_SCORE_MIN}
                    max={Math.min(SUPPORT_SCORE_MAX, 100)}
                    step={1}
                    showStepper
                    compact
                    placeholder={t('formation.supportFilter.unlimited')}
                    onChange={(parsed) =>
                      updateCriteria((c) => {
                        c.grandScore = parsed;
                      })
                    }
                  />
                </div>
                <p className="formation-notice">{t('formation.supportFilter.scoreHint')}</p>

                {/* Grand Support (3 CEs) & Story NPC Fallback */}
                <div className="space-y-2">
                  <label className="flex min-h-[40px] cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-bg-secondary px-3 py-2 text-xs text-text-primary">
                    <span className="font-medium">
                      {t('formation.supportFilter.grandSupport')}
                    </span>
                    <SwitchInput
                      data-testid="support-grand-switch"
                      aria-label={t('formation.supportFilter.grandSupport')}
                      checked={activeCriteria.grandSupport}
                      onChange={(e) =>
                        updateCriteria((c) => {
                          c.grandSupport = e.target.checked;
                        })
                      }
                    />
                  </label>

                  {activeCriteria.grandSupport && (
                    <div className="space-y-2 rounded-xl border border-border bg-bg-secondary/70 p-2.5">
                      <div className="formation-stats">
                        <label>
                          {t('formation.supportFilter.bondCeSlot')}
                          <select
                            aria-label={t('formation.supportFilter.bondCeSlot')}
                            value={activeCriteria.bondCeEffect}
                            onChange={(e) =>
                              updateCriteria((c) => {
                                c.bondCeEffect = e.target.value as BondCeEffect;
                              })
                            }
                          >
                            {bondCeEffects.map((effect) => (
                              <option key={effect} value={effect}>
                                {t(`formation.supportFilter.bondCeEffects.${effect}`)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      {renderCeSlot(
                        'extra',
                        t('formation.supportFilter.extraCeSlot'),
                        activeCriteria.extraCeCandidates,
                      )}
                    </div>
                  )}

                  <label className="flex min-h-[40px] cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-bg-secondary px-3 py-2 text-xs text-text-primary">
                    <span className="font-medium">
                      {t('formation.supportFilter.allowStoryNpcFallback')}
                    </span>
                    <SwitchInput
                      data-testid="support-npc-fallback-switch"
                      aria-label={t('formation.supportFilter.allowStoryNpcFallback')}
                      checked={activeCriteria.allowStoryNpcFallback}
                      onChange={(e) =>
                        updateCriteria((c) => {
                          c.allowStoryNpcFallback = e.target.checked;
                        })
                      }
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          <SupportLiquidityBar
            criteria={activeCriteria}
            server={regionToTelemetryServer(
              region ?? chaldeaRegionForFga(String(legacyConfig?.battle_config_server ?? '')),
            )}
            resolvedClassTab={
              activeCriteria.servantId !== null
                ? classIdToSupportTab(entries[`servant:${activeCriteria.servantId}`]?.classId)
                : undefined
            }
            onApplyPatch={(patch) =>
              updateCriteria((c) => {
                for (const [k, v] of Object.entries(patch)) {
                  if (v !== undefined) {
                    (c as Record<string, unknown>)[k] = v;
                  }
                }
              })
            }
          />
        </section>
      )}

      {/* Collapsible Compatibility Entry to View or Revert to Legacy FGA Rule (preserves historical config) */}
      <details
        data-testid="support-legacy-compat-details"
        className="rounded-xl border border-border bg-bg-secondary px-3 py-2 text-xs text-text-secondary"
      >
        <summary className="cursor-pointer select-none font-medium text-text-primary">
          {t('formation.supportFilter.legacySectionTitle')}
        </summary>
        <div className="mt-2 space-y-2 border-t border-border pt-2">
          <p className="formation-muted">
            {hasLegacyRules
              ? formatLegacySummaryText()
              : t('formation.supportFilter.legacyRuleEmpty')}
          </p>
          <div className="formation-tools">
            {isExplicitLegacy ? (
              <button
                type="button"
                className="confirm"
                onClick={handleMigrateLegacy}
              >
                {t('formation.supportFilter.enableFormationFilter')}
              </button>
            ) : (
              <button
                type="button"
                data-testid="support-switch-to-legacy-btn"
                onClick={handleSwitchBackToLegacy}
              >
                {t('formation.supportFilter.switchBackToLegacy')}
              </button>
            )}
          </div>
        </div>
      </details>
    </div>
  );
}
