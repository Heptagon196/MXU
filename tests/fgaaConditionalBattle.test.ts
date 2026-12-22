import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFormationRoster } from '../src/fgaa/actionRoster.ts';
import {
  checkConditionalPlanCapabilities,
  evaluateCondition,
  evaluateConditionalTurn,
  readConditionalBattlePlan,
  requiredHandAspectsForCondition,
  requiredHandAspectsForPickCards,
  solveCardPick,
  solveCardPickSelection,
  triAnd,
  triNot,
  triOr,
  validateConditionalBattlePlan,
  type BattleObservationSnapshot,
  type ConditionalBattlePlan,
  type PickCardsInstruction,
} from '../src/fgaa/conditionalBattle.ts';
import {
  buildMedusaSaberConditionalPlan,
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
  enumerateMedusaSaberHands,
} from '../src/fgaa/medusaFixture.ts';
import { emptyFormation } from '../src/fgaa/formation.ts';
import {
  editPartyEditorConfig,
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
} from '../src/fgaa/partyEditorConfig.ts';
import { exportFga, importFga } from '../src/fgaa/battleLibrary.ts';
import { editChaldeaConfig } from '../src/fgaa/chaldeaConfig.ts';
import {
  createFgaInterface,
  fgaTaskOverride,
  taskOptionKey,
  withBattleChoices,
} from '../src/fgaa/taskInterface.ts';

function baseObservation(): BattleObservationSnapshot {
  const formation = buildMedusaSaberFormation();
  return {
    progress: {
      totalTurn: 1,
      waveTurn: 1,
      wave: 1,
      justChangedWave: false,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    roster: buildFormationRoster(formation),
    orderChanged: false,
    cards: [
      { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true, effective: true },
      { position: 1, ownerInstanceId: 'slot-1', color: 'arts', usable: true, effective: false },
      { position: 2, ownerInstanceId: 'slot-2', color: 'quick', usable: true, effective: false, immobilized: false },
      { position: 3, ownerInstanceId: 'slot-2', color: 'arts', usable: false, immobilized: true },
      { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true, effective: false },
    ],
    npUsable: { 'slot-1': true, 'slot-2': false, 'slot-3': true, 'slot-4': true },
    executionLog: {
      executedGroups: { opener: 'confirmed', uncertain: 'unknown' },
      lastBranchHit: { b1: 'case-a' },
      confirmedSkills: { s1: 'confirmed', s2: 'failed', s3: 'unknown' },
      followUpCount: 1,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
  };
}

test('Kleene three-valued logic and empty-set quantifier policies follow exact truth tables', () => {
  assert.equal(triAnd(['false', 'unknown']), 'false');
  assert.equal(triAnd(['true', 'unknown']), 'unknown');
  assert.equal(triAnd(['true', 'true']), 'true');
  assert.equal(triOr(['true', 'unknown']), 'true');
  assert.equal(triOr(['false', 'unknown']), 'unknown');
  assert.equal(triOr(['false', 'false']), 'false');
  assert.equal(triNot('unknown'), 'unknown');
  assert.equal(triNot('true'), 'false');
  assert.equal(triNot('false'), 'true');

  const obs = baseObservation();
  for (const policy of ['true', 'false', 'unknown'] as const) {
    assert.equal(
      evaluateCondition(
        {
          kind: 'quantifier',
          mode: 'forAll',
          candidates: [],
          emptySetPolicy: policy,
          predicate: {
            kind: 'atomic',
            subject: 'ally_roster',
            attribute: 'memberOnFrontline',
            member: { kind: 'frontSlot', slot: 1 },
            op: 'eq',
            value: true,
          },
        },
        obs,
      ),
      policy,
    );
  }
});

test('evaluates all P0 condition subjects including unknown mid-battle progress, dealt vs clickable cards, and execution log', () => {
  const obs = baseObservation();

  // battle_progress
  assert.equal(
    evaluateCondition({ kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 }, obs),
    'true',
  );
  obs.progress.totalTurn = null; // Mid-battle takeover: unknown count must NOT be treated as 1!
  assert.equal(
    evaluateCondition({ kind: 'atomic', subject: 'battle_progress', attribute: 'totalTurn', op: 'eq', value: 1 }, obs),
    'unknown',
  );

  // ally_roster
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'ally_roster', attribute: 'memberOnFrontline', member: { kind: 'instance', instanceId: 'slot-1' }, op: 'eq', value: true },
      obs,
    ),
    'true',
  );
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'ally_roster', attribute: 'isSupport', member: { kind: 'instance', instanceId: 'slot-4' }, op: 'eq', value: true },
      obs,
    ),
    'true',
  );
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'ally_roster', attribute: 'backlineAvailable', op: 'eq', value: true },
      obs,
    ),
    'true',
  );

  // command_cards: slot-2 has 2 dealt cards (total=2) but only 1 usable card (pos 3 is immobilized/unusable)
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'command_cards', attribute: 'total', member: { kind: 'instance', instanceId: 'slot-2' }, op: 'eq', value: 2 },
      obs,
    ),
    'true',
  );
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'command_cards', attribute: 'usable', member: { kind: 'instance', instanceId: 'slot-2' }, op: 'eq', value: 1 },
      obs,
    ),
    'true',
  );
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'command_cards', attribute: 'immobilized', member: { kind: 'instance', instanceId: 'slot-2' }, op: 'eq', value: 1 },
      obs,
    ),
    'true',
  );

  // np
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'np', attribute: 'usableNpCount', op: 'eq', value: 2 },
      obs,
    ),
    'true',
  );
  assert.equal(
    evaluateCondition(
      {
        kind: 'atomic',
        subject: 'np',
        attribute: 'canChainOrderedNp',
        members: [
          { kind: 'instance', instanceId: 'slot-1' },
          { kind: 'instance', instanceId: 'slot-3' },
        ],
        op: 'eq',
        value: true,
      },
      obs,
    ),
    'true',
  );
  // Kleene 3VL on canChainOrderedNp: unknown AND false MUST be false (not unknown)!
  obs.npUsable['slot-1'] = null;
  obs.npUsable['slot-2'] = false;
  assert.equal(
    evaluateCondition(
      {
        kind: 'atomic',
        subject: 'np',
        attribute: 'canChainOrderedNp',
        members: [
          { kind: 'instance', instanceId: 'slot-1' },
          { kind: 'instance', instanceId: 'slot-2' },
        ],
        op: 'eq',
        value: true,
      },
      obs,
    ),
    'false',
  );
  // unknown AND true remains unknown.
  assert.equal(
    evaluateCondition(
      {
        kind: 'atomic',
        subject: 'np',
        attribute: 'canChainOrderedNp',
        members: [
          { kind: 'instance', instanceId: 'slot-1' },
          { kind: 'instance', instanceId: 'slot-3' },
        ],
        op: 'eq',
        value: true,
      },
      obs,
    ),
    'unknown',
  );
  obs.npUsable['slot-1'] = true;

  // execution_log
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'execution_log', attribute: 'groupExecuted', groupId: 'opener', op: 'eq', value: true },
      obs,
    ),
    'true',
  );
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'execution_log', attribute: 'groupExecuted', groupId: 'uncertain', op: 'eq', value: true },
      obs,
    ),
    'unknown',
  );
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'execution_log', attribute: 'skillConfirmed', actionId: 's2', op: 'eq', value: false },
      obs,
    ),
    'true',
  );
});

