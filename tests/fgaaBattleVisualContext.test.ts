import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeBattleStageSnapshot,
  getClassAffinity,
  getTimelineSeparator,
} from '../src/fgaa/battleVisualContext';
import { validateCatalogResult, type CatalogEntry } from '../src/fgaa/chaldeaCatalog';
import { validateQuestBattlePreview, type QuestBattlePreview } from '../src/fgaa/chaldeaSimulation';
import {
  defaultEditorPreferences,
  loadEditorPreferences,
  saveEditorPreferences,
} from '../src/fgaa/editorPreferences';
import { emptyFormation } from '../src/fgaa/formation';
import { parseCommand } from '../src/fgaa/skillPlan';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

test('editorPreferences defaults stageTheme to default, battleEditorView to stage, and migrates legacy classicSkillEditor', () => {
  const storage = makeMemoryStorage();
  assert.deepEqual(loadEditorPreferences(storage), defaultEditorPreferences);
  assert.deepEqual(loadEditorPreferences(storage), {
    stageTheme: 'default',
    battleEditorView: 'stage',
    skillConfirm: false,
  });
  saveEditorPreferences({ skillConfirm: true }, storage);
  assert.deepEqual(loadEditorPreferences(storage), {
    stageTheme: 'default',
    battleEditorView: 'stage',
    skillConfirm: true,
  });
  saveEditorPreferences({ stageTheme: 'classic' }, storage);
  assert.deepEqual(loadEditorPreferences(storage), {
    stageTheme: 'classic',
    battleEditorView: 'stage',
    skillConfirm: true,
  });
  saveEditorPreferences({ battleEditorView: 'laplace' }, storage);
  assert.deepEqual(loadEditorPreferences(storage), {
    stageTheme: 'classic',
    battleEditorView: 'laplace',
    skillConfirm: true,
  });

  // Legacy localStorage payload migration: classicSkillEditor/battleEditorView:'classic' -> stageTheme:'classic' + stage
  const legacyStorage = makeMemoryStorage();
  legacyStorage.setItem(
    'fgaa.editor-preferences.v1',
    JSON.stringify({ classicSkillEditor: true, battleEditorView: 'classic', skillConfirm: false }),
  );
  assert.deepEqual(loadEditorPreferences(legacyStorage), {
    stageTheme: 'classic',
    battleEditorView: 'stage',
    skillConfirm: false,
  });
});

test('chaldeaCatalog accepts enriched servant fields while staying backwards-compatible', () => {
  const validated = validateCatalogResult(
    {
      kind: 'servant',
      region: 'cn',
      dataVersion: 1700000000,
      total: 1,
      offset: 0,
      nextOffset: null,
      missingIds: [],
      facets: { rarity: [5], classId: [1] },
      entries: [
        {
          id: 100100,
          name: '阿尔托莉雅',
          originalName: 'アルトリア',
          translated: true,
          aliases: ['呆毛'],
          icon: 'https://mirror.test/Faces/f_1001000.png',
          rarity: 5,
          cost: 16,
          classId: 1,
          classIcon: 'https://mirror.test/ClassIcons/class3_1.png',
          cards: [3, 1, 1, 2, 2],
          statusIcons: ['https://mirror.test/Status/status_1.png'],
          commandIcons: ['https://mirror.test/Commands/card_1.png'],
          narrowFigure: 'https://mirror.test/NarrowFigure/100100@0.png',
          skillChoices: [
            {
              id: 1001,
              slot: 1,
              name: '领导力',
              strengthStatus: 1,
              icon: 'https://mirror.test/SkillIcons/skill_00300.png',
              coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
              detail: '己方全体攻击力提升',
              targetMode: 'none',
              needsAlly: false,
            },
          ],
          npChoices: [
            {
              id: 2001,
              slot: 1,
              name: '誓约胜利之剑',
              strengthStatus: 2,
              card: 2,
              ruby: 'Excalibur',
              npType: '对城宝具',
            },
          ],
        },
      ],
    },
    { kind: 'servant', region: 'cn', ids: [100100] },
  );
  assert.ok(validated.entries[0].statusIcons?.[0]?.includes('status_1.png'));
  assert.equal(validated.entries[0].skillChoices?.[0].targetMode, 'none');
  assert.equal(validated.entries[0].npChoices?.[0].card, 2);
});

