import type {
  WikiCeDetail,
  WikiCommandCodeDetail,
  WikiExtraPassiveEntry,
  WikiItemDetail,
  WikiMysticCodeDetail,
  WikiServantDetail,
  WikiServantLore,
  WikiSkillDetail,
} from './chaldeaDataStore';

export const MAX_TRANSLATE_FORMAT_ATTEMPTS = 5;
export const MAX_TRANSLATE_BATCH_ITEMS = 10;
export const MAX_TRANSLATE_BATCH_CHARS = 2800;

export function splitEntriesIntoBatches(
  entries: Array<[string, string]>,
  maxItems = MAX_TRANSLATE_BATCH_ITEMS,
  maxChars = MAX_TRANSLATE_BATCH_CHARS,
): Array<Record<string, string>> {
  const safeMaxItems = Math.max(1, Math.min(maxItems, MAX_TRANSLATE_BATCH_ITEMS));
  const batches: Array<Record<string, string>> = [];
  let current: Record<string, string> = {};
  let count = 0;
  let chars = 0;
  for (const [k, v] of entries) {
    if (count > 0 && (count >= safeMaxItems || chars + v.length > maxChars)) {
      batches.push(current);
      current = {};
      count = 0;
      chars = 0;
    }
    current[k] = v;
    count += 1;
    chars += v.length + k.length;
  }
  if (count > 0) batches.push(current);
  return batches;
}

const JAPANESE_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff\uff66-\uff9f]/;

/**
 * Strictly Japanese Shinjitai characters that do not appear in standard
 * Simplified Chinese (GB2312/GBK) or Traditional Chinese (Big5).
 * Used as a fallback heuristic when backend `untranslatedFields` / `*Untranslated`
 * metadata is unavailable (e.g. legacy cached JSON or synthetic payloads).
 */
const JAPANESE_SHINJITAI_RE =
  /[剣竜戦続桜霊獣対実気変絵読訳覚観発経総転辺遅鉄駅験騒齢黒広応専伝団図権様楽焼証薬芸蔵闘駆聴脳臓厳拡拠挙撃浄畳譲済斎歳歯釈縦処奨醸繊銭単弾鋳庁廃売髪仏豊満揺頼覧両猟緑涙隷暦歴労録]/;

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface TranslationPickOptions {
  /**
   * Explicit flag from Rust backend indicating whether the official text missed
   * official CN/TW localization and fell back to Japanese.
   * - `true`: definitely needs translation (including pure-kanji Japanese).
   * - `false`: explicitly confirmed official CN/TW hit (prefer official text).
   * - `undefined`: fall back to `untranslatedFields` membership and Japanese detection.
   */
  needsTranslation?: boolean;
  /** Canonical field key checked against `untranslatedFields` (e.g. `'skill:123:name'`). */
  fieldKey?: string;
  /** Entity-level `untranslatedFields` list or Set emitted by the Rust backend. */
  untranslatedFields?: ReadonlySet<string> | readonly string[] | null;
}

export type AiFieldPicker = (
  fieldKey: string,
  officialText: string,
  explicitUntranslated?: boolean,
) => string;

export function containsJapaneseKana(text?: string | null): boolean {
  return Boolean(text && JAPANESE_KANA_RE.test(text));
}

export function containsJapaneseShinjitai(text?: string | null): boolean {
  return Boolean(text && JAPANESE_SHINJITAI_RE.test(text));
}

/**
 * Heuristic check for Japanese text: matches Hiragana/Katakana as well as
 * strictly Japanese Shinjitai characters (e.g. 剣/竜/戦/対/気/単).
 * For shared-kanji Japanese (e.g. 結界作成, 魔力放出), pass Rust backend
 * `needsTranslation` / `untranslatedFields` into `isTextNeedingTranslation`
 * or `pickTranslatedOrOfficial`.
 */
export function containsJapanese(text?: string | null): boolean {
  return containsJapaneseKana(text) || containsJapaneseShinjitai(text);
}

