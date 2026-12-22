import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkConditionalPlanCapabilities,
  evaluateConditionalTurn,
  readConditionalBattlePlan,
  requiredHandAspectsForCondition,
  validateConditionalBattlePlan,
  type BattleObservationSnapshot,
  type ConditionalBattlePlan,
  type ObservedCard,
} from '../src/fgaa/conditionalBattle';
import {
  annotatePlanHandEffects,
  buildEffectiveConditionalRoster,
  classifyChaldeaFunctionsHandEffects,
  conditionContainsQuantifier,
  conditionExprToLogicTokens,
  createConditionalTemplateTurn,
  createDefaultHandTesterConfig,
  formatConditionReadable,
  formatInstructionReadable,
  formatMemberRefReadable,
  logicAstToConditionExpr,
  resolveSkillHandEffects,
  runInteractiveHandTest,
  type ConditionalFormatT,
} from '../src/fgaa/conditionalBattleEditor';
import {
  createDefaultBooleanSymbols,
  parseLogicTokens,
} from '../src/components/ui/logicExpression';
import type { AtomicCondition, ConditionExpr } from '../src/fgaa/conditionalBattle';
import type { CatalogEntry } from '../src/fgaa/chaldeaCatalog';
import { emptyFormation } from '../src/fgaa/formation';
import {
  conditionalBattleEnUS,
  conditionalBattleJaJP,
  conditionalBattleKoKR,
  conditionalBattleZhCN,
  conditionalBattleZhTW,
} from '../src/fgaa/conditionalBattleI18n';
import {
  buildMedusaSaberConditionalPlan,
  enumerateMedusaSaberHands,
} from '../src/fgaa/medusaFixture';
import { computePartyEditorUnsupportedReasons } from '../src/fgaa/partyEditorConfig';
import { parseCommand } from '../src/fgaa/skillPlan';

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      for (const [childKey, childVal] of collectLeafKeys(v as Record<string, unknown>, path)) {
        out.set(childKey, childVal);
      }
    } else {
      out.set(path, String(v));
    }
  }
  return out;
}

function makeBundleTranslator(bundle: Record<string, unknown>): ConditionalFormatT {
  const flat = collectLeafKeys(bundle);
  return (key, options) => {
    let text = flat.get(key) ?? key;
    if (options) {
      for (const [k, v] of Object.entries(options)) {
        text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
      }
    }
    return text;
  };
}

function makeObs(cards: ObservedCard[]): BattleObservationSnapshot {
  return {
    progress: {
      totalTurn: 1,
      waveTurn: 1,
      wave: 1,
      justChangedWave: false,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    roster: buildEffectiveConditionalRoster(null),
    orderChanged: false,
    cards,
    npUsable: { 'slot-1': true, 'slot-2': true, 'slot-3': true, 'slot-4': true },
    executionLog: {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
  };
}

test('conditionalBattleI18n maintains exact 5-locale leaf-key parity with non-empty values', () => {
  const locales = {
    'zh-CN': conditionalBattleZhCN,
    'zh-TW': conditionalBattleZhTW,
    'en-US': conditionalBattleEnUS,
    'ja-JP': conditionalBattleJaJP,
    'ko-KR': conditionalBattleKoKR,
  } as const;

  const zhKeys = collectLeafKeys(locales['zh-CN']);
  assert.ok(zhKeys.size > 100, `expected >100 leaf keys, got ${zhKeys.size}`);

  for (const [locale, bundle] of Object.entries(locales)) {
    const keys = collectLeafKeys(bundle);
    const missing = [...zhKeys.keys()].filter((k) => !keys.has(k));
    const extra = [...keys.keys()].filter((k) => !zhKeys.has(k));
    assert.deepEqual(missing, [], `${locale} missing keys`);
    assert.deepEqual(extra, [], `${locale} extra keys`);
    for (const [k, v] of keys) {
      assert.ok(v.trim().length > 0, `${locale} has empty value for ${k}`);
    }
  }
});

test('readState is cleanly rejected by schema reader and Medusa 3,003-hand enumeration passes without readState', () => {
  const legacyReadStatePlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [{ id: 'r1', type: 'readState', fields: ['command_cards'] }],
      },
    ],
  };
  const state = readConditionalBattlePlan(legacyReadStatePlan);
  assert.equal(state.kind, 'invalid');

  // Medusa fixture contains zero readState steps and passes all 3,003 hands cleanly
  const medusaPlan = buildMedusaSaberConditionalPlan();
  assert.equal(readConditionalBattlePlan(medusaPlan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(medusaPlan), []);

  const report = enumerateMedusaSaberHands();
  assert.equal(report.failures, 0);
  assert.equal(report.totals.total, 3003);
  assert.equal(report.branch1.total, 1701);
  assert.equal(report.branch2.total, 1001);
  assert.equal(report.branch3.total, 301);
});

