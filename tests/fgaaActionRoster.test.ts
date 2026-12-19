import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFormationSlotClear,
  analyzeOrderChangeDeletion,
  buildFormationRoster,
  resolveRosterAtCursor,
  resolveSkillPlanTimeline,
  stepKey,
  swapSlotMeta,
} from '../src/fgaa/actionRoster.ts';
import { emptyFormation } from '../src/fgaa/formation.ts';
import { defaultSlotMeta } from '../src/fgaa/partyEditorConfig.ts';
import { parseCommand } from '../src/fgaa/skillPlan.ts';

function makeDoubleCastoriaFormation() {
  const formation = emptyFormation();
  formation.supportSlot = 2; // Position 3 = Support Castoria
  formation.slots[0].svtId = 504500; // Position 1 = Own Castoria
  formation.slots[1].svtId = 100100; // Position 2 = DPS
  formation.slots[2].svtId = 504500; // Position 3 = Support Castoria (same svtId!)
  formation.slots[3].svtId = 2800100; // Position 4 = Sub Oberon
  return formation;
}

test('distinguishes own Castoria vs support Castoria by stable instanceId and tracks frontline before/after order change', () => {
  const formation = makeDoubleCastoriaFormation();
  const roster = buildFormationRoster(formation);
  assert.equal(roster.frontline[0]?.svtId, 504500);
  assert.equal(roster.frontline[0]?.isSupport, false);
  assert.equal(roster.frontline[2]?.svtId, 504500);
  assert.equal(roster.frontline[2]?.isSupport, true);
  assert.notEqual(roster.frontline[0]?.instanceId, roster.frontline[2]?.instanceId);

  // Wave 1 Turn 1: a2 (slot 1 own Castoria S1 -> slot 2), x11 (swap front 1 <-> sub 1 Oberon), a2 (slot 1 Oberon S1 -> slot 2), g2 (slot 3 support Castoria S1 -> slot 2)
  const plan = parseCommand('a2x11a2g2');
  const timeline = resolveSkillPlanTimeline(formation, plan);
  assert.deepEqual(timeline.conflicts, []);
  assert.equal(timeline.steps.length, 4);

  // Step 0 (before swap): actor is own Castoria (slot-1)
  assert.equal(timeline.steps[0].actor?.instanceId, 'slot-1');
  assert.equal(timeline.steps[0].actor?.svtId, 504500);
  assert.equal(timeline.steps[0].actor?.isSupport, false);

  // Step 1 (orderChange x11): swaps slot-1 (own Castoria) with slot-4 (Oberon)
  assert.equal(timeline.steps[1].swappedFront?.instanceId, 'slot-1');
  assert.equal(timeline.steps[1].swappedBack?.instanceId, 'slot-4');
  assert.equal(timeline.steps[1].rosterAfter.frontline[0]?.instanceId, 'slot-4');
  assert.equal(timeline.steps[1].rosterAfter.backline[0]?.instanceId, 'slot-1');

  // Step 2 (after swap): position 1 now resolves to Oberon (slot-4), NOT own Castoria!
  assert.equal(timeline.steps[2].actor?.instanceId, 'slot-4');
  assert.equal(timeline.steps[2].actor?.svtId, 2800100);

  // Step 3: position 3 is still Support Castoria (slot-3), distinct from swapped-out own Castoria (slot-1)
  assert.equal(timeline.steps[3].actor?.instanceId, 'slot-3');
  assert.equal(timeline.steps[3].actor?.isSupport, true);

  // Cursor snapshots before vs after swap
  const beforeSwap = resolveRosterAtCursor(formation, plan, { wave: 0, turn: 0, actionIndex: 1 });
  assert.equal(beforeSwap.frontline[0]?.instanceId, 'slot-1');
  const afterSwap = resolveRosterAtCursor(formation, plan, { wave: 0, turn: 0, actionIndex: 2 });
  assert.equal(afterSwap.frontline[0]?.instanceId, 'slot-4');
  const endOfTurn = resolveRosterAtCursor(formation, plan, { wave: 0, turn: 0, actionIndex: 4 });
  assert.equal(endOfTurn.frontline[0]?.instanceId, 'slot-4');
  assert.equal(endOfTurn.backline[0]?.instanceId, 'slot-1');
});

