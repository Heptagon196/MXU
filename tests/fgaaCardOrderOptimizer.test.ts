import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMaxDamageCardPickForStage,
  classIdToGrandClass,
  classifyThreeCardChain,
  rankCardOrdersAnalytical,
  rankCardOrdersOnKernel,
  type AnalyticalServantProfile,
} from '../src/fgaa/cardOrderOptimizer';
import { ArtifactStore } from '../src/fgaa/ai/artifactStore';
import { HostToolRegistry } from '../src/fgaa/ai/toolRegistry';
import { registerVerifyBattleTools } from '../src/fgaa/ai/verifyBattleTools';
import {
  CONDITIONAL_BATTLE_VERSION,
  evaluateConditionalTurn,
  readConditionalBattlePlan,
  type BattleObservationSnapshot,
  type ConditionalBattlePlan,
} from '../src/fgaa/conditionalBattle';
import { evaluateConditionalPlanSuccessRate } from '../src/fgaa/handProbability';
import type { LaplaceWorkerClient } from '../src/fgaa/laplace/laplaceWorkerClient';
import type { BattleSnapshot, BattleStepAction } from '../src/fgaa/laplace/types';

test('classifyThreeCardChain identifies Buster/Arts/Quick/Mighty chains and 2.0x/3.5x Brave Extra', () => {
  assert.deepEqual(
    classifyThreeCardChain([
      { actor: 0, cardType: 2 },
      { actor: 0, cardType: 2 },
      { actor: 0, cardType: 2 },
    ]),
    { chainKind: 'buster_chain', isBraveChain: true, extraMultiplier: 3.5 },
  );
  assert.deepEqual(
    classifyThreeCardChain([
      { actor: 0, cardType: 3 },
      { actor: 0, cardType: 1 },
      { actor: 0, cardType: 2 },
    ]),
    { chainKind: 'mighty_chain', isBraveChain: true, extraMultiplier: 2 },
  );
  assert.deepEqual(
    classifyThreeCardChain([
      { actor: 0, cardType: 2 },
      { actor: 1, cardType: 1 },
      { actor: 2, cardType: 3 },
    ]),
    { chainKind: 'mighty_chain', isBraveChain: false, extraMultiplier: 0 },
  );
});

test('rankCardOrdersAnalytical proves Mighty Chain with NP(Q)->A->B beats B->A->NP(Q) for Medusa Saber', () => {
  const medusa: AnalyticalServantProfile = {
    actor: 1,
    name: '美杜莎〔Saber〕',
    atk: 16500,
    classAttackCorrection: 1.0,
    classAdvantage: 2.0,
    attributeAdvantage: 1.0,
    attackBuff: 0.7,
    busterBuff: 0.2,
    artsBuff: 0.2,
    quickBuff: 0.5,
    critDamageBuff: 1.0,
    npDamageBuff: 0.8, // Black Grail
    npMultiplier: 12.0, // ST Quick NP
    npColor: 'quick',
  };

  const report = rankCardOrdersAnalytical({
    servants: [medusa],
    cards: [
      { actor: 1, card: 'np', color: 'quick' },
      { actor: 1, card: 0, color: 'quick', critRate: 80 },
      { actor: 1, card: 3, color: 'arts', critRate: 80 },
      { actor: 1, card: 4, color: 'buster', critRate: 80 },
    ],
    objective: 'max_min_damage',
    critMode: 'guaranteed_only',
    minNpCount: 1,
    topK: 10,
  });

  assert.equal(report.engine, 'analytical_formula');
  assert.ok(report.topOrders.length >= 6);

  const top1 = report.topOrders[0];
  // Mighty Chain (NP(Q) + A + B) pushes 80% crit -> 100% crit via Quick First/Mighty +20%,
  // gives Buster First +0.5 to A, B, AND Extra, AND puts B in 3rd slot (2.1x) while NP sits in 1st slot (unaffected by pos)!
  assert.equal(top1.chainKind, 'mighty_chain');
  assert.equal(top1.isBraveChain, true);
  assert.equal(top1.cards[0].card, 'np');
  assert.equal(top1.cards[2].color, 'buster');

  const bFirstOrder = report.topOrders.find(
    (o) => o.cards[0].color === 'buster' && o.cards[1].color === 'arts' && o.cards[2].card === 'np',
  );
  assert.ok(bFirstOrder, 'expected B -> A -> NP(Q) to be evaluated');
  assert.ok(
    top1.lowDamage > bFirstOrder.lowDamage,
    `Expected NP(Q)->A->B (${top1.lowDamage}) to strictly beat B->A->NP(Q) (${bFirstOrder.lowDamage})`,
  );
});

