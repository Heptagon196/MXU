import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import type { AiHostConfig, AiProviderConfig } from '../ai/types';
import {
  deleteAiTranslation,
  fetchAiTranslation,
  fetchServantLore,
  normalizeWikiAiTargetLang,
  saveAiTranslation,
  useChaldeaDataStore,
  type SkillEffectRow,
  type WikiAiTargetLang,
  type WikiAiTranslationRecord,
  type WikiCeDetail,
  type WikiCommandCodeDetail,
  type WikiDataRegion,
  type WikiDetailFetchOptions,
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
  canSafelyPruneLocalAiTranslation,
  collectCeTranslationEntries,
  collectCommandCodeTranslationEntries,
  collectItemTranslationEntries,
  collectMysticCodeTranslationEntries,
  collectServantTranslationEntries,
  containsJapanese,
  containsJapaneseKana,
  containsJapaneseShinjitai,
  createAiFieldPicker,
  createLocalizationFieldPicker,
  hasUntranslatedJapaneseInCe,
  hasUntranslatedJapaneseInCommandCode,
  hasUntranslatedJapaneseInItem,
  hasUntranslatedJapaneseInMysticCode,
  hasUntranslatedJapaneseInServant,
  isTextNeedingTranslation,
  parseAndValidateBatchReply,
  pickTranslatedOrOfficial,
  resolveFieldWithOfficialBackoff,
  splitEntriesIntoBatches,
  translateBatchWithRetry,
  type AiFieldPicker,
  type BatchRetryResult,
  type BatchValidationResult,
  type CollectServantTranslationOptions,
  type FieldProvenanceLike,
  type LocalizationFieldPickerBundle,
  type ResolveFieldWithOfficialBackoffInput,
  type ResolvedFieldDisplayResult,
  type ResolvedFieldSourceKind,
  type ResolvedTextFieldLike,
  type TranslationPickOptions,
} from './wikiAiTranslateCore';

export {
  MAX_TRANSLATE_BATCH_CHARS,
  MAX_TRANSLATE_BATCH_ITEMS,
  MAX_TRANSLATE_FORMAT_ATTEMPTS,
  buildUntranslatedFieldSet,
  canSafelyPruneLocalAiTranslation,
  collectCeTranslationEntries,
  collectCommandCodeTranslationEntries,
  collectItemTranslationEntries,
  collectMysticCodeTranslationEntries,
  collectServantTranslationEntries,
  containsJapanese,
  containsJapaneseKana,
  containsJapaneseShinjitai,
  createAiFieldPicker,
  createLocalizationFieldPicker,
  hasUntranslatedJapaneseInCe,
  hasUntranslatedJapaneseInCommandCode,
  hasUntranslatedJapaneseInItem,
  hasUntranslatedJapaneseInMysticCode,
  hasUntranslatedJapaneseInServant,
  isTextNeedingTranslation,
  parseAndValidateBatchReply,
  pickTranslatedOrOfficial,
  resolveFieldWithOfficialBackoff,
  splitEntriesIntoBatches,
  translateBatchWithRetry,
  type AiFieldPicker,
  type BatchRetryResult,
  type BatchValidationResult,
  type CollectServantTranslationOptions,
  type FieldProvenanceLike,
  type LocalizationFieldPickerBundle,
  type ResolveFieldWithOfficialBackoffInput,
  type ResolvedFieldDisplayResult,
  type ResolvedFieldSourceKind,
  type ResolvedTextFieldLike,
  type TranslationPickOptions,
  type WikiAiTranslationRecord,
};

