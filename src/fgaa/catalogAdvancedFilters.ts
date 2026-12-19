import type { StoragePort } from './battleLibrary';

export type ServantAttribute = 'heaven' | 'earth' | 'man' | 'star' | 'beast';
export type ServantGender = 'male' | 'female' | 'unknown';
export type NpColor = 'buster' | 'arts' | 'quick';
export type NpTargetScope = 'single' | 'aoe' | 'support';
export type CeStatLeaning = 'atk' | 'hp' | 'balanced';
export type CeKind = 'normal' | 'bond' | 'exp' | 'valentine' | 'reward';
export type CatalogSortKey = 'id' | 'collectionNo' | 'rarity' | 'cost';
export type SortDirection = 'asc' | 'desc';

export interface ServantNpVersion {
  id: number;
  color: NpColor;
  target: NpTargetScope;
  formLabel?: string;
}

export interface ServantFormFacet {
  formLabel: string;
  traitIds: number[];
  npVersions?: ServantNpVersion[];
}

export interface ServantFilterCatalogItem {
  id: number;
  collectionNo?: number | null;
  name: string;
  originalName: string;
  aliases: string[];
  rarity?: number | null;
  cost?: number | null;
  classId?: number | null;
  alignments?: string[];
  attribute?: ServantAttribute | null;
  gender?: ServantGender | null;
  traitIds?: number[];
  npVersions?: ServantNpVersion[];
  /** Optional ascension/costume variants that carry extra traits or NP variants. */
  variantForms?: ServantFormFacet[];
}

export interface PersonalServantInventoryEntry {
  owned: boolean;
  /** Null/undefined means bond level is unconfirmed (excluded when bond range filter is active). */
  bondLv: number | null;
}

export interface PersonalCeInventoryEntry {
  owned: boolean;
  confirmedMlb: boolean;
}

export interface PersonalInventory {
  imported: boolean;
  servants: Record<number, PersonalServantInventoryEntry>;
  craftEssences: Record<number, PersonalCeInventoryEntry>;
}

export interface ServantAdvancedFilter {
  classIds: number[];
  rarities: number[];
  alignments: string[];
  attributes: ServantAttribute[];
  genders: ServantGender[];
  traits: { ids: number[]; mode: 'all' | 'any' };
  npMatch: { color: NpColor | null; target: NpTargetScope | null };
  ownedOnly: boolean;
  bondMin: number | null;
  bondMax: number | null;
}

export interface ServantFilterMatch {
  item: ServantFilterCatalogItem;
  partialFormMatch: boolean;
  matchedFormLabels: string[];
}

export interface CeNpEffect {
  base: number;
  mlb: number;
  trigger?: string;
  appliesTo: string;
}

export interface CraftEssenceFilterCatalogItem {
  id: number;
  collectionNo?: number | null;
  name: string;
  originalName: string;
  aliases: string[];
  rarity?: number | null;
  cost?: number | null;
  source?: string | null;
  ceType?: CeKind | null;
  bondOwnerServantId?: number | null;
  statLeaning?: CeStatLeaning | null;
  /** Unconditional battle-start NP charge (distinct from conditional/triggered NP). */
  unconditionalStartingNp?: { base: number; mlb: number } | null;
  /** Triggered/conditional NP effects annotated with applicability target. */
  conditionalNpEffects?: CeNpEffect[];
  effectTags?: string[];
  baseEffectSummary?: string;
  mlbEffectSummary?: string;
  eventBonus?: boolean;
  bondBonus?: boolean;
}

export interface CeAdvancedFilter {
  rarities: number[];
  sources: string[];
  ceTypes: CeKind[];
  bondOwnerServantId: number | null;
  costMin: number | null;
  costMax: number | null;
  statLeaning: CeStatLeaning | null;
  startingNpMin: number | null;
  startingNpMax: number | null;
  /** When false (default), starting NP range matches ONLY unconditional battle-start NP. */
  includeConditionalNp: boolean;
  effects: { tags: string[]; mode: 'all' | 'any' };
  eventBonusOnly: boolean;
  bondBonusOnly: boolean;
  requireMlbFilter: boolean;
  ownedOnly: boolean;
  confirmedMlbOnly: boolean;
}

export interface CePreviewProjection {
  id: number;
  isMlb: boolean;
  unconditionalStartingNp: number | null;
  conditionalNpEffects: { amount: number; trigger?: string; appliesTo: string }[];
  effectSummary: string;
}

