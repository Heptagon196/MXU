import type { StoragePort } from './battleLibrary';
import type { CatalogEntry } from './chaldeaCatalog';
import {
  emptyCeAdvancedFilter,
  emptyServantAdvancedFilter,
  filterAndSortCraftEssences,
  filterAndSortServants,
  getCraftEssencePreview,
  inventoryFiltersEnabled,
  loadPickerPreferences,
  resetCeAdvancedFilters,
  resetServantAdvancedFilters,
  savePickerPreferences,
  type CatalogSortKey,
  type CatalogSortSpec,
  type CeAdvancedFilter,
  type CeFilterMatch,
  type CeKind,
  type CeNpEffect,
  type CePreviewProjection,
  type CeStatLeaning,
  type CraftEssenceFilterCatalogItem,
  type NpColor,
  type NpTargetScope,
  type PersonalInventory,
  type ServantAdvancedFilter,
  type ServantAttribute,
  type ServantFilterCatalogItem,
  type ServantFilterMatch,
  type ServantFormFacet,
  type ServantGender,
  type ServantNpVersion,
  type SortDirection,
} from './catalogAdvancedFilters';

export const SERVANT_ATTRIBUTES: readonly ServantAttribute[] = [
  'heaven',
  'earth',
  'man',
  'star',
  'beast',
];

export const SERVANT_GENDERS: readonly ServantGender[] = ['male', 'female', 'unknown'];
export const NP_COLORS: readonly NpColor[] = ['buster', 'arts', 'quick'];
export const NP_TARGET_SCOPES: readonly NpTargetScope[] = ['single', 'aoe', 'support'];
export const CE_KINDS: readonly CeKind[] = ['normal', 'bond', 'exp', 'valentine', 'reward'];
export const CE_STAT_LEANINGS: readonly CeStatLeaning[] = ['atk', 'hp', 'balanced'];
export const CATALOG_SORT_KEYS: readonly CatalogSortKey[] = ['id', 'collectionNo', 'rarity', 'cost'];
export const CATALOG_RARITIES: readonly number[] = [5, 4, 3, 2, 1, 0];

export const DEFAULT_CATALOG_SORT: CatalogSortSpec = { key: 'id', direction: 'asc' };

/** Optional extended metadata fields that rich Chaldea catalog entries may carry. */
export type EnrichedCatalogEntry = CatalogEntry & {
  alignments?: string[];
  attribute?: ServantAttribute | null;
  gender?: ServantGender | null;
  traitIds?: number[];
  npVersions?: ServantNpVersion[];
  variantForms?: ServantFormFacet[];
  source?: string | null;
  ceType?: CeKind | null;
  bondOwnerServantId?: number | null;
  statLeaning?: CeStatLeaning | null;
  unconditionalStartingNp?: { base: number; mlb: number } | null;
  conditionalNpEffects?: CeNpEffect[];
  effectTags?: string[];
  baseEffectSummary?: string;
  mlbEffectSummary?: string;
  eventBonus?: boolean;
  bondBonus?: boolean;
};

/** Safe StoragePort wrapper around browser localStorage (never throws in Node or restricted environments). */
export function createBrowserStoragePort(): StoragePort {
  const memory = new Map<string, string>();
  const getLocal = (): Storage | null => {
    try {
      if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
        return globalThis.localStorage;
      }
    } catch {
      // Fallback to in-memory store.
    }
    return null;
  };
  return {
    getItem(key: string): string | null {
      const ls = getLocal();
      if (ls) {
        try {
          return ls.getItem(key);
        } catch {
          return memory.get(key) ?? null;
        }
      }
      return memory.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      const ls = getLocal();
      if (ls) {
        try {
          ls.setItem(key, value);
          return;
        } catch {
          // Fallback to memory.
        }
      }
      memory.set(key, value);
    },
  };
}

export function adaptCatalogEntryToServantItem(entry: EnrichedCatalogEntry): ServantFilterCatalogItem {
  return {
    id: entry.id,
    collectionNo: entry.collectionNo ?? null,
    name: entry.name,
    originalName: entry.originalName,
    aliases: entry.aliases ?? [],
    rarity: entry.rarity ?? null,
    cost: entry.cost ?? null,
    classId: entry.classId ?? null,
    alignments: entry.alignments,
    attribute: entry.attribute ?? null,
    gender: entry.gender ?? null,
    traitIds: entry.traitIds,
    npVersions: entry.npVersions,
    variantForms: entry.variantForms,
  };
}

function inferCeType(entry: EnrichedCatalogEntry): CeKind | null {
  if (entry.ceType) return entry.ceType;
  const cat = entry.category?.toLowerCase() ?? '';
  if (cat === 'bond' || cat.includes('bond')) return 'bond';
  if (cat === 'exp' || cat.includes('exp')) return 'exp';
  if (cat === 'valentine' || cat.includes('valentine')) return 'valentine';
  if (cat === 'reward' || cat.includes('reward') || cat.includes('bonus')) return 'reward';
  if (cat === 'normal' || cat === 'gacha' || cat === 'event') return 'normal';
  return null;
}