test('all 4 createConditionalTemplateTurn templates produce valid, live-ready plans with zero validation errors', () => {
  const [[linearActions]] = parseCommand('a1b2o1x115n2');

  const handBranch = createConditionalTemplateTurn('hand_branch', 1, 1);
  const npTopup = createConditionalTemplateTurn('np_topup', 2, 1);
  const importLinear = createConditionalTemplateTurn('import_linear', 3, 1, { linearActions });
  const blank = createConditionalTemplateTurn('blank', 3, 2);

  assert.equal(importLinear.skippedCommandSpells, 1);
  assert.equal(blank.turn.actions.length, 0);

  for (const res of [handBranch, npTopup, importLinear, blank]) {
    const plan: ConditionalBattlePlan = { version: 1, turns: [res.turn] };
    assert.equal(readConditionalBattlePlan(plan).kind, 'ready');
    assert.deepEqual(validateConditionalBattlePlan(plan), []);
    assert.equal(checkConditionalPlanCapabilities(plan, 'live').supported, true);
    assert.deepEqual(
      computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: plan }),
      [],
    );
  }
});

test('buildEffectiveConditionalRoster(null) and runInteractiveHandTest work cleanly without a Chaldea formation', () => {
  const fallbackRoster = buildEffectiveConditionalRoster(null);
  assert.equal(fallbackRoster.frontline.length, 3);
  assert.equal(fallbackRoster.backline.length, 3);
  assert.equal(fallbackRoster.frontline[0]?.instanceId, 'slot-1');
  assert.equal(fallbackRoster.frontline[2]?.isSupport, true);
  assert.ok(fallbackRoster.frontline.every((m) => m !== null && m.isOccupied && m.identityKnown));

  const { turn } = createConditionalTemplateTurn('hand_branch', 1, 1);
  const plan: ConditionalBattlePlan = { version: 1, turns: [turn] };
  const handCfg = createDefaultHandTesterConfig(null, null, 0);
  handCfg.cards[0] = { position: 0, ownerInstanceId: 'slot-1', color: 'arts', usable: true };
  handCfg.cards[1] = { position: 1, ownerInstanceId: 'slot-1', color: 'buster', usable: true };

  const res = runInteractiveHandTest(plan, null, null, handCfg);
  assert.equal(res.ok, true);
  assert.equal(res.evaluation?.status, 'completed');
  assert.equal(res.pickedCards?.length, 3);
  assert.equal(res.pickedCards?.[2].kind, 'np');
});

