import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importFga, exportFga, decodeLibrary, updateEntry } from '../src/fgaa/battleLibrary.ts';
import { editChaldeaConfig, readChaldeaConfig } from '../src/fgaa/chaldeaConfig.ts';
import { emptyFormation } from '../src/fgaa/formation.ts';
import {
  addSupportCeCandidate,
  buildCriteriaFromSimulationSlot,
  clearSupportCeSlot,
  editPartyEditorConfig,
  emptyExtendedSupportCriteria,
  emptyPartyEditorConfig,
  evaluatePartyEditorRuntimeGuard,
  formatScorePair,
  importCompatSkillLevel,
  mapClassIdToSupportTab,
  parseScorePair,
  partyEditorConfigKey,
  readPartyEditorConfig,
  removeSupportCeCandidate,
  resolveEffectiveSupportSummary,
  setSupportCeCandidateMlb,
  setSupportCriteriaServant,
  validateExtendedSupportCriteria,
  validatePartySupportSlots,
} from '../src/fgaa/partyEditorConfig.ts';
import {
  buildWorkspaceCheckReport,
  swapPartyCraftEssences,
  swapPartyMembers,
} from '../src/fgaa/partyWorkspace.ts';
import {
  createFgaInterface,
  fgaTaskOverride,
  taskOptionKey,
  withBattleChoices,
} from '../src/fgaa/taskInterface.ts';

test('extended support schema roundtrips cleanly and preserves unknown fields without mutating legacy or v1 chaldea keys', () => {
  const base = editChaldeaConfig(
    importFga(
      JSON.stringify({
        autoskill_name: 'grand-farm',
        autoskill_cmd: 'a1',
        battle_config_server: 'Cn',
        support_mode: 'Preferred',
        support_pref_servant_list: ['Castoria'],
        support_pref_ce_list: ['BlackGrail'],
        [partyEditorConfigKey]: {
          version: 1,
          costLimit: 113,
          supportSource: 'formation',
          formationSupportCriteria: {
            ...emptyExtendedSupportCriteria({
              memberType: 'player_support',
              servantId: 105600,
              formId: 0,
              minLevel: 90,
              minNpLevel: 2,
              minSkillLevels: [6, null, 10],
              minAppendLevels: [null, null, null, null, 9],
              maxAscended: true,
              classTab: 'class',
              alsoCheckAll: true,
              alsoCheckMix: false,
              classScore: 0,
              grandScore: 10,
              grandSupport: true,
              normalCeCandidates: [
                { ceId: 9400340, requireMlb: true, recordedMlb: true, extraCeMeta: 'keep' },
                { ceId: 9400010, requireMlb: false, recordedMlb: false },
              ],
              bondCeEffect: 'np50',
              extraCeCandidates: [
                { ceId: 9401000, requireMlb: false },
                { ceId: 9402000, requireMlb: true },
              ],
              friendsOnly: true,
              friendNames: ['Alice'],
              allowStoryNpcFallback: false,
            }),
            unknownCriteriaKey: { nested: [1, 2] },
          },
          customSupportCriteria: null,
          futureTopLevel: { opaque: true },
        },
      }),
    ),
    (d) => {
      d.region = 'cn';
      d.formation = emptyFormation();
    },
  );

  const edited = editPartyEditorConfig(base, (draft) => {
    draft.costLimit = 114;
  });
  const library = updateEntry({ version: 1, entries: [{ id: 'p3', data: base }] }, 'p3', edited);
  const restored = decodeLibrary(JSON.stringify(library)).entries[0].data;
  assert.deepEqual(importFga(exportFga(restored)), edited);

  // Legacy FGA fields and v1 fgaa_chaldea remain untouched.
  assert.deepEqual(restored.support_pref_servant_list, ['Castoria']);
  assert.deepEqual(restored.support_pref_ce_list, ['BlackGrail']);
  assert.equal(readChaldeaConfig(restored).kind, 'ready');

  const state = readPartyEditorConfig(restored);
  assert.equal(state.kind, 'ready');
  if (state.kind !== 'ready') throw new Error('unreachable');
  assert.equal(state.value.costLimit, 114);
  assert.deepEqual(state.value.futureTopLevel, { opaque: true });
  assert.deepEqual(state.value.formationSupportCriteria?.unknownCriteriaKey, { nested: [1, 2] });
  assert.equal(state.value.formationSupportCriteria?.normalCeCandidates[0].extraCeMeta, 'keep');
  assert.equal(state.value.formationSupportCriteria?.classScore, 0);
  assert.equal(state.value.formationSupportCriteria?.grandScore, 10);
  assert.equal(state.value.runtimeUnsupported, true);
});

