import test from 'node:test';
import assert from 'node:assert/strict';
import { readChaldeaConfig } from '../../src/fgaa/chaldeaConfig';
import { createFgaInterface, fgaTaskOverride, taskOptionKey } from '../../src/fgaa/taskInterface';
import { sanitizePartyForSharing } from '../../src/fgaa/ugc/partySanitizer';
import { DEFAULT_OFFICIAL_UGC_SOURCE } from '../../src/fgaa/ugc/ugcBridge';
import { collectOverlayPresets } from '../../src/fgaa/overlayPresets';
import { DailyAutomationManager } from '../../src/fgaa/ai/dailyAutomationManager';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import {
  setNavigationPackBridgeAdapter,
  type NavigationPackBridgeAdapter,
} from '../../src/fgaa/navigation/navigationPackBridge';
import {
  startNavigationCatalogEventListener,
  useNavigationCatalogStore,
} from '../../src/fgaa/navigation/navigationCatalogStore';
import {
  resolveEntryPrimaryBadge,
  type NavCatalogEntry,
  type NavPackPreviewResult,
  type NavigationCatalogSnapshot,
} from '../../src/fgaa/navigation/types';
import type { ProfileScope } from '../../src/fgaa/ai/types';
import type { Instance, SelectedTask } from '../../src/types/interface';

function makeCatalogSnapshot(overrides?: Partial<NavigationCatalogSnapshot>): NavigationCatalogSnapshot {
  const xbEntry: NavCatalogEntry = {
    questKey: 'CN/93000002/3',
    region: 'cn',
    questId: 93000002,
    phase: 3,
    name: '冬木 未确认坐标X-B · 爆炸中心地',
    chapterOrEventId: 'war-100',
    chapterOrEventName: '特异点F 燃烧污染都市 冬木',
    category: 'main_free_quest',
    apCost: 4,
    halfApAllowed: false,
    runnerKind: 'graph_v1',
    status: 'ready_to_locate',
    autoNavSupported: true,
    verifiedStarts: ['terminal', 'map', 'quest_list'],
    estimatedActionsByStart: { terminal: 4, map: 2, quest_list: 1 },
    verificationTier: 'author_reported_device',
    localDeviceVerifiedAtEpochMs: null,
    winningSource: {
      priorityTier: 'community',
      packId: 'cn-fuyuki-xb',
      packVersion: '1.0.0',
      packSha256: 'a'.repeat(64),
      packDir: `packs/cn-fuyuki-xb/${'a'.repeat(64)}`,
    },
    eventWindow: null,
    hasConflict: false,
    alternativePackIds: [],
  };

  return {
    schemaVersion: 1,
    catalogRev: 2,
    generatedAtEpochMs: 1_766_751_300_000,
    hostCapabilityVersion: 1,
    otaVersion: '2026.10.31-m2',
    previousCatalogRev: 1,
    canRollback: true,
    activeLeases: [],
    packs: [
      {
        packId: 'cn-fuyuki-xb',
        packVersion: '1.0.0',
        sha256: 'a'.repeat(64),
        displayName: '国服 冬木 未确认坐标X-B',
        region: 'cn',
        locale: 'zh-CN',
        scopeKind: 'single_quest',
        sourceTier: 'community',
        origin: { kind: 'local_file', ref: 'cn-fuyuki-xb-1.0.0.fgaanav' },
        enabled: true,
        compatible: true,
        incompatibilityReason: null,
        installedAtEpochMs: 1_766_751_200_000,
        questKeys: ['CN/93000002/3'],
        packDir: `packs/cn-fuyuki-xb/${'a'.repeat(64)}`,
        webdavSynced: false,
        verificationTier: 'author_reported_device',
      },
    ],
    entries: [xbEntry],
    conflicts: [],
    coverageSummary: {
      totalEntries: 1,
      readyToLocateCount: 1,
      partialStartOnlyCount: 0,
      localDeviceVerifiedCount: 0,
      authorReportedDeviceCount: 1,
      rulesReplayedCount: 0,
      expiredCount: 0,
      conflictCount: 0,
    },
    ...overrides,
  };
}

