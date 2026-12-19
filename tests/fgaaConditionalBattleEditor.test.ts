import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addBranchCase,
  addConditionalTurn,
  createDefaultHandTesterConfig,
  createDefaultInstruction,
  createEmptyConditionalPlan,
  createMedusaPresetHand,
  indexIssuesByInstructionId,
  insertInstructionAtPath,
  moveBranchCase,
  moveConditionalTurn,
  moveInstructionAtPath,
  removeBranchCase,
  removeConditionalTurn,
  removeInstructionById,
  runInteractiveHandTest,
  toggleBranchElse,
  updateBranchCase,
  updateBranchOnUnknown,
  updateConditionalTurn,
  updateInstructionById,
} from '../src/fgaa/conditionalBattleEditor';
import {
  validateConditionalBattlePlan,
  type ConditionalBattlePlan,
} from '../src/fgaa/conditionalBattle';
import {
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
} from '../src/fgaa/medusaFixture';
import { emptyFormation } from '../src/fgaa/formation';
import {
  editPartyEditorConfig,
  emptyPartyEditorConfig,
  partyEditorConfigKey,
} from '../src/fgaa/partyEditorConfig';

test('Conditional battle editor CRUD: turns, branch arms, onUnknown, nested instructions & reorder', () => {
  let plan = createEmptyConditionalPlan();
  assert.equal(plan.turns.length, 1);

  plan = addConditionalTurn(plan, { wave: 2, turn: 2, id: 'turn-w2' });
  assert.equal(plan.turns.length, 2);
  plan = updateConditionalTurn(plan, 1, { wave: 3, turn: 3 });
  assert.equal(plan.turns[1].wave, 3);
  plan = moveConditionalTurn(plan, 1, 0);
  assert.equal(plan.turns[0].id, 'turn-w2');
  plan = removeConditionalTurn(plan, 0);
  assert.equal(plan.turns.length, 1);

  const branchInst = plan.turns[0].actions.find((a) => a.type === 'branch');
  assert.ok(branchInst && branchInst.type === 'branch');
  const firstCaseId = branchInst.cases[0].id;

  // Add second branch arm, reorder arms, toggle else, configure onUnknown fallback
  plan = addBranchCase(plan, 0, branchInst.id, {
    id: 'case-second',
    label: 'Second Arm',
    condition: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
    actions: [],
  });
  plan = updateBranchCase(plan, 0, branchInst.id, firstCaseId, (c) => ({ ...c, label: 'First Arm' }));
  plan = moveBranchCase(plan, 0, branchInst.id, 1, 0);
  plan = toggleBranchElse(plan, 0, branchInst.id, true);
  plan = updateBranchOnUnknown(plan, 0, branchInst.id, 'fallback');

  // Insert and reorder instructions inside branch case & onUnknown fallback
  const skill1 = createDefaultInstruction('useSkill', 'sk-1');
  const skill2 = createDefaultInstruction('masterSkill', 'ms-1');
  const casePath = {
    turnIndex: 0,
    segments: [{ kind: 'case' as const, instId: branchInst.id, caseId: 'case-second' }],
  };
  plan = insertInstructionAtPath(plan, casePath, skill1);
  plan = insertInstructionAtPath(plan, casePath, skill2);
  plan = moveInstructionAtPath(plan, casePath, 1, 0);
  plan = insertInstructionAtPath(
    plan,
    { turnIndex: 0, segments: [{ kind: 'onUnknown', instId: branchInst.id }] },
    createDefaultInstruction('assertOrPause', 'unk-pause'),
  );

  const updatedBranch = plan.turns[0].actions.find((a) => a.id === branchInst.id);
  assert.ok(updatedBranch && updatedBranch.type === 'branch');
  assert.equal(updatedBranch.cases[0].id, 'case-second');
  assert.deepEqual(
    updatedBranch.cases[0].actions.map((a) => a.id),
    ['ms-1', 'sk-1'],
  );
  assert.equal(updatedBranch.onUnknown?.policy, 'fallback');
  assert.equal(updatedBranch.onUnknown?.actions?.[0].id, 'unk-pause');
  assert.ok(updatedBranch.elseActions && updatedBranch.elseActions.length === 1);

  // Remove instruction and branch arm cleanly
  plan = removeInstructionById(plan, 0, 'ms-1');
  plan = removeBranchCase(plan, 0, branchInst.id, firstCaseId);
  const afterRemove = plan.turns[0].actions.find((a) => a.id === branchInst.id);
  assert.ok(afterRemove && afterRemove.type === 'branch');
  assert.equal(afterRemove.cases.length, 1);
  assert.deepEqual(afterRemove.cases[0].actions.map((a) => a.id), ['sk-1']);
});

