import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFormation, validFormation } from '../src/fgaa/formation.ts';
import {
  analyzeMysticCodeClear,
  applyFormSwitch,
  applyMysticCodeClear,
  previewFormSwitch,
  resolveDisplayedFormVersions,
  type ServantFormDescriptor,
} from '../src/fgaa/formationForms.ts';
import { buildMedusaSaberConditionalPlan, buildMedusaSaberFormation } from '../src/fgaa/medusaFixture.ts';
import { parseCommand } from '../src/fgaa/skillPlan.ts';

test('previewFormSwitch and applyFormSwitch update form atomically, preserve compatible growth/unknown fields, keep validFormation(), and respect explicit imported versions', () => {
  const mashBase: ServantFormDescriptor = {
    formId: 0,
    label: 'Mash (Base)',
    portrait: '/portraits/mash-base.png',
    rarity: 4,
    cost: 0,
    defaultLimitCount: 4,
    skillIds: [80011, 80012, 80013],
    tdId: 80019,
  };
  const mashOrtinax: ServantFormDescriptor = {
    formId: 800101,
    label: 'Mash (Ortinax)',
    portrait: '/portraits/mash-ortinax.png',
    rarity: 4,
    cost: 0,
    defaultLimitCount: 3,
    skillIds: [80021, 80022, 80023],
    tdId: 80029,
  };

  const formation = emptyFormation();
  formation.slots[0].svtId = 800100;
  formation.slots[0].lv = 80;
  formation.slots[0].tdLv = 5;
  formation.slots[0].limitCount = 4;
  formation.slots[0].ceId = 9400340;
  formation.slots[0].ceLv = 100;
  formation.slots[0].ceLimitBreak = true;
  formation.slots[0].skillLvs = [10, 10, 10];
  formation.slots[0].skillIds = [80011, 80012, 80013];
  formation.slots[0].tdId = 80019;
  formation.slots[0].futureUnknown = { keep: true };

  const preview = previewFormSwitch(formation.slots[0], mashBase, mashOrtinax);
  assert.equal(preview.offlineOnly, true);
  assert.equal(preview.hasAnyChange, true);
  assert.equal(preview.portrait.changed, true);
  assert.equal(preview.limitCount.before, 4);
  assert.equal(preview.limitCount.after, 3);
  assert.equal(preview.skills.every((s) => s.changed), true);
  assert.equal(preview.np.before, 80019);
  assert.equal(preview.np.after, 80029);

  const switched = applyFormSwitch(formation.slots[0], mashOrtinax);
  // Original untouched.
  assert.equal(formation.slots[0].transformId, null);
  assert.equal(switched.transformId, 800101);
  assert.equal(switched.limitCount, 3);
  assert.deepEqual(switched.skillIds, [80021, 80022, 80023]);
  assert.equal(switched.tdId, 80029);
  // Compatible growth, CE, identity, and unknown fields preserved!
  assert.equal(switched.svtId, 800100);
  assert.equal(switched.lv, 80);
  assert.equal(switched.ceId, 9400340);
  assert.equal(switched.ceLv, 100);
  assert.deepEqual(switched.skillLvs, [10, 10, 10]);
  assert.deepEqual(switched.futureUnknown, { keep: true });

  const nextFormation = structuredClone(formation);
  nextFormation.slots[0] = switched;
  assert.equal(validFormation(nextFormation), true);

  // Explicit imported versions take precedence on open without mutating slot.
  const importedSlot = emptyFormation().slots[0];
  importedSlot.svtId = 800100;
  importedSlot.skillIds = [99901, null, null];
  const beforeImport = structuredClone(importedSlot);
  const displayed = resolveDisplayedFormVersions(importedSlot, mashBase);
  assert.equal(displayed.usedExplicitImport, true);
  assert.equal(displayed.skillIds[0], 99901);
  assert.equal(displayed.skillIds[1], 80012);
  assert.deepEqual(importedSlot, beforeImport);
});

test('analyzeMysticCodeClear and applyMysticCodeClear strip main/extra/conditional master skills and order changes atomically with single undo and recalculated conflicts', () => {
  const formation = buildMedusaSaberFormation();
  formation.mysticCode = { id: 20, level: 10, unknownMcField: 'keep' };
  // Main plan: a (Yamanami S1), x11 (swap 1<->4 Medusa), j1 (Master S1 -> slot 1), b (Medusa S2 now at slot 1)
  const mainPlan = parseCommand('ax11j1b');
  const extraPlans = [{ label: 'Extra W1T2', plan: parseCommand('k2a') }];
  const conditionalPlan = buildMedusaSaberConditionalPlan();

  const impact = analyzeMysticCodeClear({
    formation,
    plan: mainPlan,
    extraTurnPlans: extraPlans,
    conditionalBattle: conditionalPlan,
  });
  assert.equal(impact.simulationRequiresMysticCode, true);
  assert.equal(impact.affectedMainActions.length, 2); // x11, j1
  assert.equal(impact.affectedExtraActions.length, 1); // k2
  assert.ok(impact.affectedConditionalIds.includes('b1-x21'));
  assert.ok(impact.affectedConditionalIds.includes('b1-m1'));
  assert.ok(impact.affectedConditionalIds.includes('b2-x11'));
  assert.ok(impact.affectedConditionalIds.includes('b3-x31'));
  // Removing x11 causes subsequent skill 'b' (which belonged to swapped-in slot-4 Medusa) to report actor mismatch!
  assert.ok(impact.rosterConflictsAfterRemoval.some((c) => c.code === 'actor_mismatch_after_swap_change'));

  const applied = applyMysticCodeClear({
    formation,
    plan: mainPlan,
    extraTurnPlans: extraPlans,
    conditionalBattle: conditionalPlan,
  });
  assert.equal(applied.simulationRequiresMysticCode, true);
  assert.equal(applied.after.formation.mysticCode.id, null);
  assert.equal(applied.after.formation.mysticCode.level, null);
  assert.equal(applied.after.formation.mysticCode.unknownMcField, 'keep');
  assert.equal(validFormation(applied.after.formation), true);
  // Main plan only retains servant skills a, b.
  assert.deepEqual(applied.after.plan[0][0].map((a) => a.type), ['servantSkill', 'servantSkill']);
  // Extra plan only retains servant skill a.
  assert.deepEqual(applied.after.extraTurnPlans[0].plan[0][0].map((a) => a.type), ['servantSkill']);
  // Single undo snapshot restores everything verbatim!
  assert.deepEqual(applied.before.formation, formation);
  assert.deepEqual(applied.before.plan, mainPlan);
  assert.deepEqual(applied.before.extraTurnPlans, extraPlans);
  assert.deepEqual(applied.before.conditionalBattle, conditionalPlan);
});
