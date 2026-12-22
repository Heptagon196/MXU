import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AI_PROVIDER_PRESETS,
  MODELS_DEV_CATALOG,
  createProviderFromPreset,
  formatContextWindow,
  getProviderEnabledModels,
  getProviderPreset,
  inferModelBrandIconKey,
  inferProviderIconKey,
  inferProviderPreset,
  lookupModelMetadata,
  resolveChatCompletionsUrl,
  resolveModelsListUrl,
} from '../src/fgaa/ai/modelCatalog.ts';

test('models.dev catalog ships curated CN, Global, and Local presets with valid models', () => {
  assert.equal(MODELS_DEV_CATALOG.source, 'models.dev');
  assert.ok(AI_PROVIDER_PRESETS.length >= 15);
  assert.ok(AI_PROVIDER_PRESETS.some((p) => p.region === 'cn'));
  assert.ok(AI_PROVIDER_PRESETS.some((p) => p.region === 'global'));
  assert.ok(AI_PROVIDER_PRESETS.some((p) => p.region === 'local'));

  for (const preset of AI_PROVIDER_PRESETS) {
    assert.ok(preset.id.length > 0);
    assert.ok(preset.baseUrl.startsWith('http://') || preset.baseUrl.startsWith('https://'));
    assert.ok(preset.models.length > 0, `preset ${preset.id} should include models`);
    assert.ok(preset.defaultModel.length > 0, `preset ${preset.id} should have defaultModel`);
  }
});

test('URL normalization mirrors Rust backend for versioned and OpenAI-compat paths', () => {
  assert.equal(
    resolveChatCompletionsUrl('https://api.openai.com/v1'),
    'https://api.openai.com/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsUrl('https://api.deepseek.com'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4'),
    'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsUrl('https://ark.cn-beijing.volces.com/api/v3'),
    'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsUrl('https://generativelanguage.googleapis.com/v1beta/openai'),
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  );
  assert.equal(
    resolveModelsListUrl('https://open.bigmodel.cn/api/paas/v4/chat/completions'),
    'https://open.bigmodel.cn/api/paas/v4/models',
  );
  assert.equal(
    resolveModelsListUrl('https://api.deepseek.com'),
    'https://api.deepseek.com/v1/models',
  );
});

test('preset inference, metadata enrichment, icon matching, and context formatting', () => {
  const deepseekPreset = getProviderPreset('deepseek');
  assert.ok(deepseekPreset);
  const created = createProviderFromPreset(deepseekPreset, 0, 'Fallback');
  assert.equal(created.presetId, 'deepseek');
  assert.equal(created.baseUrl, deepseekPreset.baseUrl);
  assert.ok(created.models.includes(created.model));
  assert.ok(created.models.length >= 1);

  const inferredByUrl = inferProviderPreset({
    presetId: null,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    name: 'Legacy Zhipu',
    model: 'glm-4.7',
  });
  assert.equal(inferredByUrl?.id, 'zhipuai');
  assert.equal(
    inferProviderIconKey({
      presetId: null,
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      name: 'Legacy Zhipu',
      model: 'glm-4.7',
    }),
    'zhipu',
  );

  assert.equal(inferModelBrandIconKey('openai/gpt-4o-mini'), 'openai');
  assert.equal(inferModelBrandIconKey('anthropic/claude-sonnet-4.5'), 'claude');
  assert.equal(inferModelBrandIconKey('deepseek-ai/DeepSeek-R1'), 'deepseek');
  assert.equal(inferModelBrandIconKey('qwen3:8b'), 'qwen');

  const meta = lookupModelMetadata(deepseekPreset.defaultModel, 'deepseek');
  assert.ok(meta);
  assert.equal(meta.id, deepseekPreset.defaultModel);

  assert.equal(formatContextWindow(1048576), '1M');
  assert.equal(formatContextWindow(131072), '128K');
  assert.equal(formatContextWindow(200000), '200K');
  assert.equal(formatContextWindow(null), null);

  assert.deepEqual(
    getProviderEnabledModels({ model: 'm-default', models: ['m-a', 'm-a', ' '] }),
    ['m-default', 'm-a'],
  );
});