function createMockBridge(initialSnapshot: NavigationCatalogSnapshot) {
  let currentSnapshot = structuredClone(initialSnapshot);
  let previousSnapshot: NavigationCatalogSnapshot | null = null;
  let catalogEventCb: ((snap: NavigationCatalogSnapshot) => void) | null = null;

  const adapter: NavigationPackBridgeAdapter = {
    async getCatalog() {
      return structuredClone(currentSnapshot);
    },
    async listPacks() {
      return structuredClone(currentSnapshot.packs);
    },
    async previewFile(filePath): Promise<NavPackPreviewResult> {
      if (filePath.includes('corrupt')) {
        return {
          valid: false,
          compatible: true,
          installable: false,
          packId: 'bad-pack',
          packVersion: '1.0.0',
          displayName: 'Corrupt Pack',
          sha256: '0'.repeat(64),
          byteLength: 1024,
          region: 'cn',
          scopeKind: 'single_quest',
          questKeys: [],
          statusByQuest: {},
          verifiedStartsByQuest: {},
          verificationTier: 'unverified',
          errors: [{ code: 'corrupted_png', path: 'templates/bad.png', message: 'PNG CRC invalid' }],
          warnings: [],
          webdavSynced: false,
        };
      }
      return {
        valid: true,
        compatible: true,
        installable: true,
        packId: 'cn-fuyuki-xb-alt',
        packVersion: '1.1.0',
        displayName: '国服 冬木 X-B 社区备选包',
        sha256: 'b'.repeat(64),
        byteLength: 24576,
        region: 'cn',
        scopeKind: 'single_quest',
        questKeys: ['CN/93000002/3'],
        statusByQuest: { 'CN/93000002/3': 'ready_to_locate' },
        verifiedStartsByQuest: { 'CN/93000002/3': ['terminal', 'map', 'quest_list'] },
        verificationTier: 'rules_replayed',
        caseSummary: { total: 4, passed: 4, failed: 0, positivePassed: 2, negativePassed: 2 },
        errors: [],
        warnings: [],
        webdavSynced: false,
      };
    },
    async installFile(filePath) {
      if (filePath.includes('corrupt')) {
        return {
          status: 'rejected',
          reason: 'corrupted_png',
          message: 'Corrupted PNG rejected',
          errors: [{ code: 'corrupted_png', message: 'PNG CRC invalid' }],
        };
      }
      previousSnapshot = structuredClone(currentSnapshot);
      currentSnapshot = {
        ...currentSnapshot,
        catalogRev: currentSnapshot.catalogRev + 1,
        previousCatalogRev: previousSnapshot.catalogRev,
        canRollback: true,
        packs: [
          ...currentSnapshot.packs,
          {
            packId: 'cn-fuyuki-xb-alt',
            packVersion: '1.1.0',
            sha256: 'b'.repeat(64),
            displayName: '国服 冬木 X-B 社区备选包',
            region: 'cn',
            locale: 'zh-CN',
            scopeKind: 'single_quest',
            sourceTier: 'community',
            origin: { kind: 'local_file', ref: filePath },
            enabled: true,
            compatible: true,
            incompatibilityReason: null,
            installedAtEpochMs: Date.now(),
            questKeys: ['CN/93000002/3'],
            packDir: `packs/cn-fuyuki-xb-alt/${'b'.repeat(64)}`,
            webdavSynced: false,
            verificationTier: 'rules_replayed',
          },
        ],
        conflicts: [
          {
            questKey: 'CN/93000002/3',
            questName: '冬木 未确认坐标X-B · 爆炸中心地',
            winningPackId: 'cn-fuyuki-xb',
            userPinnedPackId: null,
            requiresUserChoice: true,
            candidatePackIds: ['cn-fuyuki-xb', 'cn-fuyuki-xb-alt'],
          },
        ],
      };
      return {
        status: 'installed',
        packId: 'cn-fuyuki-xb-alt',
        packVersion: '1.1.0',
        sha256: 'b'.repeat(64),
        message: 'Installed',
        errors: [],
        catalog: structuredClone(currentSnapshot),
      };
    },
    async setPackEnabled(packId, _sha256, enabled) {
      previousSnapshot = structuredClone(currentSnapshot);
      currentSnapshot = {
        ...currentSnapshot,
        catalogRev: currentSnapshot.catalogRev + 1,
        previousCatalogRev: previousSnapshot.catalogRev,
        canRollback: true,
        packs: currentSnapshot.packs.map((p) => (p.packId === packId ? { ...p, enabled } : p)),
        entries: enabled
          ? currentSnapshot.entries
          : currentSnapshot.entries.filter((e) => e.winningSource.packId !== packId),
      };
      return structuredClone(currentSnapshot);
    },
    async removePack(packId) {
      previousSnapshot = structuredClone(currentSnapshot);
      currentSnapshot = {
        ...currentSnapshot,
        catalogRev: currentSnapshot.catalogRev + 1,
        previousCatalogRev: previousSnapshot.catalogRev,
        canRollback: true,
        packs: currentSnapshot.packs.filter((p) => p.packId !== packId),
        entries: currentSnapshot.entries.filter((e) => e.winningSource.packId !== packId),
      };
      return structuredClone(currentSnapshot);
    },
    async selectSource(questKey, packId) {
      previousSnapshot = structuredClone(currentSnapshot);
      currentSnapshot = {
        ...currentSnapshot,
        catalogRev: currentSnapshot.catalogRev + 1,
        previousCatalogRev: previousSnapshot.catalogRev,
        canRollback: true,
        entries: currentSnapshot.entries.map((e) =>
          e.questKey === questKey && packId
            ? {
                ...e,
                winningSource: {
                  ...e.winningSource,
                  priorityTier: 'user_pinned',
                  packId,
                },
              }
            : e,
        ),
        conflicts: currentSnapshot.conflicts.map((c) =>
          c.questKey === questKey
            ? { ...c, userPinnedPackId: packId, winningPackId: packId ?? c.winningPackId }
            : c,
        ),
      };
      return structuredClone(currentSnapshot);
    },
    async rollback() {
      if (previousSnapshot) {
        currentSnapshot = structuredClone(previousSnapshot);
        previousSnapshot = null;
      }
      return structuredClone(currentSnapshot);
    },
    async listAuthoringProjects() {
      return [];
    },
    async createAuthoringProject(params) {
      return {
        projectId: 'proj-xb-1',
        name: params.name,
        region: params.region,
        entryMode: params.entryMode ?? 'current_party',
        questKeys: params.questKey ? [params.questKey] : [],
        frameCount: 0,
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
        sanitized: true,
        frames: [],
      };
    },
    async getAuthoringProject(projectId) {
      return {
        projectId,
        name: 'X-B Authoring',
        region: 'cn',
        entryMode: 'current_party',
        questKeys: ['CN/93000002/3'],
        frameCount: 1,
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
        sanitized: true,
        frames: [
          {
            frameId: 'frame-clean-1',
            width: 1280,
            height: 720,
            sceneHint: 'quest_list',
            sanitized: true,
            textBoxes: [{ text: '爆炸中心地', box: [660, 208, 190, 34], confidence: 0.97 }],
          },
        ],
      };
    },
    async deleteAuthoringProject() {
      return true;
    },
    async authoringSeed(params) {
      return {
        dataSource: 'chaldea_local',
        dataVersion: '2026.12',
        candidates: [
          {
            questKey: params.questKey || 'CN/93000002/3',
            region: String(params.region),
            questId: 93000002,
            phase: 3,
            warId: 100,
            chapterName: '冬木',
            spotId: 'spot-10002',
            spotName: '未确认坐标X-B',
            questTitle: '爆炸中心地',
            baseAp: 4,
            kind: 'free',
            repeatPolicy: 'repeatLast',
            alreadyCoveredInCatalog: false,
            conflicts: ['same_ap_with_CN/93000003/3'],
            notes: [],
          },
        ],
      };
    },
    async authoringImportFrames(params) {
      return {
        projectId: params.projectId,
        name: 'X-B Authoring',
        region: 'cn',
        entryMode: 'current_party',
        questKeys: ['CN/93000002/3'],
        frameCount: params.filePaths.length,
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
        sanitized: true,
        frames: params.filePaths.map((_, idx) => ({
          frameId: `frame-${idx + 1}`,
          width: 1280,
          height: 720,
          sceneHint: params.sceneHints?.[idx] ?? 'quest_list',
          sanitized: true,
          textBoxes: [{ text: '爆炸中心地', box: [660, 208, 190, 34], confidence: 0.96 }],
        })),
      };
    },
    async authoringCaptureSessionFrame(params) {
      assert.equal(params.authorized, true);
      return {
        frame: {
          frameId: 'frame-cap-1',
          width: 1280,
          height: 720,
          sceneHint: params.sceneHint ?? 'map',
          sanitized: false,
          hasUnsanitizedPii: true,
          textBoxes: [{ text: '未确认坐标X-B', box: [560, 380, 180, 34], confidence: 0.91 }],
        },
      };
    },
    async authoringInspectProjectFrame(projectId, frameId) {
      if (frameId === 'frame-unsanitized') {
        return {
          projectId,
          frameId,
          width: 1280,
          height: 720,
          sceneHint: 'quest_list',
          sanitized: false as unknown as true,
          pageCandidates: [],
          textBoxes: [],
          detectedLandmarks: [],
          detectedRows: [],
          evidenceIds: [],
        };
      }
      return {
        projectId,
        frameId,
        width: 1280,
        height: 720,
        sceneHint: 'quest_list',
        sanitized: true,
        pageCandidates: [{ sceneKind: 'quest_list', confidence: 0.96 }],
        textBoxes: [{ text: '爆炸中心地', box: [660, 208, 190, 34], confidence: 0.97 }],
        detectedLandmarks: [],
        detectedRows: [{ rowIndex: 0, title: '爆炸中心地', ap: 4, bounds: [620, 165, 580, 116], isFullyVisible: true }],
        evidenceIds: ['ev-row-xb-1'],
      };
    },
    async authoringCalibrate() {
      return {
        draft: { navPack: {}, scenes: {}, maps: {}, targets: {}, cases: { schemaVersion: 1, cases: [] } },
        matchedEvidence: [
          {
            evidenceId: 'ev-row-xb-1',
            frameId: 'frame-clean-1',
            kind: 'row_title',
            label: '爆炸中心地',
            box: [660, 208, 190, 34],
            confidence: 0.97,
          },
        ],
        geometryFit: { mode: 'landmark_first', anchorCount: 2, maxResidualPx: 4.2 },
        gaps: [
          {
            code: 'missing_terminal_entry',
            severity: 'warning',
            message: '缺终端入口画面，目前仅支持从地图或列表出发',
            suggestedAction: '请再截取终端主线记录入口画面',
          },
        ],
        privacyIssues: [],
        verifiedStarts: ['map', 'quest_list'],
      };
    },
    async authoringReplay() {
      return {
        passed: true,
        verifiedStarts: ['map', 'quest_list'],
        caseResults: [
          {
            caseId: 'xb-pos-list-visible',
            kind: 'positive',
            startNode: 'quest_list',
            passed: true,
            outcome: 'complete',
            emittedActions: 1,
            steps: ['quest_list -> support'],
          },
          {
            caseId: 'xb-neg-same-ap4-xc',
            kind: 'negative',
            startNode: 'quest_list',
            passed: true,
            outcome: 'stop',
            stopReason: 'target_not_found',
            emittedActions: 0,
            steps: ['stopped_zero_input'],
          },
        ],
        uncoveredTransitions: ['terminal_to_chapter_select'],
        zeroMistakeVerified: true,
      };
    },
    async authoringExport(params) {
      return {
        ok: true,
        outputZipPath: `/tmp/${params.packId}-${params.packVersion}.fgaanav`,
        sha256: 'c'.repeat(64),
        byteLength: 42_816,
        questKeys: params.selectedQuestKeys,
        verifiedStartsByQuest: { [params.selectedQuestKeys[0]]: ['map', 'quest_list'] },
        includedFiles: ['nav-pack.json', 'scenes/war-100.json', 'targets/cn/93000002-3.json', 'checks/cases.json'],
        missingGapsByQuest: { [params.selectedQuestKeys[0]]: ['missing_terminal_entry'] },
        privacyCheckPassed: true,
      };
    },
    async authoringExportSanitizedProject(projectId) {
      return {
        ok: true,
        outputPath: `/tmp/${projectId}-sanitized.zip`,
        strippedFrameCount: 1,
        strippedIssueCount: 1,
      };
    },
    async installFromDiscussion(_sourceId, discussionNumber) {
      return {
        status: 'installed',
        packId: `disc-pack-${discussionNumber}`,
        packVersion: '1.0.0',
        sha256: 'd'.repeat(64),
        message: 'Installed from discussion',
        errors: [],
        catalog: structuredClone(currentSnapshot),
      };
    },
    async publishPackFile() {
      return {
        discussionId: 'D_NAV_1',
        number: 501,
        url: 'https://github.com/Heptagon196/FGAA/discussions/501',
        storageMode: 'compressedInline',
        commentPartsCreated: 0,
      };
    },
    async inspectNavCollection(repoUrl) {
      return {
        repoRef: {
          owner: 'Heptagon196',
          repo: 'fgaa-nav-packs',
          ref: 'main',
          subpath: '',
          canonicalUrl: repoUrl,
        },
        resolvedRef: 'main',
        commitSha: '1234567890abcdef',
        index: {
          schemaVersion: 1,
          kind: 'fgaa.navigationPackCollectionIndex',
          collectionId: 'community-cn-main-free',
          name: '国服主线自由本导航合集',
          description: '按关卡键按需拉取',
          updatedAt: '2026-12-26T12:00:00Z',
          minHostCapabilityVersion: 1,
          packs: [
            {
              packId: 'cn-fuyuki-xb',
              packVersion: '1.0.0',
              displayName: '冬木 未确认坐标X-B (爆炸中心地)',
              path: 'packs/cn/cn-fuyuki-xb-1.0.0.fgaanav',
              sha256: 'a'.repeat(64),
              byteLength: 42816,
              region: 'cn',
              locale: 'zh-CN',
              scopeKind: 'single_quest',
              minHostCapabilityVersion: 1,
              questKeys: ['CN/93000002/3'],
              verifiedStartsByQuest: { 'CN/93000002/3': ['terminal', 'map', 'quest_list'] },
              verificationTier: 'author_reported_device',
              eventWindow: null,
              tags: ['fuyuki', 'ap4'],
              updatedAt: '2026-12-26T12:00:00Z',
            },
          ],
          byQuestKey: { 'CN/93000002/3': ['cn-fuyuki-xb'] },
        },
      };
    },
    async installFromNavCollection(_repoUrl, packId) {
      return {
        status: 'installed',
        packId,
        packVersion: '1.0.0',
        sha256: 'a'.repeat(64),
        message: 'Installed single pack from collection',
        errors: [],
        catalog: structuredClone(currentSnapshot),
      };
    },
    async subscribeNavCollection(repoUrl, name) {
      return {
        id: 'sub-nav-1',
        collectionId: 'community-cn-main-free',
        name: name || '国服主线自由本导航合集',
        repoUrl,
        commitSha: '1234567890abcdef',
        installedPackIds: ['cn-fuyuki-xb'],
      };
    },
    async listNavCollections() {
      return [];
    },
    async checkNavCollectionUpdates() {
      return [];
    },
    async unsubscribeNavCollection() {
      return true;
    },
    async listenCatalogUpdated(cb) {
      catalogEventCb = cb;
      return () => {
        catalogEventCb = null;
      };
    },
  };

  return {
    adapter,
    emitCatalog(snap: NavigationCatalogSnapshot) {
      currentSnapshot = structuredClone(snap);
      catalogEventCb?.(structuredClone(snap));
    },
  };
}