export interface CeFilterMatch {
  item: CraftEssenceFilterCatalogItem;
  matchedUnconditionalNp: number | null;
  conditionalNpNotes: { amount: number; trigger?: string; appliesTo: string }[];
}

export interface CatalogSortSpec {
  key: CatalogSortKey;
  direction: SortDirection;
}

export interface PickerSessionState<TFilter> {
  filter: TFilter;
  sort: CatalogSortSpec;
  /** Temporary search query (NOT persisted across sessions). */
  search: string;
  /** Exclusion list preserved when resetting advanced filters. */
  excludedIds: number[];
}

export function emptyServantAdvancedFilter(): ServantAdvancedFilter {
  return {
    classIds: [],
    rarities: [],
    alignments: [],
    attributes: [],
    genders: [],
    traits: { ids: [], mode: 'all' },
    npMatch: { color: null, target: null },
    ownedOnly: false,
    bondMin: null,
    bondMax: null,
  };
}

export function emptyCeAdvancedFilter(): CeAdvancedFilter {
  return {
    rarities: [],
    sources: [],
    ceTypes: [],
    bondOwnerServantId: null,
    costMin: null,
    costMax: null,
    statLeaning: null,
    startingNpMin: null,
    startingNpMax: null,
    includeConditionalNp: false,
    effects: { tags: [], mode: 'all' },
    eventBonusOnly: false,
    bondBonusOnly: false,
    requireMlbFilter: false,
    ownedOnly: false,
    confirmedMlbOnly: false,
  };
}

export function inventoryFiltersEnabled(inventory: PersonalInventory | null | undefined): boolean {
  return inventory?.imported === true;
}

/** Resets advanced filter conditions while preserving temporary search? No: clears filter, preserves exclusion list & inventory. */
export function resetServantAdvancedFilters(
  state: PickerSessionState<ServantAdvancedFilter>,
): PickerSessionState<ServantAdvancedFilter> {
  return {
    ...structuredClone(state),
    filter: emptyServantAdvancedFilter(),
  };
}

export function resetCeAdvancedFilters(
  state: PickerSessionState<CeAdvancedFilter>,
): PickerSessionState<CeAdvancedFilter> {
  return {
    ...structuredClone(state),
    filter: emptyCeAdvancedFilter(),
  };
}

function matchesSearch(
  item: { id: number; collectionNo?: number | null; name: string; originalName: string; aliases: string[] },
  search: string,
): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  if (String(item.id).includes(q)) return true;
  if (item.collectionNo != null && String(item.collectionNo).includes(q)) return true;
  if (item.name.toLowerCase().includes(q)) return true;
  if (item.originalName.toLowerCase().includes(q)) return true;
  return item.aliases.some((alias) => alias.toLowerCase().includes(q));
}

function compareWithUnknownLast<T extends { id: number; collectionNo?: number | null; rarity?: number | null; cost?: number | null }>(
  a: T,
  b: T,
  sort: CatalogSortSpec,
): number {
  const readVal = (item: T): number | null => {
    const raw = item[sort.key];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  };
  const va = readVal(a);
  const vb = readVal(b);
  // Unknown values ALWAYS sort last regardless of asc/desc!
  if (va === null && vb === null) return a.id - b.id;
  if (va === null) return 1;
  if (vb === null) return -1;
  if (va !== vb) return sort.direction === 'asc' ? va - vb : vb - va;
  return a.id - b.id;
}

function npVersionsMatch(
  versions: ServantNpVersion[] | undefined,
  color: NpColor | null,
  target: NpTargetScope | null,
): boolean {
  if (color === null && target === null) return true;
  if (!versions || versions.length === 0) return false;
  // Color and target scope MUST match the SAME NP version!
  return versions.some(
    (v) => (color === null || v.color === color) && (target === null || v.target === target),
  );
}

function traitsMatch(
  traitIds: number[] | undefined,
  required: { ids: number[]; mode: 'all' | 'any' },
): boolean {
  if (required.ids.length === 0) return true;
  const set = new Set(traitIds ?? []);
  return required.mode === 'all'
    ? required.ids.every((id) => set.has(id))
    : required.ids.some((id) => set.has(id));
}

