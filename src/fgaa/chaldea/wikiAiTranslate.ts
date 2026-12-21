import { invoke } from '@tauri-apps/api/core';
import { loadAiHostConfig } from '../ai/aiHostBridge';
import type { AiHostConfig, AiProviderConfig } from '../ai/types';
import {
  deleteAiTranslation,
  fetchAiTranslation,
  fetchServantLore,
  saveAiTranslation,
  type SkillEffectRow,
  type WikiAiTranslationRecord,
  type WikiCeDetail,
  type WikiCommandCodeDetail,
  type WikiItemDetail,
  type WikiMysticCodeDetail,
  type WikiServantDetail,
  type WikiServantLore,
  type WikiSkillDetail,
  type WikiTranslationKind,
} from './chaldeaDataStore';
import {
  MAX_TRANSLATE_BATCH_CHARS,
  MAX_TRANSLATE_BATCH_ITEMS,
  MAX_TRANSLATE_FORMAT_ATTEMPTS,
  buildUntranslatedFieldSet,
  collectCeTranslationEntries,
  collectCommandCodeTranslationEntries,
  collectItemTranslationEntries,
  collectMysticCodeTranslationEntries,
  collectServantTranslationEntries,
  containsJapanese,
  containsJapaneseKana,
  containsJapaneseShinjitai,
  createAiFieldPicker,
  hasUntranslatedJapaneseInCe,
  hasUntranslatedJapaneseInCommandCode,
  hasUntranslatedJapaneseInItem,
  hasUntranslatedJapaneseInMysticCode,
  hasUntranslatedJapaneseInServant,
  isTextNeedingTranslation,
  parseAndValidateBatchReply,
  pickTranslatedOrOfficial,
  splitEntriesIntoBatches,
  translateBatchWithRetry,
  type AiFieldPicker,
  type BatchRetryResult,
  type BatchValidationResult,
  type TranslationPickOptions,
} from './wikiAiTranslateCore';

export {
  MAX_TRANSLATE_BATCH_CHARS,
  MAX_TRANSLATE_BATCH_ITEMS,
  MAX_TRANSLATE_FORMAT_ATTEMPTS,
  buildUntranslatedFieldSet,
  collectCeTranslationEntries,
  collectCommandCodeTranslationEntries,
  collectItemTranslationEntries,
  collectMysticCodeTranslationEntries,
  collectServantTranslationEntries,
  containsJapanese,
  containsJapaneseKana,
  containsJapaneseShinjitai,
  createAiFieldPicker,
  hasUntranslatedJapaneseInCe,
  hasUntranslatedJapaneseInCommandCode,
  hasUntranslatedJapaneseInItem,
  hasUntranslatedJapaneseInMysticCode,
  hasUntranslatedJapaneseInServant,
  isTextNeedingTranslation,
  parseAndValidateBatchReply,
  pickTranslatedOrOfficial,
  splitEntriesIntoBatches,
  translateBatchWithRetry,
  type AiFieldPicker,
  type BatchRetryResult,
  type BatchValidationResult,
  type TranslationPickOptions,
};

export class AiNotConfiguredError extends Error {
  constructor(message = '尚未配置 AI 模型与密钥，请先前往「设置 → AI 助手」完成配置') {
    super(message);
    this.name = 'AiNotConfiguredError';
  }
}

function isLocalBaseUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return (
    lower.startsWith('http://localhost') ||
    lower.startsWith('http://127.0.0.1') ||
    lower.startsWith('http://[::1]')
  );
}

function resolveActiveProvider(config: AiHostConfig): {
  provider: AiProviderConfig;
  model: string;
} {
  if (!config.enabled || !config.providers.length) {
    throw new AiNotConfiguredError();
  }
  const usable = config.providers.filter(
    (p) => p.baseUrl.trim() && (p.hasApiKey || isLocalBaseUrl(p.baseUrl)),
  );
  if (!usable.length) {
    throw new AiNotConfiguredError();
  }

  for (const sel of [config.executorModel, config.plannerModel]) {
    if (sel?.providerId) {
      const found = usable.find((p) => p.id === sel.providerId);
      if (found) {
        const model = sel.model?.trim() || found.model?.trim() || found.models?.[0]?.trim() || '';
        if (model) return { provider: found, model };
      }
    }
  }

  const first = usable[0];
  const model = first.model?.trim() || first.models?.[0]?.trim() || '';
  if (!model) {
    throw new AiNotConfiguredError('已配置 AI 服务商但未选择模型，请在「设置 → AI 助手」指定模型');
  }
  return { provider: first, model };
}

