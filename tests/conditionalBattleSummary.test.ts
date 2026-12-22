import test from 'node:test';
import assert from 'node:assert/strict';
import {
  convertLinearActionsToConditionalInstructions,
  convertLinearActionsWithStats,
  createConditionalTurnFromLinear,
  findConditionalTurnFor,
  inspectConfigConditionalBattle,
  summarizeConditionalBattle,
  summarizeConditionalTurn,
  updateConfigConditionalBattle,
  upsertConditionalTurn,
} from '../src/fgaa/conditionalBattleSummary';
import {
  evaluateConditionalTurn,
  readConditionalBattlePlan,
  validateConditionalBattlePlan,
  type BattleObservationSnapshot,
  type ConditionalBattlePlan,
  type ConditionalTurnBlock,
} from '../src/fgaa/conditionalBattle';
import { buildFormationRoster } from '../src/fgaa/actionRoster';
import {
  buildMedusaSaberConditionalPlan,
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
} from '../src/fgaa/medusaFixture';
import { chaldeaConfigKey } from '../src/fgaa/chaldeaConfig';
import { emptyFormation } from '../src/fgaa/formation';
import {
  computePartyEditorUnsupportedReasons,
  defaultSlotMeta,
  emptyPartyEditorConfig,
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
  readPartyEditorConfig,
} from '../src/fgaa/partyEditorConfig';
import {
  updateEntry,
  type BattleLibrary,
  type FgaConfig,
  type JsonValue,
} from '../src/fgaa/battleLibrary';
import { parseCommand, type Action } from '../src/fgaa/skillPlan';