test('rankCardOrdersAnalytical handles Buster Chain 3.5x Extra, OC ordering, and Quick Chain 20 stars', () => {
  const s1: AnalyticalServantProfile = {
    actor: 0,
    name: '高OC打手',
    atk: 14000,
    classAdvantage: 2.0,
    npMultiplier: 6.0,
    npSpecialAttackRate: 1.5,
    npOverchargeBonusPerStep: 0.5, // Huge OC scaling
  };
  const s2: AnalyticalServantProfile = {
    actor: 1,
    name: '副手',
    atk: 12000,
    classAdvantage: 2.0,
    npMultiplier: 6.0,
    npSpecialAttackRate: 1.0,
    npOverchargeBonusPerStep: 0.0, // No OC scaling
  };

  // Two NPs + one Buster face card -> s2 NP should go 1st so s1 NP gets OC2 (+0.5 special attack)!
  const ocReport = rankCardOrdersAnalytical({
    servants: [s1, s2],
    cards: [
      { actor: 0, card: 'np', color: 'buster' },
      { actor: 1, card: 'np', color: 'buster' },
      { actor: 0, card: 4, color: 'buster', critRate: 100 },
    ],
    objective: 'max_min_damage',
    critMode: 'guaranteed_only',
    minNpCount: 2,
    topK: 6,
  });
  const bestOc = ocReport.topOrders[0];
  const s1NpPos = bestOc.cards.findIndex((c) => c.actor === 0 && c.card === 'np');
  const s2NpPos = bestOc.cards.findIndex((c) => c.actor === 1 && c.card === 'np');
  assert.ok(s1NpPos > s2NpPos, `High-OC servant NP should fire after low-OC NP, got: ${bestOc.label}`);

  // Quick Chain grants +20 stars and wins max_stars_gain
  const starReport = rankCardOrdersAnalytical({
    servants: [s1],
    cards: [
      { actor: 0, card: 0, color: 'quick', critRate: 0 },
      { actor: 0, card: 1, color: 'quick', critRate: 0 },
      { actor: 0, card: 2, color: 'quick', critRate: 0 },
      { actor: 0, card: 3, color: 'arts', critRate: 0 },
      { actor: 0, card: 4, color: 'buster', critRate: 0 },
    ],
    objective: 'max_stars_gain',
    critMode: 'none',
    topK: 5,
  });
  assert.equal(starReport.bestForStarsGain?.chainKind, 'quick_chain');
  assert.ok((starReport.bestForStarsGain?.starsGain ?? 0) >= 20);
});