test('evaluateConditionalTurn tracks conservative & granular hand-aspect invalidation while preserving initialTurnHandCards', () => {
  const initialCards: ObservedCard[] = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
    { position: 1, ownerInstanceId: 'slot-1', color: 'arts', usable: true },
    { position: 2, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
    { position: 3, ownerInstanceId: 'slot-2', color: 'arts', usable: true },
    { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
  ];

  // 1. Unknown useSkill, masterSkill, orderChange, shuffle conservatively invalidate all aspects
  const mutators: Array<ConditionalBattlePlan['turns'][number]['actions'][number]> = [
    { id: 'u1', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 1 },
    { id: 'm1', type: 'masterSkill', skillSlot: 1 },
    {
      id: 'oc1',
      type: 'orderChange',
      starting: { kind: 'frontSlot', slot: 1 },
      sub: { kind: 'instance', instanceId: 'slot-4' },
    },
    { id: 'sh1', type: 'shuffle', skillSource: 'master', skillSlot: 3 },
  ];
  for (const inst of mutators) {
    const plan: ConditionalBattlePlan = {
      version: 1,
      turns: [{ id: 't1', wave: 1, turn: 1, actions: [inst] }],
    };
    const res = evaluateConditionalTurn(plan, 0, makeObs(initialCards));
    assert.equal(res.status, 'completed');
    assert.equal(res.handCardsValidForClicking, false, `${inst.type} must invalidate hand`);
    if (inst.type === 'shuffle') {
      assert.deepEqual(res.freshHandAspects, ['np_usable']);
    } else {
      assert.deepEqual(res.freshHandAspects, []);
    }
    assert.deepEqual(res.initialTurnHandCards, initialCards, 'initialTurnHandCards preserved');
  }

  // 2. Known skill with handEffects: [] keeps all 4 aspects fresh -> zero onRefreshHand calls
  let refreshCount = 0;
  const knownBuffPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'buff',
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot: 1 },
            skillSlot: 1,
            handEffects: [],
          },
          {
            id: 'b-color',
            type: 'branch',
            branches: [{ id: 'c-buster', label: 'Buster', actions: [] }],
            routes: [
              {
                id: 'r-buster',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'buster',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'gte',
                  value: 1,
                },
                targetBranchId: 'c-buster',
              },
            ],
            defaultBranchId: null,
          },
        ],
      },
    ],
  };
  const buffObs = makeObs(initialCards);
  buffObs.onRefreshHand = () => {
    refreshCount++;
    return { cards: initialCards };
  };
  const buffRes = evaluateConditionalTurn(knownBuffPlan, 0, buffObs);
  assert.equal(buffRes.handCardsValidForClicking, true);
  assert.equal(refreshCount, 0);
  assert.equal(buffRes.branchHits['b-color'], 'c-buster');

  // 3. Known skill with handEffects: ['colors'] does NOT re-read for owner-only check, DOES re-read for color check
  let colorRefreshCount = 0;
  const granularPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'color-change',
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot: 1 },
            skillSlot: 2,
            handEffects: ['colors'],
          },
          {
            id: 'b-owner-only',
            type: 'branch',
            branches: [{ id: 'c-owner', label: 'Owner', actions: [] }],
            routes: [
              {
                id: 'r-owner',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'total',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'gte',
                  value: 2,
                },
                targetBranchId: 'c-owner',
              },
            ],
            defaultBranchId: null,
          },
          {
            id: 'b-color-check',
            type: 'branch',
            branches: [{ id: 'c-arts', label: 'Arts', actions: [] }],
            routes: [
              {
                id: 'r-arts',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'arts',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'gte',
                  value: 2,
                },
                targetBranchId: 'c-arts',
              },
            ],
            defaultBranchId: null,
          },
        ],
      },
    ],
  };
  const granularObs = makeObs(initialCards);
  granularObs.onRefreshHand = ({ instructionId }) => {
    colorRefreshCount++;
    assert.equal(instructionId, 'b-color-check');
    return {
      cards: initialCards.map((c) =>
        c.position === 0 ? { ...c, color: 'arts' as const } : c,
      ),
    };
  };
  const granularRes = evaluateConditionalTurn(granularPlan, 0, granularObs);
  assert.equal(colorRefreshCount, 1);
  assert.equal(granularRes.branchHits['b-owner-only'], 'c-owner');
  assert.equal(granularRes.branchHits['b-color-check'], 'c-arts');
  assert.equal(granularRes.handCardsValidForClicking, true);
  assert.equal(granularRes.initialTurnHandCards?.[0].color, 'buster');

  // Verify requiredHandAspectsForCondition mapping (including 5th aspect 'np_usable')
  assert.deepEqual(
    [...requiredHandAspectsForCondition({ kind: 'atomic', subject: 'command_cards', attribute: 'total', op: 'gte', value: 2 })],
    ['owners'],
  );
  assert.deepEqual(
    [...requiredHandAspectsForCondition({ kind: 'atomic', subject: 'status_crit', attribute: 'cardCritRate', op: 'gte', value: 100 })],
    ['crit_rates'],
  );
  assert.deepEqual(
    [...requiredHandAspectsForCondition({ kind: 'atomic', subject: 'np', attribute: 'memberNpUsable', member: { kind: 'frontSlot', slot: 1 }, op: 'eq', value: true })],
    ['np_usable'],
  );
  assert.deepEqual(
    [...requiredHandAspectsForCondition({ kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 })],
    [],
  );

  // 4. NP-charging skill with handEffects: ['np_usable'] triggers on-demand refresh before NP branch,
  // while pure ATK buff (handEffects: []) does NOT refresh!
  let npRefreshCalls = 0;
  const npTopupPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'atk-buff',
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot: 2 },
            skillSlot: 1,
            handEffects: [],
          },
          {
            id: 'b-np-before',
            type: 'branch',
            branches: [
              {
                id: 'np-not-ready',
                label: 'Charge NP',
                actions: [
                  {
                    id: 'charger-1',
                    type: 'useSkill',
                    actor: { kind: 'frontSlot', slot: 2 },
                    skillSlot: 2,
                    target: { kind: 'frontSlot', slot: 1 },
                    handEffects: ['np_usable'],
                  },
                ],
              },
            ],
            routes: [
              {
                id: 'r-np-not-ready',
                when: {
                  kind: 'atomic',
                  subject: 'np',
                  attribute: 'memberNpUsable',
                  member: { kind: 'frontSlot', slot: 1 },
                  op: 'eq',
                  value: false,
                },
                targetBranchId: 'np-not-ready',
              },
            ],
            defaultBranchId: null,
          },
          {
            id: 'b-np-after',
            type: 'branch',
            branches: [{ id: 'np-now-ready', label: 'Ready', actions: [] }],
            routes: [
              {
                id: 'r-np-now-ready',
                when: {
                  kind: 'atomic',
                  subject: 'np',
                  attribute: 'memberNpUsable',
                  member: { kind: 'frontSlot', slot: 1 },
                  op: 'eq',
                  value: true,
                },
                targetBranchId: 'np-now-ready',
              },
            ],
            defaultBranchId: null,
          },
        ],
      },
    ],
  };
  const npObs = makeObs(initialCards);
  npObs.npUsable['slot-1'] = false;
  npObs.onRefreshHand = ({ instructionId }) => {
    npRefreshCalls++;
    assert.equal(instructionId, 'b-np-after');
    return { cards: initialCards, npUsable: { 'slot-1': true } };
  };
  const npRes = evaluateConditionalTurn(npTopupPlan, 0, npObs);
  assert.equal(npRefreshCalls, 1, 'should refresh ONLY after charger-1 (not after pure ATK buff)');
  assert.equal(npRes.branchHits['b-np-before'], 'np-not-ready');
  assert.equal(npRes.branchHits['b-np-after'], 'np-now-ready');
});

