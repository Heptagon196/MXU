import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeBattleStageSnapshot } from '../../src/fgaa/battleVisualContext';
import {
  pickDefaultCatalogChoice,
  validateCatalogResult,
  type CatalogEntry,
  type CatalogSkillChoice,
} from '../../src/fgaa/chaldeaCatalog';
import { resolveSkillHandEffects } from '../../src/fgaa/conditionalBattleEditor';
import {
  chooseFormationServantWithDefaults,
  emptyFormation,
  validFormation,
} from '../../src/fgaa/formation';
import {
  applyRegionDefaultVersionsToSlot,
  buildFormDescriptorsFromCatalog,
  defaultNpFromCatalogEntry,
  defaultSkillsFromCatalogEntry,
  formatVersionChoiceLabel,
} from '../../src/fgaa/formationForms';
import {
  partyEditorEnUS,
  partyEditorJaJP,
  partyEditorKoKR,
  partyEditorZhCN,
  partyEditorZhTW,
} from '../../src/fgaa/partyEditorI18n';
import { parseCommand } from '../../src/fgaa/skillPlan';

function makeRegionServantEntry(region: 'cn' | 'jp'): CatalogEntry {
  const jpUpgraded = region === 'jp';
  return {
    id: 100100,
    name: region === 'cn' ? '阿尔托莉雅' : 'アルトリア',
    originalName: 'アルトリア',
    translated: true,
    aliases: [],
    icon: 'https://mirror.test/Faces/f_1001000.png',
    rarity: 5,
    cost: 16,
    classId: 1,
    skillChoices: [
      {
        id: 10011,
        slot: 1,
        name: '魔力放出 A',
        strengthStatus: 0,
        icon: 'https://mirror.test/SkillIcons/skill_base.png',
        coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
        detail: '自身红卡性能提升',
        targetMode: 'none',
        needsAlly: false,
        handEffects: [],
        releasedInRegion: true,
        isRegionDefault: !jpUpgraded,
      },
      {
        id: 10012,
        slot: 1,
        name: '赤龙之息 EX',
        strengthStatus: 1,
        icon: 'https://mirror.test/SkillIcons/skill_upgraded.png',
        coolDown: [6, 6, 6, 6, 6, 5, 5, 5, 5, 4],
        detail: '指令卡变为红卡并提升红卡性能',
        targetMode: 'none',
        needsAlly: false,
        handEffects: ['colors'],
        releasedInRegion: jpUpgraded,
        isRegionDefault: jpUpgraded,
      },
      {
        id: 10021,
        slot: 2,
        name: '直感 A',
        strengthStatus: 0,
        coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
        releasedInRegion: true,
        isRegionDefault: false,
      },
      {
        id: 10022,
        slot: 2,
        name: '光辉之路 EX',
        strengthStatus: 1,
        coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
        releasedInRegion: true,
        isRegionDefault: true,
      },
      {
        id: 10031,
        slot: 3,
        name: '领导力 B',
        strengthStatus: 0,
        coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
        releasedInRegion: true,
        isRegionDefault: true,
      },
    ],
    npChoices: [
      {
        id: 20011,
        slot: 1,
        name: '誓约胜利之剑 A',
        strengthStatus: 0,
        card: 2,
        ruby: 'Excalibur',
        npType: '对城宝具',
        releasedInRegion: true,
        isRegionDefault: !jpUpgraded,
      },
      {
        id: 20012,
        slot: 1,
        name: '誓约胜利之剑 A++',
        strengthStatus: 1,
        card: 2,
        ruby: 'Excalibur++',
        npType: '对城宝具',
        releasedInRegion: jpUpgraded,
        isRegionDefault: jpUpgraded,
      },
    ],
  };
}