test('inspectConfigConditionalBattle / summarizeConditionalBattle handles null, absent, invalid, and unsupported configs safely', () => {
  assert.equal(summarizeConditionalBattle, inspectConfigConditionalBattle);

  for (const input of [null, undefined, {} as FgaConfig, { autoskill_name: 'Legacy', autoskill_cmd: 'a1,4' }]) {
    const res = inspectConfigConditionalBattle(input);
    assert.equal(res.status, 'absent');
    assert.equal(res.state, 'absent');
    assert.equal(res.plan, null);
    assert.equal(res.turnCount, 0);
    assert.equal(res.branchCount, 0);
    assert.equal(res.routeCount, 0);
    assert.equal(res.totalCardPicks, 0);
    assert.equal(res.hasFlowControl, false);
    assert.equal(res.hasCardPick, false);
    assert.equal(res.totalInstructions, 0);
    assert.equal(res.instructionCount, 0);
    assert.equal(res.hasPlayExact, false);
    assert.equal(res.errorCount, 0);
    assert.equal(res.warningCount, 0);
    assert.equal(res.liveUnsupportedCount, 0);
    assert.deepEqual(res.turnKeys, []);
    assert.equal(res.turnsByWaveTurn.size, 0);
    assert.equal(res.hostRuntimeReady, false);
    assert.equal(res.blocked, false);
    assert.deepEqual(res.turnSummaries, []);
    assert.deepEqual(res.issues, []);
  }

  // Party editor present without conditionalBattle or with null conditionalBattle -> absent
  const peNoCond: FgaConfig = {
    [partyEditorConfigKey]: { ...emptyPartyEditorConfig(), costLimit: 112 },
  };
  assert.equal(inspectConfigConditionalBattle(peNoCond).status, 'absent');

  const peNullCond: FgaConfig = {
    [partyEditorConfigKey]: { ...emptyPartyEditorConfig(), conditionalBattle: null },
  };
  const nullCondRes = inspectConfigConditionalBattle(peNullCond);
  assert.equal(nullCondRes.status, 'absent');
  assert.equal(nullCondRes.blocked, false);
  assert.equal(nullCondRes.hostRuntimeReady, false);

  // Unsupported fgaa_party_editor version
  const unsupportedPartyEditor: FgaConfig = {
    [partyEditorConfigKey]: { version: 2, conditionalBattle: { version: 1, turns: [] } },
  };
  const unsupPeRes = inspectConfigConditionalBattle(unsupportedPartyEditor);
  assert.equal(unsupPeRes.status, 'unsupported');
  assert.equal(unsupPeRes.blocked, true);
  assert.equal(unsupPeRes.plan, null);

  // Unsupported conditionalBattle version inside valid v1 fgaa_party_editor
  const unsupportedCond: FgaConfig = {
    [partyEditorConfigKey]: {
      version: 1,
      conditionalBattle: { version: 2, turns: [] },
    },
  };
  const unsupCondRes = inspectConfigConditionalBattle(unsupportedCond);
  assert.equal(unsupCondRes.status, 'unsupported');
  assert.equal(unsupCondRes.errorField, 'conditionalBattle.version');
  assert.equal(unsupCondRes.blocked, true);

  // Invalid fgaa_party_editor root
  const corruptPartyEditor: FgaConfig = {
    [partyEditorConfigKey]: 'corrupt',
  };
  const corruptPeRes = inspectConfigConditionalBattle(corruptPartyEditor);
  assert.equal(corruptPeRes.status, 'invalid');
  assert.equal(corruptPeRes.errorField, partyEditorConfigKey);
  assert.equal(corruptPeRes.blocked, true);

  // Invalid conditionalBattle type (non-object)
  const nonObjCond: FgaConfig = {
    [partyEditorConfigKey]: { version: 1, conditionalBattle: 'bad' },
  };
  const nonObjRes = inspectConfigConditionalBattle(nonObjCond);
  assert.equal(nonObjRes.status, 'invalid');
  assert.equal(nonObjRes.errorField, 'conditionalBattle');

  // Invalid conditionalBattle inner schema
  const badTurnsCond: FgaConfig = {
    [partyEditorConfigKey]: {
      version: 1,
      conditionalBattle: { version: 1, turns: 'not-an-array' as unknown as JsonValue },
    },
  };
  const badTurnsRes = inspectConfigConditionalBattle(badTurnsCond);
  assert.equal(badTurnsRes.status, 'invalid');
  assert.equal(badTurnsRes.errorField, 'turns');

  // Unrelated invalid party editor field with no conditionalBattle -> absent; with conditionalBattle -> invalid
  const unrelatedInvalid: FgaConfig = {
    [partyEditorConfigKey]: { version: 1, costLimit: -10 },
  };
  assert.equal(inspectConfigConditionalBattle(unrelatedInvalid).status, 'absent');

  const invalidWithCond: FgaConfig = {
    [partyEditorConfigKey]: {
      version: 1,
      costLimit: -10,
      conditionalBattle: buildMedusaSaberConditionalPlan(),
    },
  };
  assert.equal(inspectConfigConditionalBattle(invalidWithCond).status, 'invalid');
});