test('readable visual formatters render localized natural-language strings in zh-CN and en-US', () => {
  const tZh = makeBundleTranslator(conditionalBattleZhCN);
  const tEn = makeBundleTranslator(conditionalBattleEnUS);

  assert.equal(
    formatMemberRefReadable({ kind: 'frontSlot', slot: 2 }, { t: tZh }),
    '前排 #2',
  );
  assert.equal(
    formatMemberRefReadable(
      { kind: 'instance', instanceId: 'slot-2' },
      {
        t: tZh,
        resolveMemberLabel: (ref) =>
          ref.kind === 'instance' && ref.instanceId === 'slot-2' ? '2号位 尼禄' : '',
      },
    ),
    '2号位 尼禄',
  );

  const condTextZh = formatConditionReadable(
    {
      kind: 'atomic',
      subject: 'command_cards',
      attribute: 'usable',
      member: { kind: 'instance', instanceId: 'slot-2' },
      op: 'gte',
      value: 2,
    },
    {
      t: tZh,
      resolveMemberLabel: () => '2号位 尼禄',
    },
  );
  assert.equal(condTextZh, '2号位 尼禄 · 可用手牌 ≥ 2');

  const swapTextEn = formatInstructionReadable(
    {
      id: 'sw1',
      type: 'orderChange',
      starting: { kind: 'frontSlot', slot: 1 },
      sub: { kind: 'instance', instanceId: 'slot-4' },
    },
    { t: tEn },
  );
  assert.equal(swapTextEn, 'Swap: Front #1 ↔ Back #4');

  const pickTextZh = formatInstructionReadable(
    {
      id: 'pk1',
      type: 'pickCards',
      defaultPick: {
        kind: 'pick',
        pick: {
          slots: [
            { kind: 'face', colors: ['buster', 'arts'] },
            { kind: 'face', colors: ['buster'] },
            { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
          ],
        },
      },
    },
    { t: tZh },
  );
  assert.equal(pickTextZh, '指定出卡：非绿卡 / 红卡 / 前排 #1 宝具');

  const pickRulesTextZh = formatInstructionReadable(
    {
      id: 'pk-rules',
      type: 'pickCards',
      rules: [
        {
          id: 'r1',
          pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
        },
        {
          id: 'r2',
          pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
        },
      ],
      defaultPick: { kind: 'standard_auto' },
    },
    { t: tZh },
  );
  assert.equal(pickRulesTextZh, '条件选卡（2 条规则）');

  assert.equal(
    formatInstructionReadable(
      { id: 'tg1', type: 'switchTarget', strategy: 'highest_hp' },
      { t: tZh },
    ),
    '切换目标：血量最高敌人',
  );
  assert.equal(
    formatInstructionReadable(
      { id: 'tg2', type: 'switchTarget', strategy: 'closest_full_charge' },
      { t: tEn },
    ),
    'Target Enemy: Closest to Full Charge',
  );
  assert.equal(
    formatInstructionReadable(
      { id: 'tg3', type: 'switchTarget', strategy: 'danger' },
      { t: tEn },
    ),
    'Target Enemy: Danger Enemy',
  );
});

test('classifyChaldeaFunctionsHandEffects mirrors Rust classification rules accurately', () => {
  // Pure ATK buff -> []; ally NP charge/drain -> ['np_usable']
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addState', funcTargetType: 'ptAll', buffs: [{ type: 'upAtk' }] },
    ]),
    [],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'gainNp', funcTargetType: 'ptOne' },
    ]),
    ['np_usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'lossNp', funcTargetType: 'self' },
    ]),
    ['np_usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'gainNpFromTargets', funcTargetType: 'enemyAll' },
    ]),
    ['np_usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'absorbNpturn', funcTargetType: 'enemyOne' },
    ]),
    ['np_usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'gainNpCriticalstarSum', funcTargetType: 'enemyAll' },
    ]),
    ['crit_rates', 'np_usable'],
  );
  for (const funcType of ['gainMultiplyNp', 'lossMultiplyNp', 'reduceNp', 'gainNpIndividualSum', 'gainNpBuffIndividualSum', 'gainNpTargetSum', 'gainNpFromOtherUsedNpValue']) {
    assert.deepEqual(
      classifyChaldeaFunctionsHandEffects([{ funcType, funcTargetType: 'ptAll' }]),
      ['np_usable'],
      funcType,
    );
  }
  for (const buffType of ['donotNoble', 'donotNobleCondMismatch', 'limitMaxNp', 'limitMinNp']) {
    assert.deepEqual(
      classifyChaldeaFunctionsHandEffects([
        { funcType: 'addState', funcTargetType: 'self', buffs: [{ type: buffType }] },
      ]),
      ['np_usable'],
      buffType,
    );
  }

  // Crit star gain & star weight -> ['crit_rates']
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'gainStar', funcTargetType: 'self' },
      { funcType: 'addState', funcTargetType: 'ptOne', buffs: [{ type: 'upStarweight' }] },
    ]),
    ['crit_rates'],
  );

  // Command card color change -> ['colors']; NP color change (tdTypeChange) -> []
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addState', funcTargetType: 'self', buffs: [{ type: 'changeCommandCardType' }] },
    ]),
    ['colors'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addState', funcTargetType: 'self', buffs: [{ type: 'tdTypeChangeArts' }] },
    ]),
    [],
  );

  // Face card shuffle (cardReset) -> 4 face-card aspects only; member swap / ally sacrifice -> all 5
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([{ funcType: 'cardReset', funcTargetType: 'self' }]),
    ['owners', 'colors', 'usable', 'crit_rates'],
  );
  for (const fn of [
    { funcType: 'replaceMember', funcTargetType: 'ptAll' },
    { funcType: 'instantDeath', funcTargetType: 'self' },
  ]) {
    assert.deepEqual(classifyChaldeaFunctionsHandEffects([fn]), [
      'owners',
      'colors',
      'usable',
      'crit_rates',
      'np_usable',
    ]);
  }

  // Enemy-only stun / instant death / NP drain / NP seal / cleanse -> [] (does NOT touch player hand/NP)
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'instantDeath', funcTargetType: 'enemyAll' },
      { funcType: 'lossNp', funcTargetType: 'enemyAll' },
      { funcType: 'addState', funcTargetType: 'enemyOne', buffs: [{ type: 'donotAct' }, { type: 'donotNoble' }] },
      { funcType: 'subState', funcTargetType: 'enemyAll' },
    ]),
    [],
  );

  // Ally cleanse -> ['usable', 'crit_rates', 'np_usable']; ally card seal -> ['usable']; ally stun -> ['usable', 'np_usable']
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([{ funcType: 'subState', funcTargetType: 'ptAll' }]),
    ['usable', 'crit_rates', 'np_usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addState', funcTargetType: 'self', buffs: [{ type: 'donotActCommandcard' }] },
    ]),
    ['usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addState', funcTargetType: 'self', buffs: [{ type: 'donotAct' }] },
    ]),
    ['usable', 'np_usable'],
  );

  // Plan A Fail-Safe checks: swapFieldPosition, addStar/reduceStar, unknown future funcType, skill-triggered buffs,
  // while common pure ATK/HP/CD-reduction skills remain [].
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'swapFieldPosition', funcTargetType: 'ptAll' },
    ]),
    ['owners', 'colors', 'usable', 'crit_rates', 'np_usable'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addStar', funcTargetType: 'self' },
      { funcType: 'reduceStar', funcTargetType: 'self' },
    ]),
    ['crit_rates'],
  );
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'futureMysteryMechanic', funcTargetType: 'ptAll' },
    ]),
    ['owners', 'colors', 'usable', 'crit_rates', 'np_usable'],
  );
  for (const buffType of [
    'skillAfterFunction',
    'skillAfterFunctionMainOnly',
    'skillBeforeFunction',
    'skillTargetedBeforeFunction',
    'attackPhaseStartFunction',
  ]) {
    assert.deepEqual(
      classifyChaldeaFunctionsHandEffects([
        { funcType: 'addState', funcTargetType: 'ptAll', buffs: [{ type: buffType }] },
      ]),
      ['owners', 'colors', 'usable', 'crit_rates', 'np_usable'],
      buffType,
    );
  }
  assert.deepEqual(
    classifyChaldeaFunctionsHandEffects([
      { funcType: 'addState', funcTargetType: 'ptAll', buffs: [{ type: 'upAtk' }] },
      { funcType: 'gainHp', funcTargetType: 'ptAll' },
      { funcType: 'shortenSkill', funcTargetType: 'ptOne' },
      { funcType: 'damageNp', funcTargetType: 'enemyAll' },
    ]),
    [],
  );
});