test('chaldeaCatalog validates optional releasedInRegion & isRegionDefault flags and rejects invalid types', () => {
  const query = { kind: 'servant', region: 'cn' } as const;
  const cnEntry = makeRegionServantEntry('cn');
  const validRes = validateCatalogResult(
    {
      kind: 'servant',
      region: 'cn',
      dataVersion: 1792854400,
      entries: [cnEntry],
      total: 1,
      offset: 0,
      nextOffset: null,
      facets: {},
      missingIds: [],
    },
    query,
  );
  assert.equal(validRes.entries[0].skillChoices?.[0].releasedInRegion, true);
  assert.equal(validRes.entries[0].skillChoices?.[0].isRegionDefault, true);
  assert.equal(validRes.entries[0].skillChoices?.[1].releasedInRegion, false);
  assert.equal(validRes.entries[0].skillChoices?.[1].isRegionDefault, false);

  for (const badChoice of [
    { ...cnEntry.skillChoices![0], releasedInRegion: 'true' },
    { ...cnEntry.skillChoices![0], releasedInRegion: 1 },
    { ...cnEntry.skillChoices![0], isRegionDefault: null },
    { ...cnEntry.skillChoices![0], isRegionDefault: 0 },
  ]) {
    assert.throws(() =>
      validateCatalogResult(
        {
          kind: 'servant',
          region: 'cn',
          dataVersion: 1792854400,
          entries: [{ ...cnEntry, skillChoices: [badChoice] }],
          total: 1,
          offset: 0,
          nextOffset: null,
          facets: {},
          missingIds: [],
        },
        query,
      ),
    );
  }
});

test('pickDefaultCatalogChoice follows regionDefault -> releasedInRegion -> highest strengthStatus precedence', () => {
  const cnSlot1 = makeRegionServantEntry('cn').skillChoices!.filter((c) => c.slot === 1);
  const jpSlot1 = makeRegionServantEntry('jp').skillChoices!.filter((c) => c.slot === 1);

  assert.equal(pickDefaultCatalogChoice([]) , null);
  assert.equal(pickDefaultCatalogChoice(cnSlot1)?.id, 10011);
  assert.equal(pickDefaultCatalogChoice(jpSlot1)?.id, 10012);

  // Without isRegionDefault: filters out releasedInRegion === false
  const releasedOnly: CatalogSkillChoice[] = [
    { id: 1, slot: 1, name: 'Base', strengthStatus: 0, releasedInRegion: true },
    { id: 2, slot: 1, name: 'Rank-up 1', strengthStatus: 1, releasedInRegion: true },
    { id: 3, slot: 1, name: 'JP Future', strengthStatus: 2, releasedInRegion: false },
  ];
  assert.equal(pickDefaultCatalogChoice(releasedOnly)?.id, 2);

  // All unreleased (JP-only servant viewed on CN without isRegionDefault): falls back to highest strengthStatus
  const allUnreleased: CatalogSkillChoice[] = [
    { id: 10, slot: 1, name: 'Base', strengthStatus: 0, releasedInRegion: false },
    { id: 11, slot: 1, name: 'Upgraded', strengthStatus: 1, releasedInRegion: false },
  ];
  assert.equal(pickDefaultCatalogChoice(allUnreleased)?.id, 11);

  // Legacy fixture with neither flag: falls back to highest strengthStatus
  const legacy: CatalogSkillChoice[] = [
    { id: 20, slot: 1, name: 'Base', strengthStatus: 0 },
    { id: 21, slot: 1, name: 'Upgraded', strengthStatus: 1 },
  ];
  assert.equal(pickDefaultCatalogChoice(legacy)?.id, 21);

  // Alternate NP slot >= 90 ignored when normal NP exists without isRegionDefault
  const altNp: CatalogSkillChoice[] = [
    { id: 30, slot: 1, name: 'Normal NP', strengthStatus: 0 },
    { id: 31, slot: 100, name: 'Alternate NP', strengthStatus: 2 },
  ];
  assert.equal(pickDefaultCatalogChoice(altNp)?.id, 30);
});