function summarizeEffects(effects: SkillEffectRow[]): string {
  if (!effects.length) return '';
  return effects
    .map((row) => {
      const valSummary =
        row.values.length <= 1
          ? row.values[0] ?? ''
          : `${row.values[0]}~${row.values[row.values.length - 1]}`;
      const condPart = row.condition ? `(${row.condition})` : '';
      const subPart = row.subEffects?.length ? ` => {${summarizeEffects(row.subEffects)}}` : '';
      return `${row.label}[${row.target || '目标'}${condPart}]: ${valSummary}${subPart}`;
    })
    .join('；');
}

function buildServantEffectGlossary(detail: WikiServantDetail): string {
  const lines: string[] = [];
  const seenSkillIds = new Set<number>();

  for (const np of detail.noblePhantasms) {
    const eff = summarizeEffects(np.effects);
    if (eff) lines.push(`宝具(${np.id} ${np.name}): ${eff}`);
  }
  for (const sk of detail.activeSkills) {
    if (seenSkillIds.has(sk.id)) continue;
    seenSkillIds.add(sk.id);
    const eff = summarizeEffects(sk.effects);
    if (eff) lines.push(`技能${sk.slot}(${sk.id} ${sk.name}): ${eff}`);
  }
  for (const sk of detail.classPassives) {
    if (seenSkillIds.has(sk.id)) continue;
    seenSkillIds.add(sk.id);
    const eff = summarizeEffects(sk.effects);
    if (eff) lines.push(`被动(${sk.id} ${sk.name}): ${eff}`);
  }
  for (const grp of detail.overwriteClassPassives ?? []) {
    for (const sk of grp.skills) {
      if (seenSkillIds.has(sk.id)) continue;
      seenSkillIds.add(sk.id);
      const eff = summarizeEffects(sk.effects);
      if (eff) lines.push(`覆盖被动(${sk.id} ${sk.name}): ${eff}`);
    }
  }
  for (const entry of [
    ...(detail.extraPassivesFixed ?? []),
    ...(detail.extraPassivesMain ?? []),
    ...(detail.extraPassivesEvent ?? []),
  ]) {
    const sk = entry.skill;
    if (seenSkillIds.has(sk.id)) continue;
    seenSkillIds.add(sk.id);
    const eff = summarizeEffects(sk.effects);
    if (eff) lines.push(`额外被动(${sk.id} ${sk.name}): ${eff}`);
  }
  for (const sk of detail.appendSkills) {
    if (seenSkillIds.has(sk.id)) continue;
    seenSkillIds.add(sk.id);
    const eff = summarizeEffects(sk.effects);
    if (eff) lines.push(`附加(${sk.id} ${sk.name}): ${eff}`);
  }
  return lines.join('\n');
}

function buildCeEffectGlossary(detail: WikiCeDetail): string {
  return detail.skills
    .map((sk) => {
      const eff = summarizeEffects(sk.effects);
      if (!eff) return '';
      const isMlb = Boolean(
        sk.isMlb || (sk.unlockCondition?.condLimitCount ?? 0) >= 4 || sk.strengthStatus === 99,
      );
      return `${isMlb ? '满破效果' : '常规效果'}(${sk.id}): ${eff}`;
    })
    .filter(Boolean)
    .join('\n');
}