test('resolveSkillHandEffects & annotatePlanHandEffects attach precise handEffects and fall back to undefined on ambiguity', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[1].svtId = 100200;
  formation.slots[3].svtId = 100400; // backline swap-in servant
  formation.mysticCode.id = 200;

  const makeEntry = (id: number, overrides: Partial<CatalogEntry>): CatalogEntry => ({
    id,
    name: `Entry ${id}`,
    originalName: `Entry ${id}`,
    translated: false,
    aliases: [],
    icon: null,
    ...overrides,
  });

  const entries: Record<string, CatalogEntry> = {
    'servant:100100': makeEntry(100100, {
      skillChoices: [
        { id: 11, slot: 1, name: 'Charisma', strengthStatus: 1, handEffects: [] },
        { id: 12, slot: 2, name: 'Star Bomb', strengthStatus: 1, handEffects: ['crit_rates'] },
        { id: 13, slot: 3, name: 'Color Shift', strengthStatus: 1, handEffects: ['colors'] },
      ],
    }),
    'servant:100400': makeEntry(100400, {
      skillChoices: [
        { id: 41, slot: 1, name: 'Post-Swap Buff', strengthStatus: 1, handEffects: [] },
      ],
    }),
    'mysticCode:200': makeEntry(200, {
      skills: [
        {
          slot: 1,
          id: 201,
          name: 'MC ATK Up',
          icon: null,
          coolDown: [12],
          detail: '',
          targetMode: 'none',
          needsAlly: false,
          isOrderChange: false,
          handEffects: [],
        },
        {
          slot: 2,
          id: 202,
          name: 'MC Shuffle',
          icon: null,
          coolDown: [15],
          detail: '',
          targetMode: 'none',
          needsAlly: false,
          isOrderChange: false,
          handEffects: ['crit_rates', 'owners', 'usable', 'colors'],
        },
      ],
    }),
  };

  // Direct resolveSkillHandEffects checks
  assert.deepEqual(
    resolveSkillHandEffects(
      { id: 's1', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 1 },
      formation,
      entries,
    ),
    [],
  );
  assert.deepEqual(
    resolveSkillHandEffects(
      { id: 's2', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 2 },
      formation,
      entries,
    ),
    ['crit_rates'],
  );
  assert.deepEqual(
    resolveSkillHandEffects(
      { id: 's3', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 3 },
      formation,
      entries,
    ),
    ['colors'],
  );
  assert.equal(
    resolveSkillHandEffects(
      { id: 's-missing', type: 'useSkill', actor: { kind: 'frontSlot', slot: 2 }, skillSlot: 1 },
      formation,
      entries,
    ),
    undefined,
  );
  assert.deepEqual(
    resolveSkillHandEffects({ id: 'm1', type: 'masterSkill', skillSlot: 1 }, formation, entries),
    [],
  );
  assert.deepEqual(
    resolveSkillHandEffects({ id: 'm2', type: 'masterSkill', skillSlot: 2 }, formation, entries),
    ['owners', 'colors', 'usable', 'crit_rates'],
  );

  // annotatePlanHandEffects tracks deterministic post-swap frontSlot AND clears frontSlot after divergent branch merge
  const plan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pre-star',
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot: 1 },
            skillSlot: 2,
          },
          {
            id: 'b1',
            type: 'branch',
            branches: [
              {
                id: 'swap-arm',
                label: 'Swap',
                actions: [
                  {
                    id: 'oc',
                    type: 'orderChange',
                    starting: { kind: 'instance', instanceId: 'slot-1' },
                    sub: { kind: 'instance', instanceId: 'slot-4' },
                  },
                  {
                    id: 'post-swap-s1',
                    type: 'useSkill',
                    actor: { kind: 'frontSlot', slot: 1 },
                    skillSlot: 1,
                  },
                ],
              },
              {
                id: 'no-swap-arm',
                label: 'Default',
                actions: [
                  {
                    id: 'no-swap-s3',
                    type: 'useSkill',
                    actor: { kind: 'frontSlot', slot: 1 },
                    skillSlot: 3,
                  },
                ],
              },
            ],
            routes: [
              {
                id: 'r-swap',
                when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                targetBranchId: 'swap-arm',
              },
            ],
            defaultBranchId: 'no-swap-arm',
          },
          // After divergent swap/no-swap merge: frontSlot 1 is ambiguous -> must omit handEffects (delete stale value!)
          {
            id: 'post-merge-ambiguous',
            type: 'useSkill',
            actor: { kind: 'frontSlot', slot: 1 },
            skillSlot: 1,
            handEffects: [],
          },
          // Explicit instance ref & masterSkill remain unambiguous even after divergent merge!
          {
            id: 'post-merge-instance',
            type: 'useSkill',
            actor: { kind: 'instance', instanceId: 'slot-4' },
            skillSlot: 1,
          },
          {
            id: 'post-merge-mc',
            type: 'masterSkill',
            skillSlot: 1,
          },
        ],
      },
    ],
  };

  const annotated = annotatePlanHandEffects(plan, formation, entries);
  const actions = annotated.turns[0].actions;

  assert.equal(actions[0].type, 'useSkill');
  if (actions[0].type === 'useSkill') assert.deepEqual(actions[0].handEffects, ['crit_rates']);

  assert.equal(actions[1].type, 'branch');
  if (actions[1].type === 'branch') {
    const postSwap = actions[1].branches[0].actions[1];
    assert.equal(postSwap.type, 'useSkill');
    if (postSwap.type === 'useSkill') assert.deepEqual(postSwap.handEffects, []);

    const noSwap = actions[1].branches[1].actions[0];
    assert.equal(noSwap?.type, 'useSkill');
    if (noSwap?.type === 'useSkill') assert.deepEqual(noSwap.handEffects, ['colors']);
  }

  assert.equal(actions[2].type, 'useSkill');
  if (actions[2].type === 'useSkill') {
    assert.equal('handEffects' in actions[2], false, 'ambiguous post-merge frontSlot must omit handEffects');
  }

  assert.equal(actions[3].type, 'useSkill');
  if (actions[3].type === 'useSkill') assert.deepEqual(actions[3].handEffects, []);

  assert.equal(actions[4].type, 'masterSkill');
  if (actions[4].type === 'masterSkill') assert.deepEqual(actions[4].handEffects, []);

  // Annotated plan stays 100% schema-valid & host-runtime-ready!
  assert.equal(readConditionalBattlePlan(annotated).kind, 'ready');
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: annotated }),
    [],
  );
});

