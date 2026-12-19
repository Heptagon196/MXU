import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  type CraftEssenceFilterCatalogItem,
  type PersonalInventory,
  type ServantFilterCatalogItem,
} from '../src/fgaa/catalogAdvancedFilters.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

const sampleServants: ServantFilterCatalogItem[] = [
  {
    id: 504500,
    collectionNo: 284,
    name: '阿尔托莉雅·卡斯特',
    originalName: 'アルトリア・キャスター',
    aliases: ['Castoria', '术呆'],
    rarity: 5,
    cost: 16,
    classId: 5,
    alignments: ['neutral', 'good'],
    attribute: 'star',
    gender: 'female',
    traitIds: [100, 200, 300],
    npVersions: [{ id: 504501, color: 'arts', target: 'support' }],
  },
  {
    id: 105600,
    collectionNo: 380,
    name: '美杜莎〔Saber〕',
    originalName: 'メドゥーサ',
    aliases: ['剑美杜莎', 'Medusa Saber'],
    rarity: 5,
    cost: 16,
    classId: 1,
    alignments: ['chaotic', 'good'],
    attribute: 'earth',
    gender: 'female',
    traitIds: [100, 400],
    npVersions: [
      { id: 105601, color: 'quick', target: 'single' },
      { id: 105602, color: 'arts', target: 'aoe' },
    ],
  },
  {
    id: 800100,
    collectionNo: 1,
    name: '玛修·基列莱特',
    originalName: 'マシュ・キリエライト',
    aliases: ['Mash'],
    rarity: 4,
    cost: null, // Unknown cost to test unknown-last sorting!
    classId: 8,
    alignments: ['lawful', 'good'],
    attribute: 'earth',
    gender: 'female',
    traitIds: [100],
    npVersions: [{ id: 800101, color: 'arts', target: 'support' }],
    variantForms: [
      {
        formLabel: 'Ortinax',
        traitIds: [999],
        npVersions: [{ id: 800102, color: 'buster', target: 'aoe' }],
      },
    ],
  },
];

const sampleCes: CraftEssenceFilterCatalogItem[] = [
  {
    id: 9400340,
    collectionNo: 48,
    name: '黑之圣杯',
    originalName: '黒の聖杯',
    aliases: ['Black Grail', '黑杯'],
    rarity: 5,
    cost: 12,
    source: 'gacha',
    ceType: 'normal',
    statLeaning: 'atk',
    unconditionalStartingNp: null,
    conditionalNpEffects: [{ base: 20, mlb: 30, trigger: 'on_entry_event', appliesTo: 'self_only' }],
    effectTags: ['np_damage', 'demerit'],
    baseEffectSummary: 'NP +60%',
    mlbEffectSummary: 'NP +80%',
  },
  {
    id: 9400010,
    collectionNo: 34,
    name: '万华镜',
    originalName: 'カレイドスコープ',
    aliases: ['Kaleidoscope', '宝石翁'],
    rarity: 5,
    cost: 12,
    source: 'gacha',
    ceType: 'normal',
    statLeaning: 'atk',
    unconditionalStartingNp: { base: 80, mlb: 100 },
    effectTags: ['starting_np'],
    baseEffectSummary: 'Starting NP 80%',
    mlbEffectSummary: 'Starting NP 100%',
  },
  {
    id: 9500001,
    collectionNo: 200,
    name: '绊礼装示例',
    originalName: 'Bond CE',
    aliases: ['Bond'],
    rarity: 4,
    cost: null,
    source: 'bond',
    ceType: 'bond',
    bondOwnerServantId: 504500,
    statLeaning: 'balanced',
    unconditionalStartingNp: { base: 50, mlb: 50 },
    effectTags: ['starting_np', 'bond_bonus'],
    bondBonus: true,
    baseEffectSummary: 'Party Arts +15%',
  },
];

test('servant filter enforces same-NP-version color+target matching, partial form annotation, unknown bond exclusion, and unknown-last sort', () => {
  // Medusa has Quick Single + Arts AoE, so { color: 'quick', target: 'aoe' } MUST NOT match!
  const crossMismatch = filterAndSortServants(sampleServants, {
    filter: {
      ...emptyServantAdvancedFilter(),
      npMatch: { color: 'quick', target: 'aoe' },
    },
    sort: { key: 'id', direction: 'asc' },
  });
  assert.deepEqual(crossMismatch, []);

  // Same NP version ({ color: 'quick', target: 'single' }) matches Medusa!
  const sameVersion = filterAndSortServants(sampleServants, {
    filter: {
      ...emptyServantAdvancedFilter(),
      npMatch: { color: 'quick', target: 'single' },
    },
    sort: { key: 'id', direction: 'asc' },
  });
  assert.deepEqual(sameVersion.map((m) => m.item.id), [105600]);

  // Partial ascension/costume match annotation (Mash Ortinax carries trait 999 + Buster AoE NP).
  const partial = filterAndSortServants(sampleServants, {
    filter: {
      ...emptyServantAdvancedFilter(),
      traits: { ids: [100, 999], mode: 'all' },
      npMatch: { color: 'buster', target: 'aoe' },
    },
    sort: { key: 'id', direction: 'asc' },
  });
  assert.equal(partial.length, 1);
  assert.equal(partial[0].item.id, 800100);
  assert.equal(partial[0].partialFormMatch, true);
  assert.deepEqual(partial[0].matchedFormLabels, ['Ortinax']);

  // Inventory-dependent filters are disabled when inventory is not imported.
  assert.equal(inventoryFiltersEnabled(null), false);
  const noInventory = filterAndSortServants(sampleServants, {
    filter: { ...emptyServantAdvancedFilter(), ownedOnly: true, bondMin: 5 },
    sort: { key: 'id', direction: 'asc' },
    inventory: null,
  });
  assert.equal(noInventory.length, 3);

  // When inventory IS imported and bond range is active, unknown bondLv (null) is excluded!
  const inventory: PersonalInventory = {
    imported: true,
    servants: {
      504500: { owned: true, bondLv: 10 },
      105600: { owned: true, bondLv: null }, // Unknown bond -> excluded!
      800100: { owned: true, bondLv: 3 },
    },
    craftEssences: {},
  };
  const bondFiltered = filterAndSortServants(sampleServants, {
    filter: { ...emptyServantAdvancedFilter(), ownedOnly: true, bondMin: 5, bondMax: 15 },
    sort: { key: 'id', direction: 'asc' },
    inventory,
  });
  assert.deepEqual(bondFiltered.map((m) => m.item.id), [504500]);

  // Unknown COST always sorts LAST for both asc and desc!
  for (const direction of ['asc', 'desc'] as const) {
    const sorted = filterAndSortServants(sampleServants, {
      filter: emptyServantAdvancedFilter(),
      sort: { key: 'cost', direction },
    });
    assert.equal(sorted[sorted.length - 1].item.id, 800100);
  }
});