test('high-priority unknown branch routes to onUnknown and never falls through to lower-priority true case or else', () => {
  const obs = baseObservation();
  obs.progress.totalTurn = null; // Unknown!

  const plan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-priority',
            type: 'branch',
            onUnknown: { policy: 'pause' },
            branches: [
              { id: 'high-unknown', label: 'High', actions: [{ id: 'a1', type: 'masterSkill', skillSlot: 1 }] },
              { id: 'low-true', label: 'Low', actions: [{ id: 'a2', type: 'masterSkill', skillSlot: 2 }] },
              { id: 'default-arm', label: 'Default', actions: [{ id: 'a3', type: 'masterSkill', skillSlot: 3 }] },
            ],
            routes: [
              {
                id: 'r-high',
                when: { kind: 'atomic', subject: 'battle_progress', attribute: 'totalTurn', op: 'eq', value: 1 },
                targetBranchId: 'high-unknown',
              },
              {
                id: 'r-low',
                when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                targetBranchId: 'low-true',
              },
            ],
            defaultBranchId: 'default-arm',
          },
        ],
      },
    ],
  };

  const result = evaluateConditionalTurn(plan, 0, obs);
  assert.equal(result.status, 'paused_unknown');
  assert.equal(result.branchHits['br-priority'], 'onUnknown');
  assert.equal(result.executedSteps.some((s) => s.instructionId === 'a2' || s.instructionId === 'a3'), false);
});

