import { emptyFormation, type Formation } from './formation';
import { buildFormationRoster } from './actionRoster';
import {
  emptyExtendedSupportCriteria,
  emptyPartyEditorConfig,
  type PartyEditorConfig,
} from './partyEditorConfig';
import {
  evaluateConditionalTurn,
  type BattleObservationSnapshot,
  type CardColor,
  type ConditionalBattlePlan,
  type MemberRef,
  type ObservedCard,
} from './conditionalBattle';

export const MEDUSA_FIXTURE_IDS = {
  yamanami: 105400,
  neroBride: 100600,
  lanLing: 103600,
  medusaSaber: 105600,
  blackGrail: 9400340,
} as const;

/** Medusa Saber's 5-card deck: 3 Quick, 1 Arts, 1 Buster (indices 0..4). */
export const MEDUSA_SABER_DECK: readonly CardColor[] = [
  'quick',
  'quick',
  'quick',
  'arts',
  'buster',
];

export function buildMedusaSaberFormation(): Formation {
  const formation = emptyFormation();
  formation.supportSlot = 3; // Slot 4 (index 3) = Grand Support Medusa Saber
  formation.slots[0].svtId = MEDUSA_FIXTURE_IDS.yamanami;
  formation.slots[1].svtId = MEDUSA_FIXTURE_IDS.neroBride;
  formation.slots[2].svtId = MEDUSA_FIXTURE_IDS.lanLing;
  formation.slots[3].svtId = MEDUSA_FIXTURE_IDS.medusaSaber;
  formation.slots[3].grandSvt = true;
  formation.slots[3].ceId = MEDUSA_FIXTURE_IDS.blackGrail;
  return formation;
}

export function buildMedusaSaberPartyEditorConfig(): PartyEditorConfig {
  const config = emptyPartyEditorConfig(3);
  config.supportSource = 'formation';
  config.formationSupportCriteria = emptyExtendedSupportCriteria({
    memberType: 'player_support',
    servantId: MEDUSA_FIXTURE_IDS.medusaSaber,
    classTab: 'class',
    grandSupport: true,
    normalCeCandidates: [
      { ceId: MEDUSA_FIXTURE_IDS.blackGrail, requireMlb: false },
    ],
    bondCeEffect: 'any',
  });
  config.conditionalBattle = buildMedusaSaberConditionalPlan();
  config.runtimeUnsupported = false;
  return config;
}

/**
 * Exact Turn 1 conditional battle fixture from docs/phase3-conditional-battle.md (§实例·冠位剑美杜莎).
 */