test('inspectConfigConditionalBattle summarizes Medusa Saber fixture accurately with turnsByWaveTurn & runtime flags', () => {
  const medusaConfig: FgaConfig = {
    autoskill_name: 'Medusa Saber 90++',
    [chaldeaConfigKey]: {
      version: 1,
      region: 'jp',
      formation: buildMedusaSaberFormation(),
    },
    [partyEditorConfigKey]: buildMedusaSaberPartyEditorConfig(),
  };

  const inspection = inspectConfigConditionalBattle(medusaConfig);
  assert.equal(inspection.status, 'ready');
  assert.equal(inspection.state, 'ready');
  assert.ok(inspection.plan !== null);
  assert.equal(inspection.turnCount, 1);
  assert.equal(inspection.branchCount, 3);
  assert.equal(inspection.routeCount, 2);
  assert.equal(inspection.totalCardPicks, 1);
  assert.equal(inspection.hasFlowControl, true);
  assert.equal(inspection.hasCardPick, true);
  assert.equal(inspection.totalInstructions, 31);
  assert.equal(inspection.instructionCount, 31);
  assert.equal(inspection.hasPlayExact, true);
  assert.equal(inspection.errorCount, 0);
  assert.equal(inspection.warningCount, 0);
  assert.equal(inspection.liveUnsupportedCount, 0);
  assert.equal(inspection.hostRuntimeReady, true);
  assert.equal(inspection.blocked, false);
  assert.deepEqual(inspection.turnKeys, ['W1T1']);
  assert.deepEqual(inspection.issues, []);

  const turnMeta = inspection.turnsByWaveTurn.get('1:1');
  assert.ok(turnMeta !== undefined);
  assert.equal(turnMeta.turnIndex, 0);
  assert.equal(turnMeta.turn.id, 'w1-t1-medusa');
  assert.equal(turnMeta.branchCount, 3);
  assert.equal(turnMeta.routeCount, 2);
  assert.equal(turnMeta.cardPickCount, 1);
  assert.equal(turnMeta.hasFlowControl, true);
  assert.equal(turnMeta.hasCardPick, true);
  assert.equal(turnMeta.issueCount, 0);

  assert.equal(inspection.turnSummaries.length, 1);
  assert.deepEqual(inspection.turnSummaries[0], {
    id: 'w1-t1-medusa',
    wave: 1,
    turn: 1,
    instructionCount: 31,
    forkCount: 1,
    branchCount: 3,
    routeCount: 2,
    cardPickCount: 1,
    hasFlowControl: true,
    hasCardPick: true,
    hasPlayExact: true,
    hasOrderChange: true,
    stepKinds: [
      'branch',
      'orderChange',
      'masterSkill',
      'useSkill',
      'pickCards',
    ],
  });

  // Without fgaa_chaldea / formation (and even with corrupt fgaa_chaldea), validation never crashes
  const withoutFormation: FgaConfig = {
    [chaldeaConfigKey]: 'corrupt',
    [partyEditorConfigKey]: {
      version: 1,
      conditionalBattle: buildMedusaSaberConditionalPlan(),
    },
  };
  const noFormInspection = inspectConfigConditionalBattle(withoutFormation);
  assert.equal(noFormInspection.status, 'ready');
  assert.equal(noFormInspection.turnCount, 1);
  assert.equal(noFormInspection.branchCount, 3);
  assert.equal(noFormInspection.routeCount, 2);
  assert.equal(noFormInspection.totalInstructions, 31);
  assert.equal(noFormInspection.hostRuntimeReady, true);
  assert.equal(noFormInspection.blocked, false);
  assert.deepEqual(noFormInspection.issues, []);
});