test('rankCardOrdersOnKernel exhaustively evaluates permutations via step+undo, deduplicates symmetry, and handles expected_crit', async () => {
  let stepCalls = 0;
  let undoCalls = 0;

  const baseSnapshot: BattleSnapshot = {
    sessionId: 'sess-opt-1',
    wave: 1,
    totalWaves: 1,
    turn: 1,
    enemyRemaining: 1,
    stars: 30,
    commandSpells: 3,
    finished: false,
    won: false,
    failed: false,
    fieldTraits: [],
    fieldBuffs: [],
    enemies: [
      {
        slot: 0,
        svtId: 990001,
        name: '测试Boss',
        classId: 3,
        lv: 90,
        hp: 250000,
        maxHp: 250000,
        hpBars: 1,
        currentBar: 1,
        charge: 0,
        maxCharge: 4,
        traits: [],
        buffs: [],
        targeted: true,
        alive: true,
      },
    ],
    frontline: [
      {
        instanceId: 'slot-1',
        svtId: 105600,
        name: '美杜莎',
        classId: 1,
        hp: 14000,
        maxHp: 14000,
        np: 9920, // 99.2% -> rounds up to 100% under FGO >99.0% rule!
        skills: [],
        npInfo: { cardType: 3, available: true },
        buffs: [],
        targeted: false,
        isSupport: true,
      },
      null,
      null,
    ],
    backline: [null, null, null],
    mysticCode: { id: 1, name: '决战服', skills: [] },
    cards: [
      { actor: 0, cardIndex: 0, cardType: 3, available: true, critRate: 50 },
      { actor: 0, cardIndex: 1, cardType: 3, available: true, critRate: 50 },
      { actor: 0, cardIndex: 2, cardType: 3, available: true, critRate: 50 },
      { actor: 0, cardIndex: 3, cardType: 1, available: true, critRate: 50 },
      { actor: 0, cardIndex: 4, cardType: 2, available: true, critRate: 50 },
    ],
    recorder: [],
    uploadEligible: false,
    ineligibleReasons: [],
    trace: [],
  };

  const mockClient = {
    step: async (_sessionId: string, action: BattleStepAction) => {
      stepCalls += 1;
      assert.equal(action.kind, 'attack');
      const cards = action.cards;
      // Synthetic monotonic kernel damage model: rewards NP + Buster in later slots + crits + Mighty Chain
      let dmg = 0;
      const types = cards.map((c) => {
        if (c.card === 'np') return 3;
        return baseSnapshot.cards.find((fc) => fc.cardIndex === c.card)?.cardType ?? 2;
      });
      const isMighty = types.includes(1) && types.includes(2) && types.includes(3);
      cards.forEach((c, pos) => {
        const t = types[pos];
        if (c.card === 'np') {
          dmg += 180000;
        } else {
          const base = t === 2 ? 30000 : t === 1 ? 20000 : 16000;
          const posMult = 1 + 0.2 * pos;
          const critMult = c.critical ? 2.5 : 1.0;
          const firstBonus = types[0] === 2 || isMighty ? 1.3 : 1.0;
          dmg += base * posMult * critMult * firstBonus;
        }
      });
      const low = Math.round(dmg * 0.9);
      const avg = Math.round(dmg);
      const high = Math.round(dmg * 1.1);
      return {
        traceLength: 1,
        snapshot: {
          ...baseSnapshot,
          won: low >= 250000,
          enemyRemaining: low >= 250000 ? 0 : 1,
          recorder: [
            {
              wave: 1,
              turn: 1,
              entries: [
                {
                  stepIndex: 0,
                  kind: 'attack',
                  label: 'attack',
                  lowDamage: low,
                  avgDamage: avg,
                  highDamage: high,
                  npGain: isMighty ? 35 : 20,
                  starsGain: 25,
                  overkillHits: 2,
                },
              ],
            },
          ],
        },
      };
    },
    undo: async () => {
      undoCalls += 1;
      return { snapshot: baseSnapshot, traceLength: 0 };
    },
  } as unknown as LaplaceWorkerClient;

  const report = await rankCardOrdersOnKernel({
    sessionId: 'sess-opt-1',
    snapshot: baseSnapshot,
    objective: 'max_avg_damage',
    critMode: 'expected_crit',
    minNpCount: 1,
    topK: 5,
    client: mockClient,
  });

  assert.equal(report.engine, 'laplace_kernel');
  // 5 face cards + 1 auto-detected NP (99.2% rounded up!) -> P(6,3)=120 total, minus 60 zero-NP = 60 permutations with >=1 NP
  assert.equal(report.totalPermutations, 60);
  // 3 identical Quick cards collapse heavily via symmetry dedup!
  assert.ok(report.evaluatedPermutations < report.totalPermutations, 'symmetry dedup should reduce kernel evaluations');
  assert.equal(stepCalls, undoCalls, 'every kernel step must be cleanly undone');
  assert.ok(report.topOrders[0].chainKind === 'mighty_chain', `expected Mighty Chain top-1, got ${report.topOrders[0].label}`);
  assert.equal(report.topOrders[0].cards[2].color, 'buster');
});

