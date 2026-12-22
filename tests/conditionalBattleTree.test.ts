import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectTurnBranches,
  computeTurnWaveFlow,
  conditionalInstructionToStageAction,
  createDefaultBranchInstruction,
  createTurnMerge,
  flattenTreePathToLinearActions,
  formatWaveList,
  getInstructionsAtTreePath,
  insertInstructionAtTreePath,
  narrowWaveSetByCondition,
  promoteLinearTurnToConditional,
  removeInstructionAtTreePath,
  removeTurnMerge,
  resolveEffectiveMaxWaves,
  stageActionToConditionalInstruction,
  updateBranchRouterAtTreePath,
  updateInstructionAtTreePath,
  updateTurnMergeSources,
} from '../src/fgaa/conditionalBattleTree';
import {
  CONDITION_CAPABILITIES,
  checkConditionalPlanCapabilities,
  evaluateCondition,
  evaluateConditionalTurn,
  readConditionalBattlePlan,
  requiredHandAspectsForCondition,
  validateConditionalBattlePlan,
  type BattleObservationSnapshot,
  type ConditionalBattlePlan,
  type ConditionalBranchInstruction,
  type ConditionalTurnBlock,
} from '../src/fgaa/conditionalBattle';
import { summarizeConditionalTurn } from '../src/fgaa/conditionalBattleSummary';
import {
  buildEffectiveConditionalRoster,
  createDefaultHandTesterConfig,
  formatConditionReadable,
  runInteractiveHandTest,
} from '../src/fgaa/conditionalBattleEditor';
import { conditionalBattleEnUS, conditionalBattleZhCN } from '../src/fgaa/conditionalBattleI18n';
import { enumerateMedusaSaberHands } from '../src/fgaa/medusaFixture';
import { computePartyEditorUnsupportedReasons } from '../src/fgaa/partyEditorConfig';
import { parseCommand } from '../src/fgaa/skillPlan';

function makeObs(
  cards: BattleObservationSnapshot['cards'],
  npUsable: Record<string, boolean | null> = {
    'slot-1': true,
    'slot-2': true,
    'slot-3': true,
    'slot-4': true,
  },
): BattleObservationSnapshot {
  return {
    progress: {
      totalTurn: 1,
      waveTurn: 1,
      wave: 1,
      justChangedWave: false,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    roster: buildEffectiveConditionalRoster(null),
    orderChanged: false,
    cards,
    npUsable,
    executionLog: {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
  };
}

test('canonical many-to-one branch router stores shared actions once and evaluates all routes + default cleanly', () => {
  let turn: ConditionalTurnBlock = {
    id: 'w1-t1',
    wave: 1,
    turn: 1,
    actions: [
      {
        id: 'fork-1',
        type: 'branch',
        branches: [
          { id: 'b1', label: '分支 1', actions: [] },
          { id: 'b2', label: '分支 2', actions: [] },
        ],
        routes: [
          {
            id: 'r1',
            when: {
              kind: 'atomic',
              subject: 'command_cards',
              attribute: 'buster',
              member: { kind: 'frontSlot', slot: 1 },
              op: 'gte',
              value: 2,
            },
            targetBranchId: 'b1',
          },
          {
            id: 'r2',
            when: {
              kind: 'atomic',
              subject: 'command_cards',
              attribute: 'arts',
              member: { kind: 'frontSlot', slot: 2 },
              op: 'gte',
              value: 2,
            },
            targetBranchId: 'b2',
          },
          {
            id: 'r3',
            when: {
              kind: 'atomic',
              subject: 'np',
              attribute: 'memberNpUsable',
              member: { kind: 'frontSlot', slot: 1 },
              op: 'eq',
              value: true,
            },
            targetBranchId: 'b1',
          },
        ],
        defaultBranchId: 'b1',
        onUnknown: { policy: 'pause' },
      },
    ],
  };

  // Insert a skill and a pickCards into shared branch b1 (stored ONCE!)
  turn = insertInstructionAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-1', branchId: 'b1' }],
    0,
    {
      id: 'sk-b1',
      type: 'useSkill',
      actor: { kind: 'frontSlot', slot: 1 },
      skillSlot: 1,
    },
  );
  turn = insertInstructionAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-1', branchId: 'b1' }],
    1,
    {
      id: 'pk-b1',
      type: 'pickCards',
      defaultPick: {
        kind: 'pick',
        pick: {
          slots: [
            { kind: 'auto' },
            { kind: 'auto' },
            { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
          ],
          preferences: ['left_to_right'],
        },
      },
    },
  );

  const fork = turn.actions[0] as ConditionalBranchInstruction;
  assert.deepEqual(
    fork.branches[0].actions.map((a) => a.id),
    ['sk-b1', 'pk-b1'],
  );
  assert.deepEqual(fork.branches[1].actions, []);

  // Summary reports 2 unique branches, 3 routes, and 1 cardPick (zero duplication!)
  const summary = summarizeConditionalTurn(turn);
  assert.equal(summary.forkCount, 1);
  assert.equal(summary.branchCount, 2);
  assert.equal(summary.routeCount, 3);
  assert.equal(summary.cardPickCount, 1);
  assert.equal(summary.hasFlowControl, true);
  assert.equal(summary.hasCardPick, true);

  const plan: ConditionalBattlePlan = { version: 1, turns: [turn] };
  assert.equal(readConditionalBattlePlan(plan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(plan), []);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: plan }),
    [],
  );

  const obs = makeObs(
    [
      { position: 0, ownerInstanceId: 'slot-1', color: 'quick', usable: true },
      { position: 1, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
      { position: 2, ownerInstanceId: 'slot-3', color: 'arts', usable: true },
      { position: 3, ownerInstanceId: 'slot-3', color: 'buster', usable: true },
      { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
    ],
    { 'slot-1': false, 'slot-2': true, 'slot-3': true },
  );

  turn = updateInstructionAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-1', branchId: 'b1' }],
    1,
    {
      id: 'pk-b1',
      type: 'pickCards',
      defaultPick: {
        kind: 'pick',
        pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
      },
    },
  );
  const evalDefault = evaluateConditionalTurn({ version: 1, turns: [turn] }, 0, obs);
  assert.equal(evalDefault.status, 'completed');
  assert.equal(evalDefault.branchHits['fork-1'], 'b1');
  assert.ok(evalDefault.executedSteps.some((s) => s.instructionId === 'sk-b1'));

  turn = removeInstructionAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-1', branchId: 'b1' }],
    1,
  );
  assert.equal(
    getInstructionsAtTreePath(turn, [{ kind: 'branch', branchInstId: 'fork-1', branchId: 'b1' }])
      ?.length,
    1,
  );
});