export function filterAndSortServants(
  items: ServantFilterCatalogItem[],
  options: {
    search?: string;
    filter: ServantAdvancedFilter;
    sort: CatalogSortSpec;
    excludedIds?: number[];
    inventory?: PersonalInventory | null;
  },
): ServantFilterMatch[] {
  const { search = '', filter, sort, excludedIds = [], inventory = null } = options;
  const excluded = new Set(excludedIds);
  const hasInventory = inventoryFiltersEnabled(inventory);
  const hasTraitOrNpFilter =
    filter.traits.ids.length > 0 ||
    filter.npMatch.color !== null ||
    filter.npMatch.target !== null;

  const matches: ServantFilterMatch[] = [];
  for (const item of items) {
    if (excluded.has(item.id)) continue;
    if (!matchesSearch(item, search)) continue;
    if (filter.classIds.length > 0 && (item.classId == null || !filter.classIds.includes(item.classId))) {
      continue;
    }
    if (filter.rarities.length > 0 && (item.rarity == null || !filter.rarities.includes(item.rarity))) {
      continue;
    }
    if (filter.alignments.length > 0) {
      const set = new Set(item.alignments ?? []);
      if (!filter.alignments.every((a) => set.has(a))) continue;
    }
    if (filter.attributes.length > 0 && (!item.attribute || !filter.attributes.includes(item.attribute))) {
      continue;
    }
    if (filter.genders.length > 0 && (!item.gender || !filter.genders.includes(item.gender))) {
      continue;
    }

    // Inventory-dependent filters are disabled when personal inventory is not imported.
    if (hasInventory && inventory) {
      const inv = inventory.servants[item.id];
      if (filter.ownedOnly && inv?.owned !== true) continue;
      if (filter.bondMin !== null || filter.bondMax !== null) {
        // Unknown bond level is ALWAYS excluded when bond range is active.
        if (inv?.bondLv == null) continue;
        if (filter.bondMin !== null && inv.bondLv < filter.bondMin) continue;
        if (filter.bondMax !== null && inv.bondLv > filter.bondMax) continue;
      }
    }

    const baseMatches =
      traitsMatch(item.traitIds, filter.traits) &&
      npVersionsMatch(item.npVersions, filter.npMatch.color, filter.npMatch.target);

    if (baseMatches) {
      matches.push({ item, partialFormMatch: false, matchedFormLabels: [] });
      continue;
    }

    // Check if only specific ascensions/costumes match the trait/NP filter.
    if (hasTraitOrNpFilter && item.variantForms && item.variantForms.length > 0) {
      const matchedLabels: string[] = [];
      for (const variant of item.variantForms) {
        const combinedTraits = [...(item.traitIds ?? []), ...variant.traitIds];
        const variantNps = variant.npVersions ?? item.npVersions;
        if (
          traitsMatch(combinedTraits, filter.traits) &&
          npVersionsMatch(variantNps, filter.npMatch.color, filter.npMatch.target)
        ) {
          matchedLabels.push(variant.formLabel);
        }
      }
      if (matchedLabels.length > 0) {
        matches.push({ item, partialFormMatch: true, matchedFormLabels: matchedLabels });
      }
    }
  }

  matches.sort((a, b) => compareWithUnknownLast(a.item, b.item, sort));
  return matches;
}

/** Pure base vs MLB effect preview projection; NEVER mutates filter criteria, item, or inventory. */
export function getCraftEssencePreview(
  item: CraftEssenceFilterCatalogItem,
  previewMlb: boolean,
): CePreviewProjection {
  return {
    id: item.id,
    isMlb: previewMlb,
    unconditionalStartingNp: item.unconditionalStartingNp
      ? previewMlb
        ? item.unconditionalStartingNp.mlb
        : item.unconditionalStartingNp.base
      : null,
    conditionalNpEffects: (item.conditionalNpEffects ?? []).map((effect) => ({
      amount: previewMlb ? effect.mlb : effect.base,
      trigger: effect.trigger,
      appliesTo: effect.appliesTo,
    })),
    effectSummary: previewMlb
      ? (item.mlbEffectSummary ?? item.baseEffectSummary ?? '')
      : (item.baseEffectSummary ?? ''),
  };
}