test('Milestone 1: unified catalog store handles preview, install, conflict pin, disable/remove, rollback, and event sync', async () => {
  const initial = makeCatalogSnapshot();
  const mock = createMockBridge(initial);
  setNavigationPackBridgeAdapter(mock.adapter);
  useNavigationCatalogStore.getState().resetForTests();

  try {
    await startNavigationCatalogEventListener();
    const hydrated = await useNavigationCatalogStore.getState().hydrate();
    assert.equal(hydrated?.catalogRev, 2);
    assert.equal(useNavigationCatalogStore.getState().getEntryByQuestKey('CN/93000002/3')?.winningSource.packId, 'cn-fuyuki-xb');

    // Malicious/corrupt preview fails without mutating active catalog
    const badPreview = await useNavigationCatalogStore.getState().previewFile('/tmp/corrupt.fgaanav');
    assert.equal(badPreview.valid, false);
    assert.equal(badPreview.installable, false);
    assert.equal(badPreview.webdavSynced, false);
    assert.equal(useNavigationCatalogStore.getState().snapshot?.catalogRev, 2);

    // Valid install creates conflict and updates catalogRev
    const installRes = await useNavigationCatalogStore.getState().installFile('/tmp/cn-fuyuki-xb-alt.fgaanav');
    assert.equal(installRes.status, 'installed');
    assert.equal(useNavigationCatalogStore.getState().snapshot?.catalogRev, 3);
    assert.equal(useNavigationCatalogStore.getState().getConflictForQuestKey('CN/93000002/3')?.candidatePackIds.length, 2);

    // User pins alternative source -> priorityTier becomes user_pinned
    await useNavigationCatalogStore.getState().selectSource('CN/93000002/3', 'cn-fuyuki-xb-alt');
    const pinned = useNavigationCatalogStore.getState().getEntryByQuestKey('CN/93000002/3');
    assert.equal(pinned?.winningSource.priorityTier, 'user_pinned');
    assert.equal(pinned?.winningSource.packId, 'cn-fuyuki-xb-alt');

    // Rollback restores prior revision atomically
    await useNavigationCatalogStore.getState().rollback();
    assert.equal(useNavigationCatalogStore.getState().snapshot?.catalogRev, 3);

    // Disabling winning pack removes route immediately
    await useNavigationCatalogStore.getState().setPackEnabled('cn-fuyuki-xb', 'a'.repeat(64), false);
    assert.equal(useNavigationCatalogStore.getState().getEntryByQuestKey('CN/93000002/3'), null);

    // `navigation-catalog-updated` event pushes live catalog updates to store
    const pushed = makeCatalogSnapshot({ catalogRev: 9 });
    mock.emitCatalog(pushed);
    assert.equal(useNavigationCatalogStore.getState().snapshot?.catalogRev, 9);
    assert.ok(useNavigationCatalogStore.getState().getEntryByQuestKey('CN/93000002/3'));
  } finally {
    useNavigationCatalogStore.getState().resetForTests();
    setNavigationPackBridgeAdapter(null);
  }
});