test('nested canonical forks and flattenTreePathToLinearActions track orderChange swaps accurately', () => {
  const outerFork = createDefaultBranchInstruction({
    id: 'fork-outer',
    branch1Label: '主线 A',
    branch2Label: '备选 B',
  });
  const outerB1 = outerFork.branches[0].id;
  const innerFork = createDefaultBranchInstruction({
    id: 'fork-inner',
    branch1Label: '深层 A1',
    branch2Label: '深层 A2',
  });
  const innerA1 = innerFork.branches[0].id;

  let turn: ConditionalTurnBlock = {
    id: 'w1-t1',
    wave: 1,
    turn: 1,
    actions: [
      { id: 'trunk-s1', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 1 },
      outerFork,
    ],
  };

  turn = insertInstructionAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-outer', branchId: outerB1 }],
    0,
    {
      id: 'b1-swap',
      type: 'orderChange',
      starting: { kind: 'instance', instanceId: 'slot-1' },
      sub: { kind: 'instance', instanceId: 'slot-4' },
    },
  );
  turn = insertInstructionAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-outer', branchId: outerB1 }],
    1,
    innerFork,
  );

  const nestedPath = [
    { kind: 'branch' as const, branchInstId: 'fork-outer', branchId: outerB1 },
    { kind: 'branch' as const, branchInstId: 'fork-inner', branchId: innerA1 },
  ];
  turn = insertInstructionAtTreePath(turn, nestedPath, 0, {
    id: 'a1-slot4-s2',
    type: 'useSkill',
    actor: { kind: 'instance', instanceId: 'slot-4' },
    skillSlot: 2,
  });
  turn = insertInstructionAtTreePath(turn, nestedPath, 1, {
    id: 'a1-attack',
    type: 'pickCards',
    defaultPick: {
      kind: 'pick',
      pick: {
        slots: [
          { kind: 'face', member: { kind: 'instance', instanceId: 'slot-4' }, colors: ['buster', 'arts'] },
          { kind: 'auto' },
          { kind: 'np', member: { kind: 'instance', instanceId: 'slot-4' } },
        ],
      },
    },
  });

  const leafList = getInstructionsAtTreePath(turn, nestedPath);
  assert.equal(leafList?.length, 2);

  // Verify flattenTreePathToLinearActions resolves slot-4 AFTER orderChange(slot-1 <-> slot-4) to frontSlot 1 ('b' & NP '4')
  const fullLinear = flattenTreePathToLinearActions(turn, nestedPath);
  assert.deepEqual(fullLinear, [
    { type: 'servantSkill', skill: 'a', targets: [] },
    { type: 'orderChange', starting: '1', sub: '1' },
    { type: 'servantSkill', skill: 'b', targets: [] },
    { type: 'attack', nps: ['4'], cardsBeforeNP: 2 },
  ]);

  const beforeAttack = flattenTreePathToLinearActions(turn, nestedPath, 1);
  assert.equal(beforeAttack.length, 3);
  assert.equal(beforeAttack[2].type, 'servantSkill');

  // Update inner router via updateBranchRouterAtTreePath (changing defaultBranchId to null)
  const innerBefore = getInstructionsAtTreePath(turn, [
    { kind: 'branch', branchInstId: 'fork-outer', branchId: outerB1 },
  ])?.[1] as ConditionalBranchInstruction;
  turn = updateBranchRouterAtTreePath(
    turn,
    [{ kind: 'branch', branchInstId: 'fork-outer', branchId: outerB1 }],
    1,
    {
      branches: innerBefore.branches,
      routes: innerBefore.routes,
      defaultBranchId: null,
    },
  );
  const innerAfter = getInstructionsAtTreePath(turn, [
    { kind: 'branch', branchInstId: 'fork-outer', branchId: outerB1 },
  ])?.[1] as ConditionalBranchInstruction;
  assert.equal(innerAfter.defaultBranchId, null);
});

test('Medusa Saber canonical branches + routes + defaultBranchId fixture passes all 3,003 hands with 0 failures', () => {
  const report = enumerateMedusaSaberHands();
  assert.equal(report.failures, 0);
  assert.equal(report.totals.total, 3003);
  assert.equal(report.branch1.total, 1701);
  assert.equal(report.branch2.total, 1001);
  assert.equal(report.branch3.total, 301);
});

test('legacy cases/elseActions and legacy branch.merges are rejected and stage action bridge converts cleanly', () => {
  const legacyCasesPlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'old-br',
            type: 'branch',
            cases: [
              {
                id: 'c1',
                condition: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                actions: [],
              },
            ],
            elseActions: [],
          },
        ],
      },
    ],
  };
  assert.equal(readConditionalBattlePlan(legacyCasesPlan as never).kind, 'invalid');

  // Legacy per-branch `merges` is also rejected now that merges live at turn level!
  const legacyBranchMergesPlan = {
    version: 1,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'old-br-merge',
            type: 'branch',
            branches: [{ id: 'b1', label: 'B1', actions: [] }],
            routes: [],
            defaultBranchId: 'b1',
            merges: [{ id: 'm1', label: 'M1', actions: [] }],
          },
        ],
      },
    ],
  };
  assert.equal(readConditionalBattlePlan(legacyBranchMergesPlan as never).kind, 'invalid');

  const [[linearActions]] = parseCommand('a2k1o1t3x215n2');
  const promoted = promoteLinearTurnToConditional(null, 2, 1, linearActions, { idPrefix: 'p' });
  assert.equal(promoted.turnIndex, 0);
  assert.equal(promoted.skippedCommandSpells, 1);
  assert.equal(promoted.plan.turns[0].actions.length, 5);

  const customAttack = stageActionToConditionalInstruction(
    { type: 'attack', nps: ['4'], cardsBeforeNP: 0 },
    {
      idPrefix: 'atk',
      pickCardsSlots: [
        { kind: 'face', member: { kind: 'frontSlot', slot: 2 }, colors: ['buster', 'arts'] },
        { kind: 'face', member: { kind: 'frontSlot', slot: 2 }, colors: ['buster'] },
        { kind: 'np', member: { kind: 'frontSlot', slot: 2 } },
      ],
    },
  );
  assert.ok(customAttack && customAttack.type === 'pickCards');
  assert.deepEqual(conditionalInstructionToStageAction(customAttack), {
    type: 'attack',
    nps: ['5'],
    cardsBeforeNP: 2,
  });
});