test('future versions and malformed party editor extensions remain exportable, refuse edits, and block launch', () => {
  for (const bad of [
    { version: 2, futureFeature: true },
    { version: 1, costLimit: -1 },
    { version: 1, supportSource: 'unknown_source' },
    {
      version: 1,
      supportSource: 'custom',
      customSupportCriteria: emptyExtendedSupportCriteria({ minNpLevel: 6 }),
    },
    {
      version: 1,
      supportSource: 'custom',
      customSupportCriteria: emptyExtendedSupportCriteria({ classScore: 10000 }),
    },
    {
      version: 1,
      supportSource: 'custom',
      customSupportCriteria: emptyExtendedSupportCriteria({
        normalCeCandidates: [
          { ceId: 1, requireMlb: false },
          { ceId: 1, requireMlb: true },
        ],
      }),
    },
    null,
  ]) {
    const config = importFga(
      JSON.stringify({
        autoskill_name: 'bad',
        autoskill_cmd: 'a1',
        battle_config_server: 'Cn',
        [partyEditorConfigKey]: bad,
      }),
    );
    assert.deepEqual(importFga(exportFga(config))[partyEditorConfigKey], bad);
    assert.throws(() => editPartyEditorConfig(config, (d) => { d.costLimit = 100; }));
    const guard = evaluatePartyEditorRuntimeGuard(config);
    assert.equal(guard.blocked, true);

    const library = { version: 1 as const, entries: [{ id: 'bad', data: config }] };
    const pi = withBattleChoices(createFgaInterface(), library);
    assert.throws(() =>
      fgaTaskOverride(
        {
          id: 'run',
          taskName: 'FGAA.Battle',
          enabled: true,
          expanded: true,
          optionValues: {
            [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'bad' },
          },
        },
        pi,
        undefined,
        library,
      ),
    );
  }
});

test('classScore and grandScore strictly distinguish unset (null) vs explicit 0 and parse score pairs', () => {
  assert.deepEqual(parseScorePair(''), { classScore: null, grandScore: null });
  assert.deepEqual(parseScorePair('/'), { classScore: null, grandScore: null });
  assert.deepEqual(parseScorePair('0/'), { classScore: 0, grandScore: null });
  assert.deepEqual(parseScorePair('/0'), { classScore: null, grandScore: 0 });
  assert.deepEqual(parseScorePair('0/0'), { classScore: 0, grandScore: 0 });
  assert.deepEqual(parseScorePair('50/10'), { classScore: 50, grandScore: 10 });
  assert.deepEqual(parseScorePair('9999/0'), { classScore: 9999, grandScore: 0 });
  for (const invalid of ['-1/0', '0/-1', '10000/0', '0/10000', '1/2/3', 'abc/1']) {
    assert.throws(() => parseScorePair(invalid));
  }
  assert.equal(formatScorePair(null, null), '');
  assert.equal(formatScorePair(0, null), '0/');
  assert.equal(formatScorePair(null, 0), '/0');
  assert.equal(formatScorePair(50, 10), '50/10');

  // Explicit 0 is preserved as an active v1 extended support requirement and passes through to the host runtime intact.
  const zeroScore = editPartyEditorConfig(
    { autoskill_cmd: 'a1', battle_config_server: 'Cn' },
    (d) => {
      d.supportSource = 'custom';
      d.customSupportCriteria = emptyExtendedSupportCriteria({ grandScore: 0 });
    },
  );
  const guard = evaluatePartyEditorRuntimeGuard(zeroScore);
  assert.equal(guard.blocked, false);
  assert.equal(guard.stripEditorMetadataForHost, false);
  assert.equal(guard.hostRuntimeReady, true);

  const library = { version: 1 as const, entries: [{ id: 'zero', data: zeroScore }] };
  const pi = withBattleChoices(createFgaInterface(), library);
  const snapshot = JSON.parse(
    fgaTaskOverride(
      {
        id: 'run-zero',
        taskName: 'FGAA.Battle',
        enabled: true,
        expanded: true,
        optionValues: {
          [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'zero' },
        },
      },
      pi,
      undefined,
      library,
    ),
  );
  const passedPartyEditor = snapshot[0].FGAA_Battle.custom_action_param.battleConfig[partyEditorConfigKey];
  assert.ok(passedPartyEditor);
  assert.equal(passedPartyEditor.customSupportCriteria.grandScore, 0);
  assert.equal(passedPartyEditor.customSupportCriteria.classScore, null);
});