test('AI tool battle.rankCardOrders executes cleanly in offline analytical mode', async () => {
  const registry = new HostToolRegistry();
  registerVerifyBattleTools(registry);
  const artifacts = new ArtifactStore();

  const out = await registry.invoke(
    'battle.rankCardOrders',
    {
      servants: [
        {
          actor: 0,
          name: '美杜莎〔Saber〕',
          atk: 16500,
          classAdvantage: 2.0,
          attackBuff: 0.6,
          quickBuff: 0.5,
          npDamageBuff: 0.8,
          critDamageBuff: 0.8,
          npMultiplier: 12.0,
        },
      ],
      cards: [
        { actor: 0, card: 'np', color: 'quick' },
        { actor: 0, card: 0, color: 'quick' },
        { actor: 0, card: 3, color: 'arts' },
        { actor: 0, card: 4, color: 'buster' },
      ],
      starsAvailable: 50,
      targetHp: 400000,
      objective: 'max_min_damage',
      critMode: 'guaranteed_only',
      minNpCount: 1,
      topK: 3,
    },
    {
      scope: { profileId: 'p1', region: 'CN' },
      sessionScope: 'chat',
      artifacts,
      allowedTools: new Set(['battle.rankCardOrders']),
      nowIso: '2026-12-23T02:30:00Z',
    },
  );

  assert.equal(out.status, 'ok');
  const data = out.data as any;
  assert.equal(data.engine, 'analytical_formula');
  assert.equal(data.topOrders.length, 3);
  assert.equal(data.topOrders[0].chainKind, 'mighty_chain');
  assert.ok(out.summary.includes('美杜莎〔Saber〕'));
});

