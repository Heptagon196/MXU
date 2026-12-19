import test from 'node:test';
import assert from 'node:assert/strict';
import type { StoragePort } from '../src/fgaa/battleLibrary';
import {
  applyCePickerView,
  applyServantPickerView,
  emptyCeAdvancedFilter,
  emptyServantAdvancedFilter,
  loadCePickerPrefs,
  loadServantPickerPrefs,
  parseTraitIdsInput,
  resetCePickerState,
  resetServantPickerState,
  saveCePickerPrefs,
  saveServantPickerPrefs,
  type EnrichedCatalogEntry,
} from '../src/fgaa/catalogPickerAdapter';
import type { PersonalInventory } from '../src/fgaa/catalogAdvancedFilters';
import { emptyFormation, validFormation } from '../src/fgaa/formation';
import {
  analyzeMysticCodeClear,
  applyFormSwitch,
  applyMysticCodeClear,
  buildFormDescriptorsFromCatalog,
  previewFormSwitch,
  resolveDisplayedFormVersions,
} from '../src/fgaa/formationForms';
import { parseCommand, planCommand } from '../src/fgaa/skillPlan';
import { buildMedusaSaberConditionalPlan } from '../src/fgaa/medusaFixture';

function createMemoryStorage(): StoragePort {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
}

const sampleServants: EnrichedCatalogEntry[] = [
  {
    id: 100100,
    collectionNo: 2,
    name: 'Altria Pendragon',
    originalName: 'アルトリア・ペンドラゴン',
    translated: true,
    aliases: ['Saber', '呆毛王'],
    icon: '/icon/100100.png',
    rarity: 5,
    cost: 16,
    classId: 1,
    attribute: 'earth',
    gender: 'female',
    traitIds: [2000, 2001],
    npVersions: [{ id: 1, color: 'buster', target: 'aoe' }],
  },
  {
    id: 105600,
    collectionNo: 382,
    name: 'Medusa (Saber)',
    originalName: 'メドゥーサ〔セイバー〕',
    translated: true,
    aliases: ['剑R姐'],
    icon: '/icon/105600.png',
    rarity: 5,
    cost: 16,
    classId: 1,
    attribute: 'earth',
    gender: 'female',
    traitIds: [2001, 2040],
    npVersions: [{ id: 10, color: 'quick', target: 'single' }],
    variantForms: [
      {
        formLabel: '3rd Ascension',
        traitIds: [9999],
        npVersions: [{ id: 11, color: 'arts', target: 'single' }],
      },
    ],
  },
  {
    id: 800100,
    collectionNo: 1,
    name: 'Mash Kyrielight',
    originalName: 'マシュ・キリエライト',
    translated: true,
    aliases: ['玛修'],
    icon: '/icon/800100.png',
    rarity: 4,
    cost: 0,
    classId: 8,
    attribute: 'earth',
    gender: 'female',
    traitIds: [2000],
    npVersions: [{ id: 20, color: 'arts', target: 'support' }],
  },
  {
    id: 999999,
    name: 'Unknown Cost Servant',
    originalName: 'Unknown',
    translated: false,
    aliases: [],
    icon: null,
    rarity: 3,
    classId: 2,
    attribute: 'man',
    gender: 'male',
    traitIds: [],
    npVersions: [
      { id: 30, color: 'buster', target: 'single' },
      { id: 31, color: 'arts', target: 'aoe' },
    ],
  },
];

