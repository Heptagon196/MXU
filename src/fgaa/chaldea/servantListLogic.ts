import i18n, { type TFunction } from 'i18next';
import type { TraitExprNode, WikiServantSummary } from './chaldeaDataStore';
import {
  MAIN_CLASS_FILTER_ORDER,
  MOONCELL_ATTRIBUTE_OPTIONS,
  MOONCELL_GENDER_OPTIONS,
  MOONCELL_OTHER_TRAIT_OPTIONS,
  MOONCELL_PERSONALITY_OPTIONS,
  MOONCELL_POLICY_OPTIONS,
  battleTraitOptionLabel,
  matchesLocalizedEntityQuery,
  npTypeLabel,
  pickLocalizedEntityName,
  type BattleTraitOption,
} from './wikiHelpers';

export type ServantSortKey = 'no' | 'rarity' | 'atk' | 'hp';

export interface ServantQuickFilters {
  rarity: number | null;
  classId: number | null;
  npCard: number | null;
}

export interface ServantPanelFilters {
  npTypes: string[];
  genders: number[];
  policies: number[];
  personalities: number[];
  attributes: number[];
  otherTraits: number[];
  traitMatchAll: boolean;
  traitInvert: boolean;
}

export interface OmittedAdvancedFilter {
  key: 'search' | 'class' | 'rarity' | 'npCard' | 'npType';
  label: string;
  value: string;
}

export type ServantPanelChipGroup =
  | 'npType'
  | 'gender'
  | 'policy'
  | 'personality'
  | 'attribute'
  | 'otherTrait';

export interface AppliedPanelChip {
  id: string;
  group: ServantPanelChipGroup;
  value: string | number;
  label: string;
}

export interface AppliedOtherTraitsGroup {
  matchAll: boolean;
  inverted: boolean;
  modeLabel: string;
  items: AppliedPanelChip[];
}

export interface AppliedPanelSummary {
  chips: AppliedPanelChip[];
  otherTraitsGroup: AppliedOtherTraitsGroup | null;
  totalCount: number;
}

export type ServantTranslateFn =
  | TFunction<'fgaa', undefined>
  | TFunction
  | ((key: string, options?: { defaultValue?: string; [k: string]: unknown }) => string);

export const SERVANT_NP_TYPE_OPTIONS = ['aoe', 'st', 'support'] as const;

export const EMPTY_SERVANT_QUICK_FILTERS: ServantQuickFilters = {
  rarity: null,
  classId: null,
  npCard: null,
};

export const EMPTY_SERVANT_PANEL_FILTERS: ServantPanelFilters = {
  npTypes: [],
  genders: [],
  policies: [],
  personalities: [],
  attributes: [],
  otherTraits: [],
  traitMatchAll: false,
  traitInvert: false,
};

function translateText(
  t: ServantTranslateFn | undefined,
  key: string,
  defaultValue: string,
  params?: Record<string, unknown>,
): string {
  if (t) {
    const fn = t as (k: string, opts: Record<string, unknown>) => string;
    return String(fn(key, params ? { defaultValue, ...params } : { defaultValue }));
  }
  if (i18n.isInitialized) {
    return i18n.t(key, { ns: 'fgaa', defaultValue, ...(params ?? {}) });
  }
  if (!params) return defaultValue;
  return defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k) => String(params[k] ?? ''));
}

export function clonePanelFilters(panel: ServantPanelFilters): ServantPanelFilters {
  return {
    npTypes: [...panel.npTypes],
    genders: [...panel.genders],
    policies: [...panel.policies],
    personalities: [...panel.personalities],
    attributes: [...panel.attributes],
    otherTraits: [...panel.otherTraits],
    traitMatchAll: panel.traitMatchAll,
    traitInvert: panel.traitInvert,
  };
}

function areStringSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  const sa = Array.from(new Set(a)).sort();
  const sb = Array.from(new Set(b)).sort();
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