test('Grand Battle flips optimal card order: Grand Saber 魔力放出（剣） puts NP(Q) 3rd (A->B->NP & Q->nonQ->NP)', () => {
  const grandMedusa: AnalyticalServantProfile = {
    actor: 1,
    name: '冠位美杜莎〔Saber〕',
    grandClass: 'saber',
    atk: 17500, // +1000 Grand ATK
    classAttackCorrection: 1.0,
    classAdvantage: 2.0,
    attributeAdvantage: 1.0,
    attackBuff: 0.7,
    busterBuff: 0.5, // Grand Saber class board +50% Q/A/B
    artsBuff: 0.5,
    quickBuff: 1.0,
    extraBuff: 2.0, // Grand Saber class board +200% EX
    critDamageBuff: 1.0,
    npDamageBuff: 0.8, // Black Grail
    npMultiplier: 12.0,
    npColor: 'quick',
  };

  // Case 1: 2 non-Quick cards (A + B) + NP(Q) -> A -> B -> NP(Q) MUST beat BOTH B -> A -> NP(Q) AND NP(Q) -> A -> B!
  const twoNonQuickReport = rankCardOrdersAnalytical({
    servants: [grandMedusa],
    grandBattle: true,
    cards: [
      { actor: 1, card: 'np', color: 'quick' },
      { actor: 1, card: 3, color: 'arts', critRate: 80 },
      { actor: 1, card: 4, color: 'buster', critRate: 80 },
    ],
    objective: 'max_min_damage',
    critMode: 'guaranteed_only',
    minNpCount: 1,
    topK: 6,
  });

  const best2 = twoNonQuickReport.topOrders[0];
  assert.equal(best2.cards[0].color, 'arts', `Grand Saber 2-non-Quick top-1 should start with A, got ${best2.label}`);
  assert.equal(best2.cards[1].color, 'buster', `Grand Saber 2-non-Quick top-1 should place B 2nd, got ${best2.label}`);
  assert.equal(best2.cards[2].card, 'np', `Grand Saber 2-non-Quick top-1 MUST place NP(Q) 3rd for 3 stacks (+150% Q), got ${best2.label}`);

  const npFirst2 = twoNonQuickReport.topOrders.find((o) => o.cards[0].card === 'np' && o.cards[2].color === 'buster');
  const bFirst2 = twoNonQuickReport.topOrders.find((o) => o.cards[0].color === 'buster' && o.cards[2].card === 'np');
  assert.ok(npFirst2 && bFirst2);
  assert.ok(
    best2.lowDamage > npFirst2.lowDamage,
    `Grand Saber A->B->NP (${best2.lowDamage}) must crush NP->A->B (${npFirst2.lowDamage})`,
  );
  assert.ok(
    best2.lowDamage > bFirst2.lowDamage,
    `Grand Saber A->B->NP (${best2.lowDamage}) must beat B->A->NP (${bFirst2.lowDamage})`,
  );

  // Case 2a: 1 non-Quick = Arts (A + Q + NP(Q)) -> Q -> A -> NP(Q) wins (2 stacks on A & 2 stacks on NP(Q))!
  const oneArtsReport = rankCardOrdersAnalytical({
    servants: [grandMedusa],
    grandBattle: true,
    cards: [
      { actor: 1, card: 'np', color: 'quick' },
      { actor: 1, card: 0, color: 'quick', critRate: 100 },
      { actor: 1, card: 3, color: 'arts', critRate: 100 },
    ],
    objective: 'max_min_damage',
    critMode: 'guaranteed_only',
    minNpCount: 1,
    topK: 6,
  });

  const best1A = oneArtsReport.topOrders[0];
  assert.equal(best1A.cards[0].color, 'quick', `Grand Saber A+Q+NP top-1 should start with Q, got ${best1A.label}`);
  assert.equal(best1A.cards[1].color, 'arts', `Grand Saber A+Q+NP top-1 should put A 2nd (eats 2 stacks), got ${best1A.label}`);
  assert.equal(best1A.cards[2].card, 'np', `Grand Saber A+Q+NP top-1 should put NP(Q) 3rd (eats 2 stacks), got ${best1A.label}`);

  const wastedArtsOrder = oneArtsReport.topOrders.find(
    (o) => o.cards[0].color === 'arts' && o.cards[1].color === 'quick' && o.cards[2].card === 'np',
  );
  assert.ok(wastedArtsOrder);
  assert.ok(
    best1A.lowDamage > wastedArtsOrder.lowDamage,
    `Q->A->NP (${best1A.lowDamage}) must strictly beat A->Q->NP (${wastedArtsOrder.lowDamage}) where Q wastes 2 stacks`,
  );

  // Case 2b: 1 non-Quick = Buster (B + Q + NP(Q), 100% crit) -> B -> NP(Q) -> Q wins because NP STILL eats 2 stacks
  // (+100% Q) while Buster First (+0.5) boosts BOTH 3rd-slot Q crit and Extra! And Q -> B -> NP(Q) still crushes B -> Q -> NP(Q).
  const oneBusterReport = rankCardOrdersAnalytical({
    servants: [grandMedusa],
    grandBattle: true,
    cards: [
      { actor: 1, card: 'np', color: 'quick' },
      { actor: 1, card: 0, color: 'quick', critRate: 100 },
      { actor: 1, card: 4, color: 'buster', critRate: 100 },
    ],
    objective: 'max_min_damage',
    critMode: 'guaranteed_only',
    minNpCount: 1,
    topK: 6,
  });
  const best1B = oneBusterReport.topOrders[0];
  assert.equal(best1B.cards[0].color, 'buster');
  assert.equal(best1B.cards[1].card, 'np');
  assert.equal(best1B.cards[2].color, 'quick');

  const qbn = oneBusterReport.topOrders.find(
    (o) => o.cards[0].color === 'quick' && o.cards[1].color === 'buster' && o.cards[2].card === 'np',
  );
  const bqn = oneBusterReport.topOrders.find(
    (o) => o.cards[0].color === 'buster' && o.cards[1].color === 'quick' && o.cards[2].card === 'np',
  );
  assert.ok(qbn && bqn);
  assert.ok(qbn.lowDamage > bqn.lowDamage, `Q->B->NP (${qbn.lowDamage}) must strictly beat B->Q->NP (${bqn.lowDamage})`);
});