const sampleCes: EnrichedCatalogEntry[] = [
  {
    id: 9400340,
    collectionNo: 48,
    name: 'The Black Grail',
    originalName: '黒の聖杯',
    translated: true,
    aliases: ['黑杯'],
    icon: '/icon/bg.png',
    rarity: 5,
    cost: 12,
    source: 'gacha',
    ceType: 'normal',
    statLeaning: 'atk',
    unconditionalStartingNp: null,
    baseEffectSummary: 'NP Damage +60%',
    mlbEffectSummary: 'NP Damage +80%',
  },
  {
    id: 9400310,
    collectionNo: 34,
    name: 'Kaleidoscope',
    originalName: 'カレイドスコープ',
    translated: true,
    aliases: ['宝石翁'],
    icon: '/icon/kscope.png',
    rarity: 5,
    cost: 12,
    source: 'gacha',
    ceType: 'normal',
    statLeaning: 'atk',
    unconditionalStartingNp: { base: 80, mlb: 100 },
    baseEffectSummary: 'Start NP 80%',
    mlbEffectSummary: 'Start NP 100%',
  },
  {
    id: 9409999,
    collectionNo: 999,
    name: 'Triggered Bond CE',
    originalName: 'Triggered',
    translated: true,
    aliases: [],
    icon: null,
    rarity: 4,
    cost: 9,
    source: 'bond',
    ceType: 'bond',
    statLeaning: 'balanced',
    unconditionalStartingNp: null,
    conditionalNpEffects: [{ base: 50, mlb: 50, trigger: 'on_death', appliesTo: 'allies' }],
    baseEffectSummary: 'On death: allies NP +50%',
    mlbEffectSummary: 'On death: allies NP +50%',
    bondBonus: true,
  },
];

test('CatalogPicker servant adapter: NP same-version match, partial form badge, sort unknown last, inventory gate, and reset preserving exclusions', () => {
  // NP color + target scope must match the SAME NP version (id 999999 has buster+single and arts+aoe, NOT buster+aoe!)
  const npFilter = emptyServantAdvancedFilter();
  npFilter.npMatch = { color: 'buster', target: 'aoe' };
  const npRows = applyServantPickerView(sampleServants, {
    filter: npFilter,
    sort: { key: 'id', direction: 'asc' },
  });
  assert.deepEqual(npRows.map((r) => r.entry.id), [100100]);

  // Partial-form match badge when trait only exists on 3rd Ascension variant
  const traitFilter = emptyServantAdvancedFilter();
  traitFilter.traits = { ids: parseTraitIdsInput('2001, 9999'), mode: 'all' };
  const traitRows = applyServantPickerView(sampleServants, {
    filter: traitFilter,
    sort: { key: 'id', direction: 'asc' },
  });
  assert.equal(traitRows.length, 1);
  assert.equal(traitRows[0].entry.id, 105600);
  assert.equal(traitRows[0].match.partialFormMatch, true);
  assert.deepEqual(traitRows[0].match.matchedFormLabels, ['3rd Ascension']);

  // Sorting by cost descending still puts unknown-cost servant (999999) LAST
  const sortedDesc = applyServantPickerView(sampleServants, {
    filter: emptyServantAdvancedFilter(),
    sort: { key: 'cost', direction: 'desc' },
  });
  assert.equal(sortedDesc[sortedDesc.length - 1].entry.id, 999999);

  // Inventory-dependent filters are ignored when inventory is not imported
  const ownedFilter = emptyServantAdvancedFilter();
  ownedFilter.ownedOnly = true;
  ownedFilter.bondMin = 10;
  const withoutInventory = applyServantPickerView(sampleServants, {
    filter: ownedFilter,
    sort: { key: 'id', direction: 'asc' },
    inventory: { imported: false, servants: {}, craftEssences: {} },
  });
  assert.equal(withoutInventory.length, 4);

  const importedInventory: PersonalInventory = {
    imported: true,
    servants: {
      100100: { owned: true, bondLv: 12 },
      105600: { owned: true, bondLv: null }, // unknown bond must be excluded when bond range is active
    },
    craftEssences: {},
  };
  const withInventory = applyServantPickerView(sampleServants, {
    filter: ownedFilter,
    sort: { key: 'id', direction: 'asc' },
    inventory: importedInventory,
  });
  assert.deepEqual(withInventory.map((r) => r.entry.id), [100100]);

  // Resetting advanced filters preserves excludedIds
  const reset = resetServantPickerState({
    filter: ownedFilter,
    sort: { key: 'rarity', direction: 'desc' },
    search: 'altria',
    excludedIds: [800100],
  });
  assert.deepEqual(reset.excludedIds, [800100]);
  assert.equal(reset.filter.ownedOnly, false);
  assert.equal(reset.filter.bondMin, null);
});