test('clearing servant synchronously clears dependent level and form constraints while preserving scores, tab and CEs', () => {
  const initial = emptyExtendedSupportCriteria({
    memberType: 'player_support',
    servantId: 504500,
    formId: 504501,
    minLevel: 90,
    minNpLevel: 2,
    minSkillLevels: [10, 8, 10],
    minAppendLevels: [null, 10, null, null, 9],
    maxAscended: true,
    classTab: 'all',
    classScore: 30,
    grandScore: 0,
    grandSupport: true,
    normalCeCandidates: [{ ceId: 9400340, requireMlb: true }],
    bondCeEffect: 'np50',
    extraCeCandidates: [{ ceId: 9401000, requireMlb: false }],
    friendsOnly: true,
    friendNames: ['Bob'],
    allowStoryNpcFallback: true,
  });
  initial.unknownField = 'keep-me';

  const cleared = setSupportCriteriaServant(initial, null);
  assert.equal(cleared.servantId, null);
  assert.equal(cleared.formId, null);
  assert.equal(cleared.minLevel, null);
  assert.equal(cleared.minNpLevel, null);
  assert.deepEqual(cleared.minSkillLevels, [null, null, null]);
  assert.deepEqual(cleared.minAppendLevels, [null, null, null, null, null]);
  assert.equal(cleared.maxAscended, null);

  // Independent criteria and unknown fields are preserved.
  assert.equal(cleared.classTab, 'all');
  assert.equal(cleared.classScore, 30);
  assert.equal(cleared.grandScore, 0);
  assert.equal(cleared.grandSupport, true);
  assert.deepEqual(cleared.normalCeCandidates, [{ ceId: 9400340, requireMlb: true }]);
  assert.equal(cleared.bondCeEffect, 'np50');
  assert.deepEqual(cleared.extraCeCandidates, [{ ceId: 9401000, requireMlb: false }]);
  assert.equal(cleared.friendsOnly, true);
  assert.deepEqual(cleared.friendNames, ['Bob']);
  assert.equal(cleared.allowStoryNpcFallback, true);
  assert.equal(cleared.unknownField, 'keep-me');
  assert.deepEqual(validateExtendedSupportCriteria(cleared), []);

  // Clearing servant when classTab='class' resets classTab to 'current'.
  const fromClassTab = setSupportCriteriaServant(
    emptyExtendedSupportCriteria({ servantId: 504500, classTab: 'class', alsoCheckAll: true }),
    null,
  );
  assert.equal(fromClassTab.classTab, 'current');
  assert.equal(fromClassTab.alsoCheckAll, false);

  // Direct semantic validation catches dependent constraints left without servantId.
  const invalidDependent = emptyExtendedSupportCriteria({
    servantId: null,
    minLevel: 90,
    classTab: 'class',
  });
  const codes = validateExtendedSupportCriteria(invalidDependent).map((i) => i.code);
  assert.ok(codes.includes('dependent_constraint_without_servant'));
  assert.ok(codes.includes('class_tab_requires_servant'));
});

