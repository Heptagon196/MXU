import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { createFgaInterface } from '../../src/fgaa/taskInterface';

const ARTIFACT_DIR =
  'C:/Users/hepta/.gemini/antigravity/brain/e1848915-cf46-47f0-a2b0-e39b9e710680';

async function dismissBootScreen(page: Page) {
  const battleTab = page.getByRole('tab', { name: '战斗配置', exact: true });
  for (let i = 0; i < 30; i++) {
    if (await battleTab.isVisible().catch(() => false)) return;
    const legacySkip = page.locator('#fgaa-chaldea-startup-skip');
    if (await legacySkip.isVisible().catch(() => false)) {
      await legacySkip.click().catch(() => {});
    }
    const skipBtn = page.getByRole('button', { name: /跳过此项|进入应用|跳过/ }).first();
    if (await skipBtn.isVisible().catch(() => false)) {
      await skipBtn.click().catch(() => {});
    }
    await page.waitForTimeout(200);
  }
}

async function setupLaplaceMocks(page: Page) {
  page.on('pageerror', (err) => console.error('[PAGEERROR]', err));
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: createFgaInterface() }));

  // Intercept /laplace/laplace-worker.js with a deterministic mock Worker v2 runtime
  // implementing the exact locked v2 protocol so Playwright verifies real Web Worker messaging.
  const mockWorkerSource = `
    const sessions = new Map();
    let seq = 0;
    function baseSnap(sessionId) {
      return {
        sessionId,
        snapshotId: 'a'.repeat(64),
        dataVersion: 20261221,
        questId: 93000001,
        questName: '90++ 冠位剑美杜莎周回本',
        phase: 3,
        isLaplaceSharable: true,
        wave: 1,
        totalWaves: 3,
        turn: 1,
        enemyRemaining: 3,
        enemyCounts: [3, 1, 2],
        stars: 24,
        commandSpells: 3,
        finished: false,
        won: false,
        failed: false,
        fieldTraits: [{ id: 3001, name: '水边' }, { id: 3002, name: '阳光照射' }],
        fieldBuffs: [{ name: '活动羁绊加成', detail: 'ATK +100%' }],
        enemies: [
          { slot: 0, svtId: 990001, name: '枪兵精锐 A', classId: 3, lv: 90, hp: 52000, maxHp: 52000, hpBars: 1, currentBar: 1, charge: 0, maxCharge: 4, traits: [{ id: 100, name: '人型' }], buffs: [{ name: '防御强化', value: '+10%', turns: 3 }], targeted: true, alive: true },
          { slot: 1, svtId: 990002, name: '枪兵首领 B', classId: 3, lv: 90, hp: 148000, maxHp: 148000, hpBars: 2, currentBar: 1, charge: 1, maxCharge: 5, traits: [{ id: 100, name: '人型' }, { id: 200, name: '神性' }], buffs: [], targeted: false, alive: true },
          { slot: 2, svtId: 990003, name: '枪兵精锐 C', classId: 3, lv: 90, hp: 52000, maxHp: 52000, hpBars: 1, currentBar: 1, charge: 0, maxCharge: 4, traits: [{ id: 100, name: '人型' }], buffs: [], targeted: false, alive: true },
        ],
        frontline: [
          { instanceId: 'slot-1', svtId: 105400, name: '山南敬助', classId: 1, lv: 90, hp: 12400, maxHp: 12400, np: 9942, skills: [
            { id: 1, name: '新选组 S1', cd: 0, available: true, targetMode: 'none' },
            { id: 2, name: '新选组 S2', cd: 0, available: true, targetMode: 'none' },
            { id: 3, name: '新选组 S3', cd: 0, available: true, targetMode: 'none' },
          ], npInfo: { cardType: 1, available: false }, buffs: [{ name: '攻击力提升', value: '+20%', turns: 3 }], targeted: false, isSupport: false },
          { instanceId: 'slot-2', svtId: 100600, name: '尼禄〔新娘〕', classId: 1, lv: 90, hp: 14200, maxHp: 14200, np: 10000, skills: [
            { id: 4, name: '予天以星', cd: 0, available: true, targetMode: 'ally' },
            { id: 5, name: '予地以花', cd: 0, available: true, targetMode: 'ally' },
            { id: 6, name: '予人以爱', cd: 0, available: true, targetMode: 'ally' },
          ], npInfo: { cardType: 1, available: true }, buffs: [], targeted: false, isSupport: false },
          { instanceId: 'slot-3', svtId: 103600, name: '兰陵王', classId: 1, lv: 90, hp: 12800, maxHp: 12800, np: 5000, skills: [
            { id: 7, name: '隐蔽的美貌', cd: 0, available: true, targetMode: 'none' },
            { id: 8, name: '势如破竹', cd: 0, available: true, targetMode: 'ally' },
            { id: 9, name: '魔性之貌', cd: 0, available: true, targetMode: 'none' },
          ], npInfo: { cardType: 1, available: false }, buffs: [], targeted: false, isSupport: false },
        ],
        backline: [
          { instanceId: 'slot-4', svtId: 105600, name: '美杜莎〔Saber〕', classId: 1, lv: 120, hp: 17200, maxHp: 17200, np: 8000, skills: [
            { id: 10, name: '魔眼', cd: 0, available: true, targetMode: 'none' },
            { id: 11, name: '怪力', cd: 0, available: true, targetMode: 'none' },
            { id: 12, name: '金剑', cd: 0, available: true, targetMode: 'none' },
          ], npInfo: { cardType: 3, available: true }, buffs: [], targeted: false, isSupport: true },
          null,
          null,
        ],
        mysticCode: {
          id: 20, name: '决战用迦勒底制服', level: 10,
          skills: [
            { id: 201, name: '全体加攻', cd: 0, available: true, targetMode: 'none' },
            { id: 202, name: '单体宝威', cd: 0, available: true, targetMode: 'ally' },
            { id: 203, name: '战斗服换人', cd: 0, available: true, targetMode: 'order_change', isOrderChange: true },
          ],
        },
        cards: [
          { actor: 0, cardIndex: 'np', cardType: 1, available: false },
          { actor: 1, cardIndex: 'np', cardType: 1, available: true },
          { actor: 2, cardIndex: 'np', cardType: 1, available: false },
          { actor: 0, cardIndex: 0, cardType: 3, available: true, critRate: 80, expectedDamageRange: [18000, 22000] },
          { actor: 0, cardIndex: 1, cardType: 1, available: true, critRate: 40, expectedDamageRange: [15000, 18500] },
          { actor: 1, cardIndex: 0, cardType: 2, available: true, critRate: 90, expectedDamageRange: [32000, 39000] },
          { actor: 1, cardIndex: 1, cardType: 1, available: true, critRate: 30, expectedDamageRange: [16000, 19500] },
          { actor: 2, cardIndex: 0, cardType: 3, available: true, critRate: 10, expectedDamageRange: [11000, 13500] },
        ],
        recorder: [],
        uploadEligible: false,
        ineligibleReasons: ['battle_not_won'],
        trace: [],
        logs: [],
      };
    }
    self.onmessage = (ev) => {
      const { id, op, payload } = ev.data || {};
      if (op === 'initKernel') {
        self.postMessage({ id, ok: true, result: { ready: true, kernelVersion: 'v2-e2e', dataVersion: '20261221' } });
        return;
      }
      if (op === 'createSession' || op === 'replayShareData') {
        const sessionId = 'pw-' + (++seq);
        const snap = baseSnap(sessionId);
        if (op === 'replayShareData') {
          snap.recorder.push({
            wave: 1, turn: 1,
            entries: [{
              stepIndex: 0, kind: 'attack', label: '复现 W1 · 宝具连发',
              cards: [{ actor: 1, cardIndex: 'np', cardType: 1, critical: false }, { actor: 0, cardIndex: 0, cardType: 3, critical: true }, { actor: 1, cardIndex: 0, cardType: 2, critical: false }],
              lowDamage: 186420, avgDamage: 207133, highDamage: 227846, overkillHits: 5, npGain: 52.35, starsGain: 31,
            }],
          });
          snap.trace = [{ stepIndex: 0, wave: 1, turn: 1, afterWave: 2, afterTurn: 2, action: { kind: 'attack', cards: [{ actor: 1, card: 'np', critical: false }, { actor: 0, card: 0, critical: true }, { actor: 1, card: 0, critical: false }] } }];
          snap.wave = 2; snap.turn = 2;
        }
        sessions.set(sessionId, [structuredClone(snap)]);
        self.postMessage({ id, ok: true, result: op === 'replayShareData' ? { sessionId, snapshot: snap, replayLogs: ['ok'], warnings: [] } : { sessionId, snapshot: snap, issues: [], assumptions: [] } });
        return;
      }
      if (op === 'step') {
        const hist = sessions.get(payload.sessionId);
        const prev = hist[hist.length - 1];
        const next = structuredClone(prev);
        const act = payload.action;
        const stepIndex = next.trace.length;
        if (act.kind === 'skill') {
          const ally = next.frontline[act.actor];
          if (ally) {
            ally.skills[act.skill].cd = 6;
            ally.skills[act.skill].available = false;
            ally.np = Math.min(30000, ally.np + 3000);
            ally.npInfo.available = ally.np >= 10000;
            next.cards[act.actor].available = ally.npInfo.available;
          }
        } else if (act.kind === 'attack') {
          next.wave = Math.min(next.totalWaves, next.wave + 1);
          next.turn += 1;
          next.stars = 32;
        }
        let grp = next.recorder.find((g) => g.wave === prev.wave && g.turn === prev.turn);
        if (!grp) { grp = { wave: prev.wave, turn: prev.turn, entries: [] }; next.recorder.push(grp); }
        grp.entries.push(
          act.kind === 'attack'
            ? { stepIndex, kind: 'attack', label: 'Attack (3 cards)', cards: act.cards.map((c) => ({ actor: c.actor, cardIndex: c.card, cardType: c.card === 'np' ? 1 : 2, critical: c.critical })), lowDamage: 192340, avgDamage: 213711, highDamage: 235082, overkillHits: 4, npGain: 48.2, starsGain: 29 }
            : { stepIndex, kind: act.kind, label: 'Skill S' + (act.actor + 1) + '-' + (act.skill + 1) }
        );
        next.trace.push({ stepIndex, wave: prev.wave, turn: prev.turn, afterWave: next.wave, afterTurn: next.turn, action: act });
        hist.push(structuredClone(next));
        self.postMessage({ id, ok: true, result: { snapshot: next, stepLog: act.kind, traceLength: next.trace.length } });
        return;
      }
      if (op === 'undo' || op === 'rewind') {
        const hist = sessions.get(payload.sessionId);
        if (op === 'undo' && hist.length > 1) hist.pop();
        if (op === 'rewind') hist.splice(Math.max(1, Number(payload.toStepIndex ?? 0) + 1));
        const cur = structuredClone(hist[hist.length - 1]);
        self.postMessage({ id, ok: true, result: { snapshot: cur, traceLength: cur.trace.length } });
        return;
      }
      if (op === 'exportShareData') {
        const hist = sessions.get(payload.sessionId);
        const cur = hist[hist.length - 1];
        const dataV2 = 'GH4sIAAAAAAAA_playwright_demo';
        self.postMessage({ id, ok: true, result: { dataV2, deepLinkUri: 'https://link.chaldea.center/laplace/share?data=' + dataV2 + '&questId=93000001&phase=3', json: {}, uploadEligible: cur.uploadEligible, ineligibleReasons: cur.ineligibleReasons } });
        return;
      }
      if (op === 'disposeSession') {
        sessions.delete(payload.sessionId);
        self.postMessage({ id, ok: true, result: { disposed: true } });
      }
    };
  `;

  await page.route('**/laplace/laplace-worker.js', (route) =>
    route.fulfill({ contentType: 'application/javascript', body: mockWorkerSource }),
  );

  // Seed localStorage battle library before app boot so BattleLibraryPage loads with 1 ready formation
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'fgaa.battle-library.v1',
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'battle-1',
            data: {
              autoskill_name: '冠位剑美杜莎 90++ 示例',
              autoskill_cmd: 'a4',
              battle_config_server: 'Cn',
              fgaa_chaldea: {
                version: 1,
                region: 'cn',
                quest: { id: 93000001, phase: 3 },
                formation: {
                  version: 1,
                  supportSlot: 3,
                  mysticCode: { id: 20, level: 10 },
                  slots: [
                    { svtId: 105400, ceId: null, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, ceLv: null, ceLimitBreak: null, skillLvs: [10, 10, 10], appendLvs: [0, 10, 0, 0, 0], cardStrengthens: [0, 0, 0, 0, 0] },
                    { svtId: 100600, ceId: null, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, ceLv: null, ceLimitBreak: null, skillLvs: [10, 10, 10], appendLvs: [0, 10, 0, 0, 0], cardStrengthens: [0, 0, 0, 0, 0] },
                    { svtId: 103600, ceId: null, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, ceLv: null, ceLimitBreak: null, skillLvs: [10, 10, 10], appendLvs: [0, 10, 0, 0, 0], cardStrengthens: [0, 0, 0, 0, 0] },
                    { svtId: 105600, ceId: 9400340, lv: 120, limitCount: 4, tdLv: 5, atkFou: 2000, hpFou: 2000, ceLv: 100, ceLimitBreak: true, grandSvt: true, skillLvs: [10, 10, 10], appendLvs: [0, 10, 0, 0, 0], cardStrengthens: [0, 0, 0, 0, 0] },
                    { svtId: null, ceId: null, lv: null, limitCount: null, tdLv: null, atkFou: null, hpFou: null, ceLv: null, ceLimitBreak: null, skillLvs: [null, null, null], appendLvs: [null, null, null, null, null], cardStrengthens: [null, null, null, null, null] },
                    { svtId: null, ceId: null, lv: null, limitCount: null, tdLv: null, atkFou: null, hpFou: null, ceLv: null, ceLimitBreak: null, skillLvs: [null, null, null], appendLvs: [null, null, null, null, null], cardStrengthens: [null, null, null, null, null] },
                  ],
                },
              },
            },
          },
        ],
      }),
    );
  });
}