export function adaptCatalogEntryToCeItem(entry: EnrichedCatalogEntry): CraftEssenceFilterCatalogItem {
  return {
    id: entry.id,
    collectionNo: entry.collectionNo ?? null,
    name: entry.name,
    originalName: entry.originalName,
    aliases: entry.aliases ?? [],
    rarity: entry.rarity ?? null,
    cost: entry.cost ?? null,
    source: entry.source ?? entry.category ?? null,
    ceType: inferCeType(entry),
    bondOwnerServantId: entry.bondOwnerServantId ?? null,
    statLeaning: entry.statLeaning ?? null,
    unconditionalStartingNp: entry.unconditionalStartingNp ?? null,
    conditionalNpEffects: entry.conditionalNpEffects,
    effectTags: entry.effectTags,
    baseEffectSummary: entry.baseEffectSummary,
    mlbEffectSummary: entry.mlbEffectSummary,
    eventBonus: entry.eventBonus,
    bondBonus: entry.bondBonus,
  };
}

export function hasActiveServantAdvancedFilter(filter: ServantAdvancedFilter): boolean {
  return (
    filter.classIds.length > 0 ||
    filter.rarities.length > 0 ||
    filter.alignments.length > 0 ||
    filter.attributes.length > 0 ||
    filter.genders.length > 0 ||
    filter.traits.ids.length > 0 ||
    filter.npMatch.color !== null ||
    filter.npMatch.target !== null ||
    filter.ownedOnly ||
    filter.bondMin !== null ||
    filter.bondMax !== null
  );
}

export function hasActiveCeAdvancedFilter(filter: CeAdvancedFilter): boolean {
  return (
    filter.rarities.length > 0 ||
    filter.sources.length > 0 ||
    filter.ceTypes.length > 0 ||
    filter.bondOwnerServantId !== null ||
    filter.costMin !== null ||
    filter.costMax !== null ||
    filter.statLeaning !== null ||
    filter.startingNpMin !== null ||
    filter.startingNpMax !== null ||
    filter.includeConditionalNp ||
    filter.effects.tags.length > 0 ||
    filter.eventBonusOnly ||
    filter.bondBonusOnly ||
    filter.requireMlbFilter ||
    filter.ownedOnly ||
    filter.confirmedMlbOnly
  );
}

export interface ServantCatalogViewRow {
  entry: EnrichedCatalogEntry;
  match: ServantFilterMatch;
}

export interface CeCatalogViewRow {
  entry: EnrichedCatalogEntry;
  match: CeFilterMatch;
  preview: CePreviewProjection;
}

export function applyServantPickerView(
  entries: EnrichedCatalogEntry[],
  options: {
    search?: string;
    filter: ServantAdvancedFilter;
    sort: CatalogSortSpec;
    excludedIds?: number[];
    inventory?: PersonalInventory | null;
  },
): ServantCatalogViewRow[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const items = entries.map(adaptCatalogEntryToServantItem);
  const matches = filterAndSortServants(items, options);
  return matches
    .map((match) => {
      const entry = byId.get(match.item.id);
      return entry ? { entry, match } : null;
    })
    .filter((row): row is ServantCatalogViewRow => row !== null);
}

export function applyCePickerView(
  entries: EnrichedCatalogEntry[],
  options: {
    search?: string;
    filter: CeAdvancedFilter;
    sort: CatalogSortSpec;
    previewMlb: boolean;
    excludedIds?: number[];
    inventory?: PersonalInventory | null;
  },
): CeCatalogViewRow[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const items = entries.map(adaptCatalogEntryToCeItem);
  const matches = filterAndSortCraftEssences(items, options);
  return matches
    .map((match) => {
      const entry = byId.get(match.item.id);
      if (!entry) return null;
      const preview = getCraftEssencePreview(match.item, options.previewMlb);
      return { entry, match, preview };
    })
    .filter((row): row is CeCatalogViewRow => row !== null);
}

export function loadServantPickerPrefs(storage: StoragePort): {
  filter: ServantAdvancedFilter;
  sort: CatalogSortSpec;
} {
  return loadPickerPreferences(storage, 'servant', {
    filter: emptyServantAdvancedFilter(),
    sort: structuredClone(DEFAULT_CATALOG_SORT),
  });
}

export function saveServantPickerPrefs(
  storage: StoragePort,
  state: { filter: ServantAdvancedFilter; sort: CatalogSortSpec },
): void {
  savePickerPreferences(storage, 'servant', state);
}

export function loadCePickerPrefs(storage: StoragePort): {
  filter: CeAdvancedFilter;
  sort: CatalogSortSpec;
} {
  return loadPickerPreferences(storage, 'craftEssence', {
    filter: emptyCeAdvancedFilter(),
    sort: structuredClone(DEFAULT_CATALOG_SORT),
  });
}

export function saveCePickerPrefs(
  storage: StoragePort,
  state: { filter: CeAdvancedFilter; sort: CatalogSortSpec },
): void {
  savePickerPreferences(storage, 'craftEssence', state);
}

export function toggleArrayValue<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export function parseTraitIdsInput(raw: string): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const part of raw.split(/[\s,，;]+/)) {
    const trimmed = part.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) continue;
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

export function resetServantPickerState(
  state: {
    filter: ServantAdvancedFilter;
    sort: CatalogSortSpec;
    search: string;
    excludedIds: number[];
  },
) {
  return resetServantAdvancedFilters(state);
}

export function resetCePickerState(
  state: {
    filter: CeAdvancedFilter;
    sort: CatalogSortSpec;
    search: string;
    excludedIds: number[];
  },
) {
  return resetCeAdvancedFilters(state);
}

export {
  emptyServantAdvancedFilter,
  emptyCeAdvancedFilter,
  inventoryFiltersEnabled,
  getCraftEssencePreview,
  type SortDirection,
};