test('grand support CE candidates enforce 1..3 unique limit, per-candidate MLB, primary promotion, and independent slot clearing', () => {
  let normal = addSupportCeCandidate([], { ceId: 100, requireMlb: true });
  normal = addSupportCeCandidate(normal, { ceId: 200, requireMlb: false, recordedMlb: false });
  normal = addSupportCeCandidate(normal, { ceId: 300, requireMlb: false });
  assert.throws(() => addSupportCeCandidate(normal, { ceId: 200, requireMlb: true }), /duplicate/);
  assert.throws(() => addSupportCeCandidate(normal, { ceId: 400, requireMlb: false }), /too_many/);

  normal = setSupportCeCandidateMlb(normal, 200, true);
  assert.equal(normal[1].requireMlb, true);
  assert.equal(normal[0].requireMlb, true);
  assert.equal(normal[2].requireMlb, false);

  // Removing primary promotes index 1 -> index 0 in order.
  normal = removeSupportCeCandidate(normal, 100);
  assert.deepEqual(normal.map((c) => c.ceId), [200, 300]);

  const criteria = emptyExtendedSupportCriteria({
    grandSupport: true,
    normalCeCandidates: normal,
    bondCeEffect: 'np50',
    extraCeCandidates: [{ ceId: 900, requireMlb: false }],
  });
  const clearedNormal = clearSupportCeSlot(criteria, 'normal');
  assert.deepEqual(clearedNormal.normalCeCandidates, []);
  assert.equal(clearedNormal.bondCeEffect, 'np50');
  assert.deepEqual(clearedNormal.extraCeCandidates, [{ ceId: 900, requireMlb: false }]);

  const clearedExtra = clearSupportCeSlot(criteria, 'extra');
  assert.deepEqual(clearedExtra.normalCeCandidates, normal);
  assert.equal(clearedExtra.bondCeEffect, 'np50');
  assert.deepEqual(clearedExtra.extraCeCandidates, []);
});

test('source switching never merges residual fields, and editor-only metadata strips cleanly while unsupported conditions block launch', () => {
  const config = editPartyEditorConfig(
    {
      autoskill_name: 'demo',
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      support_mode: 'Preferred',
      support_pref_servant_list: ['LegacyServant'],
    },
    (d) => {
      d.costLimit = 113;
      d.supportSource = 'legacy';
      d.formationSupportCriteria = emptyExtendedSupportCriteria({
        servantId: 504500,
        minLevel: 100,
      });
      d.customSupportCriteria = emptyExtendedSupportCriteria({
        classScore: 40,
      });
    },
  );

  // Source = legacy: effective summary shows ONLY legacy, no residual formation/custom fields, and launch succeeds with editor metadata stripped.
  const legacyEff = resolveEffectiveSupportSummary(config);
  assert.equal(legacyEff.source, 'legacy');
  assert.equal(legacyEff.activeCriteria, null);
  assert.equal(legacyEff.requiresExtendedRuntime, false);
  assert.deepEqual(legacyEff.legacySummary?.servants, ['LegacyServant']);

  const guardLegacy = evaluatePartyEditorRuntimeGuard(config);
  assert.equal(guardLegacy.blocked, false);
  assert.equal(guardLegacy.stripEditorMetadataForHost, true);

  const library = { version: 1 as const, entries: [{ id: 'demo', data: config }] };
  const pi = withBattleChoices(createFgaInterface(), library);
  const snapshot = JSON.parse(
    fgaTaskOverride(
      {
        id: 't1',
        taskName: 'FGAA.Battle',
        enabled: true,
        expanded: true,
        optionValues: {
          [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'demo' },
        },
      },
      pi,
      undefined,
      library,
    ),
  );
  assert.equal(partyEditorConfigKey in snapshot[0].FGAA_Battle.custom_action_param.battleConfig, false);
  // Library entry itself was not mutated.
  assert.equal(readPartyEditorConfig(config).kind, 'ready');

  // Switch source to custom: shows ONLY custom (classScore 40), does NOT inherit servantId 504500 from formation,
  // and passes through intact to the Phase 3 host runtime!
  const customConfig = editPartyEditorConfig(config, (d) => {
    d.supportSource = 'custom';
  });
  const customEff = resolveEffectiveSupportSummary(customConfig);
  assert.equal(customEff.source, 'custom');
  assert.equal(customEff.activeCriteria?.servantId, null);
  assert.equal(customEff.activeCriteria?.classScore, 40);
  assert.equal(customEff.requiresExtendedRuntime, true);
  assert.deepEqual(customEff.unsupportedReasons, []);

  const customGuard = evaluatePartyEditorRuntimeGuard(customConfig);
  assert.equal(customGuard.blocked, false);
  assert.equal(customGuard.stripEditorMetadataForHost, false);
  assert.equal(customGuard.hostRuntimeReady, true);

  const customLib = { version: 1 as const, entries: [{ id: 'custom-demo', data: customConfig }] };
  const customPi = withBattleChoices(createFgaInterface(), customLib);
  const customSnap = JSON.parse(
    fgaTaskOverride(
      {
        id: 't-custom',
        taskName: 'FGAA.Battle',
        enabled: true,
        expanded: true,
        optionValues: {
          [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'custom-demo' },
        },
      },
      customPi,
      undefined,
      customLib,
    ),
  );
  assert.equal(
    customSnap[0].FGAA_Battle.custom_action_param.battleConfig[partyEditorConfigKey].supportSource,
    'custom',
  );
  assert.equal(
    customSnap[0].FGAA_Battle.custom_action_param.battleConfig[partyEditorConfigKey].customSupportCriteria.classScore,
    40,
  );

  // Malformed conditional battle hook remains strictly blocked.
  const condConfig = editPartyEditorConfig(
    { autoskill_cmd: 'a1', battle_config_server: 'Cn' },
    (d) => {
      d.conditionalBattle = { version: 1, nodes: [] };
    },
  );
  const condGuard = evaluatePartyEditorRuntimeGuard(condConfig);
  assert.equal(condGuard.blocked, true);
  assert.ok(condGuard.reasons.some((r) => r.startsWith('conditional_battle_invalid_shape:')));
});

