import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONDITIONAL_BATTLE_VERSION,
  type ConditionalBattlePlan,
} from '../src/fgaa/conditionalBattle';
import {
  convertBattleTraceToDraft,
  evaluateFgaaToChaldeaConversion,
} from '../src/fgaa/laplace/battleDraftBridge';
import type { BattleTraceEntry } from '../src/fgaa/laplace/types';
import { emptyPartyEditorConfig, partyEditorConfigKey } from '../src/fgaa/partyEditorConfig';

test('evaluateFgaaToChaldeaConversion allows pure linear FGAA configs without extended logic', () => {
  const resEmpty = evaluateFgaaToChaldeaConversion({ autoskill_cmd: 'a,b,4,#,c,5' });
  assert.equal(resEmpty.canConvert, true);
  assert.deepEqual(resEmpty.blockers, []);

  const resEmptyTurns = evaluateFgaaToChaldeaConversion({
    autoskill_cmd: 'a,4',
    [partyEditorConfigKey]: {
      ...emptyPartyEditorConfig(),
      conditionalBattle: { version: CONDITIONAL_BATTLE_VERSION, turns: [] },
    },
  });
  assert.equal(resEmptyTurns.canConvert, true);
  assert.deepEqual(resEmptyTurns.blockers, []);
});

test('evaluateFgaaToChaldeaConversion blocks configs using extended flow control or extended card pick', () => {
  const flowAndPickPlan: ConditionalBattlePlan = {
    version: CONDITIONAL_BATTLE_VERSION,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-1',
            type: 'branch',
            branches: [
              { id: 'b1', label: 'B1', actions: [], convergeTo: 'm1' },
              { id: 'b2', label: 'B2', actions: [], convergeTo: 'm1' },
            ],
            routes: [
              {
                id: 'r1',
                when: {
                  kind: 'atomic',
                  subject: 'battle_progress',
                  attribute: 'wave',
                  op: '==',
                  value: 1,
                },
                targetBranchId: 'b1',
              },
            ],
            defaultBranchId: 'b2',
            onUnknown: { action: 'pause' },
          },
        ],
        merges: [
          {
            id: 'm1',
            label: 'Merge 1',
            actions: [
              {
                id: 'pick-1',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: {
                    slots: [
                      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
                      { kind: 'face', member: { kind: 'frontSlot', slot: 1 }, colors: ['buster'] },
                      { kind: 'auto' },
                    ],
                    preferences: ['left_to_right'],
                  },
                },
              },
            ],
          },
        ],
      },
    ],
  };

  const blockedBoth = evaluateFgaaToChaldeaConversion({
    autoskill_cmd: 'a,4',
    [partyEditorConfigKey]: {
      ...emptyPartyEditorConfig(),
      conditionalBattle: flowAndPickPlan,
    },
  });
  assert.equal(blockedBoth.canConvert, false);
  assert.deepEqual(blockedBoth.blockers, ['extended_flow_control', 'extended_card_pick']);
  assert.equal(blockedBoth.branchCount, 2);
  assert.equal(blockedBoth.mergeCount, 1);
  assert.equal(blockedBoth.cardPickCount, 1);

  const pickOnlyPlan: ConditionalBattlePlan = {
    version: CONDITIONAL_BATTLE_VERSION,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pick-only',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: {
                slots: [
                  { kind: 'face', member: { kind: 'frontSlot', slot: 2 }, colors: ['arts'] },
                  { kind: 'auto' },
                  { kind: 'auto' },
                ],
                preferences: ['left_to_right'],
              },
            },
          },
        ],
      },
    ],
  };
  const blockedPick = evaluateFgaaToChaldeaConversion({
    autoskill_cmd: 'a',
    [partyEditorConfigKey]: {
      ...emptyPartyEditorConfig(),
      conditionalBattle: pickOnlyPlan,
    },
  });
  assert.equal(blockedPick.canConvert, false);
  assert.deepEqual(blockedPick.blockers, ['extended_card_pick']);
});

test('convertBattleTraceToDraft converts Chaldea traces losslessly to FGAA (including exact face cards/crits)', () => {
  const pureLinearTrace: BattleTraceEntry[] = [
    { stepIndex: 0, wave: 1, turn: 1, action: { kind: 'skill', actor: 0, skill: 0 } },
    {
      stepIndex: 1,
      wave: 1,
      turn: 1,
      afterWave: 2,
      afterTurn: 1,
      action: {
        kind: 'attack',
        cards: [
          { actor: 0, card: 'np', critical: false },
          { actor: 1, card: 'np', critical: false },
          { actor: 2, card: 'np', critical: false },
        ],
      },
    },
  ];
  const pureRes = convertBattleTraceToDraft({ trace: pureLinearTrace });
  assert.equal(pureRes.exactFgaEquivalent, true);
  assert.equal(pureRes.autoskillCmd, 'a456');
  const pureParty = pureRes.extendedDraft[partyEditorConfigKey] as {
    conditionalBattle?: ConditionalBattlePlan | null;
  };
  assert.equal(pureParty?.conditionalBattle ?? null, null);
  assert.equal(evaluateFgaaToChaldeaConversion(pureRes.extendedDraft).canConvert, true);

  // Face cards + crit -> losslessly synthesized into FGAA pickCards slots
  const faceCardTrace: BattleTraceEntry[] = [
    { stepIndex: 0, wave: 1, turn: 1, action: { kind: 'skill', actor: 0, skill: 1, ally: 2 } },
    {
      stepIndex: 1,
      wave: 1,
      turn: 1,
      afterWave: 2,
      afterTurn: 1,
      action: {
        kind: 'attack',
        cards: [
          { actor: 0, card: 'np', critical: false },
          { actor: 2, card: 1, critical: true },
          { actor: 1, card: 2, critical: false },
        ],
      },
    },
  ];
  const losslessRes = convertBattleTraceToDraft({ trace: faceCardTrace });
  const party = losslessRes.extendedDraft[partyEditorConfigKey] as {
    conditionalBattle?: ConditionalBattlePlan | null;
    runtimeUnsupported?: boolean;
  };
  assert.ok(party?.conditionalBattle);
  assert.equal(party?.runtimeUnsupported, false);
  const pick = party.conditionalBattle!.turns[0].actions.find((a) => a.type === 'pickCards');
  assert.ok(pick && pick.type === 'pickCards' && pick.defaultPick.kind === 'pick');
  assert.deepEqual(pick.defaultPick.pick.slots, [
    { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
    { kind: 'face', member: { kind: 'frontSlot', slot: 3 } },
    { kind: 'face', member: { kind: 'frontSlot', slot: 2 } },
  ]);
  assert.deepEqual(pick.defaultPick.pick.preferences, ['crit', 'left_to_right']);
  assert.equal(pick.expectedNextWave, true);
});