test('validateQuestBattlePreview validates stage enemies and background URL', () => {
  const preview = validateQuestBattlePreview({
    questId: 94000101,
    phase: 1,
    region: 'cn',
    questName: '种火初级',
    enemyHash: null,
    battleBgUrl: 'https://mirror.test/Back/back10700_1344_626.png',
    stages: [
      {
        wave: 1,
        enemies: [
          {
            deckId: 1,
            npcId: 20001,
            svtId: 9930100,
            name: '黎明之手A',
            icon: 'https://mirror.test/Enemys/99301001.png',
            classId: 1,
            classIcon: 'https://mirror.test/ClassIcons/class1_1.png',
            lv: 10,
            hp: 1414,
            chargeTurn: 4,
            hpBars: 1,
            isRare: false,
          },
        ],
      },
    ],
  });
  assert.equal(preview.stages[0].enemies[0].hp, 1414);
});

test('getClassAffinity computes FGO class triangles accurately', () => {
  assert.equal(getClassAffinity(2, 1), 'advantage');
  assert.equal(getClassAffinity(1, 2), 'disadvantage');
  assert.equal(getClassAffinity(4, 5), 'advantage');
  assert.equal(getClassAffinity(7, 1), 'advantage');
  assert.equal(getClassAffinity(7, 25), 'disadvantage');
  assert.equal(getClassAffinity(8, 1), 'neutral');
});