export function buildMedusaSaberConditionalPlan(): ConditionalBattlePlan {
  const yamanami: MemberRef = { kind: 'instance', instanceId: 'slot-1' };
  const nero: MemberRef = { kind: 'instance', instanceId: 'slot-2' };
  const lanLing: MemberRef = { kind: 'instance', instanceId: 'slot-3' };
  const medusaSlot4: MemberRef = { kind: 'instance', instanceId: 'slot-4' };
  const output: MemberRef = { kind: 'bound', key: 'output' };
  const front1: MemberRef = { kind: 'frontSlot', slot: 1 };
  const front2: MemberRef = { kind: 'frontSlot', slot: 2 };
  const front3: MemberRef = { kind: 'frontSlot', slot: 3 };

  return {
    version: 1,
    turns: [
      {
        id: 'w1-t1-medusa',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'bind-output',
            type: 'selectBind',
            bindKey: 'output',
            targetKind: 'ally',
            candidates: [medusaSlot4],
          },
          {
            id: 'read-initial-hand',
            type: 'readState',
            fields: ['command_cards', 'ally_roster'],
            beforeSkills: true,
          },
          {
            id: 'medusa-hand-branch',
            type: 'branch',
            onUnknown: { policy: 'reread_then_pause', maxRereads: 2 },
            cases: [
              {
                id: 'branch-1-nero',
                label: '① 尼禄至少 2 张',
                condition: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'usable',
                  member: nero,
                  op: 'gte',
                  value: 2,
                },
                actions: [
                  { id: 'b1-x21', type: 'orderChange', starting: nero, sub: output },
                  { id: 'b1-m1', type: 'masterSkill', skillSlot: 1 },
                  { id: 'b1-11', type: 'useSkill', actor: front1, skillSlot: 1 },
                  { id: 'b1-12', type: 'useSkill', actor: front1, skillSlot: 2 },
                  { id: 'b1-31', type: 'useSkill', actor: front3, skillSlot: 1 },
                  { id: 'b1-322', type: 'useSkill', actor: front3, skillSlot: 2, target: front2 },
                  { id: 'b1-33', type: 'useSkill', actor: front3, skillSlot: 3 },
                  { id: 'b1-21', type: 'useSkill', actor: front2, skillSlot: 1 },
                  { id: 'b1-22', type: 'useSkill', actor: front2, skillSlot: 2 },
                  { id: 'b1-23', type: 'useSkill', actor: front2, skillSlot: 3 },
                ],
              },
              {
                id: 'branch-2-yamanami',
                label: '② 山南至少 2 张',
                condition: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'usable',
                  member: yamanami,
                  op: 'gte',
                  value: 2,
                },
                actions: [
                  { id: 'b2-11-pre', type: 'useSkill', actor: front1, skillSlot: 1 },
                  { id: 'b2-x11', type: 'orderChange', starting: yamanami, sub: output },
                  { id: 'b2-m1', type: 'masterSkill', skillSlot: 1 },
                  { id: 'b2-221', type: 'useSkill', actor: front2, skillSlot: 2, target: front1 },
                  { id: 'b2-31', type: 'useSkill', actor: front3, skillSlot: 1 },
                  { id: 'b2-321', type: 'useSkill', actor: front3, skillSlot: 2, target: front1 },
                  { id: 'b2-33', type: 'useSkill', actor: front3, skillSlot: 3 },
                  { id: 'b2-11-post', type: 'useSkill', actor: front1, skillSlot: 1 },
                  { id: 'b2-12', type: 'useSkill', actor: front1, skillSlot: 2 },
                  { id: 'b2-13', type: 'useSkill', actor: front1, skillSlot: 3 },
                ],
              },
              {
                id: 'branch-3-lanling',
                label: '③ 兰陵王至少 2 张',
                condition: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'usable',
                  member: lanLing,
                  op: 'gte',
                  value: 2,
                },
                actions: [
                  // Explicitly targets slot 1 (Yamanami) BEFORE swapping Lan Ling out.
                  { id: 'b3-321', type: 'useSkill', actor: front3, skillSlot: 2, target: front1 },
                  { id: 'b3-x31', type: 'orderChange', starting: lanLing, sub: output },
                  { id: 'b3-m1', type: 'masterSkill', skillSlot: 1 },
                  { id: 'b3-11', type: 'useSkill', actor: front1, skillSlot: 1 },
                  { id: 'b3-12', type: 'useSkill', actor: front1, skillSlot: 2 },
                  { id: 'b3-223', type: 'useSkill', actor: front2, skillSlot: 2, target: front3 },
                  { id: 'b3-31', type: 'useSkill', actor: front3, skillSlot: 1 },
                  { id: 'b3-32', type: 'useSkill', actor: front3, skillSlot: 2 },
                  { id: 'b3-33', type: 'useSkill', actor: front3, skillSlot: 3 },
                ],
              },
            ],
            elseActions: [
              {
                id: 'branch-impossible-pause',
                type: 'assertOrPause',
                reason: 'no_frontline_servant_has_two_cards',
                action: 'pause',
              },
            ],
          },
          {
            id: 'reread-post-swap-hand',
            type: 'readState',
            fields: ['command_cards', 'np', 'ally_roster'],
            beforeSkills: false,
          },
          {
            id: 'medusa-pick-cards-branch',
            type: 'branch',
            onUnknown: { policy: 'pause' },
            cases: [
              {
                id: 'two-non-quick',
                label: '至少 2 张非绿 -> 非绿 / 非绿 / 宝具',
                condition: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'nonColor',
                  color: 'quick',
                  member: output,
                  op: 'gte',
                  value: 2,
                },
                actions: [
                  {
                    id: 'pick-2-non-quick',
                    type: 'pickCards',
                    slots: [
                      { kind: 'face', member: output, excludeColor: 'quick' },
                      { kind: 'face', member: output, excludeColor: 'quick' },
                      { kind: 'np', member: output },
                    ],
                    preferences: ['left_to_right'],
                  },
                ],
              },
              {
                id: 'one-non-quick',
                label: '1 张非绿 -> 绿 / 唯一非绿 / 宝具',
                condition: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'nonColor',
                  color: 'quick',
                  member: output,
                  op: 'eq',
                  value: 1,
                },
                actions: [
                  {
                    id: 'pick-1-non-quick',
                    type: 'pickCards',
                    slots: [
                      { kind: 'face', member: output, colors: ['quick'] },
                      { kind: 'face', member: output, excludeColor: 'quick' },
                      { kind: 'np', member: output },
                    ],
                    preferences: ['left_to_right'],
                  },
                ],
              },
              {
                id: 'zero-non-quick',
                label: '0 张非绿（全绿）-> 绿 / 绿 / 宝具',
                condition: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'nonColor',
                  color: 'quick',
                  member: output,
                  op: 'eq',
                  value: 0,
                },
                actions: [
                  {
                    id: 'pick-0-non-quick',
                    type: 'pickCards',
                    slots: [
                      { kind: 'face', member: output, colors: ['quick'] },
                      { kind: 'face', member: output, colors: ['quick'] },
                      { kind: 'np', member: output },
                    ],
                    preferences: ['left_to_right'],
                  },
                ],
              },
            ],
            elseActions: [
              {
                id: 'pick-cards-fallback-pause',
                type: 'assertOrPause',
                reason: 'insufficient_medusa_cards',
                action: 'pause',
              },
            ],
          },
        ],
      },
    ],
  };
}

export interface MedusaBranchCounts {
  twoNonQuick: number;
  oneNonQuick: number;
  zeroNonQuick: number;
  total: number;
}