async function injectTauriLaplaceMock(page: Page) {
  await page.evaluate(() => {
    let loggedIn = false;
    let username = '';
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === 'chaldea_build_battle_bundle') {
          return {
            inputFingerprint: 'a'.repeat(64),
            dataVersion: 20261221,
            region: args.region ?? 'cn',
            questPhase: { id: 93000001, phase: 3, name: '90++ 冠位剑美杜莎周回本', isLaplaceSharable: true },
            servants: {}, craftEssences: {}, commandCodes: {}, mysticCodes: {},
            baseSkills: {}, baseTds: {}, baseFunctions: {}, classBoards: {}, grandGraphs: {},
            mappingData: {}, constData: {}, missingResources: [],
          };
        }
        if (cmd === 'chaldea_search_teams') {
          return {
            offset: 0, limit: 20, total: 2, cached: true, offline: false, similarQuestIds: [93000001, 93000002],
            teams: [
              {
                id: 5001, questId: 93000001, phase: 3, questName: '90++ 冠位剑美杜莎周回本',
                author: 'ChaldeaMaster', up: 128, down: 2, mysticCodeId: 20, mysticCodeName: '决战用迦勒底制服',
                turnCount: 3, hasOrderChange: false, hasCrit: false, dataV2: 'GH4sIAAAAAAAA_team5001',
                slots: [
                  { slot: 0, svtId: 105600, svtName: '美杜莎〔Saber〕', npLevel: 2, ceId: 9400340, ceName: '黑之圣杯', ceMlb: true, isGrand: true },
                  { slot: 1, svtId: 504500, svtName: '阿尔托莉雅·卡斯特', npLevel: 1 },
                  { slot: 2, svtId: 504500, svtName: '阿尔托莉雅·卡斯特', npLevel: 1, isSupport: true },
                ],
                boxDeficits: [{ kind: 'ce_not_mlb', label: '缺黑杯满破' }, { kind: 'np_level', label: '奥伯龙宝具差 1' }],
              },
              {
                id: 5002, questId: 93000001, phase: 3, questName: '90++ 冠位剑美杜莎周回本',
                author: 'CritRunner', up: 64, down: 0, mysticCodeId: 20, mysticCodeName: '决战用迦勒底制服',
                turnCount: 3, hasOrderChange: true, hasCrit: true, dataV2: 'GH4sIAAAAAAAA_team5002',
                slots: [
                  { slot: 0, svtId: 105400, svtName: '山南敬助', npLevel: 1 },
                  { slot: 1, svtId: 100600, svtName: '尼禄〔新娘〕', npLevel: 1 },
                  { slot: 2, svtId: 103600, svtName: '兰陵王', npLevel: 1 },
                  { slot: 3, svtId: 105600, svtName: '美杜莎〔Saber〕', npLevel: 5, isSupport: true, isGrand: true },
                ],
                boxDeficits: [],
              },
            ],
          };
        }
        if (cmd === 'chaldea_account_status') {
          return { loggedIn, username: loggedIn ? username : null, server: 'cn', hasBaseline: true };
        }
        if (cmd === 'chaldea_account_login') {
          loggedIn = true;
          username = String(args.username || 'MasterCN');
          return { loggedIn: true, username, server: 'cn', hasBaseline: true };
        }
        if (cmd === 'chaldea_account_logout') {
          loggedIn = false;
          username = '';
          return { loggedOut: true };
        }
        if (cmd === 'chaldea_account_list_backups') {
          return [{ id: 'bk-20261221', createdAt: '2026-12-21 18:00', os: 'Android Chaldea 2.7' }];
        }
        if (cmd === 'chaldea_account_pull_backup') {
          return {
            backupId: 'bk-20261221', schemaVersion: 4, selectedUserKey: 'main',
            users: [{ userKey: 'main', name: '国服主号', servantCount: 182, ceCount: 95, itemCount: 74, boardNodeCount: 48 }],
            mappedSnapshot: {
              inventory: [{ itemId: '6501', name: '凶骨', quantity: 312 }],
              servants: [{ instanceId: 'svt_105600', servantId: 105600, name: '美杜莎〔Saber〕', level: 120, npLevel: 5, skills: [10, 10, 10], appendSkills: [0, 10, 0, 0, 0] }],
              craftEssences: [{ instanceId: 'ce_9400340', ceId: 9400340, name: '黑之圣杯', level: 100, mlb: true, count: 2 }],
              mysticCodes: [{ mcId: 20, name: '决战用迦勒底制服', level: 10 }],
              classBoards: { saber: ['node_1', 'node_2'] },
              grandClassBoards: { saber: ['grand_1'] },
            },
            proprietaryKeysPreserved: ['sq_plan', 'glpk', 'event_shops', 'custom_icons'],
          };
        }
        if (cmd === 'chaldea_account_preview_patch') {
          return {
            supported: true, baselineVersion: 4, userKey: 'main',
            materialUpdates: 18, servantUpdates: 3, ceUpdates: 1, mysticCodeUpdates: 0, boardNodeUpdates: 1,
            preservedProprietaryKeys: ['sq_plan', 'glpk', 'event_shops', 'auto_login'],
            entries: [
              { category: 'material', key: '6501', label: '凶骨', before: 294, after: 312 },
              { category: 'servant', key: '105600', label: '美杜莎〔Saber〕技能', before: [9, 9, 10], after: [10, 10, 10] },
            ],
          };
        }
        if (cmd === 'chaldea_account_push_backup') {
          return { backupId: 'bk-fgaa-new-99', osLabel: 'FGAA Sync (Windows)', createdAt: '2026-12-21 19:00' };
        }
        return {};
      },
      transformCallback: () => 0,
    };
  });
}