test('compatibility helpers, simulation diff preview, pruning defaults, class tab mapping, and support slot validation work', () => {
  assert.equal(importCompatSkillLevel(0), null);
  assert.equal(importCompatSkillLevel(null), null);
  assert.equal(importCompatSkillLevel(10), 10);
  assert.throws(() => importCompatSkillLevel(11));

  const formation = emptyFormation();
  formation.slots[2].svtId = 504500;
  formation.slots[2].lv = 90;
  formation.slots[2].tdLv = 2;
  formation.slots[2].skillLvs = [10, 10, 10];
  formation.slots[2].appendLvs = [0, 10, 0, 0, 0];
  formation.slots[2].limitCount = 4;
  formation.slots[2].ceId = 9400340;
  formation.slots[2].ceLimitBreak = true;

  const current = emptyExtendedSupportCriteria();
  const preview = buildCriteriaFromSimulationSlot(formation.slots[2], current);
  assert.equal(current.servantId, null); // Input not mutated.
  assert.equal(preview.next.servantId, 504500);
  assert.equal(preview.next.minLevel, 90);
  assert.equal(preview.next.minNpLevel, 2);
  assert.deepEqual(preview.next.minSkillLevels, [10, 10, 10]);
  assert.deepEqual(preview.next.minAppendLevels, [null, 10, null, null, null]);
  assert.equal(preview.next.maxAscended, true);
  assert.deepEqual(preview.next.normalCeCandidates, [
    { ceId: 9400340, requireMlb: true, recordedMlb: true },
  ]);
  assert.ok(preview.diffs.length > 0);

  // Pruning default config keeps v1 FgaConfig completely free of fgaa_party_editor.
  const pruned = editPartyEditorConfig(
    { autoskill_cmd: 'a1' },
    () => {},
    { supportSlot: 2, pruneIfDefault: true },
  );
  assert.equal(partyEditorConfigKey in pruned, false);

  // Extra class mapping.
  assert.equal(mapClassIdToSupportTab(1), 'saber');
  assert.equal(mapClassIdToSupportTab(5), 'caster');
  assert.equal(mapClassIdToSupportTab(9), 'extra'); // Ruler
  assert.equal(mapClassIdToSupportTab(28), 'extra'); // Pretender
  assert.equal(mapClassIdToSupportTab(999), 'unknown');

  // Support slot uniqueness validation + agreement between resolveEffectiveSupportSummary and evaluatePartyEditorRuntimeGuard.
  assert.deepEqual(validatePartySupportSlots(formation, null), []);
  const multiSupport = editPartyEditorConfig(
    editChaldeaConfig({ autoskill_cmd: 'a1', battle_config_server: 'Cn' }, (d) => {
      d.region = 'cn';
      d.formation = formation;
    }),
    (d) => {
      d.supportSource = 'custom';
      d.customSupportCriteria = emptyExtendedSupportCriteria({ servantId: 504500, classTab: 'class' });
      d.slots![0].memberType = 'player_support';
      d.slots![2].memberType = 'story_npc';
    },
  );
  const multiState = readPartyEditorConfig(multiSupport);
  assert.equal(multiState.kind, 'ready');
  if (multiState.kind !== 'ready') throw new Error('unreachable');
  assert.ok(
    validatePartySupportSlots(formation, multiState.value).some(
      (i) => i.code === 'multiple_support_slots',
    ),
  );
  const multiGuard = evaluatePartyEditorRuntimeGuard(multiSupport);
  const multiSummary = resolveEffectiveSupportSummary(multiSupport);
  assert.equal(multiGuard.blocked, true);
  assert.ok(multiGuard.reasons.includes('party_support_slot_invalid:multiple_support_slots'));
  assert.ok(multiSummary.unsupportedReasons.includes('party_support_slot_invalid:multiple_support_slots'));

  // Legacy supportSource + valid P0 conditionalBattle sets hostRuntimeReady=true, while legacy + P2 sets blocked=true.
  const legacyValidP0 = editPartyEditorConfig(
    { autoskill_cmd: 'a1', battle_config_server: 'Cn' },
    (d) => {
      d.supportSource = 'legacy';
      d.conditionalBattle = {
        version: 1,
        turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'sk1', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 1 }] }],
      };
    },
  );
  const legacyP0Guard = evaluatePartyEditorRuntimeGuard(legacyValidP0);
  assert.equal(legacyP0Guard.blocked, false);
  assert.equal(legacyP0Guard.hostRuntimeReady, true);
  assert.equal(legacyP0Guard.stripEditorMetadataForHost, false);
});

