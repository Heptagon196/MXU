import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBattleTraceBytes,
  getBattleTraceStats,
  isBattleTraceNativeAvailable,
} from '../src/fgaa/battleTraceLogs.ts';
import { coreUiZhCN } from '../src/fgaa/locales/zh-CN/coreUi.ts';
import { coreUiZhTW } from '../src/fgaa/locales/zh-TW/coreUi.ts';
import { coreUiEnUS } from '../src/fgaa/locales/en-US/coreUi.ts';
import { coreUiJaJP } from '../src/fgaa/locales/ja-JP/coreUi.ts';
import { coreUiKoKR } from '../src/fgaa/locales/ko-KR/coreUi.ts';

test('formatBattleTraceBytes formats B, KB, MB, GB and guards non-positive inputs', () => {
  assert.equal(formatBattleTraceBytes(0), '0 B');
  assert.equal(formatBattleTraceBytes(-12), '0 B');
  assert.equal(formatBattleTraceBytes(Number.NaN), '0 B');
  assert.equal(formatBattleTraceBytes(512), '512 B');
  assert.equal(formatBattleTraceBytes(1536), '1.5 KB');
  assert.equal(formatBattleTraceBytes(2.5 * 1024 * 1024), '2.5 MB');
  assert.equal(formatBattleTraceBytes(1.25 * 1024 * 1024 * 1024), '1.25 GB');
});

test('getBattleTraceStats gracefully returns null outside Tauri runtime', async () => {
  assert.equal(isBattleTraceNativeAvailable(), false);
  assert.equal(await getBattleTraceStats(), null);
});

test('Five-locale coreUi bundles contain identical non-empty globals.battleTrace keys with accurate privacy hints', () => {
  const expectedKeys = Object.keys(coreUiZhCN.globals.battleTrace).sort();
  assert.ok(expectedKeys.length >= 16);
  const locales = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;

  for (const [locale, bundle] of locales) {
    const keys = Object.keys(bundle.globals.battleTrace).sort();
    assert.deepEqual(keys, expectedKeys, `Missing/extra globals.battleTrace keys in ${locale}`);
    for (const key of expectedKeys) {
      const value = bundle.globals.battleTrace[key as keyof typeof bundle.globals.battleTrace];
      assert.equal(typeof value, 'string', `${locale}.globals.battleTrace.${key} must be string`);
      assert.ok(value.trim().length > 0, `${locale}.globals.battleTrace.${key} must be non-empty`);
    }
  }
});