test('turn-level cross-fork non-sibling convergence (收束): nested b1a + outer b2 converge to m1, skipping b1_only_tail, while b1b stays independent', () => {
  const baseTurn: ConditionalTurnBlock = {
    id: 'w1-t1',
    wave: 1,
    turn: 1,
    actions: [
      {
        id: 'fork-1',
        type: 'branch',
        branches: [
          {
            id: 'b1',
            label: '分支 1',
            actions: [
              { id: 'b1-pre', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 1 },
              {
                id: 'fork-2',
                type: 'branch',
                branches: [
                  {
                    id: 'b1a',
                    label: '分支 1-A',
                    actions: [
                      {
                        id: 'b1a-swap',
                        type: 'orderChange',
                        starting: { kind: 'instance', instanceId: 'slot-1' },
                        sub: { kind: 'instance', instanceId: 'slot-4' },
                      },
                      { id: 'b1a-sk', type: 'useSkill', actor: { kind: 'frontSlot', slot: 2 }, skillSlot: 1 },
                    ],
                  },
                  {
                    id: 'b1b',
                    label: '分支 1-B',
                    actions: [
                      { id: 'b1b-sk', type: 'useSkill', actor: { kind: 'frontSlot', slot: 3 }, skillSlot: 1 },
                    ],
                  },
                ],
                routes: [
                  {
                    id: 'r-b1a',
                    when: {
                      kind: 'atomic',
                      subject: 'command_cards',
                      attribute: 'arts',
                      member: { kind: 'frontSlot', slot: 2 },
                      op: 'gte',
                      value: 2,
                    },
                    targetBranchId: 'b1a',
                  },
                ],
                defaultBranchId: 'b1b',
                onUnknown: { policy: 'pause' },
              },
              { id: 'b1-only-tail', type: 'masterSkill', skillSlot: 3 },
            ],
          },
          {
            id: 'b2',
            label: '分支 2',
            actions: [
              {
                id: 'b2-swap',
                type: 'orderChange',
                starting: { kind: 'instance', instanceId: 'slot-2' },
                sub: { kind: 'instance', instanceId: 'slot-4' },
              },
              { id: 'b2-sk', type: 'useSkill', actor: { kind: 'frontSlot', slot: 1 }, skillSlot: 2 },
            ],
          },
        ],
        routes: [
          {
            id: 'r-b1',
            when: {
              kind: 'atomic',
              subject: 'command_cards',
              attribute: 'buster',
              member: { kind: 'frontSlot', slot: 1 },
              op: 'gte',
              value: 2,
            },
            targetBranchId: 'b1',
          },
        ],
        defaultBranchId: 'b2',
        onUnknown: { policy: 'pause' },
      },
    ],
  };

  // Verify collectTurnBranches enumerates all branches across forks with crisp hierarchical pathLabel
  const endpointsBefore = collectTurnBranches(baseTurn);
  assert.deepEqual(
    endpointsBefore.map((e) => ({ id: e.branchId, path: e.pathLabel, depth: e.depth })),
    [
      { id: 'b1', path: '分支 1', depth: 0 },
      { id: 'b1a', path: '分支 1 › 分支 1-A', depth: 1 },
      { id: 'b1b', path: '分支 1 › 分支 1-B', depth: 1 },
      { id: 'b2', path: '分支 2', depth: 0 },
    ],
  );

  // Converge nested non-sibling `b1a` (fork-2) + outer `b2` (fork-1) into turn-level merge `m1`
  const { turn: mergedTurn, mergeId: m1Id } = createTurnMerge(
    baseTurn,
    [
      { branchInstId: 'fork-2', branchId: 'b1a' },
      { branchInstId: 'fork-1', branchId: 'b2' },
    ],
    '收束 1',
  );
  assert.equal(baseTurn.merges, undefined); // original untouched
  assert.equal(mergedTurn.merges?.length, 1);

  // Insert shared skill (using slot-4 swapped in by BOTH b1a and b2!) + nested fork inside turn-level merge m1
  let turn = insertInstructionAtTreePath(
    mergedTurn,
    [{ kind: 'merge', mergeId: m1Id }],
    0,
    { id: 'm1-sk', type: 'useSkill', actor: { kind: 'instance', instanceId: 'slot-4' }, skillSlot: 1 },
  );
  const nestedInMerge: ConditionalBranchInstruction = {
    id: 'fork-in-merge',
    type: 'branch',
    branches: [
      {
        id: 'sub-np',
        label: '宝具可用',
        actions: [{ id: 'sub-sk-np', type: 'masterSkill', skillSlot: 1 }],
      },
      {
        id: 'sub-no-np',
        label: '宝具未满',
        actions: [{ id: 'sub-sk-charge', type: 'masterSkill', skillSlot: 2 }],
      },
    ],
    routes: [
      {
        id: 'r-sub-np',
        when: {
          kind: 'atomic',
          subject: 'np',
          attribute: 'memberNpUsable',
          member: { kind: 'instance', instanceId: 'slot-4' },
          op: 'eq',
          value: true,
        },
        targetBranchId: 'sub-np',
      },
    ],
    defaultBranchId: 'sub-no-np',
    onUnknown: { policy: 'pause' },
  };
  turn = insertInstructionAtTreePath(turn, [{ kind: 'merge', mergeId: m1Id }], 1, nestedInMerge);

  // Schema reader, static validator (verifies slot-4 is on frontline across BOTH cross-fork sources b1a & b2!), and host guard all pass!
  const plan: ConditionalBattlePlan = { version: 1, turns: [turn] };
  assert.equal(readConditionalBattlePlan(plan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(plan), []);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: plan }),
    [],
  );

  // flattenTreePathToLinearActions for { kind: 'merge', mergeId: m1Id } prefixes full path `b1-pre + b1a-swap + b1a-sk`
  // so `m1-sk` (actor: slot-4) resolves cleanly to frontSlot 1 ('a')!
  const flattenedMerge = flattenTreePathToLinearActions(turn, [{ kind: 'merge', mergeId: m1Id }]);
  assert.deepEqual(flattenedMerge, [
    { type: 'servantSkill', skill: 'a', targets: [] },
    { type: 'orderChange', starting: '1', sub: '1' },
    { type: 'servantSkill', skill: 'd', targets: [] },
    { type: 'servantSkill', skill: 'a', targets: [] },
  ]);

  // Path 1: b1 -> b1a -> jumps straight to m1 (SKIPS b1-only-tail!) -> fork-in-merge -> sub-np
  const resB1A = evaluateConditionalTurn(
    plan,
    0,
    makeObs(
      [
        { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
        { position: 1, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
        { position: 2, ownerInstanceId: 'slot-2', color: 'arts', usable: true },
        { position: 3, ownerInstanceId: 'slot-2', color: 'arts', usable: true },
        { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
      ],
      { 'slot-1': true, 'slot-2': true, 'slot-3': true, 'slot-4': true },
    ),
  );
  assert.equal(resB1A.status, 'completed');
  assert.equal(resB1A.branchHits['fork-1'], 'b1');
  assert.equal(resB1A.branchHits['fork-2'], 'b1a');
  assert.equal(resB1A.branchHits['fork-in-merge'], 'sub-np');
  assert.deepEqual(
    resB1A.executedSteps.map((s) => s.instructionId),
    ['fork-1', 'b1-pre', 'fork-2', 'b1a-swap', 'b1a-sk', 'm1-sk', 'fork-in-merge', 'sub-sk-np'],
  );

  // Path 2: b1 -> b1b -> executes b1-only-tail and does NOT run m1!
  const resB1B = evaluateConditionalTurn(
    plan,
    0,
    makeObs(
      [
        { position: 0, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
        { position: 1, ownerInstanceId: 'slot-1', color: 'buster', usable: true },
        { position: 2, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
        { position: 3, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
        { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
      ],
      { 'slot-1': true, 'slot-2': true, 'slot-3': true, 'slot-4': true },
    ),
  );
  assert.equal(resB1B.status, 'completed');
  assert.equal(resB1B.branchHits['fork-1'], 'b1');
  assert.equal(resB1B.branchHits['fork-2'], 'b1b');
  assert.equal(resB1B.branchHits['fork-in-merge'], undefined);
  assert.deepEqual(
    resB1B.executedSteps.map((s) => s.instructionId),
    ['fork-1', 'b1-pre', 'fork-2', 'b1b-sk', 'b1-only-tail'],
  );

  // Path 3: b2 (outer sibling) -> executes b2 + m1 -> fork-in-merge -> sub-no-np
  const resB2 = evaluateConditionalTurn(
    plan,
    0,
    makeObs(
      [
        { position: 0, ownerInstanceId: 'slot-1', color: 'quick', usable: true },
        { position: 1, ownerInstanceId: 'slot-2', color: 'quick', usable: true },
        { position: 2, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
        { position: 3, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
        { position: 4, ownerInstanceId: 'slot-3', color: 'quick', usable: true },
      ],
      { 'slot-1': true, 'slot-2': true, 'slot-3': true, 'slot-4': false },
    ),
  );
  assert.equal(resB2.status, 'completed');
  assert.equal(resB2.branchHits['fork-1'], 'b2');
  assert.equal(resB2.branchHits['fork-2'], undefined);
  assert.equal(resB2.branchHits['fork-in-merge'], 'sub-no-np');
  assert.deepEqual(
    resB2.executedSteps.map((s) => s.instructionId),
    ['fork-1', 'b2-swap', 'b2-sk', 'm1-sk', 'fork-in-merge', 'sub-sk-charge'],
  );

  // Verify cyclic turn-level merges (both merge->merge AND branch-inside-merge->earlier-merge) are rejected!
  const cyclicTurnPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't-cycle',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-cycle',
            type: 'branch',
            branches: [
              { id: 'b1', label: 'B1', actions: [], convergeTo: 'm1' },
              { id: 'b2', label: 'B2', actions: [], convergeTo: 'm1' },
            ],
            routes: [],
            defaultBranchId: 'b1',
          },
        ],
        merges: [
          { id: 'm1', label: 'M1', actions: [], convergeTo: 'm2' },
          { id: 'm2', label: 'M2', actions: [], convergeTo: 'm1' }, // backward cycle!
        ],
      },
    ],
  };
  assert.equal(readConditionalBattlePlan(cyclicTurnPlan).kind, 'invalid');
  assert.ok(validateConditionalBattlePlan(cyclicTurnPlan).some((i) => i.code === 'cyclic_branch_merge'));

  const nestedBackEdgePlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't-nested-cycle',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-top',
            type: 'branch',
            branches: [
              { id: 'b1', label: 'B1', actions: [], convergeTo: 'm1' },
              { id: 'b2', label: 'B2', actions: [], convergeTo: 'm1' },
            ],
            routes: [],
            defaultBranchId: 'b1',
          },
        ],
        merges: [
          {
            id: 'm1',
            label: 'M1',
            actions: [
              {
                id: 'br-inside-m1',
                type: 'branch',
                branches: [{ id: 'loop', label: 'Loop', actions: [], convergeTo: 'm1' }],
                routes: [],
                defaultBranchId: 'loop',
              },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(readConditionalBattlePlan(nestedBackEdgePlan).kind, 'invalid');
  assert.ok(validateConditionalBattlePlan(nestedBackEdgePlan).some((i) => i.code === 'cyclic_branch_merge'));

  // Verify updateTurnMergeSources & removeTurnMerge clean up cross-fork convergeTo references cleanly
  const updated = updateTurnMergeSources(
    turn,
    m1Id,
    [
      { branchInstId: 'fork-2', branchId: 'b1b' },
      { branchInstId: 'fork-1', branchId: 'b2' },
    ],
    '合并 1B+2',
  );
  const endpointsUpdated = collectTurnBranches(updated);
  assert.equal(endpointsUpdated.find((e) => e.branchId === 'b1a')?.convergeTo, null);
  assert.equal(endpointsUpdated.find((e) => e.branchId === 'b1b')?.convergeTo, m1Id);
  assert.equal(endpointsUpdated.find((e) => e.branchId === 'b2')?.convergeTo, m1Id);
  assert.equal(updated.merges?.[0].label, '合并 1B+2');

  const removed = removeTurnMerge(updated, m1Id);
  assert.equal(removed.merges, undefined);
  assert.equal(collectTurnBranches(removed).every((e) => e.convergeTo === null), true);
});

test('computeTurnWaveFlow: wave == 1/2/default narrowing, expectedNextWave exit computation, mismatch & unreachable warnings', () => {
  // 1. narrowWaveSetByCondition across operators & boolean combinators
  assert.deepEqual(
    narrowWaveSetByCondition([1, 2, 3], {
      kind: 'atomic',
      subject: 'battle_progress',
      attribute: 'wave',
      op: 'eq',
      value: 1,
    }),
    { matched: [1], guaranteedFalseForRemaining: [2, 3] },
  );
  assert.deepEqual(
    narrowWaveSetByCondition([1, 2, 3], {
      kind: 'atomic',
      subject: 'battle_progress',
      attribute: 'wave',
      op: 'between',
      value: 2,
      valueMax: 3,
    }),
    { matched: [2, 3], guaranteedFalseForRemaining: [1] },
  );
  assert.deepEqual(
    narrowWaveSetByCondition([1, 2, 3], {
      kind: 'atomic',
      subject: 'battle_progress',
      attribute: 'wave',
      op: 'not_in',
      value: [1, 3],
    }),
    { matched: [2], guaranteedFalseForRemaining: [1, 3] },
  );
  // Impure AND: wave==1 AND cards>=2 -> matched=[1], remaining stays [1,2,3] (cards>=2 might be false on W1)
  assert.deepEqual(
    narrowWaveSetByCondition([1, 2, 3], {
      kind: 'all',
      items: [
        { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
        { kind: 'atomic', subject: 'command_cards', attribute: 'usable', member: { kind: 'frontSlot', slot: 1 }, op: 'gte', value: 2 },
      ],
    }),
    { matched: [1], guaranteedFalseForRemaining: [1, 2, 3] },
  );
  // Pure NOT: NOT (wave == 1) -> matched=[2,3], remaining=[1]
  assert.deepEqual(
    narrowWaveSetByCondition([1, 2, 3], {
      kind: 'not',
      item: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
    }),
    { matched: [2, 3], guaranteedFalseForRemaining: [1] },
  );
  assert.equal(formatWaveList([2]), 'W2');
  assert.equal(formatWaveList([2, 1, 2]), 'W1/W2');
  assert.equal(formatWaveList([]), '—');

  // 2. Dynamic multi-wave turn: wave == 1 (nextWave -> W2), wave == 2 (nextWave -> W3), default (W3, sameWave -> W3)
  const waveTurn: ConditionalTurnBlock = {
    id: 'w-dyn',
    wave: 1,
    turn: 2,
    actions: [
      {
        id: 'fork-w',
        type: 'branch',
        branches: [
          {
            id: 'b-w1',
            label: '一面清场',
            actions: [
              {
                id: 'pk-1',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: true,
              },
            ],
          },
          {
            id: 'b-w2',
            label: '二面清场',
            actions: [
              {
                id: 'pk-2',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: true,
              },
            ],
          },
          {
            id: 'b-w3',
            label: '三面留怪',
            actions: [
              {
                id: 'pk-3',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: false,
              },
            ],
          },
        ],
        routes: [
          {
            id: 'r-w1',
            when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
            targetBranchId: 'b-w1',
          },
          {
            id: 'r-w2',
            when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 2 },
            targetBranchId: 'b-w2',
          },
        ],
        defaultBranchId: 'b-w3',
      },
    ],
  };

  const flow1 = computeTurnWaveFlow(waveTurn);
  assert.deepEqual(flow1.byBranchKey['fork-w:b-w1'], { entryWaves: [1], exitWaves: [2], endedByAttack: true });
  assert.deepEqual(flow1.byBranchKey['fork-w:b-w2'], { entryWaves: [2], exitWaves: [3], endedByAttack: true });
  assert.deepEqual(flow1.byBranchKey['fork-w:b-w3'], { entryWaves: [3], exitWaves: [3], endedByAttack: true });
  assert.deepEqual(flow1.turnExitWaves, [2, 3]);
  assert.deepEqual(flow1.warnings, []);

  // collectTurnBranches carries entryWaves & exitWaves on each endpoint
  const endpoints = collectTurnBranches(waveTurn);
  assert.deepEqual(endpoints.find((e) => e.branchId === 'b-w1')?.exitWaves, [2]);
  assert.deepEqual(endpoints.find((e) => e.branchId === 'b-w3')?.entryWaves, [3]);

  // Schema & partyEditor host guard allow pickCards.expectedNextWave cleanly
  const wavePlan: ConditionalBattlePlan = { version: 1, turns: [waveTurn] };
  assert.equal(readConditionalBattlePlan(wavePlan).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(wavePlan), []);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: wavePlan }),
    [],
  );

  // 3. Same-wave W1 turn: branch A stays W1 (expectedNextWave: false) vs branch B exits W2 (expectedNextWave: true) -> turnExitWaves = [1, 2]
  const splitExitTurn: ConditionalTurnBlock = {
    id: 'w1-split',
    wave: 1,
    turn: 1,
    actions: [
      {
        id: 'fork-s',
        type: 'branch',
        branches: [
          {
            id: 'stay',
            label: '补刀留在W1',
            actions: [
              {
                id: 'pk-stay',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: false,
              },
            ],
          },
          {
            id: 'advance',
            label: '直接进W2',
            actions: [
              {
                id: 'pk-adv',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: true,
              },
            ],
          },
        ],
        routes: [
          {
            id: 'r-stay',
            when: {
              kind: 'atomic',
              subject: 'command_cards',
              attribute: 'buster',
              member: { kind: 'frontSlot', slot: 1 },
              op: 'lt',
              value: 2,
            },
            targetBranchId: 'stay',
          },
        ],
        defaultBranchId: 'advance',
      },
    ],
  };
  const flowSplit = computeTurnWaveFlow(splitExitTurn);
  assert.deepEqual(flowSplit.byBranchKey['fork-s:stay'].exitWaves, [1]);
  assert.deepEqual(flowSplit.byBranchKey['fork-s:advance'].exitWaves, [2]);
  assert.deepEqual(flowSplit.turnExitWaves, [1, 2]);
  assert.deepEqual(flowSplit.warnings, []);

  // 4. converge_wave_mismatch (W1 + W2 converging to m1) AND unreachable_wave_branch (wave == 1 AND wave == 2)
  const warnTurn: ConditionalTurnBlock = {
    id: 'w-warn',
    wave: 1,
    turn: 2,
    actions: [
      {
        id: 'fork-warn',
        type: 'branch',
        branches: [
          { id: 'b-dead', label: '矛盾分支', actions: [] },
          { id: 'b-one', label: '一面', actions: [], convergeTo: 'm-mix' },
          { id: 'b-two', label: '二面', actions: [], convergeTo: 'm-mix' },
          { id: 'b-three', label: '三面', actions: [] },
        ],
        routes: [
          {
            id: 'r-dead',
            when: {
              kind: 'all',
              items: [
                { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
                { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 2 },
              ],
            },
            targetBranchId: 'b-dead',
          },
          {
            id: 'r-one',
            when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 1 },
            targetBranchId: 'b-one',
          },
          {
            id: 'r-two',
            when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 2 },
            targetBranchId: 'b-two',
          },
        ],
        defaultBranchId: 'b-three',
      },
    ],
    merges: [{ id: 'm-mix', label: '混面收束', actions: [] }],
  };
  const flowWarn = computeTurnWaveFlow(warnTurn);
  assert.deepEqual(flowWarn.byBranchKey['fork-warn:b-dead'].entryWaves, []);
  assert.equal(flowWarn.byMergeId['m-mix'].waveMismatch, true);
  assert.deepEqual(flowWarn.byMergeId['m-mix'].entryWaves, [1, 2]);
  assert.ok(flowWarn.warnings.some((w) => w.code === 'unreachable_wave_branch' && w.targetId === 'fork-warn:b-dead'));
  assert.ok(flowWarn.warnings.some((w) => w.code === 'converge_wave_mismatch' && w.targetId === 'm-mix'));

  // validateConditionalBattlePlan surfaces both as severity='warning' (never blocking host launch!)
  const valIssues = validateConditionalBattlePlan({ version: 1, turns: [warnTurn] });
  assert.ok(valIssues.some((i) => i.severity === 'warning' && i.code === 'unreachable_wave_branch'));
  assert.ok(valIssues.some((i) => i.severity === 'warning' && i.code === 'converge_wave_mismatch'));
  assert.equal(valIssues.filter((i) => i.severity === 'error').length, 0);
});