export function buildUntranslatedFieldSet(
  untranslatedFields?: ReadonlySet<string> | readonly string[] | null,
): ReadonlySet<string> {
  if (!untranslatedFields) return EMPTY_STRING_SET;
  return Array.isArray(untranslatedFields)
    ? new Set(untranslatedFields)
    : (untranslatedFields as ReadonlySet<string>);
}

function hasUntranslatedFieldKey(
  untranslatedFields: ReadonlySet<string> | readonly string[] | null | undefined,
  fieldKey: string,
): boolean {
  if (!untranslatedFields) return false;
  const check = (key: string): boolean =>
    Array.isArray(untranslatedFields)
      ? untranslatedFields.includes(key)
      : (untranslatedFields as ReadonlySet<string>).has(key);

  if (check(fieldKey)) return true;
  // Backward/forward alias between `ce:skill:<id>:*` and `skill:<id>:*`
  if (fieldKey.startsWith('ce:skill:') && check(fieldKey.slice(3))) {
    return true;
  }
  return false;
}

/**
 * Determine whether a field's official text still requires AI translation.
 * Priority:
 * 1. Explicit boolean `true` or `untranslatedFields` hit -> `true` (catches pure-kanji JP).
 * 2. Explicit boolean `false` -> `false` (trusts confirmed official CN/TW hit).
 * 3. Fallback heuristic (`containsJapanese(text)` covering kana + JP-only shinjitai).
 */
export function isTextNeedingTranslation(
  text?: string | null,
  needsTranslationOrOpts?: boolean | TranslationPickOptions,
): boolean {
  if (!text || !text.trim()) return false;
  if (typeof needsTranslationOrOpts === 'boolean') {
    return needsTranslationOrOpts;
  }
  const opts = needsTranslationOrOpts;
  if (opts?.needsTranslation === true) return true;
  if (opts?.fieldKey && hasUntranslatedFieldKey(opts.untranslatedFields, opts.fieldKey)) {
    return true;
  }
  if (opts?.needsTranslation === false) return false;
  return containsJapanese(text);
}

/**
 * Prefer official text whenever official CN localization has arrived;
 * otherwise apply cached AI translation.
 * Supports pure-kanji Japanese when `needsTranslation` / `untranslatedFields` is provided.
 */
export function pickTranslatedOrOfficial(
  officialText: string,
  aiText?: string | null,
  needsTranslationOrOpts?: boolean | TranslationPickOptions,
): string {
  if (!aiText) return officialText;
  if (!isTextNeedingTranslation(officialText, needsTranslationOrOpts)) {
    return officialText;
  }
  return aiText;
}

/**
 * Build a bound lookup helper for UI detail views that combines cached AI `trFields`
 * with the entity's backend `untranslatedFields` set.
 */
export function createAiFieldPicker(
  trFields?: Record<string, string> | null,
  untranslatedFields?: ReadonlySet<string> | readonly string[] | null,
): AiFieldPicker {
  const untranslatedSet = buildUntranslatedFieldSet(untranslatedFields);
  return (fieldKey: string, officialText: string, explicitUntranslated?: boolean): string => {
    if (!trFields) return officialText;
    const aiText =
      trFields[fieldKey] ??
      (fieldKey.startsWith('ce:skill:') ? trFields[fieldKey.slice(3)] : undefined);
    if (!aiText) return officialText;
    return pickTranslatedOrOfficial(officialText, aiText, {
      needsTranslation: explicitUntranslated,
      fieldKey,
      untranslatedFields: untranslatedSet,
    });
  };
}

function createEntryCollector(untranslatedFields?: readonly string[] | null) {
  const untranslatedSet = buildUntranslatedFieldSet(untranslatedFields);
  const seenKeys = new Set<string>();
  const entries: Array<[string, string]> = [];

  const pushIfNeeded = (
    key: string,
    text?: string | null,
    explicitUntranslated?: boolean,
  ): void => {
    if (seenKeys.has(key)) return;
    if (
      !isTextNeedingTranslation(text, {
        needsTranslation: explicitUntranslated,
        fieldKey: key,
        untranslatedFields: untranslatedSet,
      })
    ) {
      return;
    }
    seenKeys.add(key);
    entries.push([key, text!]);
  };

  return { entries, pushIfNeeded };
}