test('deleting an orderChange flags follow_member conflicts instead of silently rebinding to original servant, while follow_position keeps position semantics', () => {
  const formation = makeDoubleCastoriaFormation();
  // a2 (own Castoria S1 -> DPS), x11 (swap 1<->4), b2 (Oberon S2 -> DPS), 4 (Oberon NP)
  const plan = parseCommand('a2x11b24');

  // Under follow_member semantics, deleting x11 MUST detect conflicts on b2 and 4 (expected slot-4 Oberon, actual slot-1 own Castoria).
  const memberResult = analyzeOrderChangeDeletion(
    formation,
    plan,
    { wave: 0, turn: 0, actionIndex: 1 },
    { mode: 'follow_member' },
  );
  assert.equal(memberResult.updatedPlan[0][0].length, 3);
  assert.equal(memberResult.conflicts.length, 2);
  assert.equal(memberResult.conflicts[0].code, 'actor_mismatch_after_swap_change');
  assert.equal(memberResult.conflicts[0].expectedInstanceId, 'slot-4');
  assert.equal(memberResult.conflicts[0].actualInstanceId, 'slot-1');
  assert.equal(memberResult.conflicts[1].code, 'actor_mismatch_after_swap_change');
  assert.equal(memberResult.conflicts[1].expectedInstanceId, 'slot-4');
  assert.equal(memberResult.conflicts[1].actualInstanceId, 'slot-1');

  // Under follow_position semantics (legacy FGA), deleting x11 keeps position semantics without member mismatch conflict.
  const positionResult = analyzeOrderChangeDeletion(
    formation,
    plan,
    { wave: 0, turn: 0, actionIndex: 1 },
    { mode: 'follow_position' },
  );
  assert.deepEqual(positionResult.conflicts, []);
  assert.equal(positionResult.timeline.steps[1].actor?.instanceId, 'slot-1');

  // Multi-NP attack (x1145): deleting x11 flags conflict on swapped-in NP 4 (expected slot-4, actual slot-1) while keeping unswapped NP 5 valid.
  const multiNpPlan = parseCommand('x1145');
  const multiNpResult = analyzeOrderChangeDeletion(
    formation,
    multiNpPlan,
    { wave: 0, turn: 0, actionIndex: 0 },
    { mode: 'follow_member' },
  );
  assert.equal(multiNpResult.conflicts.length, 1);
  assert.equal(multiNpResult.conflicts[0].code, 'actor_mismatch_after_swap_change');
  assert.equal(multiNpResult.conflicts[0].frontSlot, 0);
  assert.equal(multiNpResult.conflicts[0].expectedInstanceId, 'slot-4');
  assert.equal(multiNpResult.conflicts[0].actualInstanceId, 'slot-1');
});

test('unspecified-identity support can receive targeted skills and be swapped, but cannot actively use skills, NP, or explicit face cards', () => {
  const formation = emptyFormation();
  formation.supportSlot = 2; // Position 3 = unspecified support (svtId: null)
  formation.slots[0].svtId = 504500;
  formation.slots[1].svtId = 100100;
  formation.slots[2].svtId = null; // Unspecified identity!
  formation.slots[3].svtId = 2800100;

  // Allowed: ally targets support at slot 3 (a3), swaps support out with sub 1 (x31) -> zero conflicts.
  const allowedPlan = parseCommand('a3x31');
  const allowedTimeline = resolveSkillPlanTimeline(formation, allowedPlan);
  assert.deepEqual(allowedTimeline.conflicts, []);
  assert.equal(allowedTimeline.steps[0].allyTargets[0]?.instanceId, 'slot-3');
  assert.equal(allowedTimeline.steps[1].rosterAfter.frontline[2]?.instanceId, 'slot-4');

  // Disallowed: support actively uses skill (g), NP (6), or explicit face card -> unspecified_support_action!
  const invalidPlan = parseCommand('g6');
  const invalidTimeline = resolveSkillPlanTimeline(formation, invalidPlan, {
    bindings: {
      [stepKey(0, 0, 1)]: {
        bindingMode: 'follow_position',
        explicitCards: [
          { frontSlot: 2, kind: 'arts' },
          { kind: 'auto' },
        ],
      },
    },
  });
  const codes = invalidTimeline.conflicts.map((c) => c.code);
  assert.deepEqual(codes, [
    'unspecified_support_action', // g (servant skill)
    'unspecified_support_action', // 6 (NP)
    'unspecified_support_action', // explicit face card on frontSlot 2
  ]);
});