test('resolveEffectiveMaxWaves priority, 1-wave raid clamping, and 5-wave quest flow', () => {
  // Priority: questWaveCount > planTotalWaves > fallback (default 3)
  assert.equal(resolveEffectiveMaxWaves({ questWaveCount: 1, planTotalWaves: 4 }), 1);
  assert.equal(resolveEffectiveMaxWaves({ questWaveCount: 5, planTotalWaves: 4 }), 5);
  assert.equal(resolveEffectiveMaxWaves({ questWaveCount: null, planTotalWaves: 4 }), 4);
  assert.equal(resolveEffectiveMaxWaves({ questWaveCount: undefined, planTotalWaves: null }), 3);
  assert.equal(resolveEffectiveMaxWaves({ fallback: 2 }), 2);
  assert.equal(resolveEffectiveMaxWaves(), 3);

  // 1-wave raid: W1 + expectedNextWave: true stays clamped at W1!
  const raidTurn: ConditionalTurnBlock = {
    id: 'raid-t1',
    wave: 1,
    turn: 1,
    actions: [
      {
        id: 'raid-fork',
        type: 'branch',
        branches: [
          {
            id: 'raid-b1',
            label: '暴击秒杀',
            actions: [
              {
                id: 'raid-pk',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: true,
              },
            ],
          },
        ],
        routes: [],
        defaultBranchId: 'raid-b1',
      },
    ],
  };
  const raidFlow = computeTurnWaveFlow(raidTurn, { maxWaves: 1 });
  assert.deepEqual(raidFlow.byBranchKey['raid-fork:raid-b1'], {
    entryWaves: [1],
    exitWaves: [1],
    endedByAttack: true,
  });
  assert.deepEqual(raidFlow.turnExitWaves, [1]);

  // 5-wave quest: W4 + expectedNextWave: true -> exits W5!
  const fiveWaveTurn: ConditionalTurnBlock = {
    id: 'quest5-t4',
    wave: 4,
    turn: 4,
    actions: [
      {
        id: 'q5-fork',
        type: 'branch',
        branches: [
          {
            id: 'q5-w4',
            label: '四面清场',
            actions: [
              {
                id: 'q5-pk4',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: true,
              },
            ],
          },
          {
            id: 'q5-other',
            label: '其他面',
            actions: [
              {
                id: 'q5-pk-other',
                type: 'pickCards',
                defaultPick: {
                  kind: 'pick',
                  pick: { slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }] },
                },
                expectedNextWave: false,
              },
            ],
          },
        ],
        routes: [
          {
            id: 'q5-r4',
            when: { kind: 'atomic', subject: 'battle_progress', attribute: 'wave', op: 'eq', value: 4 },
            targetBranchId: 'q5-w4',
          },
        ],
        defaultBranchId: 'q5-other',
      },
    ],
  };
  const fiveFlow = computeTurnWaveFlow(fiveWaveTurn, { maxWaves: 5 });
  assert.deepEqual(fiveFlow.byBranchKey['q5-fork:q5-w4'], {
    entryWaves: [4],
    exitWaves: [5],
    endedByAttack: true,
  });
  assert.deepEqual(fiveFlow.byBranchKey['q5-fork:q5-other'], {
    entryWaves: [1, 2, 3, 5],
    exitWaves: [1, 2, 3, 5],
    endedByAttack: true,
  });
  const fiveEndpoints = collectTurnBranches(fiveWaveTurn, { maxWaves: 5 });
  assert.deepEqual(fiveEndpoints.find((e) => e.branchId === 'q5-w4')?.exitWaves, [5]);

  // totalWaves schema validation & host guard allowlist (1..15 allowed; 0 and 16 rejected)
  const planWithTotalWaves: ConditionalBattlePlan = {
    version: 1,
    totalWaves: 5,
    turns: [fiveWaveTurn],
  };
  assert.equal(readConditionalBattlePlan(planWithTotalWaves).kind, 'ready');
  assert.deepEqual(validateConditionalBattlePlan(planWithTotalWaves), []);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: planWithTotalWaves }),
    [],
  );
  assert.equal(readConditionalBattlePlan({ ...planWithTotalWaves, totalWaves: 0 }).kind, 'invalid');
  assert.equal(readConditionalBattlePlan({ ...planWithTotalWaves, totalWaves: 16 }).kind, 'invalid');
});