test('conditionExprToLogicTokens -> parseLogicTokens -> logicAstToConditionExpr round-trips cleanly with exact precedence', () => {
  const symbols = createDefaultBooleanSymbols();
  const atomA: AtomicCondition = {
    kind: 'atomic',
    subject: 'command_cards',
    attribute: 'usable',
    member: { kind: 'frontSlot', slot: 1 },
    op: 'gte',
    value: 2,
  };
  const atomB: AtomicCondition = {
    kind: 'atomic',
    subject: 'command_cards',
    attribute: 'buster',
    member: { kind: 'frontSlot', slot: 2 },
    op: 'gte',
    value: 1,
  };
  const atomC: AtomicCondition = {
    kind: 'atomic',
    subject: 'np',
    attribute: 'memberNpUsable',
    member: { kind: 'frontSlot', slot: 1 },
    op: 'eq',
    value: true,
  };

  const labelOf = (atom: AtomicCondition): string =>
    atom === atomA || (atom.subject === 'command_cards' && atom.attribute === 'usable')
      ? 'A'
      : atom.attribute === 'buster'
        ? 'B'
        : 'C';

  const cases: Array<{ name: string; expr: ConditionExpr; expectedShape: string[] }> = [
    {
      name: 'atomic',
      expr: atomA,
      expectedShape: ['operand:A'],
    },
    {
      name: 'all (3 items)',
      expr: { kind: 'all', items: [atomA, atomB, atomC] },
      expectedShape: ['operand:A', 'sym:and', 'operand:B', 'sym:and', 'operand:C'],
    },
    {
      name: 'any (3 items)',
      expr: { kind: 'any', items: [atomA, atomB, atomC] },
      expectedShape: ['operand:A', 'sym:or', 'operand:B', 'sym:or', 'operand:C'],
    },
    {
      name: 'not atomic',
      expr: { kind: 'not', item: atomC },
      expectedShape: ['sym:not', 'operand:C'],
    },
    {
      name: '(A or B) and not C',
      expr: {
        kind: 'all',
        items: [
          { kind: 'any', items: [atomA, atomB] },
          { kind: 'not', item: atomC },
        ],
      },
      expectedShape: [
        'sym:lparen',
        'operand:A',
        'sym:or',
        'operand:B',
        'sym:rparen',
        'sym:and',
        'sym:not',
        'operand:C',
      ],
    },
    {
      name: 'not (A and B)',
      expr: {
        kind: 'not',
        item: { kind: 'all', items: [atomA, atomB] },
      },
      expectedShape: ['sym:not', 'sym:lparen', 'operand:A', 'sym:and', 'operand:B', 'sym:rparen'],
    },
    {
      name: '(A and B) or C (no redundant parens)',
      expr: {
        kind: 'any',
        items: [{ kind: 'all', items: [atomA, atomB] }, atomC],
      },
      expectedShape: ['operand:A', 'sym:and', 'operand:B', 'sym:or', 'operand:C'],
    },
  ];

  for (const tc of cases) {
    assert.equal(conditionContainsQuantifier(tc.expr), false, tc.name);
    const tokens = conditionExprToLogicTokens(tc.expr, labelOf);
    const shape = tokens.map((tok) =>
      tok.kind === 'operand' ? `operand:${tok.label}` : `sym:${tok.symbolKey}`,
    );
    assert.deepEqual(shape, tc.expectedShape, `token shape mismatch for ${tc.name}`);

    const parsed = parseLogicTokens(tokens, symbols);
    assert.equal(parsed.ok, true, `parse failed for ${tc.name}: ${parsed.errorCode}`);
    assert.ok(parsed.ast !== null, `null ast for ${tc.name}`);

    const roundTripped = logicAstToConditionExpr(parsed.ast);
    assert.deepEqual(roundTripped, tc.expr, `roundtrip mismatch for ${tc.name}`);
  }

  assert.equal(
    conditionContainsQuantifier({
      kind: 'quantifier',
      mode: 'exists',
      candidates: [{ kind: 'frontSlot', slot: 1 }],
      predicate: atomA,
    }),
    true,
  );
});