test('supports Grand Medusa Saber swap branches and detects natural retreat and slot-clear impacts', () => {
  // From docs/phase3-conditional-battle.md: Yamanami (1), Nero Bride (2), Lanling (3), Support Medusa Saber (4)
  const formation = emptyFormation();
  formation.supportSlot = 3;
  formation.slots[0].svtId = 105400; // Yamanami
  formation.slots[1].svtId = 100600; // Nero Bride
  formation.slots[2].svtId = 103600; // Lanling
  formation.slots[3].svtId = 105600; // Grand Support Medusa Saber

  // Branch ③: h1 (Lanling S2 -> Yamanami at slot 1), x31 (swap 3<->4), j (M1), a, b, e3 (Nero S2 -> Medusa now at slot 3), g, h, i, 6 (Medusa NP at slot 3)
  const branch3 = parseCommand('h1x31jabe3ghi6');
  const timeline = resolveSkillPlanTimeline(formation, branch3);
  assert.deepEqual(timeline.conflicts, []);
  // h1 targets Yamanami (slot-1)
  assert.equal(timeline.steps[0].actor?.instanceId, 'slot-3');
  assert.equal(timeline.steps[0].allyTargets[0]?.instanceId, 'slot-1');
  // After x31, e3 targets Medusa Saber (slot-4) now at front slot 3!
  const e3Step = timeline.steps[5];
  assert.equal(e3Step.allyTargets[0]?.instanceId, 'slot-4');
  assert.equal(e3Step.allyTargets[0]?.svtId, 105600);
  // Final NP 6 belongs to Medusa Saber (slot-4)
  assert.equal(timeline.steps[timeline.steps.length - 1].npActors[0]?.instanceId, 'slot-4');

  // Natural retreat: if front slot 0 retreats after step 0, first occupied backup shifts in and retreated member cannot be referenced.
  const retreatPlan = parseCommand('a,a');
  const retreatTimeline = resolveSkillPlanTimeline(formation, retreatPlan, {
    bindings: {
      [stepKey(0, 0, 0)]: { bindingMode: 'follow_member', expectedActorInstanceId: 'slot-1', retreatFrontSlot: 0 },
      [stepKey(0, 1, 0)]: { bindingMode: 'follow_member', expectedActorInstanceId: 'slot-1' },
    },
  });
  assert.equal(retreatTimeline.steps[0].rosterAfter.frontline[0]?.instanceId, 'slot-4');
  assert.equal(retreatTimeline.steps[0].rosterAfter.retreated[0]?.instanceId, 'slot-1');
  assert.ok(retreatTimeline.conflicts.some((c) => c.code === 'member_retreated'));

  // Clearing a formation slot previews affected steps without mutating original formation.
  const impact = analyzeFormationSlotClear(formation, parseCommand('a4'), 0);
  assert.equal(formation.slots[0].svtId, 105400);
  assert.equal(impact.affectedSteps.length, 2);
  assert.ok(impact.timeline.conflicts.every((c) => c.code === 'empty_actor_slot'));

  // swapSlotMeta keeps instanceIds synced across formation slot swaps.
  const metas = defaultSlotMeta(3);
  const swapped = swapSlotMeta(metas, 0, 3);
  assert.equal(swapped[0].instanceId, 'slot-4');
  assert.equal(swapped[0].memberType, 'player_support');
  assert.equal(swapped[3].instanceId, 'slot-1');
  assert.equal(swapped[3].memberType, 'own');
});