test('inspectConfigConditionalBattle tracks per-turn issues, liveUnsupportedCount, and nested instructions', () => {
  const complexTurn: ConditionalTurnBlock = {
    id: 'w2-t1',
    wave: 2,
    turn: 1,
    actions: [
      {
        id: 'sw1',
        type: 'switchTarget',
        strategy: 'slot',
        enemySlot: 2,
      },
      {
        id: 'fu1',
        type: 'followUp',
        maxTurns: 1,
        actions: [{ id: 'wt1', type: 'waitNextTurn', maxTurns: 1, cardPolicy: 'pickCards' }],
        fallbackActions: [{ id: 'fb1', type: 'assertOrPause', reason: 'limit', action: 'pause' }],
      },
      {
        id: 'br1',
        type: 'branch',
        branches: [
          {
            id: 'b1',
            label: 'Branch 1',
            actions: [
              {
                id: 'p1',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
              },
              {
                id: 'unreachable-skill',
                type: 'useSkill',
                actor: { kind: 'frontSlot', slot: 1 },
                skillSlot: 1,
              },
            ],
          },
        ],
        routes: [
          {
            id: 'r1',
            // P2 simulation-only condition -> liveUnsupportedCount === 1
            when: {
              kind: 'atomic',
              subject: 'enemy_resource',
              attribute: 'hp',
              op: 'gte',
              value: 100000,
            },
            targetBranchId: 'b1',
          },
        ],
        defaultBranchId: null,
        onUnknown: {
          policy: 'fallback',
          actions: [{ id: 'unk-skill', type: 'masterSkill', skillSlot: 2 }],
        },
      },
    ],
  };

  const summary = summarizeConditionalTurn(complexTurn);
  assert.equal(summary.cardPickCount, 1);
  assert.equal(summary.hasFlowControl, true);
  assert.equal(summary.hasCardPick, true);
  assert.equal(summary.hasPlayExact, true);
  assert.equal(summary.hasOrderChange, false);
  assert.equal(summary.forkCount, 1);
  assert.equal(summary.branchCount, 1);
  assert.equal(summary.routeCount, 1);
  // Top-level 3 + followUp actions 1 + fallbackActions 1 + case actions 2 + onUnknown 1 = 8
  assert.equal(summary.instructionCount, 8);

  const config: FgaConfig = {
    [partyEditorConfigKey]: {
      version: 1,
      conditionalBattle: { version: 1, turns: [complexTurn] },
    },
  };
  const inspection = inspectConfigConditionalBattle(config);
  assert.equal(inspection.status, 'ready');
  assert.equal(inspection.errorCount, 1);
  assert.equal(inspection.liveUnsupportedCount, 1);
  assert.equal(inspection.blocked, true);
  assert.equal(inspection.hostRuntimeReady, false);
  assert.deepEqual(inspection.turnKeys, ['W2T1']);

  const w2t1 = inspection.turnsByWaveTurn.get('2:1');
  assert.ok(w2t1 !== undefined);
  assert.equal(w2t1.issueCount, 1);
  assert.equal(w2t1.cardPickCount, 1);
  assert.equal(w2t1.hasFlowControl, true);
  assert.equal(w2t1.hasCardPick, true);

  // Verify standalone card-pick-only turn (no flow branches) vs flow-only turn (no card picks)
  const splitConfig: FgaConfig = {
    [partyEditorConfigKey]: {
      version: 1,
      conditionalBattle: {
        version: 1,
        turns: [
          {
            id: 'card-only',
            wave: 1,
            turn: 1,
            actions: [
              {
                id: 'solo-pick',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: {
                    slots: [
                      { kind: 'auto' },
                      { kind: 'auto' },
                      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
                    ],
                  },
                },
              },
            ],
          },
          {
            id: 'flow-only',
            wave: 2,
            turn: 1,
            actions: [
              {
                id: 'solo-branch',
                type: 'branch',
                branches: [
                  {
                    id: 'b-np',
                    label: 'Top up',
                    actions: [{ id: 's-topup', type: 'useSkill', actor: { kind: 'frontSlot', slot: 2 }, skillSlot: 1 }],
                  },
                ],
                routes: [
                  {
                    id: 'r-np',
                    when: {
                      kind: 'atomic',
                      subject: 'np',
                      attribute: 'memberNpUsable',
                      member: { kind: 'frontSlot', slot: 1 },
                      op: 'eq',
                      value: false,
                    },
                    targetBranchId: 'b-np',
                  },
                ],
                defaultBranchId: null,
              },
            ],
          },
        ],
      },
    },
  };
  const splitInsp = inspectConfigConditionalBattle(splitConfig);
  assert.equal(splitInsp.totalCardPicks, 1);
  assert.equal(splitInsp.hasFlowControl, true);
  assert.equal(splitInsp.hasCardPick, true);
  assert.equal(splitInsp.turnsByWaveTurn.get('1:1')?.hasFlowControl, false);
  assert.equal(splitInsp.turnsByWaveTurn.get('1:1')?.hasCardPick, true);
  assert.equal(splitInsp.turnsByWaveTurn.get('1:1')?.cardPickCount, 1);
  assert.equal(splitInsp.turnsByWaveTurn.get('2:1')?.hasFlowControl, true);
  assert.equal(splitInsp.turnsByWaveTurn.get('2:1')?.hasCardPick, false);
  assert.equal(splitInsp.turnsByWaveTurn.get('2:1')?.cardPickCount, 0);
  assert.ok(
    inspection.issues.some(
      (issue) => issue.code === 'unreachable_after_pick_cards' && issue.instructionId === 'unreachable-skill',
    ),
  );
});