test('computeBattleStageSnapshot tracks swap roster, skill cooldowns, and wave enemies', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[0].lv = 100;
  formation.slots[0].skillLvs = [10, 10, 10];
  formation.slots[1].svtId = 504500;
  formation.slots[1].lv = 90;
  formation.slots[3].svtId = 500800;
  formation.slots[3].lv = 90;
  formation.mysticCode = { id: 20, level: 10 };

  const catalogEntries: Record<string, CatalogEntry> = {
    'servant:100100': {
      id: 100100,
      name: '阿尔托莉雅',
      originalName: 'Artoria',
      translated: true,
      aliases: [],
      icon: 'https://mirror.test/Faces/f_1001000.png',
      classId: 1,
      classIcon: 'https://mirror.test/ClassIcons/class3_1.png',
      statusIcons: ['https://mirror.test/Status/100100_1.png'],
      commandIcons: ['https://mirror.test/Commands/100100_1.png'],
      cards: [3, 1, 1, 2, 2],
      skillChoices: [
        {
          id: 11,
          slot: 1,
          name: '领导力',
          strengthStatus: 1,
          icon: 'https://mirror.test/SkillIcons/skill_00300.png',
          coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
          detail: '全体攻击提升',
          targetMode: 'none',
          needsAlly: false,
        },
      ],
      npChoices: [
        {
          id: 21,
          slot: 1,
          name: '誓约胜利之剑',
          strengthStatus: 1,
          card: 2,
          ruby: 'Excalibur',
          npType: '对城宝具',
        },
      ],
    },
    'servant:504500': {
      id: 504500,
      name: '阿尔托莉雅·卡斯特',
      originalName: 'Castoria',
      translated: true,
      aliases: [],
      icon: 'https://mirror.test/Faces/f_5045000.png',
      classId: 5,
      classIcon: 'https://mirror.test/ClassIcons/class3_5.png',
      statusIcons: ['https://mirror.test/Status/504500_1.png'],
    },
    'servant:500800': {
      id: 500800,
      name: '梅林',
      originalName: 'Merlin',
      translated: true,
      aliases: [],
      icon: 'https://mirror.test/Faces/f_5008000.png',
      classId: 5,
      classIcon: 'https://mirror.test/ClassIcons/class3_5.png',
      statusIcons: ['https://mirror.test/Status/500800_1.png'],
    },
    'mysticCode:20': {
      id: 20,
      name: '迦勒底战斗服',
      originalName: 'Plugsuit',
      translated: true,
      aliases: [],
      icon: 'https://mirror.test/Items/mc20.png',
      masterFace: 'https://mirror.test/MasterFace/equip00020.png',
      skills: [
        {
          slot: 1,
          id: 1,
          name: '全体强化',
          icon: 'https://mirror.test/SkillIcons/mc1.png',
          coolDown: [12],
          detail: '全体加攻',
          targetMode: 'none',
          needsAlly: false,
          isOrderChange: false,
        },
        {
          slot: 2,
          id: 2,
          name: '眩晕',
          icon: 'https://mirror.test/SkillIcons/mc2.png',
          coolDown: [15],
          detail: '敌方单体眩晕',
          targetMode: 'none',
          needsAlly: false,
          isOrderChange: false,
        },
        {
          slot: 3,
          id: 3,
          name: '换人',
          icon: 'https://mirror.test/SkillIcons/mc3.png',
          coolDown: [15],
          detail: '前后排替换',
          targetMode: 'order_change',
          needsAlly: false,
          isOrderChange: true,
        },
      ],
    },
  };

  const questPreview: QuestBattlePreview = {
    questId: 94000101,
    phase: 1,
    region: 'cn',
    questName: '种火初级',
    enemyHash: null,
    battleBgUrl: 'https://mirror.test/Back/back10700_1344_626.png',
    stages: [
      {
        wave: 1,
        enemies: [
          {
            deckId: 1,
            npcId: 1,
            svtId: 9930100,
            name: '波次1敌人',
            icon: 'https://mirror.test/Enemys/w1.png',
            classId: 3,
            classIcon: 'https://mirror.test/ClassIcons/class1_3.png',
            lv: 10,
            hp: 5000,
            chargeTurn: 4,
            hpBars: 1,
            isRare: false,
          },
        ],
      },
      {
        wave: 2,
        enemies: [
          {
            deckId: 1,
            npcId: 2,
            svtId: 9930200,
            name: '波次2Boss',
            icon: 'https://mirror.test/Enemys/w2.png',
            classId: 1,
            classIcon: 'https://mirror.test/ClassIcons/class3_1.png',
            lv: 60,
            hp: 80000,
            chargeTurn: 3,
            hpBars: 2,
            isRare: false,
          },
        ],
      },
    ],
  };

  const plan = parseCommand('ax114,#,');
  const config = {
    fgaa_chaldea: { version: 1, region: 'cn', formation },
  };

  const beforeSwap = computeBattleStageSnapshot({
    configuration: config,
    plan,
    wave: 0,
    turn: 0,
    cursor: 1,
    catalogEntries,
    questPreview,
  });
  assert.equal(beforeSwap.frontline[0].svtId, 100100);
  assert.equal(beforeSwap.frontline[0].skills[0].remainingCooldown, 5);
  assert.equal(beforeSwap.enemies[0].name, '波次1敌人');
  assert.equal(beforeSwap.mysticCode.orderChangeSkillSlot, 2);

  const afterSwapWave2 = computeBattleStageSnapshot({
    configuration: config,
    plan,
    wave: 1,
    turn: 0,
    cursor: 0,
    catalogEntries,
    questPreview,
  });
  assert.equal(afterSwapWave2.frontline[0].svtId, 500800);
  assert.equal(afterSwapWave2.backline[0].svtId, 100100);
  assert.equal(afterSwapWave2.mysticCode.skills[2].remainingCooldown, 14);
  assert.equal(afterSwapWave2.enemies[0].name, '波次2Boss');
  assert.equal(afterSwapWave2.enemies[0].hpBars, 2);
});

test('getTimelineSeparator hides comma separators, strips commas from wave breaks, and labels post-attack turns', () => {
  const commaSkillsPlan = parseCommand('a,b1,f1,i1,4,#,d1,g1,4,#,a,b1,x21,d,e1,f1');
  const labels = commaSkillsPlan.flatMap((waveActions, w) =>
    waveActions.map((_, tr) => getTimelineSeparator(waveActions, w, tr)),
  );
  assert.deepEqual(
    labels.filter(Boolean),
    [
      { kind: 'wave', label: '#', number: 2 },
      { kind: 'wave', label: '#', number: 3 },
    ],
  );

  const multiTurnWavePlan = parseCommand('ab4,cd5,#,ef6');
  assert.equal(getTimelineSeparator(multiTurnWavePlan[0], 0, 0), null);
  assert.deepEqual(getTimelineSeparator(multiTurnWavePlan[0], 0, 1), {
    kind: 'turn',
    label: 'T2',
    number: 2,
  });
  assert.deepEqual(getTimelineSeparator(multiTurnWavePlan[1], 1, 0), {
    kind: 'wave',
    label: '#',
    number: 2,
  });
});