test('Grand Berserker rewards NP 3rd (標的破壊 DEF down) while Grand Lancer rewards NP 1st (一刺にて城を穿つ)', () => {
  const grandZerk: AnalyticalServantProfile = {
    actor: 0,
    name: '冠位狂',
    grandClass: 'berserker',
    atk: 16000,
    classAttackCorrection: 1.1,
    classAdvantage: 1.5,
    busterBuff: 0.5,
    npMultiplier: 6.0,
    npColor: 'buster',
  };
  const zerkReport = rankCardOrdersAnalytical({
    servants: [grandZerk],
    grandBattle: true,
    cards: [
      { actor: 0, card: 'np', color: 'buster' },
      { actor: 0, card: 3, color: 'buster', critRate: 0 },
      { actor: 0, card: 4, color: 'buster', critRate: 0 },
    ],
    objective: 'max_min_damage',
    critMode: 'none',
    minNpCount: 1,
    topK: 6,
  });
  // Putting NP 3rd lets it benefit from 2 stacks of 標的破壊 (-40% DEF)!
  assert.equal(zerkReport.topOrders[0].cards[2].card, 'np', `Grand Berserker NP should go 3rd, got ${zerkReport.topOrders[0].label}`);

  const grandLancer: AnalyticalServantProfile = {
    actor: 0,
    name: '冠位枪',
    grandClass: 'lancer',
    atk: 15000,
    classAttackCorrection: 1.05,
    classAdvantage: 2.0,
    busterBuff: 0.5,
    npMultiplier: 6.0,
    npColor: 'buster',
  };
  const lancerReport = rankCardOrdersAnalytical({
    servants: [grandLancer],
    grandBattle: true,
    cards: [
      { actor: 0, card: 'np', color: 'buster' },
      { actor: 0, card: 3, color: 'buster', critRate: 100 },
      { actor: 0, card: 4, color: 'buster', critRate: 100 },
    ],
    objective: 'max_min_damage',
    critMode: 'guaranteed_only',
    minNpCount: 1,
    topK: 6,
  });
  // Putting NP 1st activates 一刺にて城を穿つ (+50% powerMod x5) BEFORE cards 2, 3, and Extra!
  assert.equal(lancerReport.topOrders[0].cards[0].card, 'np', `Grand Lancer NP should go 1st, got ${lancerReport.topOrders[0].label}`);
});