test('unknown keys on v1 fgaa_party_editor or slots block launch instead of being silently stripped', () => {
  const unknownTopLevel = importFga(
    JSON.stringify({
      autoskill_name: 'future-key',
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      [partyEditorConfigKey]: {
        version: 1,
        supportSource: 'legacy',
        futurePhase3Rule: { enabled: true },
      },
    }),
  );
  const topGuard = evaluatePartyEditorRuntimeGuard(unknownTopLevel);
  assert.equal(topGuard.blocked, true);
  assert.equal(topGuard.stripEditorMetadataForHost, false);
  assert.ok(topGuard.reasons.includes('unknown_party_editor_fields_unsupported'));

  const library = { version: 1 as const, entries: [{ id: 'fk', data: unknownTopLevel }] };
  const pi = withBattleChoices(createFgaInterface(), library);
  assert.throws(() =>
    fgaTaskOverride(
      {
        id: 'run-fk',
        taskName: 'FGAA.Battle',
        enabled: true,
        expanded: true,
        optionValues: {
          [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'fk' },
        },
      },
      pi,
      undefined,
      library,
    ),
  );

  const unknownSlotKey = importFga(
    JSON.stringify({
      autoskill_name: 'future-slot-key',
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      [partyEditorConfigKey]: {
        version: 1,
        supportSource: 'legacy',
        slots: Array.from({ length: 6 }, (_, i) => ({
          instanceId: `slot-${i + 1}`,
          memberType: i === 2 ? 'player_support' : 'own',
          ...(i === 0 ? { futureSlotConstraint: true } : {}),
        })),
      },
    }),
  );
  const slotGuard = evaluatePartyEditorRuntimeGuard(unknownSlotKey);
  assert.equal(slotGuard.blocked, true);
  assert.equal(slotGuard.stripEditorMetadataForHost, false);
  assert.ok(slotGuard.reasons.includes('unknown_party_slot_fields_unsupported'));

  // Unknown nested key on criteria or CE candidate also blocks launch.
  const unknownCriteriaKey = importFga(
    JSON.stringify({
      autoskill_name: 'future-criteria-key',
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      [partyEditorConfigKey]: {
        version: 1,
        supportSource: 'custom',
        customSupportCriteria: {
          ...emptyExtendedSupportCriteria({ servantId: 105600, classTab: 'class' }),
          futureCriteriaFlag: true,
        },
      },
    }),
  );
  const critGuard = evaluatePartyEditorRuntimeGuard(unknownCriteriaKey);
  assert.equal(critGuard.blocked, true);
  assert.equal(critGuard.stripEditorMetadataForHost, false);
  assert.ok(critGuard.reasons.includes('unknown_support_criteria_fields_unsupported'));
});