test('global 3-card solver assigns distinct positions avoiding greedy trap and rejects unknown colors', () => {
  const obs = baseObservation();
  // Pos 0: slot-1 Buster, Pos 1: slot-1 Arts, Pos 2..4: Quick
  // Slot 1 needs any non-Quick, Slot 2 needs Buster -> must pick Arts (pos 1) first, Buster (pos 0) second!
  const solved = solveCardPick(
    [
      { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' }, colors: ['buster', 'arts'] },
      { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' }, colors: ['buster'] },
      { kind: 'np', member: { kind: 'instance', instanceId: 'slot-1' } },
    ],
    obs,
    ['left_to_right'],
  );
  assert.equal(solved.ok, true);
  assert.equal(solved.picks[0].kind === 'face' && solved.picks[0].position, 1);
  assert.equal(solved.picks[1].kind === 'face' && solved.picks[1].position, 0);
  assert.equal(solved.picks[2].kind, 'np');

  // Unknown color card must NEVER match colors: ['buster', 'arts'] or colors: ['quick']!
  obs.cards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'unknown', usable: true },
    { position: 1, ownerInstanceId: 'slot-1', color: 'unknown', usable: true },
  ];
  const failedNonQuick = solveCardPick(
    [
      { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' }, colors: ['buster', 'arts'] },
      { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' }, colors: ['buster', 'arts'] },
      { kind: 'np', member: { kind: 'instance', instanceId: 'slot-1' } },
    ],
    obs,
  );
  assert.equal(failedNonQuick.ok, false);
});

test('static validator catches unreachable steps after pickCards, recursive callGroup, missing emptySetPolicy, and live capability gaps', () => {
  const plan: ConditionalBattlePlan = {
    version: 1,
    groups: {
      gA: { id: 'gA', actions: [{ id: 'call-b', type: 'callGroup', groupId: 'gB' }] },
      gB: { id: 'gB', actions: [{ id: 'call-a', type: 'callGroup', groupId: 'gA' }] },
    },
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-merge',
            type: 'branch',
            branches: [
              {
                id: 'c1',
                label: 'Sim Only',
                actions: [],
              },
            ],
            routes: [
              {
                id: 'r1',
                when: {
                  kind: 'quantifier',
                  mode: 'forAll',
                  candidates: [],
                  // Missing emptySetPolicy!
                  predicate: {
                    kind: 'atomic',
                    subject: 'simulation_only',
                    attribute: 'damageEstimate',
                    op: 'gte',
                    value: 100000,
                  },
                },
                targetBranchId: 'c1',
              },
            ],
            defaultBranchId: null,
          },
          {
            id: 'play-cards',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
            },
          },
          // Unreachable step after pickCards!
          { id: 'after-cards', type: 'masterSkill', skillSlot: 1 },
        ],
      },
    ],
  };

  const issues = validateConditionalBattlePlan(plan, emptyFormation());
  const codes = new Set(issues.map((i) => i.code));
  assert.ok(codes.has('recursive_group_call'));
  assert.ok(codes.has('forall_missing_empty_set_policy'));
  assert.ok(codes.has('unreachable_after_pick_cards'));
  assert.equal(issues.find((i) => i.code === 'unreachable_after_pick_cards')?.instructionId, 'after-cards');

  const liveCaps = checkConditionalPlanCapabilities(plan, 'live');
  assert.equal(liveCaps.supported, false);
  assert.equal(liveCaps.unsupportedConditions[0].capabilityKey, 'simulation_only.damageEstimate');
  assert.equal(checkConditionalPlanCapabilities(plan, 'simulation').supported, true);

  // Partial branch pickCards + shared post-branch pickCards is VALID (each path plays cards once!).
  const splitPickPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't-split',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-split',
            type: 'branch',
            branches: [
              {
                id: 'already-picked',
                label: 'Picked',
                actions: [
                  {
                    id: 'p1',
                    type: 'pickCards',
                    defaultPick: {
                      kind: 'pick',
                      pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                    },
                  },
                ],
              },
              {
                id: 'fallback-skill',
                label: 'Fallback',
                actions: [{ id: 's1', type: 'masterSkill', skillSlot: 1 }],
              },
            ],
            routes: [
              {
                id: 'r-picked',
                when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                targetBranchId: 'already-picked',
              },
            ],
            defaultBranchId: 'fallback-skill',
          },
          {
            id: 'shared-pick',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
            },
          },
        ],
      },
    ],
  };
  assert.deepEqual(validateConditionalBattlePlan(splitPickPlan), []);

  // Merge path frontline check: if one branch swaps slot-1 out, referencing slot-1 after merge flags member_not_on_frontline_on_merge_path.
  const swappedOutPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't-front',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-swap',
            type: 'branch',
            branches: [
              {
                id: 'swaps-out',
                label: 'Swap out',
                actions: [
                  {
                    id: 'x11',
                    type: 'orderChange',
                    starting: { kind: 'instance', instanceId: 'slot-1' },
                    sub: { kind: 'instance', instanceId: 'slot-4' },
                  },
                ],
              },
            ],
            routes: [
              {
                id: 'r-swap',
                when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                targetBranchId: 'swaps-out',
              },
            ],
            defaultBranchId: null,
          },
          {
            id: 'after-merge-skill',
            type: 'useSkill',
            actor: { kind: 'instance', instanceId: 'slot-1' },
            skillSlot: 1,
          },
        ],
      },
    ],
  };
  const mergeIssues = validateConditionalBattlePlan(swappedOutPlan, buildMedusaSaberFormation());
  assert.ok(mergeIssues.some((i) => i.code === 'member_not_on_frontline_on_merge_path'));
});