test('findConditionalTurnFor locates turns by 1-based wave and turn', () => {
  assert.equal(findConditionalTurnFor(null, 1, 1), null);
  assert.equal(findConditionalTurnFor(undefined, 1, 1), null);

  const plan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      { id: 't-1-1', wave: 1, turn: 1, actions: [] },
      { id: 't-2-1', wave: 2, turn: 1, actions: [] },
      { id: 't-3-2', wave: 3, turn: 2, actions: [] },
    ],
  };

  assert.equal(findConditionalTurnFor(plan, 0, 1), null);
  assert.equal(findConditionalTurnFor(plan, 1, 0), null);
  assert.equal(findConditionalTurnFor(plan, 1.5, 1), null);
  assert.equal(findConditionalTurnFor(plan, 2, 2), null);

  const hit = findConditionalTurnFor(plan, 3, 2);
  assert.ok(hit !== null);
  assert.equal(hit.turnIndex, 2);
  assert.equal(hit.turn.id, 't-3-2');
});

test('updateConfigConditionalBattle returns BattleStore shallow-merge patch and preserves other fields on set/clear round-trip', () => {
  const medusaPlan = buildMedusaSaberConditionalPlan();
  const baseConfig: FgaConfig = {
    autoskill_name: 'Roundtrip Test',
    autoskill_cmd: 'a1b2,4,#,c3,5',
    custom_legacy_flag: true,
  };

  // 1. Clearing null when fgaa_party_editor is already absent is a clean empty patch no-op
  assert.deepEqual(updateConfigConditionalBattle(baseConfig, null), {});

  // 2. Set plan via BattleStore updateEntry shallow-merge
  let library: BattleLibrary = {
    version: 1,
    entries: [{ id: 'battle-1', data: baseConfig }],
  };
  const setPatch = updateConfigConditionalBattle(library.entries[0].data, medusaPlan);
  assert.deepEqual(Object.keys(setPatch), [partyEditorConfigKey]);
  assert.equal(partyEditorConfigKey in baseConfig, false, 'source config must not be mutated');

  library = updateEntry(library, 'battle-1', setPatch);
  const afterSet = library.entries[0].data;
  assert.equal(afterSet.autoskill_cmd, 'a1b2,4,#,c3,5');
  assert.equal(afterSet.custom_legacy_flag, true);
  assert.equal(inspectConfigConditionalBattle(afterSet).status, 'ready');
  assert.equal(inspectConfigConditionalBattle(afterSet).turnCount, 1);
  assert.equal(evaluatePartyEditorRuntimeGuard(afterSet).blocked, false);
  assert.equal(evaluatePartyEditorRuntimeGuard(afterSet).hostRuntimeReady, true);

  // 3. Clear plan to null through BattleStore updateEntry shallow-merge (pruneIfDefault: false!)
  const clearPatch = updateConfigConditionalBattle(afterSet, null);
  assert.deepEqual(Object.keys(clearPatch), [partyEditorConfigKey]);
  library = updateEntry(library, 'battle-1', clearPatch);
  const afterClear = library.entries[0].data;
  assert.equal(inspectConfigConditionalBattle(afterClear).status, 'absent');
  assert.equal(afterClear.autoskill_cmd, 'a1b2,4,#,c3,5');
  assert.equal(afterClear.custom_legacy_flag, true);

  const guardAfterClear = evaluatePartyEditorRuntimeGuard(afterClear);
  assert.equal(guardAfterClear.blocked, false);
  assert.equal(guardAfterClear.hostRuntimeReady, false);
  assert.equal(guardAfterClear.stripEditorMetadataForHost, true);

  // 4. Preserve other fgaa_party_editor fields (costLimit, supportSource, slots, formationSupportCriteria) when clearing
  const richConfig: FgaConfig = {
    autoskill_name: 'Rich Medusa',
    autoskill_cmd: 'a1,4',
    [chaldeaConfigKey]: {
      version: 1,
      region: 'jp',
      formation: buildMedusaSaberFormation(),
    },
    [partyEditorConfigKey]: {
      ...buildMedusaSaberPartyEditorConfig(),
      costLimit: 113,
      slots: defaultSlotMeta(3).map((s, idx) =>
        idx === 0 ? { ...s, instanceId: 'yamanami-custom' } : s,
      ),
    },
  };
  const richClearPatch = updateConfigConditionalBattle(richConfig, null);
  const richUpdated = updateEntry(
    { version: 1, entries: [{ id: 'rich', data: richConfig }] },
    'rich',
    richClearPatch,
  ).entries[0].data;
  const richPeState = readPartyEditorConfig(richUpdated);
  assert.equal(richPeState.kind, 'ready');
  if (richPeState.kind === 'ready') {
    assert.equal(richPeState.value.conditionalBattle, null);
    assert.equal(richPeState.value.costLimit, 113);
    assert.equal(richPeState.value.supportSource, 'formation');
    assert.equal(richPeState.value.slots?.[0].instanceId, 'yamanami-custom');
    assert.ok(richPeState.value.formationSupportCriteria !== null);
  }
  assert.equal(richUpdated.autoskill_cmd, 'a1,4');
  assert.equal(inspectConfigConditionalBattle(richUpdated).status, 'absent');

  // 5. Supports draft-updater callback overload
  const callbackPatch = updateConfigConditionalBattle(richUpdated, (draft) => {
    draft.costLimit = 115;
    draft.conditionalBattle = medusaPlan;
  });
  const afterCb = updateEntry(
    { version: 1, entries: [{ id: 'rich', data: richUpdated }] },
    'rich',
    callbackPatch,
  ).entries[0].data;
  const cbPe = readPartyEditorConfig(afterCb);
  assert.equal(cbPe.kind, 'ready');
  if (cbPe.kind === 'ready') {
    assert.equal(cbPe.value.costLimit, 115);
  }
  assert.equal(inspectConfigConditionalBattle(afterCb).status, 'ready');

  // 6. Invalid fgaa_party_editor throws rather than silently clobbering
  assert.throws(
    () => updateConfigConditionalBattle({ [partyEditorConfigKey]: 'corrupt' }, medusaPlan),
    /partyEditorConfig:invalid/,
  );
});