test('buildMaxDamageCardPickForStage works with zero battle map and respects forceGrandScore toggle', () => {
  assert.equal(classIdToGrandClass(1), 'saber');
  assert.equal(classIdToGrandClass(7), 'berserker');
  assert.equal(classIdToGrandClass(9), 'extra1');
  assert.equal(classIdToGrandClass(11), 'extra2');

  const frontline = [
    { slotIndex: 0 as const, name: '山南敬助', classId: 1, npCardType: 1, cards: [3, 1, 1, 2, 2], isGrand: false },
    { slotIndex: 1 as const, name: '美杜莎〔Saber〕', classId: 1, npCardType: 3, cards: [3, 3, 3, 1, 2], isGrand: false },
    { slotIndex: 2 as const, name: '兰陵王', classId: 1, npCardType: 1, cards: [3, 1, 1, 2, 2], isGrand: false },
  ];

  // Even when isGrand=false and NO battle map is configured, forceGrandScore=true computes Grand Saber optimal order!
  const grandRes = buildMaxDamageCardPickForStage({
    frontline,
    selectedNps: ['5'], // Front slot 2 = Medusa Saber
    forceGrandScore: true,
  });
  assert.equal(grandRes.grandClassApplied, 'saber');
  assert.equal(grandRes.cardsBeforeNp, 2, 'Grand Saber should place NP 3rd (cardsBeforeNp=2)');
  assert.ok((grandRes.program.rules?.length ?? 0) >= 4);
  const grandTopRule = grandRes.program.rules![0];
  assert.equal(grandTopRule.pick.slots[0].colors?.[0], 'arts');
  assert.equal(grandTopRule.pick.slots[1].colors?.[0], 'buster');
  assert.equal(grandTopRule.pick.slots[2].kind, 'np');

  // With forceGrandScore=false (and isGrand=false), switches to standard non-Grand order (NP 1st -> A -> B)!
  const normalRes = buildMaxDamageCardPickForStage({
    frontline,
    selectedNps: ['5'],
    forceGrandScore: false,
  });
  assert.equal(normalRes.grandClassApplied, null);
  assert.equal(normalRes.cardsBeforeNp, 0, 'Standard non-Grand Saber should place NP 1st (cardsBeforeNp=0)');
  const normalTopRule = normalRes.program.rules![0];
  assert.equal(normalTopRule.pick.slots[0].kind, 'np');
  assert.equal(normalTopRule.pick.slots[2].colors?.[0], 'buster');

  // Live simulation mode with 5 dealt cards directly returns exact liveSelectedCards!
  const liveRes = buildMaxDamageCardPickForStage({
    frontline,
    selectedNps: ['5'],
    forceGrandScore: true,
    liveCards: [
      { actor: 0, card: 0, cardType: 1, available: true },
      { actor: 1, card: 0, cardType: 3, available: true },
      { actor: 1, card: 3, cardType: 1, available: true },
      { actor: 1, card: 4, cardType: 2, available: true },
      { actor: 2, card: 1, cardType: 1, available: true },
    ],
  });
  assert.equal(liveRes.cardsBeforeNp, 2);
  assert.deepEqual(
    liveRes.liveSelectedCards?.map((c) => `${c.actor}:${c.card}`),
    ['1:3', '1:4'],
  );
});