export interface MedusaEnumerationReport {
  branch1: MedusaBranchCounts;
  branch2: MedusaBranchCounts;
  branch3: MedusaBranchCounts;
  totals: MedusaBranchCounts;
  failures: number;
}

/**
 * Exhaustively enumerates all C(15, 5) = 3003 normal 5-card hands across the 3 frontline servants
 * (5 deck cards each), executes buildMedusaSaberConditionalPlan() on every hand, maps swapped-out
 * servant's deck indices onto Medusa's 3Q/1A/1B deck, and verifies branch hits, output front slot,
 * and exact 3-card selection counts against docs/phase3-conditional-battle.md.
 */
export function enumerateMedusaSaberHands(): MedusaEnumerationReport {
  const formation = buildMedusaSaberFormation();
  const plan = buildMedusaSaberConditionalPlan();
  const initialRoster = buildFormationRoster(formation);
  const deckOwners = ['slot-1', 'slot-2', 'slot-3'] as const;

  const deck: { owner: string; deckIndex: number; initialColor: CardColor }[] = [];
  for (const owner of deckOwners) {
    for (let deckIndex = 0; deckIndex < 5; deckIndex++) {
      deck.push({ owner, deckIndex, initialColor: 'arts' });
    }
  }

  const emptyBucket = (): MedusaBranchCounts => ({
    twoNonQuick: 0,
    oneNonQuick: 0,
    zeroNonQuick: 0,
    total: 0,
  });
  const report: MedusaEnumerationReport = {
    branch1: emptyBucket(),
    branch2: emptyBucket(),
    branch3: emptyBucket(),
    totals: emptyBucket(),
    failures: 0,
  };

  const evaluateHand = (indices: number[]) => {
    const initialCards: ObservedCard[] = indices.map((deckPos, screenPos) => ({
      position: screenPos,
      ownerInstanceId: deck[deckPos].owner,
      color: deck[deckPos].initialColor,
      usable: true,
    }));

    const obs: BattleObservationSnapshot = {
      progress: {
        totalTurn: 1,
        waveTurn: 1,
        wave: 1,
        justChangedWave: false,
        stillInPrevWave: false,
        followUpTurn: false,
      },
      roster: initialRoster,
      orderChanged: false,
      cards: initialCards,
      npUsable: { 'slot-4': true },
      executionLog: {
        executedGroups: {},
        lastBranchHit: {},
        confirmedSkills: {},
        followUpCount: 0,
        shuffleCountBattle: 0,
        shuffleCountWave: 0,
      },
      onAfterOrderChange: ({ swappedOut, swappedIn }) => {
        // Order change keeps the swapped-out servant's card slots and maps deck indices onto Medusa's 3Q/1A/1B deck.
        const remapped: ObservedCard[] = indices.map((deckPos, screenPos) => {
          const item = deck[deckPos];
          if (item.owner === swappedOut.instanceId) {
            return {
              position: screenPos,
              ownerInstanceId: swappedIn.instanceId,
              color: MEDUSA_SABER_DECK[item.deckIndex],
              usable: true,
            };
          }
          return {
            position: screenPos,
            ownerInstanceId: item.owner,
            color: item.initialColor,
            usable: true,
          };
        });
        return { cards: remapped, npUsable: { [swappedIn.instanceId]: true } };
      },
    };

    const result = evaluateConditionalTurn(plan, 0, obs);
    if (result.status !== 'completed' || !result.pickedCards || result.pickedCards.length !== 3) {
      report.failures++;
      return;
    }

    const branchId = result.branchHits['medusa-hand-branch'];
    const cardBucket = result.branchHits['medusa-pick-cards-branch'];
    const expectedFrontSlot =
      branchId === 'branch-1-nero' ? 1 : branchId === 'branch-2-yamanami' ? 0 : 2;
    if (result.finalRoster.frontline[expectedFrontSlot]?.instanceId !== 'slot-4') {
      report.failures++;
      return;
    }
    const npChoice = result.pickedCards[2];
    if (npChoice.kind !== 'np' || npChoice.frontSlot !== expectedFrontSlot) {
      report.failures++;
      return;
    }

    const targetBucket =
      branchId === 'branch-1-nero'
        ? report.branch1
        : branchId === 'branch-2-yamanami'
          ? report.branch2
          : report.branch3;

    if (cardBucket === 'two-non-quick') {
      targetBucket.twoNonQuick++;
      report.totals.twoNonQuick++;
    } else if (cardBucket === 'one-non-quick') {
      targetBucket.oneNonQuick++;
      report.totals.oneNonQuick++;
    } else if (cardBucket === 'zero-non-quick') {
      targetBucket.zeroNonQuick++;
      report.totals.zeroNonQuick++;
    } else {
      report.failures++;
      return;
    }
    targetBucket.total++;
    report.totals.total++;
  };

  for (let a = 0; a < 11; a++) {
    for (let b = a + 1; b < 12; b++) {
      for (let c = b + 1; c < 13; c++) {
        for (let d = c + 1; d < 14; d++) {
          for (let e = d + 1; e < 15; e++) {
            evaluateHand([a, b, c, d, e]);
          }
        }
      }
    }
  }

  return report;
}