test('valid P0 Medusa conditional plan passes host launch intact while v2, unknown keys, static errors, and non-live P1/P2 stay strictly blocked', () => {
  const launchWith = (data: Record<string, unknown>) => {
    const library = { version: 1 as const, entries: [{ id: 'cfg', data: data as never }] };
    const pi = withBattleChoices(createFgaInterface(), library);
    return JSON.parse(
      fgaTaskOverride(
        {
          id: 'run',
          taskName: 'FGAA.Battle',
          enabled: true,
          expanded: true,
          optionValues: {
            [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'cfg' },
          },
        },
        pi,
        undefined,
        library,
      ),
    );
  };

  // Future v2 conditionalBattle preserves raw bytes for export, blocks runtime guard & fgaTaskOverride.
  const v2 = importFga(
    JSON.stringify({
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      [partyEditorConfigKey]: {
        version: 1,
        conditionalBattle: { version: 2, futureNode: [1, 2, 3] },
      },
    }),
  );
  assert.deepEqual(importFga(exportFga(v2)), v2);
  assert.equal(readConditionalBattlePlan((v2[partyEditorConfigKey] as Record<string, unknown>).conditionalBattle as never).kind, 'unsupported');
  const v2Guard = evaluatePartyEditorRuntimeGuard(v2);
  assert.equal(v2Guard.blocked, true);
  assert.ok(v2Guard.reasons.includes('conditional_battle_unsupported_version'));
  assert.throws(() => launchWith(v2));

  // Valid P0 Grand Saber Medusa plan passes guard & fgaTaskOverride with fgaa_party_editor preserved intact!
  const medusaBase = editChaldeaConfig(
    { autoskill_cmd: 'a1', battle_config_server: 'Cn' },
    (d) => {
      d.region = 'cn';
      d.formation = buildMedusaSaberFormation();
    },
  );
  const medusaConfig = editPartyEditorConfig(medusaBase, (d) => {
    Object.assign(d, buildMedusaSaberPartyEditorConfig());
  });
  const medusaGuard = evaluatePartyEditorRuntimeGuard(medusaConfig);
  assert.equal(medusaGuard.blocked, false);
  assert.equal(medusaGuard.stripEditorMetadataForHost, false);
  assert.equal(medusaGuard.hostRuntimeReady, true);
  const medusaSnap = launchWith(medusaConfig);
  const passedMedusaEditor = medusaSnap[0].FGAA_Battle.custom_action_param.battleConfig[partyEditorConfigKey];
  assert.ok(passedMedusaEditor);
  assert.equal(passedMedusaEditor.supportSource, 'formation');
  assert.equal(passedMedusaEditor.formationSupportCriteria.servantId, 105600);
  assert.equal(passedMedusaEditor.conditionalBattle.turns[0].id, 'w1-t1-medusa');

  // Non-live P1/P2 conditions (skill.cooldown, ally_resource.np, enemy_resource.hp, status_crit.buffPresent, simulation_only.damageEstimate) stay strictly blocked.
  for (const [subject, attribute] of [
    ['skill', 'cooldown'],
    ['ally_resource', 'np'],
    ['enemy_resource', 'hp'],
    ['status_crit', 'buffPresent'],
    ['simulation_only', 'damageEstimate'],
  ] as const) {
    const nonLiveConfig = editPartyEditorConfig(
      { autoskill_cmd: 'a1', battle_config_server: 'Cn' },
      (d) => {
        d.conditionalBattle = {
          version: 1,
          turns: [
            {
              id: 't1',
              wave: 1,
              turn: 1,
              actions: [
                {
                  id: 'br',
                  type: 'branch',
                  branches: [{ id: 'b1', label: 'B1', actions: [] }],
                  routes: [
                    {
                      id: 'r1',
                      when: { kind: 'atomic', subject, attribute, op: 'gte', value: 1 },
                      targetBranchId: 'b1',
                    },
                  ],
                  defaultBranchId: null,
                },
              ],
            },
          ],
        };
      },
    );
    const guard = evaluatePartyEditorRuntimeGuard(nonLiveConfig);
    assert.equal(guard.blocked, true, `expected ${subject}.${attribute} to be blocked`);
    assert.ok(guard.reasons.includes(`conditional_battle_non_live_capability:${subject}.${attribute}`));
    assert.throws(() => launchWith(nonLiveConfig));
  }

  // Static-error conditional plan (unreachable after pickCards) stays strictly blocked.
  const staticErrConfig = editPartyEditorConfig(
    { autoskill_cmd: 'a1', battle_config_server: 'Cn' },
    (d) => {
      d.conditionalBattle = {
        version: 1,
        turns: [
          {
            id: 't1',
            wave: 1,
            turn: 1,
            actions: [
              {
                id: 'p1',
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
    },
  );
  const staticGuard = evaluatePartyEditorRuntimeGuard(staticErrConfig);
  assert.equal(staticGuard.blocked, true);
  assert.ok(staticGuard.reasons.includes('conditional_battle_static_error:unreachable_after_pick_cards'));
  assert.throws(() => launchWith(staticErrConfig));

  // Unknown nested key on conditionalBattle stays strictly blocked.
  const unknownCondKeyConfig = importFga(
    JSON.stringify({
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      [partyEditorConfigKey]: {
        version: 1,
        conditionalBattle: {
          version: 1,
          futurePlanFlag: true,
          turns: [],
        },
      },
    }),
  );
  const unknownCondGuard = evaluatePartyEditorRuntimeGuard(unknownCondKeyConfig);
  assert.equal(unknownCondGuard.blocked, true);
  assert.ok(unknownCondGuard.reasons.includes('unknown_conditional_battle_fields_unsupported'));
  assert.throws(() => launchWith(unknownCondKeyConfig));
});

test('Grand Saber Medusa (105600) reference fixture validates cleanly and matches all 3003 exhaustive hand counts', () => {
  const formation = buildMedusaSaberFormation();
  const plan = buildMedusaSaberConditionalPlan();

  assert.deepEqual(validateConditionalBattlePlan(plan, formation), []);
  assert.equal(checkConditionalPlanCapabilities(plan, 'live').supported, true);

  // Exhaustive C(15, 5) = 3003 enumeration matching docs/phase3-conditional-battle.md table exactly!
  const report = enumerateMedusaSaberHands();
  assert.equal(report.failures, 0);
  assert.deepEqual(report.branch1, { twoNonQuick: 286, oneNonQuick: 1010, zeroNonQuick: 405, total: 1701 });
  assert.deepEqual(report.branch2, { twoNonQuick: 196, oneNonQuick: 590, zeroNonQuick: 215, total: 1001 });
  assert.deepEqual(report.branch3, { twoNonQuick: 106, oneNonQuick: 170, zeroNonQuick: 25, total: 301 });
  assert.deepEqual(report.totals, { twoNonQuick: 588, oneNonQuick: 1770, zeroNonQuick: 645, total: 3003 });

  // Verify Branch ③ keeps 321 targeting Yamanami (slot-1) BEFORE swapping Lan Ling out,
  // and verify unknown card color pauses cleanly instead of falling back to Quick!
  const obs = baseObservation();
  obs.cards = [
    { position: 0, ownerInstanceId: 'slot-3', color: 'arts', usable: true },
    { position: 1, ownerInstanceId: 'slot-3', color: 'arts', usable: true },
    { position: 2, ownerInstanceId: 'slot-3', color: 'arts', usable: true },
    { position: 3, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
    { position: 4, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
  ];
  obs.onAfterOrderChange = () => ({
    cards: [
      { position: 0, ownerInstanceId: 'slot-4', color: 'unknown', usable: true },
      { position: 1, ownerInstanceId: 'slot-4', color: 'quick', usable: true },
      { position: 2, ownerInstanceId: 'slot-4', color: 'quick', usable: true },
      { position: 3, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
      { position: 4, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
    ],
    npUsable: { 'slot-4': true },
  });
  const res = evaluateConditionalTurn(plan, 0, obs);
  assert.equal(res.branchHits['medusa-hand-branch'], 'branch-3-lanling');
  const step321 = res.executedSteps.find((s) => s.instructionId === 'b3-321');
  assert.equal(step321?.detail?.targetInstanceId, 'slot-1'); // Explicitly Yamanami, NOT Medusa!
  assert.equal(res.status, 'paused_unknown'); // Unknown color on Medusa card MUST pause, never treat as Quick!
});

test('readConditionalBattlePlan strictly rejects malformed shapes, selectBind, MemberRef.bound, excludeColor, and legacy pickCards.slots', () => {
  // Malformed instruction shapes & removed legacy schemas return invalid (preserving raw) instead of crashing validator/UI/guard.
  for (const malformed of [
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [null] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'x', type: 'unknownOp' }] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'b', type: 'branch', branches: [{ id: 'b1', actions: [] }], routes: [{ id: 'r1', when: null, targetBranchId: 'b1' }] }] }] },
    // Legacy flat pickCards.slots rejected
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'p', type: 'pickCards', slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] }] }] },
    // Removed excludeColor on CardSlotRequirement rejected
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'p', type: 'pickCards', defaultPick: { kind: 'pick', pick: { slots: [{ kind: 'face', excludeColor: 'quick' }, { kind: 'auto' }, { kind: 'auto' }] } } }] }] },
    // Removed selectBind instruction rejected
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'sb', type: 'selectBind', bindKey: 'x', targetKind: 'ally' }] }] },
    // Removed MemberRef.bound rejected
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'us', type: 'useSkill', actor: { kind: 'bound', key: 'dps' }, skillSlot: 1 }] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'b', type: 'branch', branches: [{ id: 'b1', actions: [] }], routes: [{ id: 'r1', when: { kind: 'atomic', subject: 'np', attribute: 'canChainOrderedNp', op: 'eq', value: true, members: 'bad' }, targetBranchId: 'b1' }] }] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'b', type: 'branch', branches: [{ id: 'b1', actions: [] }], routes: [{ id: 'r1', when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 }, targetBranchId: 'missing-branch' }] }] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'wn', type: 'waitNextTurn', maxTurns: 1, cardPolicy: 'pickCards', pickCards: {} }] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'us', type: 'useSkill', skillSlot: 1 }] }] },
    { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [{ id: 'oc', type: 'orderChange', starting: { kind: 'frontSlot', slot: 1 } }] }] },
  ]) {
    const state = readConditionalBattlePlan(malformed as never);
    assert.equal(state.kind, 'invalid');
    if (state.kind !== 'invalid') throw new Error('unreachable');
    assert.deepEqual(state.raw, malformed);

    const guard = evaluatePartyEditorRuntimeGuard({
      autoskill_cmd: 'a1',
      battle_config_server: 'Cn',
      [partyEditorConfigKey]: { version: 1, conditionalBattle: malformed as never },
    });
    assert.equal(guard.blocked, true);
    assert.ok(guard.reasons.some((r) => r.startsWith('conditional_battle_invalid_shape:')));
  }
});

