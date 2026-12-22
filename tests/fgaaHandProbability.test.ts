import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceDeckAfterTurn,
  applyCardBanishToDeckState,
  applyCardLockToDeckState,
  applyCardShuffleToDeckState,
  applyFrontlineRetreatToDeckState,
  applyOrderChangeToDeckState,
  buildServantDecksFromFormation,
  catalogCardsToDeck,
  computeDamageRollKillRate,
  computeNpDeficitWithFgoRounding,
  createInitialDeckState,
  estimateCardCritRates,
  evaluateConditionalPlanSuccessRate,
  isCritGuaranteed,
  isNpReadyWithFgoRounding,
  remapHandAfterOrderChange,
} from '../src/fgaa/handProbability';
import {
  buildMedusaSaberConditionalPlan,
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
  enumerateMedusaSaberHands,
  MEDUSA_SABER_DECK,
} from '../src/fgaa/medusaFixture';
import { buildFormationRoster } from '../src/fgaa/actionRoster';
import { ArtifactStore } from '../src/fgaa/ai/artifactStore';
import { HostToolRegistry } from '../src/fgaa/ai/toolRegistry';
import {
  registerVerifyBattleTools,
  type AccountSnapshotData,
  type BattleDraftData,
  type QuestRefData,
} from '../src/fgaa/ai/verifyBattleTools';

test('remapHandAfterOrderChange preserves swapped frontline slot card count and maps deck indices onto incoming deck', () => {
  const initialCards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'arts' as const, usable: true },
    { position: 1, ownerInstanceId: 'slot-2', color: 'buster' as const, usable: true },
    { position: 2, ownerInstanceId: 'slot-2', color: 'arts' as const, usable: true },
    { position: 3, ownerInstanceId: 'slot-3', color: 'quick' as const, usable: true },
    { position: 4, ownerInstanceId: 'slot-2', color: 'quick' as const, usable: true },
  ];
  const remapped = remapHandAfterOrderChange({
    cards: initialCards,
    deckIndices: [1, 0, 3, 2, 4],
    swappedOutInstanceId: 'slot-2',
    swappedInInstanceId: 'slot-4',
    swappedInDeck: MEDUSA_SABER_DECK, // [Q, Q, Q, A, B]
  });

  // Slot 2 had 3 cards (positions 1, 2, 4) -> Slot 4 now holds those exact 3 positions with deck indices 0(Q), 3(A), 4(B)
  assert.equal(remapped.filter((c) => c.ownerInstanceId === 'slot-4').length, 3);
  assert.equal(remapped.filter((c) => c.ownerInstanceId === 'slot-2').length, 0);
  assert.equal(remapped[0].ownerInstanceId, 'slot-1');
  assert.equal(remapped[0].color, 'arts');
  assert.equal(remapped[3].ownerInstanceId, 'slot-3');
  assert.equal(remapped[3].color, 'quick');
  assert.equal(remapped[1].color, 'quick');
  assert.equal(remapped[2].color, 'arts');
  assert.equal(remapped[4].color, 'buster');
});

test('evaluateConditionalPlanSuccessRate matches Medusa Saber exact C(15,5)=3003 enumeration with Order Change card-count preservation', () => {
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  const plan = buildMedusaSaberConditionalPlan();
  const roster = buildFormationRoster(formation, partyEditor.slots);

  const generalReport = evaluateConditionalPlanSuccessRate({
    plan,
    turnIndex: 0,
    roster,
    servantDecks: {
      'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-4': MEDUSA_SABER_DECK,
    },
    npUsable: { 'slot-4': true },
  });

  const reference = enumerateMedusaSaberHands();

  assert.equal(generalReport.totalHands, 3003);
  assert.equal(generalReport.completedHands, 3003);
  assert.equal(generalReport.pausedHands, 0);
  assert.equal(generalReport.failedHands, 0);
  assert.equal(generalReport.handCoverageRate, 1);
  assert.equal(generalReport.overallSuccessRate, 1);
  assert.equal(generalReport.orderChangePreservedCardCount, true);

  const stat = (nodeId: string, branchId: string) =>
    generalReport.branchStats.find((s) => s.branchNodeId === nodeId && s.branchId === branchId)?.count ?? 0;

  // Verify exact agreement with the reference 3003-hand mathematical enumeration!
  assert.equal(stat('medusa-hand-branch', 'branch-1-nero'), reference.branch1.total);
  assert.equal(stat('medusa-hand-branch', 'branch-2-yamanami'), reference.branch2.total);
  assert.equal(stat('medusa-hand-branch', 'branch-3-lanling'), reference.branch3.total);
  assert.equal(stat('medusa-pick-cards', 'two-non-quick'), reference.totals.twoNonQuick);
  assert.equal(stat('medusa-pick-cards', 'one-non-quick'), reference.totals.oneNonQuick);
  assert.equal(stat('medusa-pick-cards', 'zero-non-quick'), reference.totals.zeroNonQuick);
});

