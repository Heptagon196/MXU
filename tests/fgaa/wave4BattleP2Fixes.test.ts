import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer, type ViteDevServer } from 'vite';
import type { TFunction } from 'i18next';
import type { CatalogEntry } from '../../src/fgaa/chaldeaCatalog';
import type { GuardPatchCandidate, GuardPatchDiffEntry } from '../../src/fgaa/stress/types';
import { partyEditorZhCN } from '../../src/fgaa/locales/zh-CN/partyEditor';
import { partyEditorZhTW } from '../../src/fgaa/locales/zh-TW/partyEditor';
import { partyEditorEnUS } from '../../src/fgaa/locales/en-US/partyEditor';
import { partyEditorJaJP } from '../../src/fgaa/locales/ja-JP/partyEditor';
import { partyEditorKoKR } from '../../src/fgaa/locales/ko-KR/partyEditor';
import { stressTestZhCNDict } from '../../src/fgaa/locales/zh-CN/stressTest';
import { stressTestZhTWDict } from '../../src/fgaa/locales/zh-TW/stressTest';
import { stressTestEnUSDict } from '../../src/fgaa/locales/en-US/stressTest';
import { stressTestJaJPDict } from '../../src/fgaa/locales/ja-JP/stressTest';
import { stressTestKoKRDict } from '../../src/fgaa/locales/ko-KR/stressTest';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let battleIdentityMod: typeof import('../../src/fgaa/BattleIdentity.tsx');
let branchSynthMod: typeof import('../../src/fgaa/BranchSynthReviewModal.tsx');
let zhT: TFunction<'fgaa'>;

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: mxuI18n.default }, node),
  );
}