test('Milestone 1: DailyAutomationManager & route.capabilities switch to unified catalog and reject disabled/expired routes', async () => {
  const manager = new DailyAutomationManager();
  manager.registerMappedRoutes();
  // Before catalog sync, default test seeding remains available for non-Tauri compatibility
  assert.ok(manager.getRoute('CN/93000001/3')?.autoNavSupported);

  // Sync unified catalog containing CN Fuyuki X-B (CN/93000002/3) + an expired event quest
  const expiredEntry: NavCatalogEntry = {
    questKey: 'CN/94099999/1',
    region: 'cn',
    questId: 94099999,
    phase: 1,
    name: '已结束活动 90++',
    category: 'event_map',
    apCost: 40,
    halfApAllowed: false,
    runnerKind: 'graph_v1',
    status: 'ready_to_locate',
    autoNavSupported: true,
    verifiedStarts: ['terminal'],
    estimatedActionsByStart: { terminal: 3 },
    verificationTier: 'rules_replayed',
    winningSource: { priorityTier: 'community', packId: 'cn-old-event', packVersion: '1.0.0' },
    eventWindow: {
      eventId: 'ev-old',
      eventInstanceId: 'ev-old-2025',
      openFromEpochMs: 1_700_000_000_000,
      openUntilEpochMs: 1_701_000_000_000,
    },
    hasConflict: false,
    alternativePackIds: [],
  };

  const snap = makeCatalogSnapshot({
    entries: [...makeCatalogSnapshot().entries, expiredEntry],
  });
  manager.syncFromNavigationCatalog(snap);

  // Hardcoded DEFAULT_MAPPED_NAVIGATION_ROUTES entry not in unified catalog disappears!
  assert.equal(manager.getRoute('JP/94061636/1'), null);

  // X-B from unified catalog is now navigable and exposes honest metadata
  const xb = manager.getRoute('CN/93000002/3');
  assert.equal(xb?.autoNavSupported, true);
  assert.equal(xb?.verificationTier, 'author_reported_device');
  assert.deepEqual(xb?.verifiedStarts, ['terminal', 'map', 'quest_list']);

  // Expired event quest is marked expired & rejected by approveBatch
  const ev = manager.getRoute('CN/94099999/1', 1_766_751_300_000);
  assert.equal(ev?.expired, true);
  assert.equal(ev?.autoNavSupported, false);
  assert.throws(() =>
    manager.approveBatch({
      scope: { profileId: 'p1', region: 'CN' },
      windowStart: '2026-12-26T00:00:00Z',
      windowEnd: '2026-12-27T00:00:00Z',
      allowedQuestKeys: ['CN/94099999/1'],
      allowedDraftIds: ['d1'],
      maxRuns: 3,
      maxAp: 120,
      maxApples: 0,
    }),
  );

  // Removing X-B from catalog immediately disables it
  manager.syncFromNavigationCatalog(makeCatalogSnapshot({ entries: [] }));
  assert.equal(manager.getRoute('CN/93000002/3'), null);
});