test('P0 command_cards.critCards, canBraveChain, canColorChain & 5-aspect hand-read union follow exact Kleene bounds', () => {
  const obs = baseObservation();
  obs.cards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true, critRate: 90 },
    { position: 1, ownerInstanceId: 'slot-1', color: 'buster', usable: true, critRate: 60 },
    { position: 2, ownerInstanceId: 'slot-1', color: 'arts', usable: true, critRate: null },
    { position: 3, ownerInstanceId: 'slot-2', color: 'buster', usable: true, critRate: 100 },
    { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true, critRate: 10 },
  ];
  obs.npUsable = { 'slot-1': false, 'slot-2': false, 'slot-3': false };

  // critCards: default minCritRate = 80 -> pos 0 (90) & pos 3 (100) definite = 2, pos 2 (null) unknown = 1
  const critAllGte2 = {
    kind: 'atomic' as const,
    subject: 'command_cards' as const,
    attribute: 'critCards',
    op: 'gte' as const,
    value: 2,
  };
  assert.equal(evaluateCondition(critAllGte2, obs), 'true');
  assert.deepEqual([...requiredHandAspectsForCondition(critAllGte2)].sort(), ['crit_rates', 'usable']);

  // critCards with member + color + custom minCritRate=50 -> slot-1 buster has pos 0 (90) & pos 1 (60) => definite 2, unknown 0!
  const critSlot1Buster = {
    kind: 'atomic' as const,
    subject: 'command_cards' as const,
    attribute: 'critCards',
    member: { kind: 'instance' as const, instanceId: 'slot-1' },
    color: 'buster' as const,
    minCritRate: 50,
    op: 'eq' as const,
    value: 2,
  };
  assert.equal(evaluateCondition(critSlot1Buster, obs), 'true');
  assert.deepEqual(
    [...requiredHandAspectsForCondition(critSlot1Buster)].sort(),
    ['colors', 'crit_rates', 'owners', 'usable'],
  );

  // critCards eq 3 on all cards -> definite 2, max 3 -> 'unknown' because pos 2 has critRate: null!
  assert.equal(
    evaluateCondition(
      { kind: 'atomic', subject: 'command_cards', attribute: 'critCards', op: 'eq', value: 3 },
      obs,
    ),
    'unknown',
  );

  // canBraveChain: slot-1 has 3 usable face cards (pos 0, 1, 2) -> true even with NP unusable
  const braveAny = {
    kind: 'atomic' as const,
    subject: 'command_cards' as const,
    attribute: 'canBraveChain',
    op: 'eq' as const,
    value: true,
  };
  assert.equal(evaluateCondition(braveAny, obs), 'true');
  assert.deepEqual([...requiredHandAspectsForCondition(braveAny)].sort(), ['np_usable', 'owners', 'usable']);

  // canBraveChain with includeNp: false only requires 'owners' + 'usable'
  const braveFaceOnly = {
    kind: 'atomic' as const,
    subject: 'command_cards' as const,
    attribute: 'canBraveChain',
    includeNp: false,
    op: 'eq' as const,
    value: true,
  };
  assert.deepEqual([...requiredHandAspectsForCondition(braveFaceOnly)].sort(), ['owners', 'usable']);

  // slot-2 has 1 face card + 1 usable NP = 2 < 3 -> false
  obs.npUsable['slot-2'] = true;
  assert.equal(
    evaluateCondition(
      {
        kind: 'atomic',
        subject: 'command_cards',
        attribute: 'canBraveChain',
        member: { kind: 'instance', instanceId: 'slot-2' },
        op: 'eq',
        value: true,
      },
      obs,
    ),
    'false',
  );
  // Give slot-2 a 2nd face card + usable NP -> 3 => true!
  obs.cards[1] = { position: 1, ownerInstanceId: 'slot-2', color: 'buster', usable: true, critRate: 60 };
  assert.equal(
    evaluateCondition(
      {
        kind: 'atomic',
        subject: 'command_cards',
        attribute: 'canBraveChain',
        member: { kind: 'instance', instanceId: 'slot-2' },
        op: 'eq',
        value: true,
      },
      obs,
    ),
    'true',
  );
  // With includeNp: false, slot-2 only has 2 face cards -> false
  assert.equal(
    evaluateCondition(
      {
        kind: 'atomic',
        subject: 'command_cards',
        attribute: 'canBraveChain',
        member: { kind: 'instance', instanceId: 'slot-2' },
        includeNp: false,
        op: 'eq',
        value: true,
      },
      obs,
    ),
    'false',
  );

  // canColorChain: pos 0, 1, 3 are Buster -> true for 'buster' and any color, false for 'arts'
  const colorAny = {
    kind: 'atomic' as const,
    subject: 'command_cards' as const,
    attribute: 'canColorChain',
    op: 'eq' as const,
    value: true,
  };
  assert.equal(evaluateCondition(colorAny, obs), 'true');
  assert.deepEqual([...requiredHandAspectsForCondition(colorAny)].sort(), ['colors', 'usable']);
  assert.equal(
    evaluateCondition({ ...colorAny, color: 'buster' }, obs),
    'true',
  );
  assert.equal(
    evaluateCondition({ ...colorAny, color: 'arts' }, obs),
    'false',
  );
});