test('CE filter separates unconditional vs conditional NP, supports base/MLB preview without mutation, and persists prefs without search text', () => {
  // Default includeConditionalNp=false: startingNpMin=20 excludes Black Grail (conditional NP only) and includes Kaleidoscope + Bond CE.
  const unconditional = filterAndSortCraftEssences(sampleCes, {
    filter: { ...emptyCeAdvancedFilter(), startingNpMin: 20 },
    sort: { key: 'collectionNo', direction: 'asc' },
  });
  assert.deepEqual(unconditional.map((m) => m.item.id), [9400010, 9500001]);

  // Opt-in includeConditionalNp=true includes Black Grail with explicit appliesTo annotation.
  const withConditional = filterAndSortCraftEssences(sampleCes, {
    filter: { ...emptyCeAdvancedFilter(), startingNpMin: 20, includeConditionalNp: true },
    sort: { key: 'collectionNo', direction: 'asc' },
  });
  assert.deepEqual(withConditional.map((m) => m.item.id), [9400010, 9400340, 9500001]);
  assert.equal(withConditional[1].conditionalNpNotes[0].appliesTo, 'self_only');

  // Base vs MLB preview toggle is pure and never mutates the CE item or filter!
  const beforeItem = structuredClone(sampleCes[1]);
  const basePreview = getCraftEssencePreview(sampleCes[1], false);
  const mlbPreview = getCraftEssencePreview(sampleCes[1], true);
  assert.equal(basePreview.unconditionalStartingNp, 80);
  assert.equal(mlbPreview.unconditionalStartingNp, 100);
  assert.deepEqual(sampleCes[1], beforeItem);

  // Bond CE owner filter + multi-effect ALL match + unknown cost sorted last.
  const bondCe = filterAndSortCraftEssences(sampleCes, {
    filter: {
      ...emptyCeAdvancedFilter(),
      bondOwnerServantId: 504500,
      effects: { tags: ['starting_np', 'bond_bonus'], mode: 'all' },
    },
    sort: { key: 'cost', direction: 'desc' },
  });
  assert.deepEqual(bondCe.map((m) => m.item.id), [9500001]);

  // Independent persistence per picker (filter + sort persisted, search NOT persisted) & reset preserves excludedIds.
  const storage = memoryStorage();
  const svtFilter = { ...emptyServantAdvancedFilter(), rarities: [5] };
  const ceFilter = { ...emptyCeAdvancedFilter(), statLeaning: 'atk' as const };
  savePickerPreferences(storage, 'servant', { filter: svtFilter, sort: { key: 'rarity', direction: 'desc' } });
  savePickerPreferences(storage, 'craftEssence', { filter: ceFilter, sort: { key: 'cost', direction: 'asc' } });

  const restoredSvt = loadPickerPreferences(storage, 'servant', {
    filter: emptyServantAdvancedFilter(),
    sort: { key: 'id', direction: 'asc' },
  });
  const restoredCe = loadPickerPreferences(storage, 'craftEssence', {
    filter: emptyCeAdvancedFilter(),
    sort: { key: 'id', direction: 'asc' },
  });
  assert.deepEqual(restoredSvt.filter.rarities, [5]);
  assert.equal(restoredSvt.sort.key, 'rarity');
  assert.equal(restoredCe.filter.statLeaning, 'atk');
  assert.equal(restoredCe.sort.key, 'cost');

  const resetSvt = resetServantAdvancedFilters({
    filter: svtFilter,
    sort: { key: 'rarity', direction: 'desc' },
    search: 'Castoria',
    excludedIds: [504500],
  });
  assert.deepEqual(resetSvt.filter.rarities, []);
  assert.deepEqual(resetSvt.excludedIds, [504500]);

  const resetCe = resetCeAdvancedFilters({
    filter: ceFilter,
    sort: { key: 'cost', direction: 'asc' },
    search: '黑杯',
    excludedIds: [9400340],
  });
  assert.equal(resetCe.filter.statLeaning, null);
  assert.deepEqual(resetCe.excludedIds, [9400340]);
});