test('Milestone 1 & 2: overlayPresets, chaldeaConfig recommendedNavPack, partySanitizer, taskInterface whitelist & honest badges', () => {
  // 1. chaldeaConfig strict 3-key allowlist for recommendedNavPack
  const validCfg = readChaldeaConfig({
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      quest: { id: 93000002, phase: 3 },
      recommendedNavPack: {
        packId: 'cn-fuyuki-xb',
        minPackVersion: '1.0.0',
        sourceHint: 'https://github.com/Heptagon196/fgaa-nav-packs',
      },
    },
  });
  assert.equal(validCfg.kind, 'ready');

  const unknownKeyCfg = readChaldeaConfig({
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      recommendedNavPack: {
        packId: 'cn-fuyuki-xb',
        extraBadKey: 'nope',
      },
    },
  });
  assert.equal(unknownKeyCfg.kind, 'invalid');

  // 2. partySanitizer strips local paths inside recommendedNavPack.sourceHint
  const sanitized = sanitizePartyForSharing({
    autoskill_name: 'Fuyuki X-B',
    autoskill_cmd: 'a1,4',
    support_friend_names_list: ['PrivateFriend'],
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      quest: { id: 93000002, phase: 3 },
      recommendedNavPack: {
        packId: 'cn-fuyuki-xb',
        sourceHint: 'C:\\Users\\alice\\Desktop\\cn-fuyuki-xb.fgaanav',
      },
    },
  });
  assert.equal(
    (sanitized.sanitized.fgaa_chaldea as { recommendedNavPack?: { sourceHint?: unknown } })
      ?.recommendedNavPack?.sourceHint,
    null,
  );
  assert.ok(sanitized.strippedPathFields.includes('fgaa_chaldea.recommendedNavPack.sourceHint'));

  // 3. taskInterface: PI V2 UI never exposes navigation_root, while fgaTaskOverride injects whitelisted fields
  const pi = createFgaInterface();
  assert.equal(pi.option?.[taskOptionKey('Navigate', 'navigation_root')], undefined);
  assert.equal(pi.option?.[taskOptionKey('Battle', 'navigation_root')], undefined);

  const navTask: SelectedTask = {
    id: 'task-nav-1',
    taskName: 'FGAA.Navigate',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('Navigate', 'quest_config')]: {
        type: 'input',
        values: {
          value: JSON.stringify({
            version: 1,
            region: 'cn',
            quest: { id: 93000002, phase: 3 },
            recommendedNavPack: { packId: 'cn-fuyuki-xb' },
          }),
        },
      },
    },
  };
  const overrideRaw = fgaTaskOverride(navTask, pi, undefined, undefined, undefined, 'Cn', undefined, {
    navigation_catalog_rev: 7,
  });
  const parsed = JSON.parse(overrideRaw)[0].FGAA_Navigate.custom_action_param;
  assert.equal(parsed.launcher.navigation_catalog_rev, 7);
  assert.equal(parsed.launcher.navigation_preferred_pack_id, 'cn-fuyuki-xb');

  // 4. overlayPresets reflects unified catalog entry name & honest verification badge
  const inst: Instance = {
    id: 'inst-1',
    name: 'CN 主号',
    controllerName: 'Android',
    resourceName: 'Cn',
    selectedTasks: [navTask],
  };
  const presets = collectOverlayPresets(
    [inst],
    'inst-1',
    pi,
    (tk, project) => fgaTaskOverride(tk, project, undefined, undefined, undefined, 'Cn'),
    (_k, fb) => fb,
    { navigationCatalog: makeCatalogSnapshot() },
  );
  assert.equal(presets.length, 1);
  assert.ok(presets[0].subtitle?.includes('爆炸中心地'));
  assert.ok(presets[0].badges?.includes('Author tested'));

  // 5. Honest badge resolution never auto-upgrades author_reported_device / rules_replayed
  const snapEntry = makeCatalogSnapshot().entries[0];
  assert.equal(resolveEntryPrimaryBadge(snapEntry), 'author_reported_device');
  assert.equal(
    resolveEntryPrimaryBadge({ ...snapEntry, status: 'partial_start_only', verifiedStarts: ['map'] }),
    'partial_start_only',
  );
  assert.equal(
    resolveEntryPrimaryBadge({ ...snapEntry, status: 'incompatible' }),
    'incompatible',
  );
  assert.equal(resolveEntryPrimaryBadge(null), 'missing');
});

