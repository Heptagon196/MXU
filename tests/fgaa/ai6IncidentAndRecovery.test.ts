import test from 'node:test';
import assert from 'node:assert/strict';
import { IncidentRecorder } from '../../src/fgaa/ai/incidentRecorder';
import {
  diffBattleTraces,
  SmartRecoveryController,
  type LiveDeviceSnapshot,
  type RecordingGameController,
} from '../../src/fgaa/ai/smartRecoveryController';
import type { ProfileScope } from '../../src/fgaa/ai/types';

test('AI-6: incident recorder preserves first anomaly even when AI is off, redacts all injected PII/secrets, honors unchecked attachments, and handles crash/low-disk', () => {
  const recorder = new IncidentRecorder({ maxRingSize: 100 });

  // Normal execution ring buffer
  for (let i = 1; i <= 5; i += 1) {
    recorder.recordNormalEvent('run_10', {
      relativeMs: i * 1000,
      timestamp: `2026-12-20T03:00:0${i}Z`,
      phase: 'battle',
      actor: 'executor',
      actionId: `battle_run_${i}_settled`,
      expected: 'settled',
      observed: `run ${i}/10 settled`,
      outcome: 'ok',
    });
  }

  // Run 8 stalls on network popup; AI is OFF, local recovery fails once, then AI recovery succeeds (simulated)
  const inc = recorder.openIncident({
    runId: 'run_10',
    platform: 'android',
    connectionMode: 'VIRTUAL_CONFIRMED',
    module: 'battle',
    region: 'CN',
    questId: 93000001,
    questPhase: 3,
    wave: 2,
    turn: 2,
    aiRecoveryEnabled: false,
    firstAnomalyCode: 'NETWORK_RETRY_DIALOG',
    firstAnomalyStep: 'battle_wave2_click_card',
    lastConfirmedStep: 'battle_run_7_settled',
    targetGoalSummary: '10 场冬木 X-A',
    progressAtInterrupt: '7/10',
    observedDetail:
      'Bearer sk-secret-injected-9999 at C:\\Users\\Alice\\fgaa adb=127.0.0.1:16384 friend=SecretFriend99',
    reproConfig: {
      questId: 93000001,
      apiKey: 'sk-should-be-stripped-1234',
      authToken: 'secret-token-xyz',
      wave: 2,
    },
    nowIso: '2026-12-20T03:05:00Z',
  });

  // Low disk space drops optional attachment without throwing
  assert.equal(
    recorder.addAttachment(
      inc.incidentId,
      {
        evidenceId: 'ev_dropped',
        label: 'dropped',
        filename: 'a.png',
        verifiedGameWindowOnly: true,
        redactedPixelsApplied: true,
        dataUrlOrPlaceholder: 'img',
        selectedForExport: true,
      },
      true,
    ),
    false,
  );

  // Add 3 attachments: 1 selected game-only, 1 unchecked by user, 1 unverified (contains other app)
  recorder.addAttachment(inc.incidentId, {
    evidenceId: 'ev_ok',
    label: '异常弹窗',
    filename: 'popup.png',
    verifiedGameWindowOnly: true,
    redactedPixelsApplied: true,
    dataUrlOrPlaceholder: 'REDACTED_GAME_FRAME_OK',
    selectedForExport: true,
  });
  recorder.addAttachment(inc.incidentId, {
    evidenceId: 'ev_unchecked',
    label: '取消勾选的图',
    filename: 'unchecked.png',
    verifiedGameWindowOnly: true,
    redactedPixelsApplied: true,
    dataUrlOrPlaceholder: 'SHOULD_NOT_BE_IN_BUNDLE',
    selectedForExport: true,
  });
  recorder.setAttachmentSelection(inc.incidentId, 'ev_unchecked', false);
  recorder.addAttachment(inc.incidentId, {
    evidenceId: 'ev_other_app',
    label: '非游戏窗口',
    filename: 'other.png',
    verifiedGameWindowOnly: false,
    redactedPixelsApplied: false,
    dataUrlOrPlaceholder: 'OTHER_APP_LEAK',
    selectedForExport: true,
  });

  recorder.appendRecoveryAttempt(inc.incidentId, {
    relativeMs: 2000,
    timestamp: '2026-12-20T03:05:02Z',
    phase: 'recovery',
    actor: 'local_recovery',
    actionId: 'local_retry_1',
    expected: '弹窗消失',
    observed: '首次重试失败',
    outcome: 'failed',
    attemptState: 'failed',
  });
  recorder.finalizeIncident(inc.incidentId, {
    recoveryOutcome: 'recovered_ai',
    finalProgress: '10/10',
    note: '第 8 场恢复并仅结算一次，共完成 10/10',
  });

  // First anomaly is NEVER overwritten by later recovery
  const after = recorder.getIncident(inc.incidentId)!;
  assert.equal(after.firstAnomalyCode, 'NETWORK_RETRY_DIALOG');

  const bundle = recorder.exportDiagnosticBundle(inc.incidentId, {
    extraSecrets: ['sk-secret-injected-9999'],
    friendNames: ['SecretFriend99'],
    accountNames: ['Alice'],
  });
  const combined = [
    bundle.reportMd,
    bundle.incidentJson,
    bundle.timelineJsonl,
    bundle.reproJson ?? '',
    ...Object.values(bundle.evidenceFiles),
  ].join('\n');

  assert(!combined.includes('sk-secret-injected-9999'), 'API key must be redacted');
  assert(!combined.includes('sk-should-be-stripped-1234'), 'repro apiKey must be stripped');
  assert(!combined.includes('secret-token-xyz'), 'repro authToken must be stripped');
  assert(!combined.includes('127.0.0.1:16384'), 'ADB address must be redacted');
  assert(!combined.includes('C:\\Users\\Alice'), 'local path must be redacted');
  assert(!combined.includes('SecretFriend99'), 'friend name must be redacted');
  assert(!combined.includes('SHOULD_NOT_BE_IN_BUNDLE'), 'unchecked attachment must be excluded');
  assert(!combined.includes('OTHER_APP_LEAK'), 'unverified non-game screenshot must be blocked');
  assert(Object.keys(bundle.evidenceFiles).length === 1);

  // Crash recovery marks unfinished incident as abnormal_exit_unknown
  const openCrash = recorder.openIncident({
    runId: 'run_crash',
    platform: 'windows',
    connectionMode: 'ADB',
    module: 'connection',
    region: 'CN',
    aiRecoveryEnabled: false,
    firstAnomalyCode: 'ADB_LOST',
    firstAnomalyStep: 'capture',
    lastConfirmedStep: 'start',
    targetGoalSummary: '5 场',
    progressAtInterrupt: '1/5',
    observedDetail: 'disconnect',
  });
  assert.equal(recorder.markUnfinishedAfterCrash(), 1);
  assert.equal(recorder.getIncident(openCrash.incidentId)?.recoveryOutcome, 'abnormal_exit_unknown');
});