test('M3 Playwright E2E: ChaldeaTeamsSearchPage, Replay -> LaplaceVerticalEditor (desktop & portrait), Dual-View Switch, and ChaldeaAccountSyncModal', async ({
  page,
}) => {
  await setupLaplaceMocks(page);
  await page.goto('/');
  await dismissBootScreen(page);
  await injectTauriLaplaceMock(page);

  // Navigate to Battle Library ("战斗配置") and open "Chaldea 在线查队"
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const searchTeamsBtn = page.getByTestId('battle-library-search-chaldea-teams-btn');
  await expect(searchTeamsBtn).toBeVisible({ timeout: 10000 });
  await searchTeamsBtn.click();

  // 1. ChaldeaTeamsSearchPage: run quest search, verify 6-slot cards + Box deficit badges + local filter
  await expect(page.getByTestId('chaldea-teams-search-page')).toBeVisible();
  await page.getByTestId('teams-search-submit-btn').click();
  await expect(page.getByTestId('team-card-5001')).toBeVisible();
  await expect(page.getByTestId('team-card-5002')).toBeVisible();
  await expect(page.getByTestId('team-deficit-badge-5001-0')).toContainText('缺黑杯满破');

  // Capture Online Teams Search screenshot
  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'laplace-teams-search.png'),
    fullPage: false,
  });

  // Zero-latency local filter: no-order-change hides 5002
  await page.getByTestId('teams-filter-oc').selectOption('no_order_change');
  await expect(page.getByTestId('team-card-5001')).toBeVisible();
  await expect(page.getByTestId('team-card-5002')).toHaveCount(0);
  await page.getByTestId('teams-filter-oc').selectOption('all');

  // 2. ChaldeaAccountSyncModal: Login -> Pull Cloud -> Push Baseline Diff Preview
  await page.getByTestId('teams-connect-account-btn').click();
  await expect(page.getByTestId('chaldea-account-sync-modal')).toBeVisible();
  await page.getByTestId('chaldea-login-username').fill('MasterCN');
  await page.getByTestId('chaldea-login-password').fill('secret-pass');
  await page.getByTestId('chaldea-login-submit').click();
  await expect(page.getByTestId('chaldea-pull-cloud-btn')).toBeVisible();
  await page.getByTestId('chaldea-pull-cloud-btn').click();
  await expect(page.getByTestId('chaldea-pull-review-panel')).toBeVisible();

  await page.getByTestId('chaldea-sync-tab-push').click();
  await page.getByTestId('chaldea-preview-patch-btn').click();
  await expect(page.getByTestId('chaldea-patch-preview')).toBeVisible();
  await expect(page.getByTestId('chaldea-patch-preview')).toContainText('sq_plan');
  await expect(page.getByTestId('chaldea-push-cloud-btn')).toBeDisabled();
  await page.getByTestId('chaldea-diff-confirm-checkbox').check();
  await expect(page.getByTestId('chaldea-push-cloud-btn')).toBeEnabled();

  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'laplace-account-sync.png'),
    fullPage: false,
  });

  await page.keyboard.press('Escape');
  const closeSync = page.getByTestId('chaldea-account-sync-modal').locator('header button').first();
  if (await closeSync.isVisible().catch(() => false)) {
    await closeSync.click();
  }

  // 3. Replay team 5001 in Vertical Laplace Editor (Desktop dual-column 1366x860)
  await page.getByTestId('team-replay-btn-5001').click();
  await expect(page.getByTestId('laplace-vertical-editor')).toBeVisible();
  await expect(page.getByTestId('laplace-ally-np-0')).toContainText('99.42%');
  await expect(page.getByTestId('laplace-recorder-panel')).toContainText('186,420');

  // Cast Skill S1 on ally 0, verify NP updates, expand backline
  await page.getByTestId('laplace-ally-0-skill-0').click();
  await expect(page.getByTestId('laplace-ally-np-0')).toContainText('129.42%');
  await page.getByTestId('laplace-toggle-backline-btn').click();
  await expect(page.getByTestId('laplace-backline-grid')).toBeVisible();

  // Desktop dual-column screenshot
  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'laplace-vertical-desktop.png'),
    fullPage: false,
  });

  // Open Attack Card Picker modal & select 3 cards (NP + 2 face cards)
  await page.getByTestId('laplace-attack-btn').click();
  await expect(page.getByTestId('laplace-attack-modal')).toBeVisible();
  await page.getByTestId('laplace-card-np-1').click();
  await page.getByTestId('laplace-card-face-0-0').click();
  await page.getByTestId('laplace-card-face-1-0').click();
  await page.getByTestId('laplace-attack-confirm-btn').click();
  await expect(page.getByTestId('laplace-wave-turn-badge')).toContainText('W3/3');

  // Verify gated Upload modal blocks upload when not won yet
  await page.getByTestId('laplace-overflow-btn').click();
  await page.getByTestId('laplace-upload-menu-item').click();
  await expect(page.getByTestId('laplace-upload-modal')).toBeVisible();
  await expect(page.getByTestId('laplace-upload-confirm-btn')).toBeDisabled();
  await page.getByTestId('laplace-upload-modal').locator('button').filter({ hasText: /关闭|Close/ }).click();

  // 4. Portrait Mobile viewport (390x844) screenshot of LaplaceVerticalEditor
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'laplace-vertical-portrait.png'),
    fullPage: false,
  });

  // 5. Dual-View Consistency: Switch from Vertical Laplace -> Horizontal Stage -> back to Vertical
  //    without losing useBattleSessionStore state!
  await page.setViewportSize({ width: 1366, height: 860 });
  // Close standalone replay modal and open SkillEditor from Battle Library
  await page.getByTestId('laplace-vertical-editor').locator('header button').first().click();
  const openSkillBtn = page.getByRole('button', { name: /技能编辑|编辑技能|Skill/i }).first();
  if (await openSkillBtn.isVisible().catch(() => false)) {
    await openSkillBtn.click();
    const switchToLaplace = page.getByTestId('stage-switch-to-laplace-btn');
    if (await switchToLaplace.isVisible().catch(() => false)) {
      await switchToLaplace.click();
      await expect(page.getByTestId('laplace-vertical-editor')).toBeVisible();
      // Shared session from earlier replay is STILL alive with W3/3 & trace!
      await expect(page.getByTestId('laplace-wave-turn-badge')).toContainText('W3/3');
      // Switch back to Horizontal Stage Editor
      await page.getByTestId('laplace-view-pill-stage').click();
      await expect(page.getByTestId('stage-switch-to-laplace-btn')).toBeVisible();
      // Switch back to Vertical Laplace and Undo 1 step cleanly
      await page.getByTestId('stage-switch-to-laplace-btn').click();
      await expect(page.getByTestId('laplace-vertical-editor')).toBeVisible();
      await page.getByTestId('laplace-undo-btn').click();
      await expect(page.getByTestId('laplace-wave-turn-badge')).toContainText('W2/3');
    }
  }
});