test('convertLinearActionsToConditionalInstructions & convertLinearActionsWithStats convert FGA actions cleanly', () => {
  // Single turn (no commas): servant skills (plain, targeted, choice, multi), master skills,
  // command spell (omitted & counted), enemy target, order change, and attack with cardsBeforeNP + NP.
  const [[actions]] = parseCommand('ab2d[Ch2B]e(3[Ch3A])jk1o2t2x215n2');
  const { instructions, skippedCommandSpells } = convertLinearActionsWithStats(actions, {
    idPrefix: 'imp',
  });
  assert.equal(skippedCommandSpells, 1);
  assert.deepEqual(
    convertLinearActionsToConditionalInstructions(actions, { idPrefix: 'imp' }),
    instructions,
  );

  assert.equal(instructions.length, 9);
  assert.deepEqual(instructions[0], {
    id: 'imp-1',
    type: 'useSkill',
    actor: { kind: 'frontSlot', slot: 1 },
    skillSlot: 1,
  });
  assert.deepEqual(instructions[1], {
    id: 'imp-2',
    type: 'useSkill',
    actor: { kind: 'frontSlot', slot: 1 },
    skillSlot: 2,
    target: { kind: 'frontSlot', slot: 2 },
  });
  assert.deepEqual(instructions[2], {
    id: 'imp-3',
    type: 'useSkill',
    actor: { kind: 'frontSlot', slot: 2 },
    skillSlot: 1,
    choice: 'Ch2B',
  });
  assert.deepEqual(instructions[3], {
    id: 'imp-4',
    type: 'useSkill',
    actor: { kind: 'frontSlot', slot: 2 },
    skillSlot: 2,
    target: { kind: 'frontSlot', slot: 3 },
    choice: 'Ch3A',
  });
  assert.deepEqual(instructions[4], {
    id: 'imp-5',
    type: 'masterSkill',
    skillSlot: 1,
  });
  assert.deepEqual(instructions[5], {
    id: 'imp-6',
    type: 'masterSkill',
    skillSlot: 2,
    target: { kind: 'frontSlot', slot: 1 },
  });
  assert.deepEqual(instructions[6], {
    id: 'imp-7',
    type: 'switchTarget',
    strategy: 'slot',
    enemySlot: 2,
  });
  assert.deepEqual(instructions[7], {
    id: 'imp-8',
    type: 'orderChange',
    starting: { kind: 'frontSlot', slot: 2 },
    sub: { kind: 'instance', instanceId: 'slot-4' },
  });
  assert.deepEqual(instructions[8], {
    id: 'imp-9',
    type: 'pickCards',
    rules: [],
    defaultPick: {
      kind: 'pick',
      pick: {
        slots: [
          { kind: 'auto' },
          { kind: 'auto' },
          { kind: 'np', member: { kind: 'frontSlot', slot: 2 } },
        ],
        preferences: ['left_to_right'],
      },
    },
  });

  // Verify the converted instructions produce a 100% schema-valid, static-valid, live-ready plan
  const plan: ConditionalBattlePlan = {
    version: 1,
    turns: [{ id: 'w1-t1', wave: 1, turn: 1, actions: instructions }],
  };
  assert.equal(readConditionalBattlePlan(plan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(plan), []);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: plan }),
    [],
  );

  // Additional attack permutations & custom slotMeta for orderChange
  const customSlots = defaultSlotMeta(2).map((s, idx) =>
    idx === 5 ? { ...s, instanceId: 'oberon-slot-6' } : s,
  );
  const attackCases: Action[] = [
    { type: 'orderChange', starting: '3', sub: '3' },
    { type: 'attack', nps: [], cardsBeforeNP: 0 },
    { type: 'attack', nps: ['6', '4'], cardsBeforeNP: 1 },
    { type: 'attack', nps: ['4', '5', '6'], cardsBeforeNP: 0 },
  ];
  const convertedExtra = convertLinearActionsToConditionalInstructions(attackCases, {
    idPrefix: 'atk',
    slotMeta: customSlots,
  });
  assert.deepEqual(convertedExtra[0], {
    id: 'atk-1',
    type: 'orderChange',
    starting: { kind: 'frontSlot', slot: 3 },
    sub: { kind: 'instance', instanceId: 'oberon-slot-6' },
  });
  assert.equal(convertedExtra[1].type, 'pickCards');
  if (convertedExtra[1].type === 'pickCards' && convertedExtra[1].defaultPick.kind === 'pick') {
    assert.deepEqual(convertedExtra[1].defaultPick.pick.slots, [
      { kind: 'auto' },
      { kind: 'auto' },
      { kind: 'auto' },
    ]);
  }
  assert.equal(convertedExtra[2].type, 'pickCards');
  if (convertedExtra[2].type === 'pickCards' && convertedExtra[2].defaultPick.kind === 'pick') {
    assert.deepEqual(convertedExtra[2].defaultPick.pick.slots, [
      { kind: 'auto' },
      { kind: 'np', member: { kind: 'frontSlot', slot: 3 } },
      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
    ]);
  }
  assert.equal(convertedExtra[3].type, 'pickCards');
  if (convertedExtra[3].type === 'pickCards' && convertedExtra[3].defaultPick.kind === 'pick') {
    assert.deepEqual(convertedExtra[3].defaultPick.pick.slots, [
      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
      { kind: 'np', member: { kind: 'frontSlot', slot: 2 } },
      { kind: 'np', member: { kind: 'frontSlot', slot: 3 } },
    ]);
  }
});