test('Static & path-convergence error indexing highlights offending instruction IDs', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[1].svtId = 100200;
  formation.slots[2].svtId = 100300;
  formation.slots[3].svtId = 100400;

  const badPlan: ConditionalBattlePlan = {
    version: 1,
    groups: {
      loopA: { id: 'loopA', actions: [{ id: 'call-loop', type: 'callGroup', groupId: 'loopA' }] },
    },
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'b-merge',
            type: 'branch',
            cases: [
              {
                id: 'c1',
                condition: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                actions: [
                  {
                    id: 'bind-only-in-c1',
                    type: 'selectBind',
                    bindKey: 'dps',
                    targetKind: 'ally',
                    candidates: [{ kind: 'instance', instanceId: 'slot-1' }],
                  },
                ],
              },
            ],
            elseActions: [
              {
                id: 'swap-slot1-out',
                type: 'orderChange',
                starting: { kind: 'instance', instanceId: 'slot-1' },
                sub: { kind: 'instance', instanceId: 'slot-4' },
              },
            ],
          },
          {
            id: 'use-unbound-dps',
            type: 'useSkill',
            actor: { kind: 'bound', key: 'dps' },
            skillSlot: 1,
          },
          {
            id: 'use-slot1-off-frontline',
            type: 'useSkill',
            actor: { kind: 'instance', instanceId: 'slot-1' },
            skillSlot: 2,
          },
          {
            id: 'call-rec',
            type: 'callGroup',
            groupId: 'loopA',
          },
          {
            id: 'pick-end',
            type: 'pickCards',
            slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }],
          },
          {
            id: 'after-pick-unreachable',
            type: 'masterSkill',
            skillSlot: 1,
          },
        ],
      },
    ],
  };

  const issues = validateConditionalBattlePlan(badPlan, formation);
  const byId = indexIssuesByInstructionId(issues);

  assert.ok(byId['use-unbound-dps']?.some((i) => i.code === 'unbound_ref_on_merge_path'));
  assert.ok(byId['use-slot1-off-frontline']?.some((i) => i.code === 'member_not_on_frontline_on_merge_path'));
  assert.ok(byId['after-pick-unreachable']?.some((i) => i.code === 'unreachable_after_pick_cards'));
  assert.ok(issues.some((i) => i.code === 'recursive_group_call'));
});