test('solveCardPickSelection honors minCritRate, avoidResist, and +10000 chainGoal (brave / color / mighty)', () => {
  const obs = baseObservation();
  // Pos 0: slot-1 Buster, crit 100, resist: true
  // Pos 1: slot-1 Arts, crit 90, resist: false
  // Pos 2: slot-1 Quick, crit null, resist: false
  // Pos 3: slot-2 Buster, crit 80, resist: false
  // Pos 4: slot-2 Buster, crit 85, resist: false
  obs.cards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true, critRate: 100, resist: true },
    { position: 1, ownerInstanceId: 'slot-1', color: 'arts', usable: true, critRate: 90, resist: false },
    { position: 2, ownerInstanceId: 'slot-1', color: 'quick', usable: true, critRate: null, resist: false },
    { position: 3, ownerInstanceId: 'slot-2', color: 'buster', usable: true, critRate: 80, resist: false },
    { position: 4, ownerInstanceId: 'slot-2', color: 'buster', usable: true, critRate: 85, resist: false },
  ];
  obs.npUsable = { 'slot-1': false, 'slot-2': false, 'slot-3': false };

  // 1. avoidResist skips pos 0 (even though crit 100), minCritRate rejects pos 2 (critRate: null)
  const solvedFilter = solveCardPickSelection(
    {
      slots: [
        { kind: 'face', minCritRate: 80, avoidResist: true },
        { kind: 'face', minCritRate: 80, avoidResist: true },
        { kind: 'face', minCritRate: 80, avoidResist: true },
      ],
      preferences: ['crit', 'left_to_right'],
    },
    obs,
  );
  assert.equal(solvedFilter.ok, true);
  assert.deepEqual(
    solvedFilter.picks.map((p) => (p.kind === 'face' ? p.position : -1)),
    [1, 4, 3],
  );

  // Unknown critRate (null) NEVER satisfies minCritRate even when minCritRate === 0
  const unknownCritFail = solveCardPickSelection(
    {
      slots: [
        { kind: 'face', colors: ['quick'], minCritRate: 0 },
        { kind: 'auto' },
        { kind: 'auto' },
      ],
    },
    obs,
  );
  assert.equal(unknownCritFail.ok, false);

  // 2. chainGoal: 'brave_chain' (+10000) beats higher-crit non-brave combinations -> picks slot-1's 3 cards (0, 1, 2)
  const braveSolved = solveCardPickSelection(
    {
      slots: [{ kind: 'face' }, { kind: 'face' }, { kind: 'face' }],
      preferences: ['crit', 'left_to_right'],
      chainGoal: 'brave_chain',
    },
    obs,
  );
  assert.equal(braveSolved.ok, true);
  assert.deepEqual(
    braveSolved.picks.map((p) => (p.kind === 'face' ? p.card.ownerInstanceId : '')),
    ['slot-1', 'slot-1', 'slot-1'],
  );

  // 3. chainGoal: 'color_chain' (+10000) -> picks the 3 Buster cards (0, 4, 3)
  const colorSolved = solveCardPickSelection(
    {
      slots: [{ kind: 'face' }, { kind: 'face' }, { kind: 'face' }],
      preferences: ['crit', 'left_to_right'],
      chainGoal: 'color_chain',
    },
    obs,
  );
  assert.equal(colorSolved.ok, true);
  assert.deepEqual(
    colorSolved.picks.map((p) => (p.kind === 'face' ? p.card.color : '')),
    ['buster', 'buster', 'buster'],
  );

  // 4. chainGoal: 'mighty_chain' (+10000) -> picks Buster + Arts + Quick (pos 0, 1, 2)
  const mightySolved = solveCardPickSelection(
    {
      slots: [{ kind: 'face' }, { kind: 'face' }, { kind: 'face' }],
      preferences: ['crit', 'left_to_right'],
      chainGoal: 'mighty_chain',
    },
    obs,
  );
  assert.equal(mightySolved.ok, true);
  assert.deepEqual(
    new Set(mightySolved.picks.map((p) => (p.kind === 'face' ? p.card.color : ''))),
    new Set(['buster', 'arts', 'quick']),
  );
});

