import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  setAgentConsoleBridgeAdapter,
  type AgentConsoleBridgeAdapter,
} from '../../src/fgaa/agentConsole/agentConsoleBridge';
import {
  assertRemoteProfileAlignment,
  evaluateRemoteProfileAlignment,
  executeRemoteControlAction,
  fetchRemoteTargetStatus,
  ProfileRegionMismatchError,
  saveRemoteDraft,
  useRemoteTargetStore,
  validateAndStageRemotePatch,
} from '../../src/fgaa/agentConsole/remotePiTools';
import {
  DEFAULT_SESSION_CAPABILITIES,
  type OutboundRemotePeerRecord,
  type RemotePeerHttpResponse,
} from '../../src/fgaa/agentConsole/types';
import {
  SmartRecoveryController,
  type RecordingGameController,
} from '../../src/fgaa/ai/smartRecoveryController';

function createMockBridge(overrides: Partial<AgentConsoleBridgeAdapter> = {}): AgentConsoleBridgeAdapter {
  const unimplemented = (name: string) => () => {
    throw new Error(`Unexpected bridge call: ${name}`);
  };
  return {
    getStatus: unimplemented('getStatus'),
    getSettings: unimplemented('getSettings'),
    updateSettings: unimplemented('updateSettings'),
    updateScreenshotSettings: unimplemented('updateScreenshotSettings'),
    start: unimplemented('start'),
    stop: unimplemented('stop'),
    restart: unimplemented('restart'),
    localInterfaces: unimplemented('localInterfaces'),
    listSessions: unimplemented('listSessions'),
    createSession: unimplemented('createSession'),
    rotateSession: unimplemented('rotateSession'),
    revokeSession: unimplemented('revokeSession'),
    revokeAllSessions: unimplemented('revokeAllSessions'),
    listMcpClients: unimplemented('listMcpClients'),
    createMcpClient: unimplemented('createMcpClient'),
    revokeMcpClient: unimplemented('revokeMcpClient'),
    localTakeover: unimplemented('localTakeover'),
    localEmergencyStop: unimplemented('localEmergencyStop'),
    getRuntimeSnapshot: unimplemented('getRuntimeSnapshot'),
    listDrafts: unimplemented('listDrafts'),
    getDraft: unimplemented('getDraft'),
    rejectDraft: unimplemented('rejectDraft'),
    promoteDraft: unimplemented('promoteDraft'),
    getAuditSummary: unimplemented('getAuditSummary'),
    scanLanPeers: unimplemented('scanLanPeers'),
    listInboundTrustedPeers: unimplemented('listInboundTrustedPeers'),
    approvePairChallenge: unimplemented('approvePairChallenge'),
    denyPairChallenge: unimplemented('denyPairChallenge'),
    revokeInboundPeer: unimplemented('revokeInboundPeer'),
    listRemotePeers: async () => [],
    pairRemotePeer: unimplemented('pairRemotePeer'),
    pollRemotePair: unimplemented('pollRemotePair'),
    removeRemotePeer: unimplemented('removeRemotePeer'),
    remoteProxyStatus: unimplemented('remoteProxyStatus'),
    remoteProxyAction: unimplemented('remoteProxyAction'),
    remoteProxyValidatePatch: unimplemented('remoteProxyValidatePatch'),
    remoteProxyStagePatch: unimplemented('remoteProxyStagePatch'),
    remoteProxySaveDraft: unimplemented('remoteProxySaveDraft'),
    notifyAi6RecoveryState: async () => {},
    ...overrides,
  };
}

function makePeer(partial: Partial<OutboundRemotePeerRecord> = {}): OutboundRemotePeerRecord {
  return {
    deviceId: 'android-k80-01',
    deviceName: 'REDMI K80',
    platform: 'android',
    ip: '192.168.1.88',
    port: 12702,
    grantedRole: 'tuner',
    grantedCapabilities: { ...DEFAULT_SESSION_CAPABILITIES },
    tokenHint: '****9a8b',
    expectedProfileId: 'acc-cn-main',
    expectedRegion: 'CN',
    pairedAt: '2026-12-26T00:00:00Z',
    lastConnectedAt: '2026-12-26T01:00:00Z',
    ...partial,
  };
}

function makeStatusResponse(
  profileId: string | null,
  region: string | null,
  ip = '192.168.1.88',
  rediscoveredViaIpDrift = false,
): RemotePeerHttpResponse {
  return {
    status: 200,
    endpointIp: ip,
    endpointPort: 12702,
    rediscoveredViaIpDrift,
    body: {
      ok: true,
      snapshot: {
        profileId,
        region,
        status: 'running',
        runId: 'run-android-01',
        epochs: {
          controlEpoch: 3,
          runConfigRevision: 7,
        },
      },
    },
  };
}