test('computeDamageRollKillRate and isCritGuaranteed model uniform [0.9, 1.1) roll and 50-star threshold', () => {
  assert.equal(computeDamageRollKillRate(100000, 122222, 95000), 1);
  assert.equal(computeDamageRollKillRate(90000, 110000, 115000), 0);
  assert.equal(computeDamageRollKillRate(90000, 110000, 100000), 0.5);
  assert.equal(Number(computeDamageRollKillRate(90000, 110000, 95000).toFixed(4)), 0.75);

  assert.equal(isCritGuaranteed(50), true);
  assert.equal(isCritGuaranteed(62), true);
  assert.equal(isCritGuaranteed(49), false);
  assert.equal(isCritGuaranteed(null), false);

  assert.deepEqual(catalogCardsToDeck([3, 3, 3, 1, 2]), ['quick', 'quick', 'quick', 'arts', 'buster']);
  const { servantDecks } = buildServantDecksFromFormation(
    buildMedusaSaberFormation(),
    buildMedusaSaberPartyEditorConfig(),
    (svtId) => (svtId === 105600 ? [3, 3, 3, 1, 2] : [3, 1, 1, 2, 2]),
  );
  assert.deepEqual(servantDecks['slot-4'], ['quick', 'quick', 'quick', 'arts', 'buster']);
});

test('battle.simulate populates probabilitySummary with Order-Change-aware hand coverage, damage roll kill rate, buff stability, and crit threshold', async () => {
  const registry = new HostToolRegistry();
  registerVerifyBattleTools(registry);
  const artifacts = new ArtifactStore();
  const scope = { profileId: 'p1', region: 'CN' as const };

  const questRef = artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope,
    summary: 'Grand Saber Test Quest',
    source: 'test',
    data: {
      region: 'CN',
      questId: 94000001,
      phase: 1,
      name: '冠位剑试炼',
      waves: [{ wave: 1, enemies: [{ name: 'Boss', hp: 100000, className: 'Saber' }] }],
      routeSupported: true,
      grandEnabled: true,
    },
  });
  const snapshotRef = artifacts.put<AccountSnapshotData>({
    type: 'AccountSnapshot',
    scope,
    summary: 'Test Account',
    source: 'test',
    data: {
      profileId: 'p1',
      region: 'CN',
      snapshotVersion: 1,
      servants: [
        { instanceId: 'slot-1', servantId: 105400, name: '山南敬助', level: 80, npLevel: 5, skills: [10, 10, 10] },
        { instanceId: 'slot-2', servantId: 100600, name: '尼禄〔新娘〕', level: 90, npLevel: 1, skills: [10, 10, 10] },
        { instanceId: 'slot-3', servantId: 103600, name: '兰陵王', level: 80, npLevel: 5, skills: [10, 10, 10] },
      ],
      craftEssences: [],
      classBoardSquares: {},
      grandClassBoardSquares: {},
    },
  });
  const draftRef = artifacts.put<BattleDraftData>({
    type: 'BattleDraft',
    scope,
    summary: 'Medusa Saber Conditional Draft',
    source: 'test',
    data: {
      draftId: 'medusa-draft',
      name: '冠位剑美杜莎',
      slots: [
        { position: 1, role: 'own', servantId: 105400, instanceId: 'slot-1', requireSkills: [10, 10, 10] },
        { position: 2, role: 'own', servantId: 100600, instanceId: 'slot-2', requireSkills: [10, 10, 10] },
        { position: 3, role: 'own', servantId: 103600, instanceId: 'slot-3', requireSkills: [10, 10, 10] },
        { position: 4, role: 'support', servantId: 105600, instanceId: 'slot-4' },
      ],
      wavesPlan: [
        {
          wave: 1,
          attackerPosition: 4,
          baseNpDamageAtNp1: 100000, // low = 90k, high = 110k -> 50% damage roll against 100k HP
          npGainPercent: 100,
          skillClicks: 9,
          requiresOrderChange: true,
          conditionalBranch: true,
          starsAvailable: 52,
          buffSuccessRate: 0.8,
        },
      ],
      formation: buildMedusaSaberFormation(),
      conditionalBattle: buildMedusaSaberConditionalPlan(),
      servantDecks: {
        'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
        'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'],
        'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
        'slot-4': MEDUSA_SABER_DECK,
      },
    },
  });

  const out = await registry.invoke(
    'battle.simulate',
    { questRef: questRef.refId, draftRef: draftRef.refId, snapshotRef: snapshotRef.refId },
    {
      scope,
      sessionScope: 'chat',
      artifacts,
      allowedTools: new Set(['battle.simulate', 'battle.validate', 'boards.compare']),
      nowIso: '2026-12-23T02:00:00Z',
    },
  );
  const report = out.data as any;
  assert.ok(report?.probabilitySummary, `expected probabilitySummary on report, got: ${JSON.stringify(out)}`);
  assert.equal(report.probabilitySummary.conditionalHandCoverageRate, 1);
  assert.equal(report.probabilitySummary.orderChangePreservedCardCount, true);
  assert.equal(report.probabilitySummary.damageRollKillRate, 0.5);
  assert.equal(report.probabilitySummary.buffStabilityRate, 0.8);
  assert.equal(report.probabilitySummary.overallSuccessRate, 0.4); // 0.5 * 1.0 * 0.8
  assert.equal(report.probabilitySummary.critGuaranteedAllWaves, true);
  assert.equal(report.probabilitySummary.orderChangeColorMode, 'index_map');
  assert.equal(report.probabilitySummary.conditionalReport.totalHands, 3003);
  assert.ok(
    report.unverifiedAssumptions.some((msg: string) => msg.includes('MECH-1')),
    `expected MECH-1 assumption note, got: ${JSON.stringify(report.unverifiedAssumptions)}`,
  );
});