test('formationForms resolves CN vs JP defaults, formats labels, and preserves explicit user overrides', () => {
  const cnEntry = makeRegionServantEntry('cn');
  const jpEntry = makeRegionServantEntry('jp');

  assert.deepEqual(defaultSkillsFromCatalogEntry(cnEntry), [10011, 10022, 10031]);
  assert.equal(defaultNpFromCatalogEntry(cnEntry), 20011);

  assert.deepEqual(defaultSkillsFromCatalogEntry(jpEntry), [10012, 10022, 10031]);
  assert.equal(defaultNpFromCatalogEntry(jpEntry), 20012);

  const slot = emptyFormation().slots[0];
  slot.svtId = 100100;
  const cnForms = buildFormDescriptorsFromCatalog(slot, { 'servant:100100': cnEntry });
  const jpForms = buildFormDescriptorsFromCatalog(slot, { 'servant:100100': jpEntry });
  assert.deepEqual(cnForms[0].skillIds, [10011, 10022, 10031]);
  assert.equal(cnForms[0].tdId, 20011);
  assert.deepEqual(jpForms[0].skillIds, [10012, 10022, 10031]);
  assert.equal(jpForms[0].tdId, 20012);

  // Auto-fill on unconfirmed slot fills CN defaults
  const autoFilled = applyRegionDefaultVersionsToSlot(slot, cnEntry, { onlyUnconfirmed: true });
  assert.equal(autoFilled.changed, true);
  assert.deepEqual(autoFilled.slot.skillIds, [10011, 10022, 10031]);
  assert.equal(autoFilled.slot.tdId, 20011);

  // Explicit override to unreleased JP skill is preserved when onlyUnconfirmed=true
  const overridden = structuredClone(slot);
  overridden.skillIds = [10012, null, null];
  const keptOverride = applyRegionDefaultVersionsToSlot(overridden, cnEntry, { onlyUnconfirmed: true });
  assert.equal(keptOverride.changed, true);
  assert.deepEqual(keptOverride.slot.skillIds, [10012, 10022, 10031]);
  assert.equal(keptOverride.slot.tdId, 20011);

  // Explicit "Use server defaults" (onlyUnconfirmed=false) snaps JP override back to CN defaults
  const snapped = applyRegionDefaultVersionsToSlot(keptOverride.slot, cnEntry, { onlyUnconfirmed: false });
  assert.equal(snapped.changed, true);
  assert.deepEqual(snapped.slot.skillIds, [10011, 10022, 10031]);
  assert.equal(snapped.slot.tdId, 20011);

  // Label formatting for regionDefault vs unreleased vs released non-default
  const tags = { regionDefault: '当前服默认', unreleased: '未实装' };
  assert.equal(
    formatVersionChoiceLabel(cnEntry.skillChoices![0], '魔力放出 A', tags),
    '魔力放出 A · 当前服默认',
  );
  assert.equal(
    formatVersionChoiceLabel(cnEntry.skillChoices![1], '赤龙之息 EX', tags),
    '赤龙之息 EX · 未实装',
  );
  assert.equal(
    formatVersionChoiceLabel(jpEntry.skillChoices![0], '魔力放出 A', tags),
    '魔力放出 A',
  );
  assert.equal(
    formatVersionChoiceLabel({ releasedInRegion: false, isRegionDefault: true }, 'JP-Only', tags),
    'JP-Only · 未实装',
  );
});

test('chooseFormationServantWithDefaults populates region-default skillIds and tdId and stays validFormation', () => {
  const f = emptyFormation();
  const cnEntry = makeRegionServantEntry('cn');
  const picked = chooseFormationServantWithDefaults(f.slots[0], 100100, [101, 102], {
    skillIds: defaultSkillsFromCatalogEntry(cnEntry),
    tdId: defaultNpFromCatalogEntry(cnEntry),
  });
  assert.deepEqual(picked.skillIds, [10011, 10022, 10031]);
  assert.equal(picked.tdId, 20011);
  f.slots[0] = picked;
  assert.equal(validFormation(f), true);

  // Clearing servant resets skillIds & tdId to unconfirmed
  const cleared = chooseFormationServantWithDefaults(picked, null);
  assert.deepEqual(cleared.skillIds, [null, null, null]);
  assert.equal(cleared.tdId, null);
});