test('Interactive 5-card hand tester: Grand Saber Medusa fixture branches, post-swap slots, 3-card order & unknown pause', () => {
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  const plan = partyEditor.conditionalBattle as ConditionalBattlePlan;
  const baseConfig = createDefaultHandTesterConfig(formation, partyEditor, 0);

  // Branch 1: Nero >= 2 cards, 2 non-Quick -> output slot 2, non-Q / non-Q / NP
  const res1 = runInteractiveHandTest(plan, formation, partyEditor, {
    ...baseConfig,
    cards: createMedusaPresetHand('nero', 2),
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.evaluation?.status, 'completed');
  assert.equal(res1.outputSlot, 2);
  assert.equal(res1.outputMember?.instanceId, 'slot-4');
  assert.equal(res1.evaluation?.branchHits['medusa-hand-branch'], 'branch-1-nero');
  assert.equal(res1.evaluation?.branchHits['medusa-pick-cards-branch'], 'two-non-quick');
  assert.equal(res1.pickedCards?.length, 3);
  assert.equal(res1.pickedCards?.[2].kind, 'np');

  // Branch 2: Yamanami >= 2 cards, 1 non-Quick -> output slot 1, Quick / non-Quick / NP
  const res2 = runInteractiveHandTest(plan, formation, partyEditor, {
    ...baseConfig,
    cards: createMedusaPresetHand('yamanami', 1),
  });
  assert.equal(res2.evaluation?.status, 'completed');
  assert.equal(res2.outputSlot, 1);
  assert.equal(res2.evaluation?.branchHits['medusa-hand-branch'], 'branch-2-yamanami');
  assert.equal(res2.evaluation?.branchHits['medusa-pick-cards-branch'], 'one-non-quick');
  assert.equal(res2.pickedCards?.[0].kind, 'face');
  if (res2.pickedCards?.[0].kind === 'face') {
    assert.equal(res2.pickedCards[0].card.color, 'quick');
  }

  // Branch 3: Lan Ling >= 2 cards, 0 non-Quick -> output slot 3, Quick / Quick / NP
  const res3 = runInteractiveHandTest(plan, formation, partyEditor, {
    ...baseConfig,
    cards: createMedusaPresetHand('lanling', 0),
  });
  assert.equal(res3.evaluation?.status, 'completed');
  assert.equal(res3.outputSlot, 3);
  assert.equal(res3.evaluation?.branchHits['medusa-hand-branch'], 'branch-3-lanling');
  assert.equal(res3.evaluation?.branchHits['medusa-pick-cards-branch'], 'zero-non-quick');

  // Unknown card ownership -> pauses safely (never silently falls through)
  const unknownHand = createMedusaPresetHand('nero', 2).map((c, idx) =>
    idx < 3 ? { ...c, ownerInstanceId: null } : c,
  );
  const resUnknown = runInteractiveHandTest(plan, formation, partyEditor, {
    ...baseConfig,
    cards: unknownHand,
  });
  assert.equal(resUnknown.evaluation?.status, 'paused_unknown');
});

test('Interactive 5-card hand tester on custom edited plan & pruneIfDefault v1 compatibility', () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[1].svtId = 100200;
  formation.slots[2].svtId = 100300;
  const partyEditor = emptyPartyEditorConfig(formation.supportSlot);

  let plan = createEmptyConditionalPlan();
  const branchId = plan.turns[0].actions[1].id;
  const caseId =
    plan.turns[0].actions[1].type === 'branch' ? plan.turns[0].actions[1].cases[0].id : '';
  plan = updateBranchCase(plan, 0, branchId, caseId, (c) => ({
    ...c,
    label: 'Slot 1 Buster >= 1',
    condition: {
      kind: 'atomic',
      subject: 'command_cards',
      attribute: 'buster',
      member: { kind: 'instance', instanceId: 'slot-1' },
      op: 'gte',
      value: 1,
    },
    actions: [
      {
        id: 'pick-custom',
        type: 'pickCards',
        slots: [
          { kind: 'np', member: { kind: 'instance', instanceId: 'slot-1' } },
          { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' }, colors: ['buster'] },
          { kind: 'auto' },
        ],
        preferences: ['left_to_right'],
      },
    ],
  }));

  const handCfg = createDefaultHandTesterConfig(formation, partyEditor, 0);
  handCfg.cards[0] = { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true };
  const result = runInteractiveHandTest(plan, formation, partyEditor, handCfg);
  assert.equal(result.ok, true);
  assert.equal(result.evaluation?.status, 'completed');
  assert.equal(result.pickedCards?.length, 3);
  assert.equal(result.pickedCards?.[0].kind, 'np');
  assert.equal(result.pickedCards?.[1].kind, 'face');

  // Verify pruneIfDefault removes fgaa_party_editor completely once conditionalBattle is cleared
  const withPlan = editPartyEditorConfig(
    {},
    (d) => { d.conditionalBattle = plan; },
    { supportSlot: 2, pruneIfDefault: true },
  );
  assert.ok(partyEditorConfigKey in withPlan);

  const cleared = editPartyEditorConfig(
    withPlan,
    (d) => { d.conditionalBattle = null; },
    { supportSlot: 2, pruneIfDefault: true },
  );
  assert.equal(partyEditorConfigKey in cleared, false);
});