function areNumberSetsEqual(a: readonly number[], b: readonly number[]): boolean {
  const sa = Array.from(new Set(a)).sort((x, y) => x - y);
  const sb = Array.from(new Set(b)).sort((x, y) => x - y);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

export function arePanelFiltersEqual(
  a: ServantPanelFilters,
  b: ServantPanelFilters,
): boolean {
  return (
    areStringSetsEqual(a.npTypes, b.npTypes) &&
    areNumberSetsEqual(a.genders, b.genders) &&
    areNumberSetsEqual(a.policies, b.policies) &&
    areNumberSetsEqual(a.personalities, b.personalities) &&
    areNumberSetsEqual(a.attributes, b.attributes) &&
    areNumberSetsEqual(a.otherTraits, b.otherTraits) &&
    a.traitMatchAll === b.traitMatchAll &&
    a.traitInvert === b.traitInvert
  );
}

export function countActivePanelFilters(panel: ServantPanelFilters): number {
  return (
    panel.npTypes.length +
    panel.genders.length +
    panel.policies.length +
    panel.personalities.length +
    panel.attributes.length +
    panel.otherTraits.length
  );
}

export function hasAnyQuickServantFilter(quick: ServantQuickFilters): boolean {
  return quick.rarity !== null || quick.classId !== null || quick.npCard !== null;
}

export function hasAnyServantFilter(
  quick: ServantQuickFilters,
  panel: ServantPanelFilters,
): boolean {
  return hasAnyQuickServantFilter(quick) || countActivePanelFilters(panel) > 0;
}

export interface ServantFilterOptions {
  search: string;
  quick: ServantQuickFilters;
  panel: ServantPanelFilters;
  communityNames?: Record<string, { nameCn?: string }>;
}

export function filterServants(
  servants: readonly WikiServantSummary[],
  opts: ServantFilterOptions,
): WikiServantSummary[] {
  const { quick, panel, communityNames } = opts;
  const q = opts.search.trim().toLowerCase();

  const activeClassEntry =
    quick.classId !== null
      ? MAIN_CLASS_FILTER_ORDER.find((c) => c.id === quick.classId)
      : undefined;
  const activeClassIds = activeClassEntry
    ? (activeClassEntry.matchIds ?? [activeClassEntry.id])
    : quick.classId !== null
      ? [quick.classId]
      : null;

  return servants.filter((s) => {
    // Hide unnumbered transformation/special forms (collectionNo === 0) and enemy-only records
    if (s.collectionNo <= 0 || s.svtType === 'enemyCollectionDetail') return false;
    if (quick.rarity !== null && s.rarity !== quick.rarity) return false;
    if (activeClassIds !== null && !activeClassIds.includes(s.classId)) return false;
    if (quick.npCard !== null && s.npCard !== quick.npCard) return false;

    if (panel.npTypes.length > 0 && !panel.npTypes.includes(s.npType)) return false;

    const tIds = s.traitIds ?? [];
    const hasTrait = (tid: number): boolean => {
      if (tid === -2008) return !tIds.includes(2008); // EA不特攻
      if (tid === -303) {
        // 善/恶 其他（非善/中庸/恶，如狂、夏、花嫁等）
        return !tIds.includes(303) && !tIds.includes(304) && !tIds.includes(305);
      }
      return tIds.includes(tid);
    };

    if (panel.genders.length > 0) {
      const gOk = panel.genders.some((tid) => {
        if (tIds.length > 0) return hasTrait(tid);
        return (
          (tid === 1 && s.gender === 'male') ||
          (tid === 2 && s.gender === 'female') ||
          (tid === 3 && s.gender === 'unknown')
        );
      });
      if (!gOk) return false;
    }

    if (panel.policies.length > 0 && !panel.policies.some(hasTrait)) return false;
    if (panel.personalities.length > 0 && !panel.personalities.some(hasTrait)) return false;

    if (panel.attributes.length > 0) {
      const aOk = panel.attributes.some((tid) => {
        if (tIds.length > 0) return hasTrait(tid);
        return (
          (tid === 200 && s.attribute === 'sky') ||
          (tid === 201 && s.attribute === 'earth') ||
          (tid === 202 && s.attribute === 'human') ||
          (tid === 203 && s.attribute === 'star') ||
          (tid === 204 && s.attribute === 'beast')
        );
      });
      if (!aOk) return false;
    }

    if (panel.otherTraits.length > 0) {
      const matched = panel.traitMatchAll
        ? panel.otherTraits.every(hasTrait)
        : panel.otherTraits.some(hasTrait);
      if (panel.traitInvert ? matched : !matched) return false;
    }

    if (!q) return true;
    const commName = communityNames?.[String(s.id)]?.nameCn?.toLowerCase() ?? '';
    return (
      matchesLocalizedEntityQuery(s, q) ||
      (commName.length > 0 && commName.includes(q)) ||
      String(s.collectionNo).includes(q) ||
      String(s.id).includes(q)
    );
  });
}

export function sortServants(
  list: readonly WikiServantSummary[],
  sortKey: ServantSortKey,
  sortDesc: boolean,
): WikiServantSummary[] {
  const dir = sortDesc ? -1 : 1;
  return [...list].sort((a, b) => {
    let cmp = 0;
    if (sortKey === 'no') cmp = a.collectionNo - b.collectionNo;
    else if (sortKey === 'rarity') cmp = a.rarity - b.rarity;
    else if (sortKey === 'atk') cmp = a.atkMax - b.atkMax;
    else if (sortKey === 'hp') cmp = a.hpMax - b.hpMax;
    if (cmp !== 0) return cmp * dir;
    const noCmp = a.collectionNo - b.collectionNo;
    if (noCmp !== 0) return noCmp * dir;
    return (a.id - b.id) * dir;
  });
}

export function filterAndSortServants(
  servants: readonly WikiServantSummary[],
  opts: ServantFilterOptions & { sortKey: ServantSortKey; sortDesc: boolean },
): WikiServantSummary[] {
  return sortServants(filterServants(servants, opts), opts.sortKey, opts.sortDesc);
}

export function buildAdvancedTraitTransfer(opts: {
  search: string;
  quick: ServantQuickFilters;
  panel: ServantPanelFilters;
  t?: ServantTranslateFn;
}): { expr: TraitExprNode | null; omitted: OmittedAdvancedFilter[] } {
  const { search, quick, panel, t } = opts;

  const makeOptNode = (
    ids: readonly number[],
    options: readonly BattleTraitOption[],
    op: 'and' | 'or',
    negateGroup = false,
  ): TraitExprNode | null => {
    const terms: TraitExprNode[] = [];
    for (const id of ids) {
      const opt = options.find((o) => o.traitId === id);
      if (!opt) continue;
      if (id === -2008) {
        terms.push({
          kind: 'term',
          traitId: 2008,
          name: translateText(t, 'wiki.traits.eaWeak', '从者(EA特攻)'),
          negated: true,
        });
      } else if (id === -303) {
        terms.push({
          kind: 'group',
          op: 'and',
          children: [
            {
              kind: 'term',
              traitId: 303,
              name: translateText(t, 'wiki.traits.good', '善'),
              negated: true,
            },
            {
              kind: 'term',
              traitId: 304,
              name: translateText(t, 'wiki.traits.evil', '恶'),
              negated: true,
            },
            {
              kind: 'term',
              traitId: 305,
              name: translateText(t, 'wiki.traits.balanced', '中庸'),
              negated: true,
            },
          ],
        });
      } else if (id > 0) {
        terms.push({
          kind: 'term',
          traitId: id,
          name: battleTraitOptionLabel(opt),
          negated: false,
        });
      }
    }
    if (terms.length === 0) return null;
    if (terms.length === 1 && !negateGroup) return terms[0];
    return {
      kind: 'group',
      op,
      negated: negateGroup,
      children: terms,
    };
  };

  const clauses: TraitExprNode[] = [];
  const gNode = makeOptNode(panel.genders, MOONCELL_GENDER_OPTIONS, 'or');
  if (gNode) clauses.push(gNode);
  const pNode = makeOptNode(panel.policies, MOONCELL_POLICY_OPTIONS, 'or');
  if (pNode) clauses.push(pNode);
  const psNode = makeOptNode(panel.personalities, MOONCELL_PERSONALITY_OPTIONS, 'or');
  if (psNode) clauses.push(psNode);
  const aNode = makeOptNode(panel.attributes, MOONCELL_ATTRIBUTE_OPTIONS, 'or');
  if (aNode) clauses.push(aNode);
  const oNode = makeOptNode(
    panel.otherTraits,
    MOONCELL_OTHER_TRAIT_OPTIONS,
    panel.traitMatchAll ? 'and' : 'or',
    panel.traitInvert,
  );
  if (oNode) clauses.push(oNode);

  const expr: TraitExprNode | null =
    clauses.length === 0
      ? null
      : clauses.length === 1
        ? clauses[0]
        : { kind: 'group', op: 'and', negated: false, children: clauses };

  const omitted: OmittedAdvancedFilter[] = [];
  const trimmedSearch = search.trim();
  if (trimmedSearch) {
    omitted.push({
      key: 'search',
      label: translateText(t, 'wiki.traitFilter.omittedSearch', '搜索词'),
      value: trimmedSearch,
    });
  }
  if (quick.classId !== null) {
    const cls = MAIN_CLASS_FILTER_ORDER.find((c) => c.id === quick.classId);
    omitted.push({
      key: 'class',
      label: translateText(t, 'wiki.traitFilter.omittedClass', '职阶'),
      value: cls ? cls.name : String(quick.classId),
    });
  }
  if (quick.rarity !== null) {
    omitted.push({
      key: 'rarity',
      label: translateText(t, 'wiki.traitFilter.omittedRarity', '星级'),
      value: `${quick.rarity}★`,
    });
  }
  if (quick.npCard !== null) {
    const cardLabel =
      quick.npCard === 1
        ? translateText(t, 'wiki.npCard.arts', '蓝宝具')
        : quick.npCard === 3
          ? translateText(t, 'wiki.npCard.quick', '绿宝具')
          : translateText(t, 'wiki.npCard.buster', '红宝具');
    omitted.push({
      key: 'npCard',
      label: translateText(t, 'wiki.traitFilter.omittedNpCard', '宝具颜色'),
      value: cardLabel,
    });
  }
  if (panel.npTypes.length > 0) {
    omitted.push({
      key: 'npType',
      label: translateText(t, 'wiki.traitFilter.omittedNpScope', '宝具范围'),
      value: panel.npTypes.map((nt) => npTypeLabel(nt)).join(' / '),
    });
  }

  return { expr, omitted };
}

export function buildAppliedPanelSummary(
  panel: ServantPanelFilters,
  t?: ServantTranslateFn,
): AppliedPanelSummary {
  const chips: AppliedPanelChip[] = [];

  for (const nt of panel.npTypes) {
    chips.push({
      id: `npType:${nt}`,
      group: 'npType',
      value: nt,
      label: translateText(t, 'wiki.traitSummary.npScopePrefix', '宝具：{{label}}', {
        label: npTypeLabel(nt),
      }),
    });
  }

  const pushTraitChips = (
    group: Exclude<ServantPanelChipGroup, 'npType' | 'otherTrait'>,
    ids: readonly number[],
    options: readonly BattleTraitOption[],
  ) => {
    for (const tid of ids) {
      const opt = options.find((o) => o.traitId === tid);
      chips.push({
        id: `${group}:${tid}`,
        group,
        value: tid,
        label: opt ? battleTraitOptionLabel(opt) : String(tid),
      });
    }
  };

  pushTraitChips('gender', panel.genders, MOONCELL_GENDER_OPTIONS);
  pushTraitChips('policy', panel.policies, MOONCELL_POLICY_OPTIONS);
  pushTraitChips('personality', panel.personalities, MOONCELL_PERSONALITY_OPTIONS);
  pushTraitChips('attribute', panel.attributes, MOONCELL_ATTRIBUTE_OPTIONS);

  let otherTraitsGroup: AppliedOtherTraitsGroup | null = null;
  if (panel.otherTraits.length > 0) {
    const items: AppliedPanelChip[] = panel.otherTraits.map((tid) => {
      const opt = MOONCELL_OTHER_TRAIT_OPTIONS.find((o) => o.traitId === tid);
      return {
        id: `otherTrait:${tid}`,
        group: 'otherTrait',
        value: tid,
        label: opt ? battleTraitOptionLabel(opt) : String(tid),
      };
    });
    const modeLabel = panel.traitInvert
      ? panel.traitMatchAll
        ? translateText(t, 'wiki.traitSummary.otherInvertAll', '排除特性（同时满足）')
        : translateText(t, 'wiki.traitSummary.otherInvertAny', '排除特性（任一）')
      : panel.traitMatchAll
        ? translateText(t, 'wiki.traitSummary.otherAll', '特性（同时满足）')
        : translateText(t, 'wiki.traitSummary.otherAny', '特性（任一）');

    otherTraitsGroup = {
      matchAll: panel.traitMatchAll,
      inverted: panel.traitInvert,
      modeLabel,
      items,
    };
  }

  return {
    chips,
    otherTraitsGroup,
    totalCount: chips.length + (otherTraitsGroup?.items.length ?? 0),
  };
}

export function removePanelFilterChip(
  panel: ServantPanelFilters,
  chip: Pick<AppliedPanelChip, 'group' | 'value'>,
): ServantPanelFilters {
  const next = clonePanelFilters(panel);
  switch (chip.group) {
    case 'npType':
      next.npTypes = next.npTypes.filter((v) => v !== String(chip.value));
      break;
    case 'gender':
      next.genders = next.genders.filter((v) => v !== Number(chip.value));
      break;
    case 'policy':
      next.policies = next.policies.filter((v) => v !== Number(chip.value));
      break;
    case 'personality':
      next.personalities = next.personalities.filter((v) => v !== Number(chip.value));
      break;
    case 'attribute':
      next.attributes = next.attributes.filter((v) => v !== Number(chip.value));
      break;
    case 'otherTrait':
      next.otherTraits = next.otherTraits.filter((v) => v !== Number(chip.value));
      if (next.otherTraits.length === 0) {
        next.traitMatchAll = false;
        next.traitInvert = false;
      }
      break;
  }
  return next;
}

export function resolveServantDisplayMeta(
  servant: WikiServantSummary,
  displayLang: string,
  communityEntries?: Record<string, { nameCn?: string; modules?: readonly unknown[] }>,
): { displayName: string; showCommunityBadge: boolean } {
  const locEntry = communityEntries?.[String(servant.id)];
  const missingOfficialCn =
    displayLang.toLowerCase().startsWith('zh') &&
    (!servant.nameCn?.trim() || servant.nameCn.trim() === servant.nameJp.trim());
  const displayName =
    missingOfficialCn && locEntry?.nameCn?.trim()
      ? locEntry.nameCn.trim()
      : pickLocalizedEntityName(servant, displayLang);
  const showCommunityBadge = Boolean(locEntry && (locEntry.modules?.length ?? 0) > 0);
  return { displayName, showCommunityBadge };
}