test('AI-6: smart recovery enforces strict permission matrix, target completion stop (10/10 never starts 11th), drift/rotation/revocation guards, forbidden semantics, and traceDiff', () => {
  const scope: ProfileScope = { profileId: 'acc_cn', region: 'CN' };
  const recorder = new IncidentRecorder();
  const dispatchedClicks: Array<{ targetId: string; operationId: string; displayId: number }> = [];

  let liveFrame: LiveDeviceSnapshot = {
    connectionGeneration: 5,
    displayId: 30,
    orientation: 'landscape',
    gamePackage: 'com.bilibili.fatego',
    screenLocked: false,
    frameFresh: true,
    gameWindowOnlyConfirmed: true,
    currentPage: 'network_error_popup',
    frameSignature: 'sig_popup_v1',
    targets: [
      { targetId: 'btn_retry', semantic: 'network_retry', label: '重试', unique: true, visible: true },
      { targetId: 'btn_repeat', semantic: 'repeat_quest', label: '再次挑战', unique: true, visible: true },
      { targetId: 'btn_refill', semantic: 'refill_ap', label: '吃圣晶石', unique: true, visible: true },
    ],
  };

  const mockController: RecordingGameController = {
    captureCurrentFrame: () => structuredClone(liveFrame),
    clickTarget: (targetId, operationId, displayId) => {
      dispatchedClicks.push({ targetId, operationId, displayId });
      return { status: 'confirmed', observedPageAfter: 'battle_wave2' };
    },
    acquireExclusiveControl: () => true,
    releaseExclusiveControl: () => {},
  };

  const recovery = new SmartRecoveryController(mockController, recorder);

  // 1. Target check: 10/10 already done OR material target reached OR user stopped -> NEVER intervene
  assert.equal(
    recovery.shouldIntervene({ targetRuns: 10, completedRuns: 10 }, true).allow,
    false,
  );
  assert.equal(
    recovery.shouldIntervene({ targetRuns: 10, completedRuns: 9, settlementPendingReconcile: true }, true).allow,
    false,
  );
  assert.equal(
    recovery.shouldIntervene(
      { targetRuns: 10, completedRuns: 4, targetItemId: '6505', targetItemCount: 5, currentItemCount: 5 },
      true,
    ).allow,
    false,
  );
  assert.equal(
    recovery.shouldIntervene({ targetRuns: 10, completedRuns: 7, userPausedOrStopped: true }, true).allow,
    false,
  );
  assert.equal(
    recovery.shouldIntervene({ targetRuns: 10, completedRuns: 7 }, false).allow,
    false,
    'must exhaust local recovery rules before AI',
  );
  assert.equal(
    recovery.shouldIntervene({ targetRuns: 10, completedRuns: 7 }, true).allow,
    true,
  );

  // 2. Active recovery session runs for 7/10 disconnect; chat session trying to borrow recovery grant MUST be denied!
  const recGrant = recovery.createRecoveryRunGrant({
    runId: 'run_10',
    scope,
    connectionGeneration: 5,
    displayId: 30,
    gamePackage: 'com.bilibili.fatego',
    providerId: 'p1',
    expiresAt: '2026-12-20T05:00:00Z',
  });
  assert.equal(recovery.beginFaultRecovery(recGrant.grantId, Date.parse('2026-12-20T03:00:00Z')).ok, true);

  // Chat tries to hijack active recovery grant
  assert.equal(
    recovery.captureGame({
      grantId: recGrant.grantId,
      sessionScope: 'chat',
      scope,
      purpose: 'sneak capture',
      nowMs: Date.parse('2026-12-20T03:00:05Z'),
    }).status,
    'denied',
  );
  // MCP tries to call game.capture -> denied
  assert.equal(
    recovery.captureGame({
      grantId: recGrant.grantId,
      sessionScope: 'mcp',
      scope,
      purpose: 'mcp capture',
      nowMs: Date.parse('2026-12-20T03:00:05Z'),
    }).status,
    'denied',
  );

  // Valid recovery capture filters out forbidden targets (repeat_quest, refill_ap)
  const cap = recovery.captureGame({
    grantId: recGrant.grantId,
    sessionScope: 'recovery',
    scope,
    purpose: 'inspect network popup',
    nowMs: Date.parse('2026-12-20T03:00:05Z'),
  });
  assert.equal(cap.status, 'ok');
  const capData = cap.data as { frameId: string; targets: Array<{ targetId: string }> };
  assert.deepEqual(
    capData.targets.map((t) => t.targetId),
    ['btn_retry'],
    'repeat_quest and refill_ap must never be offered to the model',
  );

  // Forbidden semantic click (repeat_quest) directly rejected
  const evilRepeat = recovery.clickGame({
    grantId: recGrant.grantId,
    sessionScope: 'recovery',
    scope,
    frameId: capData.frameId,
    targetId: 'btn_repeat',
    operationId: 'op_repeat_1',
    purpose: 'start 11th run',
    nowMs: Date.parse('2026-12-20T03:00:06Z'),
  });
  assert.equal(evilRepeat.status, 'denied');
  assert.equal(dispatchedClicks.length, 0);

  // Valid retry click executes ONCE; duplicate operationId returns cached result without clicking twice
  const retry1 = recovery.clickGame({
    grantId: recGrant.grantId,
    sessionScope: 'recovery',
    scope,
    frameId: capData.frameId,
    targetId: 'btn_retry',
    operationId: 'op_retry_1',
    purpose: 'retry network popup',
    nowMs: Date.parse('2026-12-20T03:00:07Z'),
  });
  assert.equal(retry1.status, 'ok');
  const retryDup = recovery.clickGame({
    grantId: recGrant.grantId,
    sessionScope: 'recovery',
    scope,
    frameId: capData.frameId,
    targetId: 'btn_retry',
    operationId: 'op_retry_1',
    purpose: 'retry network popup',
    nowMs: Date.parse('2026-12-20T03:00:08Z'),
  });
  assert.equal(retryDup.status, 'ok');
  assert.equal(dispatchedClicks.length, 1, 'duplicate operationId must not double click');

  // Screen changed / player intervened before click -> rejected
  liveFrame = { ...liveFrame, frameSignature: 'sig_user_took_over' };
  const staleClick = recovery.clickGame({
    grantId: recGrant.grantId,
    sessionScope: 'recovery',
    scope,
    frameId: capData.frameId,
    targetId: 'btn_retry',
    operationId: 'op_retry_2',
    purpose: 'late model click after user intervened',
    nowMs: Date.parse('2026-12-20T03:00:09Z'),
  });
  assert.equal(staleClick.status, 'denied');
  assert.equal(staleClick.failureReason, 'SCREEN_CHANGED_BEFORE_CLICK');

  // Display drift -> capture blocked (never falls back to Display 0)
  liveFrame = { ...liveFrame, displayId: 0 };
  const driftCap = recovery.captureGame({
    grantId: recGrant.grantId,
    sessionScope: 'recovery',
    scope,
    purpose: 'check after drift',
    nowMs: Date.parse('2026-12-20T03:00:10Z'),
  });
  assert.equal(driftCap.status, 'denied');
  assert.equal(driftCap.failureReason, 'DISPLAY_OR_PACKAGE_DRIFT');

  // Restore display -> test chat single-capture cannot click, and chat single-click cannot capture or be reused
  liveFrame = { ...liveFrame, displayId: 30, frameSignature: 'sig_popup_v2' };
  const singleCapGrant = recovery.createChatSingleCaptureGrant({
    scope,
    connectionGeneration: 5,
    displayId: 30,
    gamePackage: 'com.bilibili.fatego',
    providerId: 'p1',
    expiresAt: '2026-12-20T05:00:00Z',
  });
  assert.equal(
    recovery.clickGame({
      grantId: singleCapGrant.grantId,
      sessionScope: 'chat',
      scope,
      frameId: 'any',
      targetId: 'btn_retry',
      operationId: 'op_chat_bad_1',
      purpose: 'abuse capture grant',
      nowMs: Date.parse('2026-12-20T03:00:11Z'),
    }).status,
    'denied',
  );
  const singleClickGrant = recovery.createChatSingleClickGrant({
    scope,
    connectionGeneration: 5,
    displayId: 30,
    gamePackage: 'com.bilibili.fatego',
    providerId: 'p1',
    lockedTargetId: 'btn_retry',
    expiresAt: '2026-12-20T05:00:00Z',
  });
  assert.equal(
    recovery.captureGame({
      grantId: singleClickGrant.grantId,
      sessionScope: 'chat',
      scope,
      purpose: 'abuse click grant',
      nowMs: Date.parse('2026-12-20T03:00:11Z'),
    }).status,
    'denied',
  );

  // Revocation immediately blocks all subsequent clicks
  recovery.revokeGrant(recGrant.grantId);
  assert.equal(
    recovery.clickGame({
      grantId: recGrant.grantId,
      sessionScope: 'recovery',
      scope,
      frameId: capData.frameId,
      targetId: 'btn_retry',
      operationId: 'op_after_revoke',
      purpose: 'after stop',
      nowMs: Date.parse('2026-12-20T03:00:12Z'),
    }).status,
    'denied',
  );

  // 3. battle.traceDiff pinpoints earliest divergence between simulation and live run
  const diff = diffBattleTraces(
    [
      { wave: 1, turn: 1, action: 'S1', npAfter: 50 },
      { wave: 1, turn: 1, action: 'S2', npAfter: 100 },
      { wave: 1, turn: 1, action: 'NP1', damage: 150000 },
    ],
    [
      { wave: 1, turn: 1, action: 'S1', npAfter: 50 },
      { wave: 1, turn: 1, action: 'S2', npAfter: 80 }, // Diverges here!
      { wave: 1, turn: 1, action: 'NP1', damage: 0 },
    ],
  );
  assert.equal(diff.matched, false);
  assert.equal(diff.firstDivergenceIndex, 1);
  assert(diff.likelyCause?.includes('充能分歧'));
});