test('buildCriteriaFromSimulationSlot reports diffs when only CE candidates or bondCeEffect differ', () => {
  const formation = emptyFormation();
  formation.slots[2].svtId = 105600;
  formation.slots[2].lv = 90;
  formation.slots[2].tdLv = 2;
  formation.slots[2].skillLvs = [10, 10, 10];
  formation.slots[2].appendLvs = [0, 10, 0, 0, 0];
  formation.slots[2].limitCount = 4;
  formation.slots[2].grandSvt = true;
  formation.slots[2].grandBondEquipSkillChange = true;
  formation.slots[2].ceId = 9400340;
  formation.slots[2].ceLimitBreak = true;
  formation.slots[2].rewardEquip = { id: 9401000, level: 80, limitBreak: false };

  const current = emptyExtendedSupportCriteria({
    servantId: 105600,
    minLevel: 90,
    minNpLevel: 2,
    minSkillLevels: [10, 10, 10],
    minAppendLevels: [null, 10, null, null, null],
    maxAscended: true,
    grandSupport: true,
    bondCeEffect: 'original',
    normalCeCandidates: [{ ceId: 9400010, requireMlb: false }],
    extraCeCandidates: [],
  });

  const preview = buildCriteriaFromSimulationSlot(formation.slots[2], current);
  const diffFields = preview.diffs.map((d) => d.field);
  assert.deepEqual(diffFields, ['normalCeCandidates', 'bondCeEffect', 'extraCeCandidates']);
  assert.equal(preview.diffs[0].before, '9400010');
  assert.equal(preview.diffs[0].after, '9400340:MLB');
  assert.equal(preview.diffs[1].before, 'original');
  assert.equal(preview.diffs[1].after, 'np50');
  assert.equal(preview.diffs[2].before, null);
  assert.equal(preview.diffs[2].after, '9401000');
});

test('workspace drag swaps distinguish full member vs CE-only swaps and enforce multi-candidate and bond-slot guards', () => {
  const formation = emptyFormation();
  formation.supportSlot = 2;
  formation.slots[0].svtId = 504500;
  formation.slots[0].ceId = 9400340;
  formation.slots[0].ceLv = 100;
  formation.slots[0].ceLimitBreak = true;
  formation.slots[1].svtId = 406000;
  formation.slots[1].ceId = 9400010;
  formation.slots[1].ceLv = 20;
  formation.slots[1].ceLimitBreak = false;
  formation.slots[2].svtId = 105600;
  formation.slots[2].ceId = 9400500;

  const editor = emptyPartyEditorConfig(2);

  // Full member swap moves servant, CE, supportSlot, instanceId, and memberType together.
  const memberSwapped = swapPartyMembers(formation, editor, 0, 2);
  assert.equal(memberSwapped.ok, true);
  if (!memberSwapped.ok) throw new Error('unreachable');
  assert.equal(memberSwapped.formation.supportSlot, 0);
  assert.equal(memberSwapped.formation.slots[0].svtId, 105600);
  assert.equal(memberSwapped.formation.slots[2].svtId, 504500);
  assert.equal(memberSwapped.partyEditor.slots![0].instanceId, 'slot-3');
  assert.equal(memberSwapped.partyEditor.slots![0].memberType, 'player_support');

  // CE-only swap between two own slots swaps ONLY ceId/ceLv/ceLimitBreak, leaving servants untouched.
  const ceSwapped = swapPartyCraftEssences(formation, editor, 0, 1);
  assert.equal(ceSwapped.ok, true);
  if (!ceSwapped.ok) throw new Error('unreachable');
  assert.equal(ceSwapped.formation.slots[0].svtId, 504500);
  assert.equal(ceSwapped.formation.slots[0].ceId, 9400010);
  assert.equal(ceSwapped.formation.slots[0].ceLv, 20);
  assert.equal(ceSwapped.formation.slots[0].ceLimitBreak, false);
  assert.equal(ceSwapped.formation.slots[1].svtId, 406000);
  assert.equal(ceSwapped.formation.slots[1].ceId, 9400340);
  assert.equal(ceSwapped.formation.slots[1].ceLv, 100);
  assert.equal(ceSwapped.formation.slots[1].ceLimitBreak, true);

  // Bond-effect slot cannot be swapped.
  const bondBlocked = swapPartyCraftEssences(formation, editor, 0, 2, { toEquipSlot: 'bondEffect' });
  assert.equal(bondBlocked.ok, false);
  if (bondBlocked.ok) throw new Error('unreachable');
  assert.equal(bondBlocked.reason, 'bond_effect_slot_cannot_swap');

  // Multi-candidate support CE cannot be dropped onto an own slot (no silent truncation).
  editor.supportSource = 'formation';
  editor.formationSupportCriteria = emptyExtendedSupportCriteria({
    normalCeCandidates: [
      { ceId: 9400340, requireMlb: true },
      { ceId: 9400010, requireMlb: false },
    ],
  });
  const multiBlocked = swapPartyCraftEssences(formation, editor, 2, 0);
  assert.equal(multiBlocked.ok, false);
  if (multiBlocked.ok) throw new Error('unreachable');
  assert.equal(multiBlocked.reason, 'cannot_truncate_multi_candidate_ce_onto_own_slot');

  // When supportSource === 'legacy', stale inactive formationSupportCriteria does NOT block CE swaps.
  editor.supportSource = 'legacy';
  const legacySwap = swapPartyCraftEssences(formation, editor, 2, 0);
  assert.equal(legacySwap.ok, true);
  if (!legacySwap.ok) throw new Error('unreachable');
  assert.equal(legacySwap.formation.slots[0].ceId, 9400500);
  assert.equal(legacySwap.formation.slots[2].ceId, 9400340);

  // Extra (slot 3 rewardEquip) CE swaps properly swap rewardEquip without touching normal slot-1 ceId!
  formation.slots[0].rewardEquip = { id: 901, level: 80, limitBreak: true };
  formation.slots[1].rewardEquip = { id: 902, level: 20, limitBreak: false };
  const extraSwap = swapPartyCraftEssences(formation, editor, 0, 1, {
    fromEquipSlot: 'extra',
    toEquipSlot: 'extra',
  });
  assert.equal(extraSwap.ok, true);
  if (!extraSwap.ok) throw new Error('unreachable');
  assert.equal(extraSwap.formation.slots[0].ceId, 9400340); // Normal CE untouched!
  assert.equal(extraSwap.formation.slots[1].ceId, 9400010); // Normal CE untouched!
  assert.deepEqual(extraSwap.formation.slots[0].rewardEquip, { id: 902, level: 20, limitBreak: false });
  assert.deepEqual(extraSwap.formation.slots[1].rewardEquip, { id: 901, level: 80, limitBreak: true });

  // Cross-slot normal <-> extra swap also swaps cleanly and turns null rewardEquip into null.
  formation.slots[1].rewardEquip = null;
  const crossSwap = swapPartyCraftEssences(formation, editor, 0, 1, {
    fromEquipSlot: 'normal',
    toEquipSlot: 'extra',
  });
  assert.equal(crossSwap.ok, true);
  if (!crossSwap.ok) throw new Error('unreachable');
  assert.equal(crossSwap.formation.slots[0].ceId, null);
  assert.deepEqual(crossSwap.formation.slots[1].rewardEquip, { id: 9400340, level: 100, limitBreak: true });
});