function buildSkillListEffectGlossary(prefix: string, skills: WikiSkillDetail[]): string {
  return skills
    .map((sk) => {
      const eff = summarizeEffects(sk.effects);
      return eff ? `${prefix}(${sk.id} ${sk.name}): ${eff}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

const SYSTEM_PROMPT = `你是资深 Fate/Grand Order (FGO) Mooncell / 迦勒底百科中文化翻译专家。
请将输入的 JSON 键值中的所有日文准确、流畅地翻译为简体中文，严格遵守以下规则：
1. 必须仅输出合法的 JSON 对象，键名（编号）必须与输入完全逐字一致，严禁新增、删减、改名或重新编号，且每个值都必须是非空中文字符串，不要附加任何解释或额外文字。
2. 术语一致性最高优先级：
   - 翻译技能/宝具描述时，必须严格参考附带的「技能表格效果参考」，确保技能文本中的效果名称与表格中使用的中文术语保持完全一致！
   - 统一使用 FGO 国服 / Mooncell 常用标准术语：
     Buster指令卡性能提升、Arts指令卡性能提升、Quick指令卡性能提升、宝具威力提升、暴击威力提升、攻击力提升、防御力提升、NP增加、NP获得量提升、暴击星掉落率提升、暴击星集中度提升、每回合获得暴击星、技能冷却减少、无敌、回避、肃正防御、弱化无效、弱化耐性、强化解除耐性、毅力、即死、特攻、Over Charge、御主、从者、灵基、羁绊、迦勒底。
3. 角色语音与牵绊资料保持角色语气与文学美感，保留原本的换行格式，不要删减内容。`;

async function requestBatchRawViaHost(params: {
  providerId: string;
  model: string;
  entityTitle: string;
  glossaryContext: string;
  batch: Record<string, string>;
  retryContext?: { attempt: number; maxAttempts: number; previousReason: string | null };
}): Promise<string> {
  const retryNotice =
    params.retryContext && params.retryContext.attempt > 1
      ? `\n【格式纠错重试（第 ${params.retryContext.attempt}/${params.retryContext.maxAttempts} 次尝试）】\n上次返回存在编号或格式不匹配：${params.retryContext.previousReason || '格式不合法'}。\n本次仅包含尚未正确翻译的 ${Object.keys(params.batch).length} 项。请严格只输出一个合法 JSON 对象，完整保留以下每一个键名（逐字一致，不得省略或改写），值为非空简体中文译文。`
      : '';

  const userContent = [
    `词条：${params.entityTitle}`,
    params.glossaryContext
      ? `\n【技能表格效果参考（请务必与下列标准中文术语保持一致）】\n${params.glossaryContext}`
      : '',
    retryNotice,
    `\n【待翻译日文 JSON】\n${JSON.stringify(params.batch, null, 2)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const response = await invoke<{ content: string }>('fgaa_ai_proxy_chat', {
    request: {
      requestId: `wiki_tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      providerId: params.providerId,
      model: params.model,
      temperature: params.retryContext && params.retryContext.attempt > 1 ? 0.1 : 0.2,
      maxTokens: 4096,
      timeoutMs: 90000,
      stream: false,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
    },
  });
  return response.content;
}

async function translateBatchViaHost(params: {
  providerId: string;
  model: string;
  entityTitle: string;
  glossaryContext: string;
  batch: Record<string, string>;
  onRetry?: (info: {
    attempt: number;
    maxAttempts: number;
    remainingCount: number;
    reason: string;
    splitBatchSize?: number;
  }) => void;
}): Promise<BatchRetryResult> {
  return translateBatchWithRetry({
    batch: params.batch,
    maxAttempts: MAX_TRANSLATE_FORMAT_ATTEMPTS,
    onRetry: params.onRetry,
    requestBatch: (pendingBatch, retryContext) =>
      requestBatchRawViaHost({
        providerId: params.providerId,
        model: params.model,
        entityTitle: params.entityTitle,
        glossaryContext: params.glossaryContext,
        batch: pendingBatch,
        retryContext,
      }),
  });
}

async function runEntityTranslationPipeline(params: {
  kind: WikiTranslationKind;
  id: number;
  entityTitle: string;
  glossaryContext: string;
  neededEntries: Array<[string, string]>;
  forceRetranslate?: boolean;
  shouldPreserveKey?: (key: string) => boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{
  record: WikiAiTranslationRecord | null;
  translatedCount: number;
  failedCount: number;
}> {
  const config = await loadAiHostConfig();
  const { provider, model } = resolveActiveProvider(config);

  const existing = await fetchAiTranslation(params.kind, params.id);

  if (params.neededEntries.length === 0) {
    if (existing) {
      await deleteAiTranslation(params.kind, params.id);
    }
    return { record: null, translatedCount: 0, failedCount: 0 };
  }

  const neededKeySet = new Set(params.neededEntries.map(([k]) => k));
  const existingFields: Record<string, string> = {};
  if (!params.forceRetranslate && existing?.fields) {
    for (const [k, v] of Object.entries(existing.fields)) {
      if (neededKeySet.has(k) || params.shouldPreserveKey?.(k)) {
        existingFields[k] = v;
      }
    }
  }

  const candidates: Array<[string, string]> = [];
  for (const [k, text] of params.neededEntries) {
    if (!params.forceRetranslate && existingFields[k]) continue;
    candidates.push([k, text]);
  }

  if (candidates.length === 0) {
    const rec: WikiAiTranslationRecord = existing
      ? { ...existing, enabled: true, fields: existingFields }
      : {
          kind: params.kind,
          id: params.id,
          enabled: true,
          model,
          updatedAt: new Date().toISOString(),
          fields: existingFields,
        };
    if (existing) {
      await saveAiTranslation(rec);
    }
    return { record: rec, translatedCount: 0, failedCount: 0 };
  }

  // Deduplicate identical source strings (e.g. SkillRankUp multi-stage skills sharing one long detail text)
  const textToKeys = new Map<string, string[]>();
  const uniqueCandidates: Array<[string, string]> = [];
  for (const [k, text] of candidates) {
    const group = textToKeys.get(text);
    if (group) {
      group.push(k);
    } else {
      textToKeys.set(text, [k]);
      uniqueCandidates.push([k, text]);
    }
  }

  const batches = splitEntriesIntoBatches(uniqueCandidates);
  const mergedFields: Record<string, string> = { ...existingFields };
  let translatedCount = 0;
  let failedCount = 0;
  let lastBatchFailure: string | null = null;

  for (let i = 0; i < batches.length; i += 1) {
    params.onProgress?.(i, batches.length);
    const batchResult = await translateBatchViaHost({
      providerId: provider.id,
      model,
      entityTitle: params.entityTitle,
      glossaryContext: params.glossaryContext,
      batch: batches[i],
      onRetry: ({ attempt, maxAttempts, remainingCount, splitBatchSize }) => {
        params.onProgress?.(
          i,
          batches.length,
          splitBatchSize
            ? `格式异常，拆分每批 ${splitBatchSize} 项重试（剩余 ${remainingCount} 项）`
            : `重试 ${attempt}/${maxAttempts}（剩余 ${remainingCount} 项）`,
        );
      },
    });
    for (const [primaryKey, trVal] of Object.entries(batchResult.translated)) {
      mergedFields[primaryKey] = trVal;
      const srcText = batches[i][primaryKey];
      const dupKeys = srcText ? textToKeys.get(srcText) : undefined;
      if (dupKeys) {
        for (const dk of dupKeys) {
          mergedFields[dk] = trVal;
        }
        translatedCount += dupKeys.length;
      } else {
        translatedCount += 1;
      }
    }
    if (batchResult.failedKeys.length > 0) {
      lastBatchFailure = batchResult.lastError;
      for (const fk of batchResult.failedKeys) {
        const srcText = batches[i][fk];
        const dupKeys = srcText ? textToKeys.get(srcText) : undefined;
        failedCount += dupKeys ? dupKeys.length : 1;
      }
    }
    params.onProgress?.(i + 1, batches.length);
  }

  if (translatedCount === 0 && failedCount > 0) {
    throw new Error(
      `AI 返回的编号或格式不匹配，已自动尝试 ${MAX_TRANSLATE_FORMAT_ATTEMPTS} 次仍失败${
        lastBatchFailure ? `：${lastBatchFailure}` : ''
      }`,
    );
  }

  const saved = await saveAiTranslation({
    kind: params.kind,
    id: params.id,
    enabled: true,
    model,
    updatedAt: new Date().toISOString(),
    fields: mergedFields,
  });
  return { record: saved, translatedCount, failedCount };
}

export async function translateServantAllWithAi(params: {
  detail: WikiServantDetail;
  lore?: WikiServantLore | null;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{
  record: WikiAiTranslationRecord | null;
  lore: WikiServantLore | null;
  translatedCount: number;
  failedCount: number;
}> {
  let lore = params.lore ?? null;
  if (!lore) {
    try {
      lore = await fetchServantLore(params.detail.id);
    } catch {
      lore = null;
    }
  }

  const neededEntries = collectServantTranslationEntries(params.detail, lore);
  const res = await runEntityTranslationPipeline({
    kind: 'servant',
    id: params.detail.id,
    entityTitle: `${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildServantEffectGlossary(params.detail),
    neededEntries,
    forceRetranslate: params.forceRetranslate,
    shouldPreserveKey: (key) => !lore && (key.startsWith('lore:') || key.startsWith('voice:')),
    onProgress: params.onProgress,
  });
  return { ...res, lore };
}

export async function translateCeAllWithAi(params: {
  detail: WikiCeDetail;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'craftEssence',
    id: params.detail.id,
    entityTitle: `概念礼装：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildCeEffectGlossary(params.detail),
    neededEntries: collectCeTranslationEntries(params.detail),
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}

export async function translateMysticCodeAllWithAi(params: {
  detail: WikiMysticCodeDetail;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'mysticCode',
    id: params.detail.id,
    entityTitle: `魔术礼装：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildSkillListEffectGlossary('御主技能', params.detail.skills),
    neededEntries: collectMysticCodeTranslationEntries(params.detail),
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}

export async function translateCommandCodeAllWithAi(params: {
  detail: WikiCommandCodeDetail;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'commandCode',
    id: params.detail.id,
    entityTitle: `指令纹章：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildSkillListEffectGlossary('刻印效果', params.detail.skills),
    neededEntries: collectCommandCodeTranslationEntries(params.detail),
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}

export async function translateItemAllWithAi(params: {
  detail: WikiItemDetail;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'item',
    id: params.detail.id,
    entityTitle: `道具素材：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: '',
    neededEntries: collectItemTranslationEntries(params.detail),
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}