afterEach(() => {
  setAgentConsoleBridgeAdapter(null);
  useRemoteTargetStore.getState().reset();
});

describe('P4-7 Wave 3B — T29 Profile/Region Alignment Guard & Remote Pi Workflow', () => {
  it('blocks remote patch staging and draft saves when (profileId, region) mismatches (T29)', async () => {
    let validateCalls = 0;
    let stageCalls = 0;
    let draftCalls = 0;

    setAgentConsoleBridgeAdapter(
      createMockBridge({
        remoteProxyStatus: async () => makeStatusResponse('acc-jp-alt', 'JP'),
        remoteProxyValidatePatch: async () => {
          validateCalls += 1;
          return makeStatusResponse('acc-jp-alt', 'JP');
        },
        remoteProxyStagePatch: async () => {
          stageCalls += 1;
          return makeStatusResponse('acc-jp-alt', 'JP');
        },
        remoteProxySaveDraft: async () => {
          draftCalls += 1;
          return makeStatusResponse('acc-jp-alt', 'JP');
        },
      }),
    );

    const alignment = evaluateRemoteProfileAlignment(
      { profileId: 'acc-cn-main', region: 'CN' },
      { profileId: 'acc-jp-alt', region: 'JP' },
    );
    assert.equal(alignment.aligned, false);
    assert.equal(alignment.code, 'PROFILE_REGION_MISMATCH');

    assert.throws(
      () =>
        assertRemoteProfileAlignment(
          { profileId: 'acc-cn-main', region: 'CN' },
          { profileId: 'acc-cn-main', region: 'JP' },
        ),
      (err: unknown) =>
        err instanceof ProfileRegionMismatchError && err.code === 'PROFILE_REGION_MISMATCH',
    );

    await assert.rejects(
      () =>
        validateAndStageRemotePatch({
          deviceId: 'android-k80-01',
          localProfile: { profileId: 'acc-cn-main', region: 'CN' },
          patchPayload: { autoskill_cmd: 'a1,b2,4' },
        }),
      (err: unknown) =>
        err instanceof ProfileRegionMismatchError && err.code === 'PROFILE_REGION_MISMATCH',
    );

    await assert.rejects(
      () =>
        saveRemoteDraft({
          deviceId: 'android-k80-01',
          localProfile: { profileId: 'acc-cn-main', region: 'CN' },
          draftPayload: { title: 'Draft A', candidateBattleConfig: {} },
        }),
      (err: unknown) =>
        err instanceof ProfileRegionMismatchError && err.code === 'PROFILE_REGION_MISMATCH',
    );

    assert.equal(validateCalls, 0, 'Mismatch must block validate before any remote IPC');
    assert.equal(stageCalls, 0, 'Mismatch must block stage before any remote IPC');
    assert.equal(draftCalls, 0, 'Mismatch must block draft write before any remote IPC');
  });

  it('normalizes server aliases (Cn/CN, En BFGO/NA) and completes validate -> stage -> draft -> action flow', async () => {
    const calls: string[] = [];

    setAgentConsoleBridgeAdapter(
      createMockBridge({
        listRemotePeers: async () => [makePeer()],
        remoteProxyStatus: async (deviceId) => {
          calls.push(`status:${deviceId}`);
          return makeStatusResponse('acc-cn-main', 'Cn', '192.168.1.99', true);
        },
        remoteProxyValidatePatch: async (params) => {
          calls.push(`validate:${params.deviceId}:${params.expectedProfileId}:${params.expectedRegion}`);
          return {
            status: 200,
            endpointIp: '192.168.1.99',
            endpointPort: 12702,
            rediscoveredViaIpDrift: false,
            body: { ok: true, validationId: 'val-12345' },
          };
        },
        remoteProxyStagePatch: async (params) => {
          calls.push(`stage:${String(params.stagePayload.validationId)}`);
          return {
            status: 202,
            endpointIp: '192.168.1.99',
            endpointPort: 12702,
            rediscoveredViaIpDrift: false,
            body: { ok: true, patchId: 'patch-001', state: 'staged' },
          };
        },
        remoteProxySaveDraft: async (params) => {
          calls.push(`draft:${params.deviceId}:${params.expectedRegion}`);
          return {
            status: 201,
            endpointIp: '192.168.1.99',
            endpointPort: 12702,
            rediscoveredViaIpDrift: false,
            body: { ok: true, draftId: 'draft-001' },
          };
        },
        remoteProxyAction: async (params) => {
          calls.push(`action:${params.action}:${params.expectedRegion}`);
          return {
            status: 202,
            endpointIp: '192.168.1.99',
            endpointPort: 12702,
            rediscoveredViaIpDrift: false,
            body: { ok: true, commandId: 'cmd-001' },
          };
        },
      }),
    );

    const store = useRemoteTargetStore.getState();
    const peers = await store.refreshRemotePeers();
    assert.equal(peers.length, 1);
    store.selectRemotePeer(peers[0]);
    const snap = await useRemoteTargetStore.getState().refreshSelectedTargetStatus();
    assert.equal(snap?.profileId, 'acc-cn-main');
    assert.equal(snap?.endpointIp, '192.168.1.99');
    assert.equal(snap?.rediscoveredViaIpDrift, true);
    assert.equal(useRemoteTargetStore.getState().target.kind, 'remote_peer');

    const fetched = await fetchRemoteTargetStatus('android-k80-01');
    assert.equal(fetched.controlEpoch, 3);
    assert.equal(fetched.runConfigRevision, 7);

    const staged = await validateAndStageRemotePatch({
      deviceId: 'android-k80-01',
      localProfile: { profileId: 'acc-cn-main', region: 'CN' },
      patchPayload: { autoskill_cmd: 'a1,b2,c3,4,#,5,#,6' },
      remoteSnapshot: fetched,
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.validationId, 'val-12345');
    assert.equal(staged.stageResponse?.status, 202);

    const draft = await saveRemoteDraft({
      deviceId: 'android-k80-01',
      localProfile: { profileId: 'acc-cn-main', region: 'CN' },
      draftPayload: { title: 'Simulated 90++ Draft', candidateBattleConfig: {} },
      remoteSnapshot: fetched,
    });
    assert.equal(draft.ok, true);

    const actionRes = await executeRemoteControlAction({
      deviceId: 'android-k80-01',
      action: 'finish_current_battle',
      localProfile: { profileId: 'acc-cn-main', region: 'CN' },
      remoteSnapshot: fetched,
    });
    assert.equal(actionRes.status, 202);

    assert.deepEqual(calls, [
      'status:android-k80-01',
      'status:android-k80-01',
      'validate:android-k80-01:acc-cn-main:CN',
      'stage:val-12345',
      'draft:android-k80-01:CN',
      'action:finish_current_battle:CN',
    ]);
  });

  it('notifies host RunControlArbiter on AI-6 recovery acquire, release, error, and revoke (T16)', async () => {
    const notifications: Array<{ instanceId: string; grantId: string; active: boolean }> = [];
    setAgentConsoleBridgeAdapter(
      createMockBridge({
        notifyAi6RecoveryState: async (params) => {
          notifications.push(params);
        },
      }),
    );

    const controller: RecordingGameController = {
      captureCurrentFrame: () => ({
        connectionGeneration: 1,
        displayId: 0,
        orientation: 'landscape',
        gamePackage: 'com.bilibili.fatego',
        screenLocked: false,
        frameFresh: true,
        gameWindowOnlyConfirmed: true,
        currentPage: 'battle',
        targets: [],
        frameSignature: 'sig-1',
      }),
      clickTarget: () => ({ status: 'confirmed', observedPageAfter: 'battle' }),
      acquireExclusiveControl: () => true,
      releaseExclusiveControl: () => {},
    };

    const recovery = new SmartRecoveryController(controller);
    const grant = recovery.createRecoveryRunGrant({
      runId: 'run-ai6-1',
      instanceId: 'inst-cn-1',
      scope: { profileId: 'acc-cn-main', region: 'CN' },
      connectionGeneration: 1,
      displayId: 0,
      gamePackage: 'com.bilibili.fatego',
      providerId: 'openai',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    // 1. Error path inside runWithExclusiveRecovery must ALWAYS release arbiter in finally!
    await assert.rejects(
      () =>
        recovery.runWithExclusiveRecovery(grant.grantId, async () => {
          throw new Error('simulated model failure');
        }),
      /simulated model failure/,
    );
    assert.deepEqual(notifications, [
      { instanceId: 'inst-cn-1', grantId: grant.grantId, active: true },
      { instanceId: 'inst-cn-1', grantId: grant.grantId, active: false },
    ]);

    // 2. Manual beginFaultRecovery + revokeGrant must also notify acquire then release!
    notifications.length = 0;
    const begun = recovery.beginFaultRecovery(grant.grantId);
    assert.equal(begun.ok, true);
    recovery.revokeGrant(grant.grantId);
    assert.deepEqual(notifications, [
      { instanceId: 'inst-cn-1', grantId: grant.grantId, active: true },
      { instanceId: 'inst-cn-1', grantId: grant.grantId, active: false },
    ]);
  });

  it('safely defaults remotePeers to empty array when host mock returns null/non-array', async () => {
    setAgentConsoleBridgeAdapter(
      createMockBridge({
        listRemotePeers: async () => null as unknown as OutboundRemotePeerRecord[],
      }),
    );

    const peers = await useRemoteTargetStore.getState().refreshRemotePeers();
    assert.deepEqual(peers, []);
    assert.deepEqual(useRemoteTargetStore.getState().remotePeers, []);
  });
});