export function filterAndSortCraftEssences(
  items: CraftEssenceFilterCatalogItem[],
  options: {
    search?: string;
    filter: CeAdvancedFilter;
    sort: CatalogSortSpec;
    excludedIds?: number[];
    inventory?: PersonalInventory | null;
  },
): CeFilterMatch[] {
  const { search = '', filter, sort, excludedIds = [], inventory = null } = options;
  const excluded = new Set(excludedIds);
  const hasInventory = inventoryFiltersEnabled(inventory);
  const useMlbValues = filter.requireMlbFilter;

  const matches: CeFilterMatch[] = [];
  for (const item of items) {
    if (excluded.has(item.id)) continue;
    if (!matchesSearch(item, search)) continue;
    if (filter.rarities.length > 0 && (item.rarity == null || !filter.rarities.includes(item.rarity))) {
      continue;
    }
    if (filter.sources.length > 0 && (!item.source || !filter.sources.includes(item.source))) {
      continue;
    }
    if (filter.ceTypes.length > 0 && (!item.ceType || !filter.ceTypes.includes(item.ceType))) {
      continue;
    }
    if (filter.bondOwnerServantId !== null && item.bondOwnerServantId !== filter.bondOwnerServantId) {
      continue;
    }
    if (filter.costMin !== null || filter.costMax !== null) {
      if (item.cost == null) continue;
      if (filter.costMin !== null && item.cost < filter.costMin) continue;
      if (filter.costMax !== null && item.cost > filter.costMax) continue;
    }
    if (filter.statLeaning !== null && item.statLeaning !== filter.statLeaning) {
      continue;
    }
    if (filter.eventBonusOnly && item.eventBonus !== true) continue;
    if (filter.bondBonusOnly && item.bondBonus !== true) continue;

    if (filter.effects.tags.length > 0) {
      const tagSet = new Set(item.effectTags ?? []);
      const ok =
        filter.effects.mode === 'all'
          ? filter.effects.tags.every((t) => tagSet.has(t))
          : filter.effects.tags.some((t) => tagSet.has(t));
      if (!ok) continue;
    }

    if (hasInventory && inventory) {
      const inv = inventory.craftEssences[item.id];
      if (filter.ownedOnly && inv?.owned !== true) continue;
      if (filter.confirmedMlbOnly && inv?.confirmedMlb !== true) continue;
    }

    const unconditionalNp = item.unconditionalStartingNp
      ? useMlbValues
        ? item.unconditionalStartingNp.mlb
        : item.unconditionalStartingNp.base
      : null;
    const conditionalNotes = (item.conditionalNpEffects ?? []).map((e) => ({
      amount: useMlbValues ? e.mlb : e.base,
      trigger: e.trigger,
      appliesTo: e.appliesTo,
    }));

    if (filter.startingNpMin !== null || filter.startingNpMax !== null) {
      const candidateAmounts: number[] = [];
      if (unconditionalNp !== null) candidateAmounts.push(unconditionalNp);
      if (filter.includeConditionalNp) {
        candidateAmounts.push(...conditionalNotes.map((n) => n.amount));
      }
      const inRange = candidateAmounts.some(
        (val) =>
          (filter.startingNpMin === null || val >= filter.startingNpMin) &&
          (filter.startingNpMax === null || val <= filter.startingNpMax),
      );
      if (!inRange) continue;
    }

    matches.push({
      item,
      matchedUnconditionalNp: unconditionalNp,
      conditionalNpNotes: conditionalNotes,
    });
  }

  matches.sort((a, b) => compareWithUnknownLast(a.item, b.item, sort));
  return matches;
}

const PICKER_PREFS_PREFIX = 'fgaa.picker.prefs.v1.';

/** Persists independent filter + sort preferences per picker kind without persisting ephemeral search text. */
export function savePickerPreferences<TFilter>(
  storage: StoragePort,
  pickerKind: 'servant' | 'craftEssence',
  state: { filter: TFilter; sort: CatalogSortSpec },
): void {
  storage.setItem(
    `${PICKER_PREFS_PREFIX}${pickerKind}`,
    JSON.stringify({ version: 1, filter: state.filter, sort: state.sort }),
  );
}

export function loadPickerPreferences<TFilter>(
  storage: StoragePort,
  pickerKind: 'servant' | 'craftEssence',
  fallback: { filter: TFilter; sort: CatalogSortSpec },
): { filter: TFilter; sort: CatalogSortSpec } {
  const raw = storage.getItem(`${PICKER_PREFS_PREFIX}${pickerKind}`);
  if (!raw) return structuredClone(fallback);
  try {
    const parsed = JSON.parse(raw) as { version?: number; filter?: TFilter; sort?: CatalogSortSpec };
    if (parsed?.version !== 1 || !parsed.filter || !parsed.sort) return structuredClone(fallback);
    return {
      filter: { ...structuredClone(fallback.filter), ...parsed.filter },
      sort: { ...structuredClone(fallback.sort), ...parsed.sort },
    };
  } catch {
    return structuredClone(fallback);
  }
}