test('Milestone 3: all 6 AI navigation authoring tools enforce MCP security isolation and zero-install export contract', async () => {
  const mock = createMockBridge(makeCatalogSnapshot());
  setNavigationPackBridgeAdapter(mock.adapter);

  try {
    const rt = createFgaaAiRuntime();
    assert.equal(
      rt.discoveryIntegrity.ok,
      true,
      `discoveryIntegrity failed: ${JSON.stringify(rt.discoveryIntegrity)}`,
    );

    const names = rt.orchestrator.registry.listNames();
    for (const tool of [
      'nav.seed',
      'nav.inspectProjectFrame',
      'nav.captureSessionFrame',
      'nav.bind',
      'nav.replay',
      'nav.export',
    ]) {
      assert.ok(names.includes(tool), `Missing tool ${tool}`);
    }

    const scope: ProfileScope = { profileId: 'p1', region: 'CN' };
    rt.mcpGateway.setEnabled(true);

    // 1. External MCP CANNOT be granted `nav.captureSessionFrame`
    assert.throws(
      () =>
        rt.mcpGateway.authorizeClient({
          clientId: 'mcp-1',
          label: 'External Agent',
          scope,
          requestedTools: ['nav.captureSessionFrame'],
        }),
      /MCP_PRIVILEGED_TOOL_FORBIDDEN/,
    );

    // 2. External MCP CAN be granted safe authoring tools (`nav.seed`, `nav.inspectProjectFrame`, `nav.bind`, `nav.replay`, `nav.export`)
    rt.mcpGateway.authorizeClient({
      clientId: 'mcp-safe',
      label: 'Sanitized External Agent',
      scope,
      requestedTools: ['nav.seed', 'nav.inspectProjectFrame', 'nav.bind', 'nav.replay', 'nav.export'],
    });

    // Direct call to nav.captureSessionFrame via MCP is denied even if attempted
    const mcpCapture = await rt.mcpGateway.callTool('mcp-safe', 'nav.captureSessionFrame', {
      projectId: 'proj-xb-1',
    });
    assert.equal(mcpCapture.status, 'denied');
    assert.equal(mcpCapture.failureReason, 'MCP_PRIVILEGED_TOOL_FORBIDDEN');

    // nav.inspectProjectFrame SUCCEEDS on sanitized project frame
    const mcpInspectClean = await rt.mcpGateway.callTool('mcp-safe', 'nav.inspectProjectFrame', {
      projectId: 'proj-xb-1',
      frameId: 'frame-clean-1',
    });
    assert.equal(mcpInspectClean.status, 'ok');
    assert.equal((mcpInspectClean.data as { sanitized: boolean }).sanitized, true);

    // nav.inspectProjectFrame DENIED on unsanitized PII frame
    const mcpInspectDirty = await rt.mcpGateway.callTool('mcp-safe', 'nav.inspectProjectFrame', {
      projectId: 'proj-xb-1',
      frameId: 'frame-unsanitized',
    });
    assert.equal(mcpInspectDirty.status, 'denied');
    assert.equal(mcpInspectDirty.failureReason, 'PII_NOT_SANITIZED_FOR_MCP');

    // nav.seed, nav.bind, nav.replay, nav.export work cleanly in MCP and keep activeCatalog untouched
    const seedRes = await rt.mcpGateway.callTool('mcp-safe', 'nav.seed', {
      region: 'cn',
      questKey: 'CN/93000002/3',
    });
    assert.equal(seedRes.status, 'ok');

    const bindRes = await rt.mcpGateway.callTool('mcp-safe', 'nav.bind', {
      projectId: 'proj-xb-1',
      questKey: 'CN/93000002/3',
      evidenceIds: ['ev-row-xb-1'],
    });
    assert.equal((bindRes.data as { activeCatalogModified: boolean }).activeCatalogModified, false);

    const replayRes = await rt.mcpGateway.callTool('mcp-safe', 'nav.replay', {
      projectId: 'proj-xb-1',
      questKey: 'CN/93000002/3',
    });
    assert.equal(replayRes.status, 'ok');
    assert.equal((replayRes.data as { zeroDeviceInput: boolean }).zeroDeviceInput, true);

    const exportRes = await rt.mcpGateway.callTool('mcp-safe', 'nav.export', {
      projectId: 'proj-xb-1',
      selectedQuestKeys: ['CN/93000002/3'],
      packId: 'cn-fuyuki-xb',
      packVersion: '1.0.0',
      allowPartialStarts: true,
    });
    assert.equal(exportRes.status, 'ok');
    assert.equal((exportRes.data as { autoInstalled: boolean }).autoInstalled, false);
    assert.equal((exportRes.data as { uploaded: boolean }).uploaded, false);
    assert.equal((exportRes.data as { farmingPermissionGranted: boolean }).farmingPermissionGranted, false);

    // 3. Chat scope requires explicit authorization grant for `nav.captureSessionFrame`
    const defaultChatTools = rt.orchestrator.registry.deriveDefaultGrantedTools('chat');
    assert.equal(defaultChatTools.includes('nav.captureSessionFrame'), false);

    const chatCaptureAllowed = await rt.orchestrator.registry.invoke(
      'nav.captureSessionFrame',
      { projectId: 'proj-xb-1', sceneHint: 'map' },
      {
        scope,
        sessionScope: 'chat',
        artifacts: rt.orchestrator.artifacts,
        allowedTools: new Set(['nav.captureSessionFrame']),
      },
    );
    assert.equal(chatCaptureAllowed.status, 'ok');
    assert.equal((chatCaptureAllowed.data as { zeroGameInput: boolean }).zeroGameInput, true);
  } finally {
    setNavigationPackBridgeAdapter(null);
  }
});

test('Milestone 4: UGC navigationCategory default and collection index on-demand single-pack install', async () => {
  assert.equal(DEFAULT_OFFICIAL_UGC_SOURCE.navigationCategory, '导航适配');
  const mock = createMockBridge(makeCatalogSnapshot());
  setNavigationPackBridgeAdapter(mock.adapter);
  try {
    const inspected = await mock.adapter.inspectNavCollection(
      'https://github.com/Heptagon196/fgaa-nav-packs',
    );
    assert.equal(inspected.index.kind, 'fgaa.navigationPackCollectionIndex');
    assert.deepEqual(inspected.index.byQuestKey['CN/93000002/3'], ['cn-fuyuki-xb']);

    const installed = await mock.adapter.installFromNavCollection(
      'https://github.com/Heptagon196/fgaa-nav-packs',
      'cn-fuyuki-xb',
    );
    assert.equal(installed.status, 'installed');
    assert.equal(installed.packId, 'cn-fuyuki-xb');
  } finally {
    setNavigationPackBridgeAdapter(null);
  }
});