test('runtime PickCards node defaultPick=auto_max_damage dynamically solves dealt hands and obeys battle-wide forceGrandScore', () => {
  const basePlan: ConditionalBattlePlan = {
    version: CONDITIONAL_BATTLE_VERSION,
    forceGrandScore: true,
    servantMeta: {
      'slot-1': { classId: 1, npColor: 'arts', isGrand: false },
      'slot-2': { classId: 1, npColor: 'quick', isGrand: false },
      'slot-3': { classId: 1, npColor: 'arts', isGrand: false },
    },
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pick-runtime-max',
            type: 'pickCards',
            rules: [],
            defaultPick: {
              kind: 'auto_max_damage',
              nps: [{ kind: 'frontSlot', slot: 2 }],
              objective: 'max_min_damage',
            },
          },
        ],
      },
    ],
  };

  // Schema reader validates forceGrandScore + servantMeta + auto_max_damage cleanly
  const parsed = readConditionalBattlePlan(basePlan);
  assert.equal(parsed.kind, 'ready');

  const makeObs = (cards: BattleObservationSnapshot['cards']): BattleObservationSnapshot => ({
    progress: { totalTurn: 1, waveTurn: 1, wave: 1, justChangedWave: true, stillInPrevWave: false, followUpTurn: false },
    roster: {
      frontline: [
        { instanceId: 'slot-1', svtId: 105400, memberType: 'own', isSupport: false, identityKnown: true, isOccupied: true, initialSlot: 0 },
        { instanceId: 'slot-2', svtId: 105600, memberType: 'player_support', isSupport: true, identityKnown: true, isOccupied: true, initialSlot: 1 },
        { instanceId: 'slot-3', svtId: 103600, memberType: 'own', isSupport: false, identityKnown: true, isOccupied: true, initialSlot: 2 },
      ],
      backline: [null, null, null],
      retreated: [],
    },
    orderChanged: false,
    cards,
    npUsable: { 'slot-1': false, 'slot-2': true, 'slot-3': false },
    executionLog: {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
  });

  // Hand 1: Medusa has A (pos 1) + B (pos 3) -> with battle-wide forceGrandScore=true, runtime MUST pick A -> B -> NP(Q)!
  const abHand = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'arts' as const, usable: true, critRate: 100 },
    { position: 1, ownerInstanceId: 'slot-2', color: 'arts' as const, usable: true, critRate: 100 },
    { position: 2, ownerInstanceId: 'slot-3', color: 'arts' as const, usable: true, critRate: 100 },
    { position: 3, ownerInstanceId: 'slot-2', color: 'buster' as const, usable: true, critRate: 100 },
    { position: 4, ownerInstanceId: 'slot-1', color: 'quick' as const, usable: true, critRate: 100 },
  ];
  const grandRes = evaluateConditionalTurn(basePlan, 0, makeObs(abHand));
  assert.equal(grandRes.status, 'completed');
  assert.equal(grandRes.pickedCards?.length, 3);
  assert.equal(grandRes.pickedCards![0].kind, 'face');
  assert.equal((grandRes.pickedCards![0] as { kind: 'face'; position: number }).position, 1); // A
  assert.equal(grandRes.pickedCards![1].kind, 'face');
  assert.equal((grandRes.pickedCards![1] as { kind: 'face'; position: number }).position, 3); // B
  assert.equal(grandRes.pickedCards![2].kind, 'np'); // NP 3rd!

  // Flip ONLY battle-wide forceGrandScore=false -> exact same runtime node switches to NP(Q) -> A -> B!
  const normalPlan: ConditionalBattlePlan = { ...basePlan, forceGrandScore: false };
  const normalRes = evaluateConditionalTurn(normalPlan, 0, makeObs(abHand));
  assert.equal(normalRes.status, 'completed');
  assert.equal(normalRes.pickedCards![0].kind, 'np'); // NP 1st!
  assert.equal((normalRes.pickedCards![1] as { kind: 'face'; position: number }).position, 1); // A
  assert.equal((normalRes.pickedCards![2] as { kind: 'face'; position: number }).position, 3); // B

  // Hand 2: Medusa has Q (pos 2) + A (pos 4) with forceGrandScore=true -> runtime picks Q -> A -> NP(Q)!
  const aqHand = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'arts' as const, usable: true, critRate: 100 },
    { position: 1, ownerInstanceId: 'slot-3', color: 'buster' as const, usable: true, critRate: 100 },
    { position: 2, ownerInstanceId: 'slot-2', color: 'quick' as const, usable: true, critRate: 100 },
    { position: 3, ownerInstanceId: 'slot-1', color: 'quick' as const, usable: true, critRate: 100 },
    { position: 4, ownerInstanceId: 'slot-2', color: 'arts' as const, usable: true, critRate: 100 },
  ];
  const aqGrand = evaluateConditionalTurn(basePlan, 0, makeObs(aqHand));
  assert.equal(aqGrand.status, 'completed');
  assert.equal((aqGrand.pickedCards![0] as { kind: 'face'; position: number }).position, 2); // Q
  assert.equal((aqGrand.pickedCards![1] as { kind: 'face'; position: number }).position, 4); // A
  assert.equal(aqGrand.pickedCards![2].kind, 'np'); // NP 3rd!

  // Full 3,003-hand enumeration works cleanly with runtime auto_max_damage node (100% hand coverage)!
  const enumReport = evaluateConditionalPlanSuccessRate({
    plan: basePlan,
    turnIndex: 0,
    roster: makeObs(abHand).roster,
    servantDecks: {
      'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-2': ['quick', 'quick', 'quick', 'arts', 'buster'],
      'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
    },
    npUsable: { 'slot-1': false, 'slot-2': true, 'slot-3': false },
  });
  assert.equal(enumReport.totalHands, 3003);
  assert.equal(enumReport.completedHands, 3003);
  assert.equal(enumReport.handCoverageRate, 1);
});