export class AiNotConfiguredError extends Error {
  constructor(
    message = i18n.t('wiki.aiTranslate.notConfigured', {
      ns: 'fgaa',
      defaultValue: 'AI model and API key are not configured yet. Configure them in Settings → AI Assistant.',
    }),
  ) {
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
    throw new AiNotConfiguredError(
      i18n.t('wiki.aiTranslate.modelMissing', {
        ns: 'fgaa',
        defaultValue: 'An AI provider is configured, but no model is selected in Settings → AI Assistant.',
      }),
    );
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

export function resolveWikiAiTargetLanguage(lang?: string | null): {
  code: WikiAiTargetLang;
  label: string;
  skipAiTranslation: boolean;
  systemPrompt: string;
} {
  const code = normalizeWikiAiTargetLang(lang);
  if (code === 'ja-JP') {
    return {
      code: 'ja-JP',
      label: '日本語',
      skipAiTranslation: true,
      systemPrompt: '',
    };
  }
  if (code === 'zh-TW') {
    return {
      code: 'zh-TW',
      label: '繁體中文',
      skipAiTranslation: false,
      systemPrompt: `你是资深 Fate/Grand Order (FGO) 百科翻译专家。
请将输入的 JSON 键值中的所有日文准确、流畅地翻译为繁体中文，严格遵守以下规则：
1. 必须仅输出合法的 JSON 对象，键名（编号）必须与输入完全逐字一致，严禁新增、删减、改名或重新编号，且每个值都必须是非空繁体中文字符串，不要附加任何解释或额外文字。
2. 术语优先级与一致性：以 FGO 台服（繁中）官方术语为第一优先，其次参考 Mooncell 繁中常用译名；翻译技能/宝具描述时，请与附带的「技能表格效果参考」保持术语一致，统一使用台服标准战斗与设定术语：
   Buster指令卡性能提升、Arts指令卡性能提升、Quick指令卡性能提升、寶具威力提升、暴擊威力提升、攻擊力提升、防禦力提升、NP增加、NP獲得量提升、暴擊星掉落率提升、暴擊星集中度提升、每回合獲得暴擊星、技能冷卻時間減少、無敵、迴避、對肅正防禦、弱化無效、弱化耐性、強化解除耐性、毅力、即死、特攻、Over Charge、御主、從者、概念禮裝、寶具、魔術禮裝、靈基、羈絆、迦勒底。
3. 角色语音与羁绊资料保持角色语气与文学美感，保留原本的换行格式，不要删减内容。
4. 最终输出语言要求：所有 JSON 值必须严格仅使用「繁體中文 (zh-TW)」输出，严禁混杂简体中文、日文或其他语言。`,
    };
  }
  if (code === 'en-US') {
    return {
      code: 'en-US',
      label: 'English',
      skipAiTranslation: false,
      systemPrompt: `你是资深 Fate/Grand Order (FGO) 百科翻译专家。
请将输入的 JSON 键值中的所有日文准确、流畅地翻译为英文（English），严格遵守以下规则：
1. 必须仅输出合法的 JSON 对象，键名（编号）必须与输入完全逐字一致，严禁新增、删减、改名或重新编号，且每个值都必须是非空英文字符串，不要附加任何解释或额外文字。
2. 术语优先级与一致性：以 FGO 美服（NA）官方术语为第一优先，其次参考 Atlas Academy / Mooncell 英文常用译名；翻译技能/宝具描述时，请与附带的「技能表格效果参考」保持术语一致，统一使用 NA 官方标准战斗与设定术语：
   Buster Card Effectiveness Up, Arts Card Effectiveness Up, Quick Card Effectiveness Up, NP Strength Up, Critical Strength Up, ATK Up, DEF Up, Increase NP Gauge, NP Gain Up, C. Star Drop Rate Up, C. Star Gather Rate Up, Gain C. Stars Each Turn, Skill Cooldown Reduction, Invincible, Evade, Anti-Purge Defense, Debuff Immune, Debuff Resist, Buff Removal Resistance, Guts, Instant Death, Special Attack, Overcharge, Master, Servant, Craft Essence, Noble Phantasm, Mystic Code, Spirit Origin, Bond, Chaldea.
3. 角色语音与羁绊资料保持角色语气、细节与文学美感，保留原本的换行格式，不要删减内容。
4. 最终输出语言要求：Final output language MUST be strictly English (en-US) only. Every JSON value must be written solely in natural English; do NOT mix Chinese, Japanese, or any other language.`,
    };
  }
  if (code === 'ko-KR') {
    return {
      code: 'ko-KR',
      label: '한국어',
      skipAiTranslation: false,
      systemPrompt: `你是资深 Fate/Grand Order (FGO) 百科翻译专家。
请将输入的 JSON 键值中的所有日文准确、流畅地翻译为韩语（한국어），严格遵守以下规则：
1. 必须仅输出合法的 JSON 对象，键名（编号）必须与输入完全逐字一致，严禁新增、删减、改名或重新编号，且每个值都必须是非空韩语字符串，不要附加任何解释或额外文字。
2. 术语优先级与一致性：以 FGO 韩服（KR）官方术语为第一优先，其次参考 Mooncell / 社区常用译名；翻译技能/宝具描述时，请与附带的「技能表格效果参考」保持术语一致，统一使用韩服官方标准战斗与设定术语：
   버스터 카드 성능 업, 아츠 카드 성능 업, 퀵 카드 성능 업, 보구 위력 업, 크리티컬 위력 업, 공격력 업, 방어력 업, NP 차지, NP 획득량 업, 스타 발생률 업, 스타 집중도 업, 매 턴 스타 획득, 스킬 쿨타임 감소, 무적, 회피, 대숙정방어, 약화 무효, 약화 내성, 강화 해제 내성, 거츠, 즉사, 특공, 오버차지, 마스터, 서번트, 개념예장, 보구, 마술예장, 영기, 인연, 칼데아.
3. 角色语音与羁绊资料保持角色语气与文学美感，保留原本的换行格式，不要删减内容。
4. 最终输出语言要求：최종 출력 언어는 반드시 한국어(ko-KR)로만 작성해야 합니다. 所有 JSON 值必须严格仅使用韩语（한국어）输出，严禁混杂中文、日文或其他语言。`,
    };
  }
  return {
    code: 'zh-CN',
    label: '简体中文',
    skipAiTranslation: false,
    systemPrompt: `你是资深 Fate/Grand Order (FGO) 百科翻译专家。
请将输入的 JSON 键值中的所有日文准确、流畅地翻译为简体中文，严格遵守以下规则：
1. 必须仅输出合法的 JSON 对象，键名（编号）必须与输入完全逐字一致，严禁新增、删减、改名或重新编号，且每个值都必须是非空简体中文字符串，不要附加任何解释或额外文字。
2. 术语优先级与一致性：以 FGO 国服（简中）官方术语为第一优先，其次参考 Mooncell 常用译名；翻译技能/宝具描述时，必须严格参考附带的「技能表格效果参考」，确保技能文本中的效果名称与表格中使用的中文术语保持一致，统一使用国服官方标准战斗与设定术语：
   Buster指令卡性能提升、Arts指令卡性能提升、Quick指令卡性能提升、宝具威力提升、暴击威力提升、攻击力提升、防御力提升、NP增加、NP获得量提升、暴击星掉落率提升、暴击星集中度提升、每回合获得暴击星、技能冷却减少、无敌、回避、对肃正防御（肃正防御）、弱化无效、弱化耐性、强化解除耐性、毅力、即死、特攻、Over Charge、御主、从者、概念礼装、宝具、魔术礼装、灵基、羁绊、迦勒底。
3. 角色语音与牵绊资料保持角色语气与文学美感，保留原本的换行格式，不要删减内容。
4. 最终输出语言要求：所有 JSON 值必须严格仅使用「简体中文 (zh-CN)」输出，严禁混杂日文、繁体中文或其他语言。`,
  };
}

async function requestBatchRawViaHost(params: {
  providerId: string;
  model: string;
  entityTitle: string;
  glossaryContext: string;
  batch: Record<string, string>;
  targetLang?: string;
  retryContext?: { attempt: number; maxAttempts: number; previousReason: string | null };
}): Promise<string> {
  const target = resolveWikiAiTargetLanguage(params.targetLang);
  const retryNotice =
    params.retryContext && params.retryContext.attempt > 1
      ? `\n[Format retry ${params.retryContext.attempt}/${params.retryContext.maxAttempts}]\nPrevious reply had mismatched keys or invalid JSON: ${params.retryContext.previousReason || 'invalid format'}.\nThis batch contains only the remaining ${Object.keys(params.batch).length} keys. Output ONLY one valid JSON object keeping every key verbatim, with non-empty ${target.label} translations.`
      : '';

  const userContent = [
    `词条：${params.entityTitle}`,
    params.glossaryContext
      ? `\n【技能表格效果参考（请保持术语一致）】\n${params.glossaryContext}`
      : '',
    retryNotice,
    `\n【待翻译 JSON】\n${JSON.stringify(params.batch, null, 2)}`,
    `\n请务必严格仅使用「${target.label} (${target.code})」输出 JSON 的全部值，不要混杂其他语言，也不要附加任何解释。`,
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
        { role: 'system', content: target.systemPrompt },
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
  targetLang?: string;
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
        targetLang: params.targetLang,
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
  lang?: string;
  forceRetranslate?: boolean;
  shouldPreserveKey?: (key: string) => boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{
  record: WikiAiTranslationRecord | null;
  translatedCount: number;
  failedCount: number;
}> {
  const target = resolveWikiAiTargetLanguage(params.lang);
  if (target.skipAiTranslation) {
    return { record: null, translatedCount: 0, failedCount: 0 };
  }

  const { loadAiHostConfig } = await import('../ai/aiHostBridge');
  const config = await loadAiHostConfig();
  const { provider, model } = resolveActiveProvider(config);

  const existing = await fetchAiTranslation(params.kind, params.id, target.code);
  const existingManualFields =
    existing?.manualFields && Object.keys(existing.manualFields).length > 0
      ? { ...existing.manualFields }
      : undefined;

  if (params.neededEntries.length === 0) {
    const preservedFields: Record<string, string> = {};
    if (existing?.fields && params.shouldPreserveKey) {
      for (const [k, v] of Object.entries(existing.fields)) {
        if (params.shouldPreserveKey(k)) {
          preservedFields[k] = v;
        }
      }
    }
    if (existingManualFields || Object.keys(preservedFields).length > 0) {
      const preservedRecord: WikiAiTranslationRecord = {
        kind: params.kind,
        id: params.id,
        enabled: existing?.enabled ?? true,
        model: existing?.model ?? model,
        updatedAt: existing?.updatedAt ?? new Date().toISOString(),
        targetLang: target.code,
        fields: preservedFields,
        ...(existingManualFields ? { manualFields: existingManualFields } : {}),
      };
      return { record: preservedRecord, translatedCount: 0, failedCount: 0 };
    }
    if (existing) {
      await deleteAiTranslation(params.kind, params.id, target.code);
    }
    return { record: null, translatedCount: 0, failedCount: 0 };
  }

  const neededKeySet = new Set(params.neededEntries.map(([k]) => k));
  const existingFields: Record<string, string> = {};
  if (existing?.fields) {
    for (const [k, v] of Object.entries(existing.fields)) {
      if (params.shouldPreserveKey?.(k)) {
        existingFields[k] = v;
      } else if (!params.forceRetranslate && neededKeySet.has(k)) {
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
      ? { ...existing, enabled: true, targetLang: target.code, fields: existingFields }
      : {
          kind: params.kind,
          id: params.id,
          enabled: true,
          model,
          updatedAt: new Date().toISOString(),
          targetLang: target.code,
          fields: existingFields,
        };
    if (existing) {
      await saveAiTranslation(rec, target.code);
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
      targetLang: target.code,
      onRetry: ({ attempt, maxAttempts, remainingCount, splitBatchSize }) => {
        params.onProgress?.(
          i,
          batches.length,
          splitBatchSize
            ? i18n.t('wiki.aiTranslate.retrySplit', {
                ns: 'fgaa',
                size: splitBatchSize,
                remaining: remainingCount,
                defaultValue: `Format mismatch; retrying in batches of ${splitBatchSize} (${remainingCount} left)`,
              })
            : i18n.t('wiki.aiTranslate.retryAttempt', {
                ns: 'fgaa',
                attempt,
                maxAttempts,
                remaining: remainingCount,
                defaultValue: `Retry ${attempt}/${maxAttempts} (${remainingCount} left)`,
              }),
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
      i18n.t('wiki.aiTranslate.formatMismatchFailed', {
        ns: 'fgaa',
        attempts: MAX_TRANSLATE_FORMAT_ATTEMPTS,
        reason: lastBatchFailure ? `: ${lastBatchFailure}` : '',
        defaultValue: `AI returned mismatched keys or invalid JSON after ${MAX_TRANSLATE_FORMAT_ATTEMPTS} attempts${lastBatchFailure ? `: ${lastBatchFailure}` : ''}`,
      }),
    );
  }

  const saved = await saveAiTranslation(
    {
      kind: params.kind,
      id: params.id,
      enabled: true,
      model,
      updatedAt: new Date().toISOString(),
      targetLang: target.code,
      fields: mergedFields,
      ...(existingManualFields ? { manualFields: existingManualFields } : {}),
    },
    target.code,
  );
  return { record: saved, translatedCount, failedCount };
}

export async function translateServantAllWithAi(params: {
  detail: WikiServantDetail;
  lore?: WikiServantLore | null;
  resolvedVoiceJpByKey?: Record<string, string> | null;
  region?: WikiDataRegion | string;
  lang?: string;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
  /** Optional dependency override for deterministic unit testing of lore forwarding. */
  fetchLoreFn?: (
    id: number,
    forceRefresh?: boolean,
    opts?: WikiDetailFetchOptions,
  ) => Promise<WikiServantLore>;
}): Promise<{
  record: WikiAiTranslationRecord | null;
  lore: WikiServantLore | null;
  translatedCount: number;
  failedCount: number;
}> {
  const target = resolveWikiAiTargetLanguage(params.lang);
  if (target.skipAiTranslation) {
    return { record: null, lore: params.lore ?? null, translatedCount: 0, failedCount: 0 };
  }

  const effectiveRegion = params.region ?? useChaldeaDataStore.getState().wikiRegion ?? 'cn';
  let lore = params.lore ?? null;
  if (!lore) {
    try {
      const loader = params.fetchLoreFn ?? fetchServantLore;
      lore = await loader(params.detail.id, false, {
        region: effectiveRegion,
        lang: target.code,
      });
    } catch {
      lore = null;
    }
  }

  const subtitleLessVoiceSubKeys = new Set<string>();
  if (lore) {
    for (const g of lore.voiceGroups) {
      for (const l of g.lines) {
        if (!(l.subtitle ?? '').trim() && !(l.subtitleCn ?? '').trim()) {
          subtitleLessVoiceSubKeys.add(`voice:${l.key}:subtitle`);
        }
      }
    }
  }

  const neededEntries = collectServantTranslationEntries(params.detail, lore, {
    resolvedVoiceJpByKey: params.resolvedVoiceJpByKey,
  });
  const res = await runEntityTranslationPipeline({
    kind: 'servant',
    id: params.detail.id,
    entityTitle: `${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildServantEffectGlossary(params.detail),
    neededEntries,
    lang: target.code,
    forceRetranslate: params.forceRetranslate,
    shouldPreserveKey: (key) =>
      (!lore && (key.startsWith('lore:') || key.startsWith('voice:'))) ||
      subtitleLessVoiceSubKeys.has(key),
    onProgress: params.onProgress,
  });
  return { ...res, lore };
}

export async function translateCeAllWithAi(params: {
  detail: WikiCeDetail;
  lang?: string;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'craftEssence',
    id: params.detail.id,
    entityTitle: `概念礼装：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildCeEffectGlossary(params.detail),
    neededEntries: collectCeTranslationEntries(params.detail),
    lang: params.lang,
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}

export async function translateMysticCodeAllWithAi(params: {
  detail: WikiMysticCodeDetail;
  lang?: string;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'mysticCode',
    id: params.detail.id,
    entityTitle: `魔术礼装：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildSkillListEffectGlossary('御主技能', params.detail.skills),
    neededEntries: collectMysticCodeTranslationEntries(params.detail),
    lang: params.lang,
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}

export async function translateCommandCodeAllWithAi(params: {
  detail: WikiCommandCodeDetail;
  lang?: string;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'commandCode',
    id: params.detail.id,
    entityTitle: `指令纹章：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: buildSkillListEffectGlossary('刻印效果', params.detail.skills),
    neededEntries: collectCommandCodeTranslationEntries(params.detail),
    lang: params.lang,
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}

export async function translateItemAllWithAi(params: {
  detail: WikiItemDetail;
  lang?: string;
  forceRetranslate?: boolean;
  onProgress?: (done: number, total: number, detail?: string) => void;
}): Promise<{ record: WikiAiTranslationRecord | null; translatedCount: number; failedCount: number }> {
  return runEntityTranslationPipeline({
    kind: 'item',
    id: params.detail.id,
    entityTitle: `道具素材：${params.detail.name} (${params.detail.nameJp})`,
    glossaryContext: '',
    neededEntries: collectItemTranslationEntries(params.detail),
    lang: params.lang,
    forceRetranslate: params.forceRetranslate,
    onProgress: params.onProgress,
  });
}