test('buildWorkspaceCheckReport aggregates COST, support guard, roster conflicts, and conditional battle issues with jump targets', () => {
  const formation = emptyFormation();
  formation.supportSlot = 2;
  formation.slots[0].svtId = 504500;
  formation.slots[0].ceId = 9400340;
  formation.slots[2].svtId = null; // Unspecified support -> simulation gap + conflict on 'g' skill!

  const editor = emptyPartyEditorConfig(2);
  editor.costLimit = 10; // Over limit (16 + 12 = 28 > 10)
  editor.supportSource = 'formation';
  editor.formationSupportCriteria = emptyExtendedSupportCriteria({ classScore: 0 });
  editor.conditionalBattle = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'p',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
            },
          },
          { id: 'dead', type: 'masterSkill', skillSlot: 1 },
        ],
      },
    ],
  };

  const report = buildWorkspaceCheckReport({
    formation,
    partyEditor: editor,
    legacyConfig: { autoskill_cmd: 'g' },
    catalog: {
      'servant:504500': { id: 504500, name: 'Castoria', originalName: 'Castoria', translated: true, aliases: [], icon: null, rarity: 5, classId: 5 },
      'craftEssence:9400340': { id: 9400340, name: 'Black Grail', originalName: 'Black Grail', translated: true, aliases: [], icon: null, rarity: 5 },
    },
  });

  const blockingCodes = new Set(report.blocking.map((i) => i.code));
  assert.ok(blockingCodes.has('runtime_unsupported_guard'));
  assert.ok(blockingCodes.has('unspecified_support_action'));
  assert.ok(blockingCodes.has('unreachable_after_pick_cards'));
  assert.ok(report.simulationGaps.some((i) => i.code === 'support_servant_unconfirmed_for_simulation'));
  assert.ok(report.warnings.some((i) => i.code === 'party_cost_over_limit'));
  assert.equal(report.cost.overflowAmount, 18);
});
