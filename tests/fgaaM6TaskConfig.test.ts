import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canExecuteInGameFormation,
  computeBondBackfillEligibleSlots,
  defaultBondManagementConfig,
  defaultFreeQuestClearConfig,
  defaultInGameFormationConfig,
  readBondManagementConfig,
  readFreeQuestClearConfig,
  readInGameFormationConfig,
  validateBondManagementConfig,
  validateFreeQuestClearConfig,
  validateInGameFormationConfig,
} from '../src/fgaa/m6TaskConfig.ts';

test('FreeQuestClearConfig validates version, bounds, resume cursor, and preserves unknown fields', () => {
  const cfg = defaultFreeQuestClearConfig('cn', {
    chapterScope: ['war-100', 'war-311'],
    maxRuns: 20,
    refillResource: 'Gold',
    maxRefills: 3,
    resumeCursor: { chapterId: 'war-100', questId: 93000001, phase: 3, lastVerifiedAtMs: 1793000000000 },
  });
  cfg.futureExtension = { keep: true };

  const parsed = readFreeQuestClearConfig(cfg);
  assert.equal(parsed.kind, 'ready');
  if (parsed.kind !== 'ready') throw new Error('unreachable');
  assert.deepEqual(parsed.value.futureExtension, { keep: true });
  assert.deepEqual(validateFreeQuestClearConfig(parsed.value), []);

  // Empty chapterScope or disabled CLEAR reverification produces blocking errors.
  const emptyScope = defaultFreeQuestClearConfig('cn', { requireClearRowReverification: false });
  const codes = validateFreeQuestClearConfig(emptyScope).map((i) => i.code);
  assert.ok(codes.includes('chapter_scope_required'));
  assert.ok(codes.includes('clear_reverification_required'));

  // Future version & malformed shapes remain preserved without silent edit.
  const v2 = readFreeQuestClearConfig({ version: 2, future: true });
  assert.equal(v2.kind, 'unsupported');
  assert.equal(readFreeQuestClearConfig({ ...cfg, maxRuns: 0 }).kind, 'invalid');
  assert.equal(readFreeQuestClearConfig({ ...cfg, chapterScope: ['war-100', 'war-100'] }).kind, 'invalid');
});

test('InGameFormationConfig defaults strictly to enabled=false and enforces party slot 1-15, diff confirmation, and support protection', () => {
  const def = defaultInGameFormationConfig();
  assert.equal(def.enabled, false);
  assert.equal(def.protectSupportSlot, true);
  assert.equal(def.blockBattleOnPartialFailure, true);

  // Disabled by default -> execution blocked (simulation drafts never mutate game party).
  const blockedDefault = canExecuteInGameFormation(def, 'fp-abc');
  assert.equal(blockedDefault.allowed, false);
  assert.ok(blockedDefault.reasons.includes('in_game_formation_disabled'));

  // Enabled without matching diff confirmation -> blocked!
  const unconfirmed = defaultInGameFormationConfig({
    enabled: true,
    targetPartySlot: 5,
    diffConfirmedFingerprint: 'fp-old',
  });
  assert.equal(canExecuteInGameFormation(unconfirmed, 'fp-new').allowed, false);
  assert.ok(
    canExecuteInGameFormation(unconfirmed, 'fp-new').reasons.includes(
      'diff_preview_not_confirmed_for_current_draft',
    ),
  );

  // Enabled + confirmed fingerprint + valid slot 1..15 + support protection -> allowed!
  const ready = defaultInGameFormationConfig({
    enabled: true,
    targetPartySlot: 15,
    diffConfirmedFingerprint: 'fp-new',
  });
  ready.extraKey = 'preserve';
  const parsed = readInGameFormationConfig(ready);
  assert.equal(parsed.kind, 'ready');
  if (parsed.kind !== 'ready') throw new Error('unreachable');
  assert.equal(parsed.value.extraKey, 'preserve');
  assert.deepEqual(validateInGameFormationConfig(parsed.value), []);
  assert.deepEqual(canExecuteInGameFormation(parsed.value, 'fp-new'), { allowed: true, reasons: [] });

  // Disabling support protection or out-of-range party slot rejected.
  assert.ok(
    validateInGameFormationConfig(
      defaultInGameFormationConfig({ protectSupportSlot: false }),
    ).some((i) => i.code === 'support_slot_protection_required'),
  );
  assert.equal(readInGameFormationConfig({ ...ready, targetPartySlot: 16 }).kind, 'invalid');
  assert.equal(readInGameFormationConfig({ ...ready, targetPartySlot: 0 }).kind, 'invalid');
  assert.equal(readInGameFormationConfig({ version: 2 }).kind, 'unsupported');
});

test('BondManagementConfig enforces dual gate for auto-backfill (in-game formation enabled + explicit allowed pool) and protects core & support slots', () => {
  const baseBond = defaultBondManagementConfig({
    targets: [
      { svtId: 504500, targetBondLv: 10 },
      { svtId: 105600, targetBondLv: 15 },
    ],
  });
  baseBond.unknownBondField = [1, 2];
  const parsed = readBondManagementConfig(baseBond);
  assert.equal(parsed.kind, 'ready');
  if (parsed.kind !== 'ready') throw new Error('unreachable');
  assert.deepEqual(parsed.value.unknownBondField, [1, 2]);
  assert.deepEqual(validateBondManagementConfig(parsed.value, defaultInGameFormationConfig()), []);

  // Auto-backfill enabled WITHOUT in-game formation enabled OR with empty allowedServantIds -> rejected!
  const invalidBackfill = defaultBondManagementConfig({
    autoBackfill: {
      enabled: true,
      allowedServantIds: [],
      protectedCoreSlots: [0, 1],
      protectSupportSlot: true,
    },
  });
  const badCodes = validateBondManagementConfig(
    invalidBackfill,
    defaultInGameFormationConfig({ enabled: false }),
    2,
  ).map((i) => i.code);
  assert.ok(badCodes.includes('auto_backfill_requires_in_game_formation'));
  assert.ok(badCodes.includes('auto_backfill_requires_allowed_pool'));

  // With in-game formation enabled + explicit allowed pool + protected core slots [0, 1] + support slot 2 -> valid, eligible slots = [3, 4, 5]!
  const validBackfill = defaultBondManagementConfig({
    autoBackfill: {
      enabled: true,
      allowedServantIds: [406000, 100100],
      protectedCoreSlots: [0, 1],
      protectSupportSlot: true,
    },
  });
  assert.deepEqual(
    validateBondManagementConfig(
      validBackfill,
      defaultInGameFormationConfig({ enabled: true, diffConfirmedFingerprint: 'fp' }),
      2,
    ),
    [],
  );
  assert.deepEqual(computeBondBackfillEligibleSlots(validBackfill, 2), [3, 4, 5]);

  // Disabling stopOnRecognitionFailure or future version rejected cleanly.
  assert.ok(
    validateBondManagementConfig(
      defaultBondManagementConfig({ stopOnRecognitionFailure: false }),
      null,
    ).some((i) => i.code === 'recognition_failure_must_stop'),
  );
  assert.equal(readBondManagementConfig({ version: 2 }).kind, 'unsupported');
  assert.equal(
    readBondManagementConfig({ ...baseBond, targets: [{ svtId: 504500, targetBondLv: 16 }] }).kind,
    'invalid',
  );
});