test('multi-turn FgoDeckState models T1->T2->T3 cycle, Order Change breaking BB lock, retreat/shuffle reset, and Ciel banish', () => {
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  const roster = buildFormationRoster(formation, partyEditor.slots);
  const servantDecks = {
    'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'] as const,
    'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'] as const,
    'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'] as const,
    'slot-4': MEDUSA_SABER_DECK,
  };

  // T1 starts with 15 cards (3 frontline x 5)
  const t1 = createInitialDeckState(roster, servantDecks);
  assert.equal(t1.remainingSlots.length, 15);
  assert.equal(t1.turnInCycle, 1);

  // Deal 5 cards on T1 (2 of slot-2, 2 of slot-1, 1 of slot-3) -> T2 has 10 remaining (no reset across wave!)
  const dealtT1 = [
    t1.remainingSlots[0],
    t1.remainingSlots[1],
    t1.remainingSlots[5],
    t1.remainingSlots[6],
    t1.remainingSlots[10],
  ];
  const t2 = advanceDeckAfterTurn(t1, dealtT1, roster, servantDecks);
  assert.equal(t2.remainingSlots.length, 10);
  assert.equal(t2.turnInCycle, 2);
  assert.equal(t2.remainingSlots.filter((s) => s.ownerInstanceId === 'slot-2').length, 3);

  // Summer BB lock -> Order Change forcibly breaks lock & remaps remaining 3 slots of slot-2 to slot-4 without resetting deck
  const locked = applyCardLockToDeckState(
    t2,
    dealtT1.map((s, pos) => ({ position: pos, ownerInstanceId: s.ownerInstanceId, color: s.color, usable: true })),
    dealtT1.map((s) => s.deckIndex),
    3,
  );
  assert.ok(locked.lockedHand);
  const swapped = applyOrderChangeToDeckState(locked, {
    swappedOutInstanceId: 'slot-2',
    swappedInInstanceId: 'slot-4',
    swappedInDeck: MEDUSA_SABER_DECK,
  });
  assert.equal(swapped.brokenCardLock, true);
  assert.equal(swapped.nextState.lockedHand, null);
  assert.equal(swapped.nextState.remainingSlots.length, 10);
  assert.equal(swapped.nextState.remainingSlots.filter((s) => s.ownerInstanceId === 'slot-4').length, 3);
  assert.equal(swapped.nextState.remainingSlots.filter((s) => s.ownerInstanceId === 'slot-2').length, 0);

  // T2 deals 5 -> T3 has 5 left -> T3 deals 5 -> T4 refills to 15
  const t3 = advanceDeckAfterTurn(swapped.nextState, swapped.nextState.remainingSlots.slice(0, 5), roster, servantDecks);
  assert.equal(t3.remainingSlots.length, 5);
  assert.equal(t3.turnInCycle, 3);
  const t4 = advanceDeckAfterTurn(t3, t3.remainingSlots, roster, servantDecks);
  assert.equal(t4.remainingSlots.length, 15);
  assert.equal(t4.turnInCycle, 1);

  // Command Shuffle & Frontline Retreat / Miss Crane NP break lock and reset deck
  const reLocked = applyCardLockToDeckState(t3, [], [], 3);
  const shuffled = applyCardShuffleToDeckState(reLocked, roster, servantDecks);
  assert.equal(shuffled.brokenCardLock, true);
  assert.equal(shuffled.nextState.remainingSlots.length, 15);
  const retreated = applyFrontlineRetreatToDeckState(reLocked, roster, servantDecks);
  assert.equal(retreated.brokenCardLock, true);
  assert.equal(retreated.nextState.remainingSlots.length, 15);

  // Ciel S3 Card Banish (donotSelectCommandcard) excludes 2 teammates -> 5/5 guaranteed cards for slot-1, refills next turn
  const banished = applyCardBanishToDeckState(t2, ['slot-2', 'slot-3'], roster, servantDecks);
  assert.equal(banished.remainingSlots.length, 5);
  assert.ok(banished.remainingSlots.every((s) => s.ownerInstanceId === 'slot-1'));
  assert.equal(banished.forceRefillNextTurn, true);
  const afterBanishTurn = advanceDeckAfterTurn(banished, banished.remainingSlots, roster, servantDecks);
  assert.equal(afterBanishTurn.remainingSlots.length, 15);
  assert.equal(afterBanishTurn.banishedInstanceIds.length, 0);
});