test('battleVisualContext and conditionalBattleEditor pick region defaults when unconfirmed and respect explicit overrides', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[0].lv = 90;
  formation.slots[0].skillLvs = [10, 10, 10];
  // skillIds & tdId intentionally left null (unconfirmed)

  const plan = parseCommand('a');
  const cnCatalog = { 'servant:100100': makeRegionServantEntry('cn') };
  const jpCatalog = { 'servant:100100': makeRegionServantEntry('jp') };

  const cnSnap = computeBattleStageSnapshot({
    configuration: { fgaa_chaldea: { version: 1, region: 'cn', formation } },
    plan,
    wave: 0,
    turn: 0,
    cursor: 1,
    catalogEntries: cnCatalog,
    questPreview: null,
  });
  assert.equal(cnSnap.frontline[0].skills[0].id, 10011);
  assert.equal(cnSnap.frontline[0].skills[0].name, '魔力放出 A');
  assert.equal(cnSnap.frontline[0].skills[0].icon, 'https://mirror.test/SkillIcons/skill_base.png');
  assert.equal(cnSnap.frontline[0].skills[0].baseCooldown, 5);
  assert.equal(cnSnap.frontline[0].skills[0].remainingCooldown, 5);
  assert.equal(cnSnap.frontline[0].npInfo?.id, 20011);
  assert.equal(cnSnap.frontline[0].npInfo?.name, '誓约胜利之剑 A');

  const jpSnap = computeBattleStageSnapshot({
    configuration: { fgaa_chaldea: { version: 1, region: 'jp', formation } },
    plan,
    wave: 0,
    turn: 0,
    cursor: 1,
    catalogEntries: jpCatalog,
    questPreview: null,
  });
  assert.equal(jpSnap.frontline[0].skills[0].id, 10012);
  assert.equal(jpSnap.frontline[0].skills[0].name, '赤龙之息 EX');
  assert.equal(jpSnap.frontline[0].skills[0].icon, 'https://mirror.test/SkillIcons/skill_upgraded.png');
  assert.equal(jpSnap.frontline[0].skills[0].baseCooldown, 4);
  assert.equal(jpSnap.frontline[0].skills[0].remainingCooldown, 4);
  assert.equal(jpSnap.frontline[0].npInfo?.id, 20012);
  assert.equal(jpSnap.frontline[0].npInfo?.name, '誓约胜利之剑 A++');

  // Conditional battle hand-effect resolution follows region defaults when skillIds are null
  const skillInst = {
    id: 'sk-1',
    type: 'useSkill' as const,
    actor: { kind: 'frontSlot' as const, slot: 1 as const },
    skillSlot: 1 as const,
  };
  assert.deepEqual(resolveSkillHandEffects(skillInst, formation, cnCatalog), []);
  assert.deepEqual(resolveSkillHandEffects(skillInst, formation, jpCatalog), ['colors']);

  // Explicit override to JP upgrade ID while on CN is respected by both visual context and hand effects
  const overrideFormation = structuredClone(formation);
  overrideFormation.slots[0].skillIds = [10012, null, null];
  overrideFormation.slots[0].tdId = 20012;
  const overrideSnap = computeBattleStageSnapshot({
    configuration: { fgaa_chaldea: { version: 1, region: 'cn', formation: overrideFormation } },
    plan,
    wave: 0,
    turn: 0,
    cursor: 1,
    catalogEntries: cnCatalog,
    questPreview: null,
  });
  assert.equal(overrideSnap.frontline[0].skills[0].id, 10012);
  assert.equal(overrideSnap.frontline[0].npInfo?.id, 20012);
  assert.deepEqual(resolveSkillHandEffects(skillInst, overrideFormation, cnCatalog), ['colors']);
});

test('partyEditorI18n provides versionTags keys across all 5 locales', () => {
  for (const bundle of [
    partyEditorZhCN,
    partyEditorZhTW,
    partyEditorEnUS,
    partyEditorJaJP,
    partyEditorKoKR,
  ]) {
    const tags = bundle.formation.versionTags;
    assert.ok(typeof tags.regionDefault === 'string' && tags.regionDefault.trim().length > 0);
    assert.ok(typeof tags.unreleased === 'string' && tags.unreleased.trim().length > 0);
    assert.ok(typeof tags.applyRegionDefaults === 'string' && tags.applyRegionDefaults.trim().length > 0);
  }
});