test('CatalogPicker CE adapter: unconditional vs conditional NP, pure Base/MLB preview isolation, and independent persisted prefs', () => {
  // Default starting NP filter matches ONLY unconditional starting NP
  const startNpFilter = emptyCeAdvancedFilter();
  startNpFilter.startingNpMin = 50;
  const unconditionalOnly = applyCePickerView(sampleCes, {
    filter: startNpFilter,
    sort: { key: 'id', direction: 'asc' },
    previewMlb: false,
  });
  assert.deepEqual(unconditionalOnly.map((r) => r.entry.id), [9400310]);
  assert.equal(unconditionalOnly[0].preview.unconditionalStartingNp, 80);

  // Switching pure previewMlb=true updates preview projection without mutating filter or results
  const filterSnapshot = structuredClone(startNpFilter);
  const mlbPreviewRows = applyCePickerView(sampleCes, {
    filter: startNpFilter,
    sort: { key: 'id', direction: 'asc' },
    previewMlb: true,
  });
  assert.equal(mlbPreviewRows[0].preview.unconditionalStartingNp, 100);
  assert.equal(mlbPreviewRows[0].preview.effectSummary, 'Start NP 100%');
  assert.deepEqual(startNpFilter, filterSnapshot);

  // Enabling includeConditionalNp brings in triggered NP CE
  startNpFilter.includeConditionalNp = true;
  const withConditional = applyCePickerView(sampleCes, {
    filter: startNpFilter,
    sort: { key: 'id', direction: 'asc' },
    previewMlb: false,
  });
  assert.deepEqual(withConditional.map((r) => r.entry.id), [9400310, 9409999]);

  // Reset preserves exclusions
  const resetCe = resetCePickerState({
    filter: startNpFilter,
    sort: { key: 'cost', direction: 'desc' },
    search: 'kscope',
    excludedIds: [9400340],
  });
  assert.deepEqual(resetCe.excludedIds, [9400340]);
  assert.equal(resetCe.filter.startingNpMin, null);

  // Independent persisted preferences for servant vs craftEssence (no ephemeral search saved)
  const storage = createMemoryStorage();
  const svtFilter = emptyServantAdvancedFilter();
  svtFilter.rarities = [5];
  saveServantPickerPrefs(storage, { filter: svtFilter, sort: { key: 'rarity', direction: 'desc' } });

  const ceFilter = emptyCeAdvancedFilter();
  ceFilter.statLeaning = 'atk';
  saveCePickerPrefs(storage, { filter: ceFilter, sort: { key: 'cost', direction: 'asc' } });

  const loadedSvt = loadServantPickerPrefs(storage);
  const loadedCe = loadCePickerPrefs(storage);
  assert.deepEqual(loadedSvt.filter.rarities, [5]);
  assert.equal(loadedSvt.sort.key, 'rarity');
  assert.equal(loadedCe.filter.statLeaning, 'atk');
  assert.equal(loadedCe.sort.key, 'cost');
});