test('CardPickProgram evaluates rules[], onUnmatched (fallthrough vs pause), onUnknown, defaultPick (pick / standard_auto / pause), and 5-aspect union', () => {
  const pickProg: PickCardsInstruction = {
    id: 'prog-1',
    type: 'pickCards',
    onUnknown: { policy: 'pause' },
    rules: [
      {
        id: 'r-crit-buster',
        label: '2 高暴击红卡',
        when: {
          kind: 'atomic',
          subject: 'command_cards',
          attribute: 'critCards',
          color: 'buster',
          minCritRate: 80,
          op: 'gte',
          value: 2,
        },
        pick: {
          slots: [
            { kind: 'face', colors: ['buster'], minCritRate: 80 },
            { kind: 'face', colors: ['buster'], minCritRate: 80 },
            { kind: 'np', member: { kind: 'instance', instanceId: 'slot-1' } },
          ],
        },
        onUnmatched: 'fallthrough',
      },
      {
        id: 'r-effective-pause',
        label: '需要 2 张克制卡（缺则暂停）',
        when: {
          kind: 'atomic',
          subject: 'battle_progress',
          attribute: 'wave',
          op: 'eq',
          value: 2,
        },
        pick: {
          slots: [
            { kind: 'face', requireEffective: true },
            { kind: 'face', requireEffective: true },
            { kind: 'auto' },
          ],
        },
        onUnmatched: 'pause',
      },
    ],
    defaultPick: { kind: 'standard_auto' },
  };

  // Static 5-aspect union across rules[].when + rules[].pick + defaultPick
  assert.deepEqual(
    [...requiredHandAspectsForPickCards(pickProg)].sort(),
    ['colors', 'crit_rates', 'np_usable', 'usable'],
  );

  // Case 1: Rule 1 matches condition AND solver succeeds -> hits 'r-crit-buster'
  const obs1 = baseObservation();
  obs1.cards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true, critRate: 95 },
    { position: 1, ownerInstanceId: 'slot-2', color: 'buster', usable: true, critRate: 85 },
    { position: 2, ownerInstanceId: 'slot-3', color: 'quick', usable: true, critRate: 10 },
    { position: 3, ownerInstanceId: 'slot-3', color: 'arts', usable: true, critRate: 10 },
    { position: 4, ownerInstanceId: 'slot-2', color: 'quick', usable: true, critRate: 10 },
  ];
  const res1 = evaluateConditionalTurn({ version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [pickProg] }] }, 0, obs1);
  assert.equal(res1.status, 'completed');
  assert.equal(res1.branchHits['prog-1'], 'r-crit-buster');
  assert.equal(res1.pickedCards?.[2].kind, 'np');

  // Case 2: Rule 1 condition matches, but slot-1 NP is NOT usable -> onUnmatched: 'fallthrough' -> wave=1 skips Rule 2 -> hits defaultPick: standard_auto!
  const obs2 = baseObservation();
  obs2.cards = obs1.cards;
  obs2.npUsable['slot-1'] = false;
  const res2 = evaluateConditionalTurn({ version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [pickProg] }] }, 0, obs2);
  assert.equal(res2.status, 'completed');
  assert.equal(res2.branchHits['prog-1'], 'default:standard_auto');
  assert.deepEqual(res2.pickedCards, [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }]);

  // Case 3: Wave 2 -> Rule 2 matches, only 1 effective card available, onUnmatched: 'pause' -> pauses!
  const obs3 = baseObservation();
  obs3.progress.wave = 2;
  obs3.cards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'arts', usable: true, critRate: 10, effective: true },
    { position: 1, ownerInstanceId: 'slot-2', color: 'arts', usable: true, critRate: 10, effective: false },
    { position: 2, ownerInstanceId: 'slot-3', color: 'quick', usable: true, critRate: 10, effective: false },
    { position: 3, ownerInstanceId: 'slot-3', color: 'arts', usable: true, critRate: 10, effective: false },
    { position: 4, ownerInstanceId: 'slot-2', color: 'quick', usable: true, critRate: 10, effective: false },
  ];
  const res3 = evaluateConditionalTurn({ version: 1, turns: [{ id: 't1', wave: 2, turn: 1, actions: [pickProg] }] }, 0, obs3);
  assert.equal(res3.status, 'paused_error');
  assert.equal(res3.branchHits['prog-1'], 'r-effective-pause');

  // Case 4: Unknown critRate makes Rule 1 evaluate to 'unknown' -> onUnknown: 'pause' pauses safely!
  const obs4 = baseObservation();
  obs4.cards = [
    { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true, critRate: 90 },
    { position: 1, ownerInstanceId: 'slot-2', color: 'buster', usable: true, critRate: null },
    { position: 2, ownerInstanceId: 'slot-3', color: 'quick', usable: true, critRate: 10 },
    { position: 3, ownerInstanceId: 'slot-3', color: 'arts', usable: true, critRate: 10 },
    { position: 4, ownerInstanceId: 'slot-2', color: 'quick', usable: true, critRate: 10 },
  ];
  const res4 = evaluateConditionalTurn({ version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [pickProg] }] }, 0, obs4);
  assert.equal(res4.status, 'paused_unknown');
  assert.equal(res4.branchHits['prog-1'], 'onUnknown');
});