test('createConditionalTurnFromLinear & upsertConditionalTurn omit manual readState and remain 100% evaluator/validator-clean', () => {
  // 1. Starter template when plan is null and no actions given -> clean branch + pickCards, NO manual readState
  const starter = createConditionalTurnFromLinear(null, 2, 1);
  assert.equal(starter.turnIndex, 0);
  assert.equal(starter.plan.turns.length, 1);
  assert.equal(starter.plan.turns[0].wave, 2);
  assert.equal(starter.plan.turns[0].turn, 1);
  assert.equal(starter.plan.turns[0].actions[0].type, 'branch');
  assert.equal(readConditionalBattlePlan(starter.plan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(starter.plan), []);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: starter.plan }),
    [],
  );

  // Confirm evaluateConditionalTurn evaluates a readState-free branch cleanly against observed hand cards!
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[1].svtId = 100200;
  formation.slots[2].svtId = 100300;
  const obs: BattleObservationSnapshot = {
    progress: {
      totalTurn: 1,
      waveTurn: 1,
      wave: 2,
      justChangedWave: false,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    roster: buildFormationRoster(formation),
    orderChanged: false,
    cards: [
      { position: 0, ownerInstanceId: 'slot-1', color: 'arts', usable: true },
      { position: 1, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
      { position: 2, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
      { position: 3, ownerInstanceId: 'slot-2', color: 'arts', usable: true },
      { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
    ],
    npUsable: { 'slot-1': true, 'slot-2': true, 'slot-3': true },
    executionLog: {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
  };
  const evalRes = evaluateConditionalTurn(starter.plan, 0, obs);
  assert.equal(evalRes.status, 'completed');
  assert.equal(evalRes.pickedCards?.length, 3);

  const starterSummary = summarizeConditionalTurn(starter.plan.turns[0]);
  assert.equal(starterSummary.hasPlayExact, true);
  assert.equal(starterSummary.forkCount, 1);
  assert.equal(starterSummary.branchCount, 2);
  assert.equal(starterSummary.routeCount, 1);

  // 2. Append linear-populated turn onto existing plan without mutating original
  const [[linearActions]] = parseCommand('a1i3l2t36n1');
  const appended = createConditionalTurnFromLinear(starter.plan, 3, 1, linearActions, {
    idPrefix: 'w3t1',
  });
  assert.equal(starter.plan.turns.length, 1, 'original plan must not be mutated');
  assert.equal(appended.turnIndex, 1);
  assert.equal(appended.plan.turns.length, 2);
  assert.equal(appended.plan.turns[1].wave, 3);
  assert.equal(appended.plan.turns[1].turn, 1);
  assert.equal(appended.plan.turns[1].actions.length, 5);
  assert.equal(readConditionalBattlePlan(appended.plan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(appended.plan), []);

  // 3. upsertConditionalTurn creates new turn with branch case seeded from linear actions & tracks skippedCommandSpells
  const [[cmdActions]] = parseCommand('a1o14');
  const up1 = upsertConditionalTurn(null, 1, 1, cmdActions, { idPrefix: 'u1' });
  assert.equal(up1.turnIndex, 0);
  assert.equal(up1.skippedCommandSpells, 1);
  assert.equal(up1.plan.turns[0].actions.length, 1);
  assert.equal(up1.plan.turns[0].actions[0].type, 'branch');
  if (up1.plan.turns[0].actions[0].type === 'branch') {
    assert.equal(up1.plan.turns[0].actions[0].branches.length, 2);
    assert.equal(up1.plan.turns[0].actions[0].routes.length, 1);
    assert.equal(up1.plan.turns[0].actions[0].branches[0].actions.length, 2);
  }

  // 4. upsertConditionalTurn on existing (wave, turn) with new linear actions adds a new branch target + route
  const [[secondActions]] = parseCommand('b25');
  const up2 = upsertConditionalTurn(up1.plan, 1, 1, secondActions, { idPrefix: 'u2' });
  assert.equal(up2.turnIndex, 0);
  assert.equal(up2.plan.turns.length, 1);
  assert.equal(up2.skippedCommandSpells, 0);
  if (up2.plan.turns[0].actions[0].type === 'branch') {
    assert.equal(up2.plan.turns[0].actions[0].branches.length, 3);
    assert.equal(up2.plan.turns[0].actions[0].routes.length, 2);
    assert.equal(up2.plan.turns[0].actions[0].branches[2].actions.length, 2);
  }
  assert.equal(readConditionalBattlePlan(up2.plan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(up2.plan), []);
});