test('battle_progress.totalWaves P0 condition evaluates cleanly, requires zero hand reads, and formats readably', () => {
  assert.deepEqual(CONDITION_CAPABILITIES['battle_progress.totalWaves'], {
    priority: 'P0',
    supportedIn: ['live', 'simulation', 'manual_sample'],
  });

  const condEq1 = {
    kind: 'atomic' as const,
    subject: 'battle_progress' as const,
    attribute: 'totalWaves',
    op: 'eq' as const,
    value: 1,
  };
  const condGte3 = {
    kind: 'atomic' as const,
    subject: 'battle_progress' as const,
    attribute: 'totalWaves',
    op: 'gte' as const,
    value: 3,
  };

  // Zero hand observation needed
  assert.equal(requiredHandAspectsForCondition(condEq1).size, 0);

  // Direct condition evaluation: 1, 5, and null -> unknown
  const obsRaid = makeObs(null);
  obsRaid.progress.totalWaves = 1;
  assert.equal(evaluateCondition(condEq1, obsRaid), 'true');
  assert.equal(evaluateCondition(condGte3, obsRaid), 'false');

  const obsFive = makeObs(null);
  obsFive.progress.totalWaves = 5;
  assert.equal(evaluateCondition(condEq1, obsFive), 'false');
  assert.equal(evaluateCondition(condGte3, obsFive), 'true');

  const obsUnknown = makeObs(null);
  obsUnknown.progress.totalWaves = null;
  assert.equal(evaluateCondition(condEq1, obsUnknown), 'unknown');
  assert.equal(evaluateCondition(condGte3, obsUnknown), 'unknown');

  // Turn-level strategy switching based on totalWaves with 0 hand-read refreshes
  const strategyPlan: ConditionalBattlePlan = {
    version: 1,
    totalWaves: 1,
    turns: [
      {
        id: 'w1-t1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-total-waves',
            type: 'branch',
            branches: [
              { id: 'raid', label: '1面击退战', actions: [{ id: 'sk-raid', type: 'masterSkill', skillSlot: 1 }] },
              { id: 'farm', label: '3面及以上周回', actions: [{ id: 'sk-farm', type: 'masterSkill', skillSlot: 2 }] },
              { id: 'other', label: '其他', actions: [{ id: 'sk-other', type: 'masterSkill', skillSlot: 3 }] },
            ],
            routes: [
              { id: 'r-raid', when: condEq1, targetBranchId: 'raid' },
              { id: 'r-farm', when: condGte3, targetBranchId: 'farm' },
            ],
            defaultBranchId: 'other',
            onUnknown: { policy: 'pause' },
          },
        ],
      },
    ],
  };

  assert.equal(checkConditionalPlanCapabilities(strategyPlan, 'live').supported, true);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: strategyPlan }),
    [],
  );

  let refreshCount = 0;
  const obsAuto = makeObs(null);
  obsAuto.onRefreshHand = () => {
    refreshCount++;
    return { cards: [] };
  };
  // Inherits plan.totalWaves (1) when obs.progress.totalWaves is omitted -> hits 'raid' with 0 hand reads!
  const evalRaid = evaluateConditionalTurn(strategyPlan, 0, obsAuto);
  assert.equal(evalRaid.status, 'completed');
  assert.equal(evalRaid.branchHits['br-total-waves'], 'raid');
  assert.equal(refreshCount, 0);

  // Explicit null pauses safely on unknown
  const obsExplicitNull = makeObs(null);
  obsExplicitNull.progress.totalWaves = null;
  const evalPaused = evaluateConditionalTurn(strategyPlan, 0, obsExplicitNull);
  assert.equal(evalPaused.status, 'paused_unknown');

  // Interactive hand tester passes config.totalWaves cleanly
  const testerCfg = createDefaultHandTesterConfig(null, null, 0);
  testerCfg.totalWaves = 5;
  const testerRes = runInteractiveHandTest(strategyPlan, null, null, testerCfg);
  assert.equal(testerRes.ok, true);
  assert.equal(testerRes.evaluation?.branchHits['br-total-waves'], 'farm');

  // Readable formatter in zh-CN & en-US
  const makeT = (root: Record<string, unknown>) => (key: string, params?: Record<string, unknown>) => {
    const val = key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), root);
    let str = typeof val === 'string' ? val : key;
    if (params) {
      for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{{${k}}}`, String(v));
    }
    return str;
  };
  assert.equal(
    formatConditionReadable(condEq1, { t: makeT(conditionalBattleZhCN as unknown as Record<string, unknown>) }),
    '战斗总面数 = 1',
  );
  assert.equal(
    formatConditionReadable(condGte3, { t: makeT(conditionalBattleEnUS as unknown as Record<string, unknown>) }),
    'Total Waves ≥ 3',
  );
});

test('enemy_roster.remainingCount & visibleCount evaluate cleanly with zero hand reads and format readably', () => {
  assert.deepEqual(CONDITION_CAPABILITIES['enemy_roster.remainingCount'], {
    priority: 'P1',
    supportedIn: ['live', 'simulation', 'manual_sample'],
  });
  assert.deepEqual(CONDITION_CAPABILITIES['enemy_roster.visibleCount'], {
    priority: 'P1',
    supportedIn: ['live', 'simulation', 'manual_sample'],
  });
  assert.deepEqual(CONDITION_CAPABILITIES['enemy_roster.unspawnedCount'], {
    priority: 'P1',
    supportedIn: ['live', 'simulation', 'manual_sample'],
  });

  const condRemEq1 = {
    kind: 'atomic' as const,
    subject: 'enemy_roster' as const,
    attribute: 'remainingCount',
    op: 'eq' as const,
    value: 1,
  };
  const condVisGte2 = {
    kind: 'atomic' as const,
    subject: 'enemy_roster' as const,
    attribute: 'visibleCount',
    op: 'gte' as const,
    value: 2,
  };
  const condUnspawnedEq2 = {
    kind: 'atomic' as const,
    subject: 'enemy_roster' as const,
    attribute: 'unspawnedCount',
    op: 'eq' as const,
    value: 2,
  };
  const condUnspawnedEq0 = {
    kind: 'atomic' as const,
    subject: 'enemy_roster' as const,
    attribute: 'unspawnedCount',
    op: 'eq' as const,
    value: 0,
  };
  const condUnspawnedGte1 = {
    kind: 'atomic' as const,
    subject: 'enemy_roster' as const,
    attribute: 'unspawnedCount',
    op: 'gte' as const,
    value: 1,
  };

  assert.equal(requiredHandAspectsForCondition(condRemEq1).size, 0);
  assert.equal(requiredHandAspectsForCondition(condVisGte2).size, 0);
  assert.equal(requiredHandAspectsForCondition(condUnspawnedGte1).size, 0);

  // Derived unspawnedCount = max(0, remaining - visible): (5, 3) -> 2; (2, 3) -> 0 (clamped); either null -> unknown
  const obsReinforce = makeObs(null);
  obsReinforce.enemyRoster = { remainingCount: 5, visibleCount: 3 };
  assert.equal(evaluateCondition(condUnspawnedEq2, obsReinforce), 'true');
  assert.equal(evaluateCondition(condUnspawnedGte1, obsReinforce), 'true');

  const obsClamped = makeObs(null);
  obsClamped.enemyRoster = { remainingCount: 2, visibleCount: 3 };
  assert.equal(evaluateCondition(condUnspawnedEq0, obsClamped), 'true');
  assert.equal(evaluateCondition(condUnspawnedGte1, obsClamped), 'false');

  const obsPartialNullA = makeObs(null);
  obsPartialNullA.enemyRoster = { remainingCount: 5, visibleCount: null };
  assert.equal(evaluateCondition(condUnspawnedGte1, obsPartialNullA), 'unknown');

  const obsPartialNullB = makeObs(null);
  obsPartialNullB.enemyRoster = { remainingCount: null, visibleCount: 3 };
  assert.equal(evaluateCondition(condUnspawnedGte1, obsPartialNullB), 'unknown');

  const obsOne = makeObs(null);
  obsOne.enemyRoster = { remainingCount: 1, visibleCount: 1 };
  assert.equal(evaluateCondition(condRemEq1, obsOne), 'true');
  assert.equal(evaluateCondition(condVisGte2, obsOne), 'false');

  const obsThree = makeObs(null);
  obsThree.enemyRoster = { remainingCount: 3, visibleCount: 3 };
  assert.equal(evaluateCondition(condRemEq1, obsThree), 'false');
  assert.equal(evaluateCondition(condVisGte2, obsThree), 'true');

  const obsNull = makeObs(null);
  obsNull.enemyRoster = { remainingCount: null, visibleCount: null };
  assert.equal(evaluateCondition(condRemEq1, obsNull), 'unknown');
  assert.equal(evaluateCondition(condVisGte2, obsNull), 'unknown');
  assert.equal(evaluateCondition(condRemEq1, makeObs(null)), 'unknown');

  const enemyPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 'w1-t1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'br-enemy',
            type: 'branch',
            branches: [
              { id: 'single-boss', label: '单体击杀', actions: [{ id: 'sk-st', type: 'masterSkill', skillSlot: 1 }] },
              { id: 'multi-wave', label: '群体清场', actions: [{ id: 'sk-aoe', type: 'masterSkill', skillSlot: 2 }] },
            ],
            routes: [
              { id: 'r-rem-1', when: condRemEq1, targetBranchId: 'single-boss' },
            ],
            defaultBranchId: 'multi-wave',
            onUnknown: { policy: 'pause' },
          },
        ],
      },
    ],
  };

  assert.equal(checkConditionalPlanCapabilities(enemyPlan, 'live').supported, true);
  assert.deepEqual(
    computePartyEditorUnsupportedReasons({ version: 1, conditionalBattle: enemyPlan }),
    [],
  );

  let refreshCount = 0;
  obsOne.onRefreshHand = () => {
    refreshCount++;
    return { cards: [] };
  };
  const evalSingle = evaluateConditionalTurn(enemyPlan, 0, obsOne);
  assert.equal(evalSingle.status, 'completed');
  assert.equal(evalSingle.branchHits['br-enemy'], 'single-boss');
  assert.equal(refreshCount, 0);

  const evalUnknown = evaluateConditionalTurn(enemyPlan, 0, obsNull);
  assert.equal(evalUnknown.status, 'paused_unknown');

  const testerCfg = createDefaultHandTesterConfig(null, null, 0);
  testerCfg.remainingEnemyCount = 1;
  testerCfg.visibleEnemyCount = 1;
  const testerRes = runInteractiveHandTest(enemyPlan, null, null, testerCfg);
  assert.equal(testerRes.ok, true);
  assert.equal(testerRes.evaluation?.branchHits['br-enemy'], 'single-boss');

  const makeT = (root: Record<string, unknown>) => (key: string, params?: Record<string, unknown>) => {
    const val = key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), root);
    let str = typeof val === 'string' ? val : key;
    if (params) {
      for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{{${k}}}`, String(v));
    }
    return str;
  };
  assert.equal(
    formatConditionReadable(condRemEq1, { t: makeT(conditionalBattleZhCN as unknown as Record<string, unknown>) }),
    '剩余敌人数 = 1',
  );
  assert.equal(
    formatConditionReadable(condVisGte2, { t: makeT(conditionalBattleZhCN as unknown as Record<string, unknown>) }),
    '在场敌人数 ≥ 2',
  );
  assert.equal(
    formatConditionReadable(condUnspawnedGte1, { t: makeT(conditionalBattleZhCN as unknown as Record<string, unknown>) }),
    '未登场敌人数 ≥ 1',
  );
  assert.equal(
    formatConditionReadable(condRemEq1, { t: makeT(conditionalBattleEnUS as unknown as Record<string, unknown>) }),
    'Remaining Enemies = 1',
  );
  assert.equal(
    formatConditionReadable(condVisGte2, { t: makeT(conditionalBattleEnUS as unknown as Record<string, unknown>) }),
    'Visible Enemies ≥ 2',
  );
  assert.equal(
    formatConditionReadable(condUnspawnedGte1, { t: makeT(conditionalBattleEnUS as unknown as Record<string, unknown>) }),
    'Unspawned Enemies ≥ 1',
  );
});
