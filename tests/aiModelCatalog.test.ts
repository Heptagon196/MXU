import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AI_PROVIDER_PRESETS,
  MODELS_DEV_CATALOG,
  createProviderFromPreset,
  formatContextWindow,
  getProviderEnabledModels,
  getProviderPreset,
  getProviderPresetGroup,
  inferModelBrandIconKey,
  inferProviderIconKey,
  inferProviderPreset,
  lookupModelMetadata,
  resolveChatCompletionsUrl,
  resolveModelsListUrl,
} from '../src/fgaa/ai/modelCatalog.ts';
import {
  exportPortableAiSettings,
  validateRemoteGlobalSettingsPayload,
} from '../src/fgaa/sync/syncAdapters.ts';
import { DEFAULT_AI_HOST_CONFIG } from '../src/fgaa/ai/types.ts';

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
  assert.equal(created.allowAccountSummary, true);
  assert.ok(created.models.includes(created.model));
  assert.ok(created.models.length >= 1);

  const customCreated = createProviderFromPreset(null, 1, 'Custom Provider');
  assert.equal(customCreated.allowAccountSummary, true);

  // Cloud/online presets merge both legacy 'cn' and 'global' regions into 'cloud'; only 'local' splits out
  assert.equal(getProviderPresetGroup(deepseekPreset), 'cloud');
  const openaiPreset = getProviderPreset('openai');
  assert.ok(openaiPreset);
  assert.equal(getProviderPresetGroup(openaiPreset), 'cloud');
  const ollamaPreset = getProviderPreset('ollama');
  assert.ok(ollamaPreset);
  assert.equal(getProviderPresetGroup(ollamaPreset), 'local');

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

test('AI sync adapters default missing allowAccountSummary to true while preserving explicit false', () => {
  const exported = exportPortableAiSettings({
    ...DEFAULT_AI_HOST_CONFIG,
    enabled: true,
    providers: [
      {
        id: 'prov_default_missing',
        name: 'Missing Field',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        models: ['gpt-4o-mini'],
        allowAccountSummary: undefined as unknown as boolean,
        supportsTools: true,
        supportsVision: true,
        hasApiKey: false,
        apiKeyHint: null,
      },
      {
        id: 'prov_explicit_false',
        name: 'Explicit Off',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        models: ['deepseek-chat'],
        allowAccountSummary: false,
        supportsTools: true,
        supportsVision: false,
        hasApiKey: false,
        apiKeyHint: null,
      },
    ],
  });
  assert.equal(exported.providers[0].allowAccountSummary, true);
  assert.equal(exported.providers[1].allowAccountSummary, false);

  const validated = validateRemoteGlobalSettingsPayload({
    schemaVersion: 1,
    updatedAt: '2026-12-27T00:00:00Z',
    ai: {
      enabled: true,
      providers: [
        {
          id: 'remote_missing',
          name: 'Remote Default',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          models: ['gpt-4o-mini'],
        },
        {
          id: 'remote_false',
          name: 'Remote Explicit False',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          models: ['deepseek-chat'],
          allowAccountSummary: false,
        },
      ],
      plannerModel: null,
      executorModel: null,
      maxToolRounds: 8,
      maxSimulationsPerRequest: 120,
      enableExternalMcp: false,
    },
  });
  assert.equal(validated.ai?.providers[0].allowAccountSummary, true);
  assert.equal(validated.ai?.providers[1].allowAccountSummary, false);
});