test('uniform_subset Order Change mode, incapacitated cards, NP >99.0% rounding, and crit star redistribution', () => {
  // NP > 99.0% rounding rule
  assert.equal(isNpReadyWithFgoRounding(99.1), true);
  assert.equal(computeNpDeficitWithFgoRounding(99.1), 0);
  assert.equal(isNpReadyWithFgoRounding(99.0), false);
  assert.equal(computeNpDeficitWithFgoRounding(99.0), 1);

  // Crit star distribution: >=50 guaranteed 100%, <50 reflects class weight shift after Order Change
  assert.deepEqual(
    estimateCardCritRates({ effectiveServantWeights: [50, 50, 50, 10, 10], starsAvailable: 50 }),
    [1, 1, 1, 1, 1],
  );
  const beforeSwap = estimateCardCritRates({
    effectiveServantWeights: [50, 50, 100, 100, 100], // Caster (50) on cards 0,1
    starsAvailable: 25,
    fixedCardBonuses: [50, 0, 20, 20, 0],
  });
  const afterSwap = estimateCardCritRates({
    effectiveServantWeights: [200, 200, 100, 100, 100], // Swapped Caster -> Rider (200) on cards 0,1
    starsAvailable: 25,
    fixedCardBonuses: [50, 0, 20, 20, 0],
  });
  assert.ok(afterSwap[0] > beforeSwap[0], 'Rider swap-in should raise crit rate on slot 0');
  assert.ok(afterSwap[1] > beforeSwap[1], 'Rider swap-in should raise crit rate on slot 1');

  // uniform_subset sensitivity mode on Medusa Saber: still 100% coverage across all 3003 hands, with exact analytical branch weights
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  const plan = buildMedusaSaberConditionalPlan();
  const roster = buildFormationRoster(formation, partyEditor.slots);
  const uniformReport = evaluateConditionalPlanSuccessRate({
    plan,
    turnIndex: 0,
    roster,
    orderChangeColorMode: 'uniform_subset',
    servantDecks: {
      'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-4': MEDUSA_SABER_DECK,
    },
    npUsable: { 'slot-4': true },
  });
  assert.equal(uniformReport.totalHands, 3003);
  assert.equal(uniformReport.handCoverageRate, 1);
  assert.equal(uniformReport.orderChangeColorMode, 'uniform_subset');
  assert.equal(uniformReport.usedOrderChange, true);

  // Incapacitated (Stun/Charm) incoming attacker still receives cards, but usable=false -> plan cannot complete
  const stunnedReport = evaluateConditionalPlanSuccessRate({
    plan,
    turnIndex: 0,
    roster,
    incapacitatedInstanceIds: ['slot-4'],
    servantDecks: {
      'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-4': MEDUSA_SABER_DECK,
    },
  });
  assert.equal(stunnedReport.completedHands, 0);
});