test('FormationEditor form switch from catalog & mystic code clear atomic undo workflow', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 800100;
  formation.slots[0].svtLv = 80;
  formation.slots[0].ceId = 9400340;
  formation.slots[0].ceLimitBreak = true;
  formation.slots[0].skillLvs = [10, 10, 10];
  formation.mysticCode = { id: 100, level: 10 };

  const catalogEntries = {
    'servant:800100': {
      id: 800100,
      name: 'Mash (Base)',
      originalName: 'マシュ',
      translated: true,
      aliases: [],
      icon: '/mash-base.png',
      rarity: 4,
      cost: 0,
      transformId: 800101,
      skillChoices: [
        { id: 101, slot: 1, name: 'Wall', strengthStatus: 1 },
        { id: 102, slot: 2, name: 'Obscurant', strengthStatus: 1 },
        { id: 103, slot: 3, name: 'Shield', strengthStatus: 1 },
      ],
      npChoices: [{ id: 501, slot: 1, name: 'Lord Camelot', strengthStatus: 2 }],
    },
    'servant:800101': {
      id: 800101,
      name: 'Mash (Ortinax)',
      originalName: 'マシュ〔オルテナウス〕',
      translated: true,
      aliases: [],
      icon: '/mash-ortinax.png',
      rarity: 4,
      cost: 0,
      skillChoices: [
        { id: 201, slot: 1, name: 'Bunker Bolt', strengthStatus: 1 },
        { id: 202, slot: 2, name: 'Amalgam Goggles', strengthStatus: 1 },
        { id: 203, slot: 3, name: 'Black Barrel', strengthStatus: 1 },
      ],
      npChoices: [{ id: 502, slot: 1, name: 'Mold Camelot', strengthStatus: 1 }],
    },
  };

  const forms = buildFormDescriptorsFromCatalog(formation.slots[0], catalogEntries);
  assert.equal(forms.length, 2);
  assert.equal(forms[0].formId, 0);
  assert.equal(forms[1].formId, 800101);

  // Explicit imported skill version is not overwritten on read
  const importedSlot = structuredClone(formation.slots[0]);
  importedSlot.skillIds = [101, null, null];
  const resolved = resolveDisplayedFormVersions(importedSlot, forms[0]);
  assert.equal(resolved.usedExplicitImport, true);
  assert.equal(importedSlot.skillIds[1], null);

  // Preview and apply offline form switch
  const preview = previewFormSwitch(formation.slots[0], forms[0], forms[1]);
  assert.equal(preview.offlineOnly, true);
  assert.equal(preview.hasAnyChange, true);
  assert.equal(preview.portrait.changed, true);
  assert.equal(preview.np.after, 502);

  const switched = applyFormSwitch(formation.slots[0], forms[1]);
  assert.equal(switched.transformId, 800101);
  assert.equal(switched.svtLv, 80);
  assert.equal(switched.ceId, 9400340);
  assert.equal(switched.ceLimitBreak, true);
  assert.deepEqual(switched.skillLvs, [10, 10, 10]);
  assert.deepEqual(switched.skillIds, [201, 202, 203]);
  assert.equal(switched.tdId, 502);
  const switchedFormation = structuredClone(formation);
  switchedFormation.slots[0] = switched;
  assert.equal(validFormation(switchedFormation), true);

  // Mystic Code clear impact + atomic apply + single undo snapshot restoration
  const rawCmd = 'a1j1x11d4';
  const plan = parseCommand(rawCmd);
  const condPlan = buildMedusaSaberConditionalPlan();
  const impact = analyzeMysticCodeClear({
    formation,
    plan,
    conditionalBattle: condPlan,
  });
  assert.equal(impact.simulationRequiresMysticCode, true);
  assert.equal(impact.affectedMainActions.length, 2); // j1 (masterSkill) + x11 (orderChange)
  assert.ok(impact.affectedConditionalIds.length >= 6); // 3 branches x (orderChange + masterSkill)

  const clearResult = applyMysticCodeClear({
    formation,
    plan,
    conditionalBattle: condPlan,
  });
  assert.equal(clearResult.after.formation.mysticCode.id, null);
  assert.equal(clearResult.after.formation.mysticCode.level, null);
  assert.equal(validFormation(clearResult.after.formation), true);
  assert.equal(planCommand(clearResult.after.plan), 'a1d4');
  // Undo snapshot matches exact original state
  assert.equal(clearResult.before.formation.mysticCode.id, 100);
  assert.equal(planCommand(clearResult.before.plan), rawCmd);
});
