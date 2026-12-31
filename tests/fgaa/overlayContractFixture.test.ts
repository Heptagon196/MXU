import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type ViteDevServer } from 'vite';

const fixturePath = fileURLToPath(
  new URL('../fixtures/overlay-contract-fixture.json', import.meta.url),
);
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

let server: ViteDevServer;
let overlayAppearance: typeof import('../../src/fgaa/overlayAppearance.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let overlayLaunchers: typeof import('../../src/fgaa/overlayLaunchers.ts');
let overlayPresets: typeof import('../../src/fgaa/overlayPresets.ts');
let taskInterface: typeof import('../../src/fgaa/taskInterface.ts');

before(async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-overlay-contract-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
    appType: 'custom',
  });
  overlayAppearance = await server.ssrLoadModule('/src/fgaa/overlayAppearance.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  overlayLaunchers = await server.ssrLoadModule('/src/fgaa/overlayLaunchers.ts');
  overlayPresets = await server.ssrLoadModule('/src/fgaa/overlayPresets.ts');
  taskInterface = await server.ssrLoadModule('/src/fgaa/taskInterface.ts');
});

after(async () => {
  await server?.close();
});

test('shared contract fixture covers all 5 locales and matches live buildOverlayAppearance output', async () => {
  assert.equal(fixture.schemaVersion, 1);
  const locales = Object.keys(fixture.appearances);
  assert.deepEqual(locales.sort(), ['en-US', 'ja-JP', 'ko-KR', 'zh-CN', 'zh-TW']);

  await Promise.all(locales.map((loc) => fgaaI18n.ensureFgaaLocaleLoaded(loc)));

  const removedDeprecatedKeys = [
    'cancel',
    'retry',
    'detectPage',
    'cancelDetection',
    'manualChoose',
    'chooseConfig',
    'otherFunctions',
    'serverLabel',
    'autoDetectedServer',
    'detectionConfirm',
    'detectionFailed',
    'detectedFallback',
    'quickLaunch',
  ];

  for (const locale of locales) {
    const expected = fixture.appearances[locale];
    const generated = overlayAppearance.buildOverlayAppearance({
      mode: expected.dark ? 'dark' : 'light',
      accent: locale === 'ja-JP' ? 'pearl' : 'deepsea',
      language: locale,
    });
    assert.deepEqual(generated, expected, `fixture appearance drifted for ${locale}`);
    for (const removed of removedDeprecatedKeys) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(expected.strings, removed),
        false,
        `fixture ${locale} must not contain removed deprecated key ${removed}`,
      );
    }
    assert.ok(
      typeof expected.strings.dragControls === 'string' && expected.strings.dragControls.length > 0,
      `fixture ${locale} missing dragControls`,
    );
    const bytes = new TextEncoder().encode(JSON.stringify(generated)).length;
    assert.ok(bytes < fixture.limits.maxAppearanceBytes, `${locale} exceeded byte cap`);
  }

  assert.deepEqual(fixture.servers, [...overlayAppearance.OVERLAY_SERVER_KEYS]);
  assert.deepEqual(fixture.modes, [...overlayAppearance.OVERLAY_MODE_KEYS]);
  assert.deepEqual(fixture.stopReasonKeys, [...overlayAppearance.OVERLAY_STOP_REASON_KEYS]);
});

test('shared contract fixture limits align with TS overlayPresets and overlayLaunchers constants', () => {
  assert.equal(fixture.limits.maxPresets, overlayPresets.MAX_OVERLAY_PRESETS);
  assert.equal(
    fixture.limits.maxPresetSinglePipelineBytes,
    overlayPresets.MAX_SINGLE_OVERLAY_PRESET_BYTES,
  );
  assert.equal(
    fixture.limits.maxPresetTotalPipelineBytes,
    overlayPresets.MAX_TOTAL_OVERLAY_PRESET_BYTES,
  );
  assert.equal(
    fixture.limits.maxLauncherTemplatesTs,
    overlayLaunchers.DEFAULT_MAX_OVERLAY_LAUNCHERS,
  );
  assert.equal(
    fixture.limits.maxLauncherSinglePipelineBytes,
    overlayLaunchers.MAX_SINGLE_OVERLAY_LAUNCHER_BYTES,
  );
  assert.equal(
    fixture.limits.maxLauncherTotalPipelineBytesTs,
    overlayLaunchers.DEFAULT_MAX_OVERLAY_PIPELINE_BYTES,
  );
});

test('shared contract fixture launchers cover 7 servers, all launchable modes, bounds, labels, and opposite SQ overrides', () => {
  const launchers = fixture.catalogs.full.launchers as Array<{
    id: string;
    mode: string;
    server: string;
    pipelineOverride: string;
    fields: Array<{
      key: string;
      label?: string;
      kind: string;
      value: unknown;
      min?: number;
      max?: number;
      choices?: Array<{ value: string; label?: string }>;
    }>;
  }>;

  const seenServers = new Set(launchers.map((l) => l.server));
  for (const s of fixture.servers) {
    assert.ok(seenServers.has(s), `fixture missing server ${s}`);
  }
  const seenModes = new Set(launchers.map((l) => l.mode));
  for (const m of fixture.launchableModes) {
    assert.ok(seenModes.has(m), `fixture missing mode ${m}`);
  }

  const seenKinds = new Set<string>();
  for (const launcher of launchers) {
    if (launcher.mode === 'Battle') {
      assert.notEqual(launcher.subtitle, 'Battle', `${launcher.id} has redundant Battle subtitle`);
      assert.equal(
        launcher.badges?.includes('Battle') ?? false,
        false,
        `${launcher.id} has redundant Battle badge`,
      );
    }
    const pipeline = JSON.parse(launcher.pipelineOverride);
    const param = pipeline[0][`FGAA_${launcher.mode}`].custom_action_param;
    const hideSq = Boolean(param.globals.hide_sq_in_ap_resources);

    for (const field of launcher.fields) {
      seenKinds.add(field.kind);
      assert.ok(
        typeof field.label === 'string' && field.label.trim().length > 0,
        `${launcher.id}.${field.key} missing label`,
      );
      if (field.kind === 'number') {
        const [min, max] = taskInterface.parameterBounds(field.key);
        assert.equal(field.min, min, `${launcher.id}.${field.key} min drift`);
        assert.equal(field.max, max, `${launcher.id}.${field.key} max drift`);
      }
      if (field.kind === 'choice') {
        assert.ok(Array.isArray(field.choices) && field.choices.length > 0);
        for (const choice of field.choices) {
          assert.ok(typeof choice.label === 'string' && choice.label.trim().length > 0);
        }
        if (field.key === 'refill_resource') {
          const hasSq = field.choices.some((c) => c.value === 'SQ');
          assert.equal(hasSq, !hideSq, `${launcher.id} SQ choice disagrees with pipeline globals`);
        }
      }
    }
  }
  assert.deepEqual([...seenKinds].sort(), ['boolean', 'choice', 'number']);

  // Confirm opposite SQ override templates exist in fixture.
  const jpHidden = launchers.find((l) => l.id === 'Jp BFGO/Battle/jp-sq-hidden');
  const enAllowed = launchers.find((l) => l.id === 'En BFGO/Battle/sq-allowed');
  assert.ok(jpHidden && enAllowed);
  assert.equal(
    jpHidden.fields
      .find((f) => f.key === 'refill_resource')
      ?.choices?.some((c) => c.value === 'SQ'),
    false,
  );
  assert.equal(
    enAllowed.fields
      .find((f) => f.key === 'refill_resource')
      ?.choices?.some((c) => c.value === 'SQ'),
    true,
  );
});