function collectSkillFields(
  pushIfNeeded: (key: string, text?: string | null, explicitUntranslated?: boolean) => void,
  prefix: 'skill' | 'passive' | 'extra' | 'append' | 'ce:skill',
  sk: WikiSkillDetail,
  opts?: { includeVariantsAndOptions?: boolean; includeCastConditions?: boolean },
): void {
  pushIfNeeded(`${prefix}:${sk.id}:name`, sk.name, sk.nameUntranslated);
  pushIfNeeded(`${prefix}:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  pushIfNeeded(
    `${prefix}:${sk.id}:unlock`,
    sk.unlockCondition?.summary,
    sk.unlockCondition?.summaryUntranslated,
  );
  if (opts?.includeCastConditions !== false && sk.castConditions?.length) {
    sk.castConditions.forEach((cc, idx) => {
      pushIfNeeded(`${prefix}:${sk.id}:cast:${idx}`, cc);
    });
  }
  if (opts?.includeVariantsAndOptions) {
    if (sk.nameVariants?.length) {
      sk.nameVariants.forEach((nv, idx) => {
        pushIfNeeded(`${prefix}:${sk.id}:variant:${idx}`, nv.name, nv.nameUntranslated);
        pushIfNeeded(
          `${prefix}:${sk.id}:variant:${idx}:quest`,
          nv.condQuestName,
          nv.condQuestNameUntranslated,
        );
        pushIfNeeded(`${prefix}:${sk.id}:variant:${idx}:cond`, nv.condSummary);
      });
    }
    if (sk.selectOptions) {
      pushIfNeeded(
        `${prefix}:${sk.id}:select:title`,
        sk.selectOptions.title,
        sk.selectOptions.titleUntranslated,
      );
      for (const btn of sk.selectOptions.buttons) {
        pushIfNeeded(
          `${prefix}:${sk.id}:select:btn:${btn.index}`,
          btn.name,
          btn.nameUntranslated,
        );
      }
    }
  }
}

export function collectServantTranslationEntries(
  detail: WikiServantDetail,
  lore?: WikiServantLore | null,
): Array<[string, string]> {
  const { entries, pushIfNeeded } = createEntryCollector(detail.untranslatedFields);

  pushIfNeeded('svt:name', detail.name);
  pushIfNeeded('svt:bondCeName', detail.bondCeName);

  for (const form of detail.combatForms ?? []) {
    pushIfNeeded(`form:${form.id}:label`, form.label);
    pushIfNeeded(`form:${form.id}:displayName`, form.displayName);
  }

  for (const np of detail.noblePhantasms) {
    pushIfNeeded(`np:${np.id}:name`, np.name, np.nameUntranslated);
    pushIfNeeded(`np:${np.id}:ruby`, np.ruby, np.rubyUntranslated);
    pushIfNeeded(`np:${np.id}:detail`, np.detail, np.detailUntranslated);
    pushIfNeeded(
      `np:${np.id}:unlock`,
      np.unlockCondition?.summary,
      np.unlockCondition?.summaryUntranslated,
    );
    (np.castConditions ?? []).forEach((cc, idx) => {
      pushIfNeeded(`np:${np.id}:cast:${idx}`, cc);
    });
    (np.overwriteVariants ?? []).forEach((ov, idx) => {
      pushIfNeeded(`np:${np.id}:overwrite:${idx}:label`, ov.label);
      pushIfNeeded(`np:${np.id}:overwrite:${idx}:name`, ov.name, ov.nameUntranslated);
      pushIfNeeded(`np:${np.id}:overwrite:${idx}:ruby`, ov.ruby, ov.rubyUntranslated);
    });
  }

  for (const sk of detail.activeSkills) {
    collectSkillFields(pushIfNeeded, 'skill', sk, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
  }

  for (const sk of detail.classPassives) {
    collectSkillFields(pushIfNeeded, 'passive', sk, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
  }

  for (const grp of detail.overwriteClassPassives ?? []) {
    pushIfNeeded(`overwriteGroup:${grp.key}:label`, grp.label, grp.labelUntranslated);
    for (const sk of grp.skills) {
      collectSkillFields(pushIfNeeded, 'passive', sk, {
        includeVariantsAndOptions: true,
        includeCastConditions: true,
      });
    }
  }

  const allExtraPassives: WikiExtraPassiveEntry[] = [
    ...(detail.extraPassivesFixed ?? []),
    ...(detail.extraPassivesMain ?? []),
    ...(detail.extraPassivesEvent ?? []),
  ];
  for (const entry of allExtraPassives) {
    collectSkillFields(pushIfNeeded, 'extra', entry.skill, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
    if (entry.eventName) {
      const evKey = `extraEvent:${entry.eventId ?? entry.skill.id}:name`;
      pushIfNeeded(evKey, entry.eventName);
    }
  }

  for (const sk of detail.appendSkills) {
    collectSkillFields(pushIfNeeded, 'append', sk, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
  }

  detail.traits.forEach((tr, idx) => {
    pushIfNeeded(`trait:${idx}`, tr);
  });

  if (lore) {
    for (const c of lore.comments) {
      pushIfNeeded(`lore:${c.id}:cond`, c.condMessage);
      pushIfNeeded(`lore:${c.id}:comment`, c.comment);
    }
    for (const g of lore.voiceGroups) {
      for (const l of g.lines) {
        pushIfNeeded(`voice:${l.key}:name`, l.name);
        pushIfNeeded(`voice:${l.key}:subtitle`, l.subtitle);
      }
    }
  }

  return entries;
}

export function collectCeTranslationEntries(detail: WikiCeDetail): Array<[string, string]> {
  const { entries, pushIfNeeded } = createEntryCollector(detail.untranslatedFields);
  pushIfNeeded('ce:name', detail.name);
  pushIfNeeded('ce:profile', detail.profile);
  pushIfNeeded('ce:bondSvtName', detail.bondSvtName);
  for (const sk of detail.skills) {
    collectSkillFields(pushIfNeeded, 'ce:skill', sk, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
  }
  return entries;
}

export function collectMysticCodeTranslationEntries(
  detail: WikiMysticCodeDetail,
): Array<[string, string]> {
  const { entries, pushIfNeeded } = createEntryCollector(detail.untranslatedFields);
  pushIfNeeded('mc:name', detail.name);
  pushIfNeeded('mc:detail', detail.detail);
  for (const sk of detail.skills) {
    collectSkillFields(pushIfNeeded, 'skill', sk, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
  }
  return entries;
}

export function collectCommandCodeTranslationEntries(
  detail: WikiCommandCodeDetail,
): Array<[string, string]> {
  const { entries, pushIfNeeded } = createEntryCollector(detail.untranslatedFields);
  pushIfNeeded('cc:name', detail.name);
  pushIfNeeded('cc:comment', detail.comment);
  for (const sk of detail.skills) {
    collectSkillFields(pushIfNeeded, 'skill', sk, {
      includeVariantsAndOptions: true,
      includeCastConditions: true,
    });
  }
  return entries;
}

export function collectItemTranslationEntries(detail: WikiItemDetail): Array<[string, string]> {
  const { entries, pushIfNeeded } = createEntryCollector(detail.untranslatedFields);
  pushIfNeeded('item:name', detail.name);
  pushIfNeeded('item:detail', detail.detail);
  return entries;
}

export function hasUntranslatedJapaneseInServant(
  detail: WikiServantDetail,
  lore?: WikiServantLore | null,
): boolean {
  return collectServantTranslationEntries(detail, lore).length > 0;
}

export function hasUntranslatedJapaneseInCe(detail: WikiCeDetail): boolean {
  return collectCeTranslationEntries(detail).length > 0;
}

export function hasUntranslatedJapaneseInMysticCode(detail: WikiMysticCodeDetail): boolean {
  return collectMysticCodeTranslationEntries(detail).length > 0;
}

export function hasUntranslatedJapaneseInCommandCode(detail: WikiCommandCodeDetail): boolean {
  return collectCommandCodeTranslationEntries(detail).length > 0;
}

export function hasUntranslatedJapaneseInItem(detail: WikiItemDetail): boolean {
  return collectItemTranslationEntries(detail).length > 0;
}

export interface BatchValidationResult {
  validJsonObject: boolean;
  matched: Record<string, string>;
  missingKeys: string[];
  invalidValueKeys: string[];
  unexpectedKeys: string[];
  reason: string | null;
}

export function parseAndValidateBatchReply(
  raw: string,
  expectedBatch: Record<string, string>,
): BatchValidationResult {
  const expectedKeys = Object.keys(expectedBatch);
  let text = (raw ?? '').trim();
  if (!text) {
    return {
      validJsonObject: false,
      matched: {},
      missingKeys: [...expectedKeys],
      invalidValueKeys: [],
      unexpectedKeys: [],
      reason: 'AI 返回内容为空',
    };
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) {
    text = fenced[1].trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    text = text.slice(start, end + 1);
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(text);
  } catch (err) {
    return {
      validJsonObject: false,
      matched: {},
      missingKeys: [...expectedKeys],
      invalidValueKeys: [],
      unexpectedKeys: [],
      reason: `返回内容不是合法 JSON 对象（${err instanceof Error ? err.message : String(err)}）`,
    };
  }

  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return {
      validJsonObject: false,
      matched: {},
      missingKeys: [...expectedKeys],
      invalidValueKeys: [],
      unexpectedKeys: [],
      reason: '返回内容不是 JSON 对象（必须为键值对对象）',
    };
  }

  const parsed = parsedUnknown as Record<string, unknown>;
  const expectedSet = new Set(expectedKeys);

  // Build trimmed-key fallback map (only for unambiguous trimmed keys).
  const trimmedLookup = new Map<string, { rawKey: string; value: unknown } | null>();
  for (const [rk, rv] of Object.entries(parsed)) {
    const tk = rk.trim();
    if (trimmedLookup.has(tk)) {
      trimmedLookup.set(tk, null); // ambiguous
    } else {
      trimmedLookup.set(tk, { rawKey: rk, value: rv });
    }
  }

  const matched: Record<string, string> = {};
  const missingKeys: string[] = [];
  const invalidValueKeys: string[] = [];
  const consumedRawKeys = new Set<string>();

  for (const key of expectedKeys) {
    let hasKey = false;
    let rawValue: unknown;
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      hasKey = true;
      rawValue = parsed[key];
      consumedRawKeys.add(key);
    } else {
      const hit = trimmedLookup.get(key.trim());
      if (hit) {
        hasKey = true;
        rawValue = hit.value;
        consumedRawKeys.add(hit.rawKey);
      }
    }

    if (!hasKey) {
      missingKeys.push(key);
      continue;
    }
    if (typeof rawValue !== 'string' || !rawValue.trim()) {
      invalidValueKeys.push(key);
      continue;
    }
    matched[key] = rawValue.trim();
  }

  const unexpectedKeys = Object.keys(parsed).filter(
    (rk) => !consumedRawKeys.has(rk) && !expectedSet.has(rk.trim()),
  );

  const reasons: string[] = [];
  if (missingKeys.length > 0) {
    const sample = missingKeys.slice(0, 5).join(', ');
    reasons.push(
      `缺失键名(${missingKeys.length}项: ${sample}${missingKeys.length > 5 ? ' 等' : ''})`,
    );
  }
  if (invalidValueKeys.length > 0) {
    const sample = invalidValueKeys.slice(0, 5).join(', ');
    reasons.push(
      `译文为空或类型错误(${invalidValueKeys.length}项: ${sample}${invalidValueKeys.length > 5 ? ' 等' : ''})`,
    );
  }
  if (reasons.length > 0 && unexpectedKeys.length > 0) {
    const sample = unexpectedKeys.slice(0, 5).join(', ');
    reasons.push(
      `包含未预期键名(${unexpectedKeys.length}项: ${sample}${unexpectedKeys.length > 5 ? ' 等' : ''})`,
    );
  }

  return {
    validJsonObject: true,
    matched,
    missingKeys,
    invalidValueKeys,
    unexpectedKeys,
    reason: reasons.length > 0 ? reasons.join('；') : null,
  };
}

export interface BatchRetryResult {
  translated: Record<string, string>;
  failedKeys: string[];
  attemptsUsed: number;
  lastError: string | null;
}

/**
 * Translate a batch with strict key/format validation.
 * - Retains any already-valid matched entries and retries only unresolved keys.
 * - Whenever AI returns invalid JSON or makes zero progress on a multi-item batch,
 *   automatically splits the unresolved subset in half (reducing items per request:
 *   e.g. 10 -> 5 -> 3 -> 2 -> 1) so smaller payloads succeed cleanly.
 */
export async function translateBatchWithRetry(params: {
  batch: Record<string, string>;
  requestBatch: (
    pendingBatch: Record<string, string>,
    retryContext: { attempt: number; maxAttempts: number; previousReason: string | null },
  ) => Promise<string>;
  maxAttempts?: number;
  onRetry?: (info: {
    attempt: number;
    maxAttempts: number;
    remainingCount: number;
    reason: string;
    splitBatchSize?: number;
  }) => void;
}): Promise<BatchRetryResult> {
  const maxAttempts = Math.max(1, params.maxAttempts ?? MAX_TRANSLATE_FORMAT_ATTEMPTS);
  const resolved: Record<string, string> = {};
  let pending: Record<string, string> = { ...params.batch };
  let lastError: string | null = null;
  let attemptsUsed = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const pendingKeys = Object.keys(pending);
    if (pendingKeys.length === 0) break;

    if (attempt > 1 && lastError) {
      params.onRetry?.({
        attempt,
        maxAttempts,
        remainingCount: pendingKeys.length,
        reason: lastError,
      });
    }

    attemptsUsed = attempt;
    const rawReply = await params.requestBatch(pending, {
      attempt,
      maxAttempts,
      previousReason: lastError,
    });
    const validation = parseAndValidateBatchReply(rawReply, pending);
    const matchedEntries = Object.entries(validation.matched);

    for (const [k, v] of matchedEntries) {
      resolved[k] = v;
    }

    const nextPending: Record<string, string> = {};
    for (const k of pendingKeys) {
      if (!Object.prototype.hasOwnProperty.call(validation.matched, k)) {
        nextPending[k] = pending[k];
      }
    }
    pending = nextPending;

    const remainingKeys = Object.keys(pending);
    if (remainingKeys.length === 0) {
      lastError = null;
      break;
    }
    lastError = validation.reason || 'AI 返回的编号或格式与输入不一致';

    // If format was invalid or zero items succeeded on a multi-item batch, split in half
    // to shrink payload size and improve JSON adherence.
    const shouldSplit =
      attempt < maxAttempts &&
      remainingKeys.length > 1 &&
      (!validation.validJsonObject || matchedEntries.length === 0);
    if (shouldSplit) {
      const mid = Math.ceil(remainingKeys.length / 2);
      const firstHalf: Record<string, string> = {};
      const secondHalf: Record<string, string> = {};
      remainingKeys.forEach((k, idx) => {
        if (idx < mid) firstHalf[k] = pending[k];
        else secondHalf[k] = pending[k];
      });

      params.onRetry?.({
        attempt: attempt + 1,
        maxAttempts,
        remainingCount: remainingKeys.length,
        reason: lastError,
        splitBatchSize: mid,
      });

      const subMaxAttempts = Math.max(1, maxAttempts - attempt);
      const leftRes = await translateBatchWithRetry({
        batch: firstHalf,
        requestBatch: params.requestBatch,
        maxAttempts: subMaxAttempts,
        onRetry: params.onRetry,
      });
      const rightRes = await translateBatchWithRetry({
        batch: secondHalf,
        requestBatch: params.requestBatch,
        maxAttempts: subMaxAttempts,
        onRetry: params.onRetry,
      });

      Object.assign(resolved, leftRes.translated, rightRes.translated);
      const failedKeys = [...leftRes.failedKeys, ...rightRes.failedKeys];
      return {
        translated: resolved,
        failedKeys,
        attemptsUsed: attempt + Math.max(leftRes.attemptsUsed, rightRes.attemptsUsed),
        lastError: failedKeys.length > 0 ? rightRes.lastError || leftRes.lastError || lastError : null,
      };
    }
  }

  return {
    translated: resolved,
    failedKeys: Object.keys(pending),
    attemptsUsed,
    lastError,
  };
}