before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { innerWidth: 1280 },
  });
  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave4-battle-p2-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    ssr: { noExternal: ['zustand'] },
    plugins: [
      {
        name: 'ssr-zustand-and-portal',
        transform(code, id) {
          const normalizedId = id.replace(/\\/g, '/');
          if (normalizedId.includes('/zustand/esm/react.mjs')) {
            return code.replace('api.getInitialState()', 'api.getState()');
          }
          if (normalizedId.endsWith('/src/components/ui/Modal.tsx')) {
            return code.replace(
              /if\s*\(\s*typeof document === ['"]undefined['"]\s*\)\s*return null;/,
              "if (typeof document === 'undefined') return children;",
            );
          }
          return null;
        },
      },
    ],
    appType: 'custom',
  });

  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  for (const lang of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const) {
    await fgaaI18n.ensureFgaaLocaleLoaded(lang);
  }
  await mxuI18n.setLanguage('zh-CN');
  zhT = mxuI18n.default.getFixedT('zh-CN', 'fgaa') as TFunction<'fgaa'>;

  battleIdentityMod = await server.ssrLoadModule('/src/fgaa/BattleIdentity.tsx');
  branchSynthMod = await server.ssrLoadModule('/src/fgaa/BranchSynthReviewModal.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// B-P2-1: BattleIdentity Human-Readable Summary + Veteran Raw Command Entry
// ============================================================================

test('B-P2-1: BattleIdentity summarizes autoskill_cmd cleanly and keeps compact tokens + labeled raw command button', () => {
  const { BattleIdentity, summarizeSkillCommand, formatSkillCommandSummary } = battleIdentityMod;

  // 1. Standard 3W 6-skill 3-NP script (in FGA grammar, actions within a turn are concatenated and `,` separates turns)
  const stats = summarizeSkillCommand('a1b14,#,c1d15,#,e1j16');
  assert.ok(stats);
  assert.equal(stats.waves, 3);
  assert.equal(stats.turns, 3);
  assert.equal(stats.skills, 6);
  assert.equal(stats.servantSkills, 5);
  assert.equal(stats.masterSkills, 1);
  assert.equal(stats.nps, 3);
  assert.equal(stats.orderChanges, 0);
  assert.equal(formatSkillCommandSummary('a1b14,#,c1d15,#,e1j16', zhT), '3 面 · 6 技能 · 3 宝具');
  // Trailing empty turn / empty wave produced by editor cursors do not inflate wave/turn counts
  assert.equal(formatSkillCommandSummary('a1b14,#,c1d15,#,e1j16,', zhT), '3 面 · 6 技能 · 3 宝具');
  assert.equal(formatSkillCommandSummary('a1b14,#,c1d15,#,e1j16,#,', zhT), '3 面 · 6 技能 · 3 宝具');

  // 2. Order change + extra turn + command spell
  assert.equal(
    formatSkillCommandSummary('a1x114,0,#,b25,#,o16', zhT),
    '3 面 · 4 回合 · 2 技能 · 3 宝具 · 换人 · 令咒',
  );

  // 3. Empty or invalid command returns null without throwing
  assert.equal(summarizeSkillCommand(''), null);
  assert.equal(summarizeSkillCommand('   '), null);
  assert.equal(formatSkillCommandSummary('???invalid', zhT), null);

  // 4. All 5 locales produce non-empty summaries
  for (const locale of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const) {
    const tLoc = mxuI18n.default.getFixedT(locale, 'fgaa') as TFunction<'fgaa'>;
    const summary = formatSkillCommandSummary('a1b14,#,c1d15,#,e1f16', tLoc);
    assert.ok(summary && summary.includes('3') && summary.includes('6'), `${locale} summary invalid: ${summary}`);
  }

  // 5. SSR render: readable summary ABOVE colored FGA tokens + labeled raw FGA script button
  const html = renderWithI18n(
    React.createElement(BattleIdentity, {
      data: {
        autoskill_name: '冬木 3T 刷本',
        autoskill_cmd: 'a1b14,#,c1d15,#,e1f16',
      },
      onChanged: () => {},
      onOpenSkills: () => {},
    }),
  );

  const summaryIdx = html.indexOf('data-testid="battle-identity-readable-summary"');
  const tokensIdx = html.indexOf('data-testid="battle-identity-tokens"');
  const rawBtnIdx = html.indexOf('data-testid="battle-identity-raw-cmd-btn"');
  assert.ok(summaryIdx > 0, 'readable summary must render');
  assert.ok(tokensIdx > summaryIdx, 'readable summary must appear above colored FGA tokens');
  assert.ok(rawBtnIdx > tokensIdx, 'labeled raw command button must render');

  assert.match(html, /data-testid="battle-identity-readable-summary"[^>]*>3 面 · 6 技能 · 3 宝具</);
  // Colored FGA tokens preserved for veterans
  assert.match(html, /fga-config-token[^>]*>a1</);
  assert.match(html, /fga-config-token[^>]*>4</);
  // Labeled Terminal button preserves 1-click raw command access
  assert.match(
    html,
    /data-testid="battle-identity-raw-cmd-btn"[^>]*aria-label="编辑技能指令文本"[\s\S]*?>原始指令</,
  );
  // Should not rely on unlabeled icon-only .fga-config-terminal square
  assert.doesNotMatch(html, /class="fga-config-terminal"/);
});

// ============================================================================
// B-P2-3: BranchSynthReviewModal Plain-Language 0.9 Roll Label + Diff Deduplication
// ============================================================================

test('B-P2-3: BranchSynthReviewModal deduplicates redundant summary/readableAfter rows and aligns 0.9 roll plain-language copy across 5 locales', async () => {
  const { BranchSynthReviewModal, resolveDiffEntryDisplay, dedupeDiffEntries } = branchSynthMod;

  // 1. Subsumed readableAfter ("御主技能 1" contained in summary) -> single clean row without W2T2 duplication
  const masterSkillDiff: GuardPatchDiffEntry = {
    op: 'add',
    path: 'turns[1].actions[0]',
    wave: 2,
    turn: 2,
    summary: 'W2T2 补开闲置御主技能 1提升低乱数伤害',
    after: { id: 'm1', type: 'masterSkill', skillSlot: 1 },
  };
  assert.deepEqual(resolveDiffEntryDisplay(masterSkillDiff, '御主技能 1'), {
    primary: '补开闲置御主技能 1提升低乱数伤害',
    detail: null,
  });

  // 2. ReadableAfter richer than bare summary -> single richer row
  const targetedMasterDiff: GuardPatchDiffEntry = {
    op: 'add',
    path: 'turns[1].actions[0]',
    wave: 2,
    turn: 2,
    summary: '御主技能 2',
    after: { id: 'm2', type: 'masterSkill', skillSlot: 2, target: { kind: 'frontSlot', slot: 1 } },
  };
  assert.deepEqual(resolveDiffEntryDisplay(targetedMasterDiff, '御主技能 2 → 前排 #1'), {
    primary: '御主技能 2 → 前排 #1',
    detail: null,
  });

  // 3. Semantically identical with raw internal token ("slot-1") -> picks more readable line
  const rawTokenDiff: GuardPatchDiffEntry = {
    op: 'add',
    path: 'turns[0].actions[0]',
    wave: 1,
    turn: 1,
    summary: 'W1T1 slot-1 技能 2',
    after: {
      id: 'sk2',
      type: 'useSkill',
      actor: { kind: 'instance', instanceId: 'slot-1' },
      skillSlot: 2,
    },
  };
  assert.deepEqual(resolveDiffEntryDisplay(rawTokenDiff, '#1 技能 2'), {
    primary: '#1 技能 2',
    detail: null,
  });

  // 4. Generic container summary (branch / pickCards with rules) does not duplicate descriptive summary
  const pickCardsDiff: GuardPatchDiffEntry = {
    op: 'replace',
    path: 'turns[1].actions[1]',
    wave: 2,
    turn: 2,
    summary: 'W2T2 锁定输出红卡 / 任意高倍率红卡优先出卡',
    after: {
      id: 'pk1',
      type: 'pickCards',
      rules: [
        {
          id: 'r1',
          when: { kind: 'atomic', subject: 'command_cards', attribute: 'buster', op: 'gte', value: 1 },
          pick: { slots: [{ kind: 'face', colors: ['buster'] }, { kind: 'auto' }, { kind: 'auto' }] },
        },
      ],
      defaultPick: { kind: 'standard_auto' },
    },
  };
  assert.deepEqual(resolveDiffEntryDisplay(pickCardsDiff, '条件选卡（1 条规则）'), {
    primary: '锁定输出红卡 / 任意高倍率红卡优先出卡',
    detail: null,
  });

  // 5. Truly complementary detail (skill label + exact target) keeps concise second line
  const complementaryDiff: GuardPatchDiffEntry = {
    op: 'add',
    path: 'turns[1].actions[0]',
    wave: 2,
    turn: 2,
    summary: 'W2T2 补开闲置 NP 充能 20% 补充 NP 缺口',
    after: { id: 'm2', type: 'masterSkill', skillSlot: 2, target: { kind: 'frontSlot', slot: 1 } },
  };
  assert.deepEqual(resolveDiffEntryDisplay(complementaryDiff, '御主技能 2 → 前排 #1'), {
    primary: '补开闲置 NP 充能 20% 补充 NP 缺口',
    detail: '御主技能 2 → 前排 #1',
  });

  // 6. Duplicate entries in array collapse into a single row
  const deduped = dedupeDiffEntries(
    [masterSkillDiff, structuredClone(masterSkillDiff)],
    (key, opts) => zhT(key, opts as never),
  );
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].detail, null);

  // 7. SSR render checks: plain-language 0.9 roll copy across all 5 locales, deduplicated diff, ranking & draft apply CTA preserved
  const makeCandidate = (id: string, title: string, diffs: GuardPatchDiffEntry[]): GuardPatchCandidate => ({
    id,
    templateKind: 'GuardCardOrder',
    title,
    rationale: '补开闲置加攻技能覆盖低乱数缺口。',
    addedSteps: 1,
    capabilityTier: 'P0',
    execSafe: true,
    beforeSimPassRate: 0.72,
    afterSimPassRate: 1,
    beforeExecSafePassRate: 0.72,
    afterExecSafePassRate: 1,
    patchedPlan: { version: 1, turns: [] },
    diffEntries: diffs,
    verificationReport: {
      schemaVersion: 1,
      planId: 'p1',
      createdAt: '2026-12-28T00:00:00Z',
      fingerprint: {
        planId: 'p1',
        planHash: 'h',
        chaldeaDataVersion: '1',
        accountSnapshotVersion: '1',
        profile: 'fast',
        capabilityVersion: 'fgaa-cond-v1',
        fingerprint: '0'.repeat(64),
      },
      chaldeaDataVersion: '1',
      capabilityVersion: 'fgaa-cond-v1',
      profile: 'fast',
      totalScenarios: 256,
      uniqueKernelExecutions: 32,
      simPassRate: 1,
      execSafePassRate: 1,
      worstTurns: 3,
      avgTurns: 3,
      wavePassRates: [],
      turnDistribution: [],
      failureClusters: [],
      capabilitySummary: {
        tier: 'P0',
        liveExecutable: true,
        capabilityVersion: 'fgaa-cond-v1',
        usedConditions: [],
        unsupportedConditions: [],
        unsupportedInstructions: [],
      },
      elapsedMs: 42,
    },
  });

  const candidates = [
    makeCandidate('cand-1', 'W2 补开闲置御主技能 1', [masterSkillDiff, pickCardsDiff]),
    makeCandidate('cand-2', 'W2 补开闲置充能技能', [complementaryDiff]),
  ];

  const zhHtml = renderWithI18n(
    React.createElement(BranchSynthReviewModal, {
      open: true,
      candidates,
      onApplyCandidate: () => {},
      onClose: () => {},
    }),
  );

  // Plain-language parenthetical matches StressTestPanel exactly
  assert.match(zhHtml, /0\.9 乱数稳定率（最低伤害波动下通关率）/);
  // Candidate ranking & 1-click draft apply preserved
  assert.match(zhHtml, /方案 #1/);
  assert.match(zhHtml, /方案 #2/);
  assert.match(zhHtml, /data-testid="synth-apply-candidate-0"/);
  assert.match(zhHtml, /data-testid="synth-apply-candidate-1"/);
  // Redundant readableAfter rows suppressed on candidate 0, kept on complementary candidate 1
  assert.doesNotMatch(zhHtml, /data-testid="synth-candidate-diff-detail-0-0"/);
  assert.doesNotMatch(zhHtml, /data-testid="synth-candidate-diff-detail-0-1"/);
  assert.doesNotMatch(zhHtml, /条件选卡（1 条规则）/);
  assert.match(zhHtml, /data-testid="synth-candidate-diff-detail-1-0"[^>]*>御主技能 2 → 前排 #1</);

  // Check all 5 locales render parenthetical 0.9 pass rate explanation consistently with StressTestPanel
  const expectedByLocale = [
    ['zh-CN', stressTestZhCNDict['kpi.simPassRate']],
    ['zh-TW', stressTestZhTWDict['kpi.simPassRate']],
    ['en-US', stressTestEnUSDict['kpi.simPassRate']],
    ['ja-JP', stressTestJaJPDict['kpi.simPassRate']],
    ['ko-KR', stressTestKoKRDict['kpi.simPassRate']],
  ] as const;

  try {
    for (const [locale, expectedLabel] of expectedByLocale) {
      assert.match(expectedLabel, /[（(].+[）)]/, `${locale} kpi.simPassRate must include plain-language parenthetical`);
      await mxuI18n.setLanguage(locale);
      const locHtml = renderWithI18n(
        React.createElement(BranchSynthReviewModal, {
          open: true,
          candidates: [candidates[0]],
          onApplyCandidate: () => {},
          onClose: () => {},
        }),
      );
      assert.ok(
        locHtml.includes(expectedLabel),
        `${locale} BranchSynthReviewModal should display "${expectedLabel}"`,
      );
    }
  } finally {
    await mxuI18n.setLanguage('zh-CN');
  }
});

// ============================================================================
// Theme & 5-Locale Parity Guards across all Wave 4 Battle P2 files
// ============================================================================

test('Wave 4 Battle P2: zero hardcoded theme-violating neutral colors and 100% 5-locale parity', () => {
  const modifiedComponents = [
    'BattleIdentity.tsx',
    'BranchSynthReviewModal.tsx',
  ];

  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  for (const rel of modifiedComponents) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      forbiddenColorPattern,
      `${rel} must not use hardcoded neutral colors or bg-accent text-white`,
    );
  }

  for (const [locale, pe] of [
    ['zh-CN', partyEditorZhCN],
    ['zh-TW', partyEditorZhTW],
    ['en-US', partyEditorEnUS],
    ['ja-JP', partyEditorJaJP],
    ['ko-KR', partyEditorKoKR],
  ] as const) {
    assert.ok(pe.battleIdentity.wavesCount.trim(), `${locale} missing battleIdentity.wavesCount`);
    assert.ok(pe.battleIdentity.skillsCount.trim(), `${locale} missing battleIdentity.skillsCount`);
    assert.ok(pe.battleIdentity.npsCount.trim(), `${locale} missing battleIdentity.npsCount`);
    assert.ok(pe.battleIdentity.rawCommandButton.trim(), `${locale} missing battleIdentity.rawCommandButton`);
  }
});
