import i18n from 'i18next';
import type {
  WikiAiTranslationRecord,
  WikiCeDetail,
  WikiCommandCodeDetail,
  WikiExtraPassiveEntry,
  WikiItemDetail,
  WikiMysticCodeDetail,
  WikiServantDetail,
  WikiServantLore,
  WikiSkillDetail,
} from './chaldeaDataStore';

declare module './chaldeaDataStore' {
  interface WikiAiTranslationRecord {
    /**
     * Backward-compatible optional per-field local manual overrides.
     * Highest non-official priority; never overwritten by AI re-translation or repo sync,
     * and never pruned when official CN arrives for other fields.
     */
    manualFields?: Record<string, string>;
  }
}

export type { WikiAiTranslationRecord };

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

export interface CollectServantTranslationOptions {
  /**
   * Reliable Japanese voice transcripts keyed by stable `voiceKey`
   * (from local ASR, local manual revision, or community transcript).
   * When an upstream voice line lacks a subtitle and has no official CN subtitle,
   * `voice:<key>:subtitle` is automatically queued for 1-click batch AI translation.
   */
  resolvedVoiceJpByKey?: Record<string, string> | null;
}

export function collectServantTranslationEntries(
  detail: WikiServantDetail,
  lore?: WikiServantLore | null,
  options?: CollectServantTranslationOptions,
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
        const upstreamSub = (l.subtitle ?? '').trim();
        const upstreamCn = (l.subtitleCn ?? '').trim();
        if (upstreamSub) {
          pushIfNeeded(`voice:${l.key}:subtitle`, l.subtitle);
        } else if (!upstreamCn) {
          const resolvedJp = (options?.resolvedVoiceJpByKey?.[l.key] ?? '').trim();
          if (resolvedJp) {
            pushIfNeeded(`voice:${l.key}:subtitle`, resolvedJp, true);
          }
        }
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
  options?: CollectServantTranslationOptions,
): boolean {
  return collectServantTranslationEntries(detail, lore, options).length > 0;
}

interface UpstreamFieldEntry {
  text: string;
  explicitUntranslated?: boolean;
  isSubtitleLessVoice?: boolean;
  hasUpstreamCnSubtitle?: boolean;
}

function registerSkillUpstreamFields(
  map: Map<string, UpstreamFieldEntry>,
  prefix: 'skill' | 'passive' | 'extra' | 'append' | 'ce:skill',
  sk: WikiSkillDetail,
): void {
  const put = (key: string, text?: string | null, explicitUntranslated?: boolean) => {
    if (!map.has(key)) {
      map.set(key, { text: text ?? '', explicitUntranslated });
    }
  };
  put(`${prefix}:${sk.id}:name`, sk.name, sk.nameUntranslated);
  put(`${prefix}:${sk.id}:detail`, sk.detail, sk.detailUntranslated);
  put(
    `${prefix}:${sk.id}:unlock`,
    sk.unlockCondition?.summary,
    sk.unlockCondition?.summaryUntranslated,
  );
  (sk.castConditions ?? []).forEach((cc, idx) => {
    put(`${prefix}:${sk.id}:cast:${idx}`, cc);
  });
  (sk.nameVariants ?? []).forEach((nv, idx) => {
    put(`${prefix}:${sk.id}:variant:${idx}`, nv.name, nv.nameUntranslated);
    put(
      `${prefix}:${sk.id}:variant:${idx}:quest`,
      nv.condQuestName,
      nv.condQuestNameUntranslated,
    );
    put(`${prefix}:${sk.id}:variant:${idx}:cond`, nv.condSummary);
  });
  if (sk.selectOptions) {
    put(
      `${prefix}:${sk.id}:select:title`,
      sk.selectOptions.title,
      sk.selectOptions.titleUntranslated,
    );
    for (const btn of sk.selectOptions.buttons) {
      put(`${prefix}:${sk.id}:select:btn:${btn.index}`, btn.name, btn.nameUntranslated);
    }
  }
}

function buildServantUpstreamFieldMap(
  detail: WikiServantDetail,
  lore?: WikiServantLore | null,
): Map<string, UpstreamFieldEntry> {
  const map = new Map<string, UpstreamFieldEntry>();
  const untranslatedSet = buildUntranslatedFieldSet(detail.untranslatedFields);
  const put = (key: string, text?: string | null, explicitUntranslated?: boolean) => {
    if (!map.has(key)) {
      map.set(key, { text: text ?? '', explicitUntranslated });
    }
  };

  put('svt:name', detail.name);
  put('svt:bondCeName', detail.bondCeName);

  for (const form of detail.combatForms ?? []) {
    put(`form:${form.id}:label`, form.label);
    put(`form:${form.id}:displayName`, form.displayName);
  }

  for (const np of detail.noblePhantasms) {
    put(`np:${np.id}:name`, np.name, np.nameUntranslated);
    put(`np:${np.id}:ruby`, np.ruby, np.rubyUntranslated);
    put(`np:${np.id}:detail`, np.detail, np.detailUntranslated);
    put(
      `np:${np.id}:unlock`,
      np.unlockCondition?.summary,
      np.unlockCondition?.summaryUntranslated,
    );
    (np.castConditions ?? []).forEach((cc, idx) => {
      put(`np:${np.id}:cast:${idx}`, cc);
    });
    (np.overwriteVariants ?? []).forEach((ov, idx) => {
      put(`np:${np.id}:overwrite:${idx}:label`, ov.label);
      put(`np:${np.id}:overwrite:${idx}:name`, ov.name, ov.nameUntranslated);
      put(`np:${np.id}:overwrite:${idx}:ruby`, ov.ruby, ov.rubyUntranslated);
    });
  }

  for (const sk of detail.activeSkills) registerSkillUpstreamFields(map, 'skill', sk);
  for (const sk of detail.classPassives) registerSkillUpstreamFields(map, 'passive', sk);
  for (const grp of detail.overwriteClassPassives ?? []) {
    put(`overwriteGroup:${grp.key}:label`, grp.label, grp.labelUntranslated);
    for (const sk of grp.skills) registerSkillUpstreamFields(map, 'passive', sk);
  }
  const allExtraPassives: WikiExtraPassiveEntry[] = [
    ...(detail.extraPassivesFixed ?? []),
    ...(detail.extraPassivesMain ?? []),
    ...(detail.extraPassivesEvent ?? []),
  ];
  for (const entry of allExtraPassives) {
    registerSkillUpstreamFields(map, 'extra', entry.skill);
    if (entry.eventName) {
      put(`extraEvent:${entry.eventId ?? entry.skill.id}:name`, entry.eventName);
    }
  }
  for (const sk of detail.appendSkills) registerSkillUpstreamFields(map, 'append', sk);
  detail.traits.forEach((tr, idx) => put(`trait:${idx}`, tr));

  if (lore) {
    for (const c of lore.comments) {
      put(`lore:${c.id}:cond`, c.condMessage);
      put(`lore:${c.id}:comment`, c.comment);
    }
    for (const g of lore.voiceGroups) {
      for (const l of g.lines) {
        put(`voice:${l.key}:name`, l.name);
        const subKey = `voice:${l.key}:subtitle`;
        const rawSub = (l.subtitle ?? '').trim();
        const explicitCn = (l.subtitleCn ?? '').trim();
        const isSubtitleLessVoice = !rawSub && !explicitCn;
        const hasUpstreamCnSubtitle =
          Boolean(explicitCn) ||
          (Boolean(rawSub) &&
            !isTextNeedingTranslation(rawSub, {
              fieldKey: subKey,
              untranslatedFields: untranslatedSet,
            }));
        map.set(subKey, {
          text: explicitCn || rawSub,
          isSubtitleLessVoice,
          hasUpstreamCnSubtitle,
        });
      }
    }
  }

  return map;
}

/**
 * Determine whether a local servant AI translation cache record can be safely pruned
 * after official CN localization arrives (§2.2 C, §9.2 #3).
 *
 * Returns `true` ONLY when:
 * 1. `record` has NO non-empty `manualFields`, AND
 * 2. `record` has NO `voice:<key>:subtitle` entries for upstream-subtitle-less lines
 *    (which rely on local ASR or community JP transcripts), AND
 * 3. EVERY key in `record.fields` corresponds to a known upstream field in `detail`/`lore`
 *    that now has non-empty official CN text (no longer needing translation).
 */
export function canSafelyPruneLocalAiTranslation(
  detail: WikiServantDetail,
  lore: WikiServantLore | null | undefined,
  record: WikiAiTranslationRecord | null | undefined,
): boolean {
  if (!record) return false;
  if (
    record.manualFields &&
    Object.values(record.manualFields).some((v) => typeof v === 'string' && v.trim().length > 0)
  ) {
    return false;
  }

  const fieldKeys = Object.keys(record.fields ?? {});
  const hasLoreOrVoiceKey = fieldKeys.some(
    (k) => k.startsWith('lore:') || k.startsWith('voice:'),
  );
  if (hasLoreOrVoiceKey && !lore) {
    return false;
  }

  const upstreamMap = buildServantUpstreamFieldMap(detail, lore);
  const untranslatedSet = buildUntranslatedFieldSet(detail.untranslatedFields);

  for (const key of fieldKeys) {
    const meta = upstreamMap.get(key);
    if (!meta) return false;
    if (meta.isSubtitleLessVoice) return false;
    if (meta.hasUpstreamCnSubtitle !== undefined) {
      if (!meta.hasUpstreamCnSubtitle) return false;
      continue;
    }
    if (!meta.text || !meta.text.trim()) return false;
    if (
      isTextNeedingTranslation(meta.text, {
        needsTranslation: meta.explicitUntranslated,
        fieldKey: key,
        untranslatedFields: untranslatedSet,
      })
    ) {
      return false;
    }
  }

  return true;
}

export type ResolvedFieldSourceKind =
  | 'upstream'
  | 'local_manual'
  | 'local_ai'
  | 'local_asr'
  | 'single_pack'
  | 'subscription';

export interface FieldProvenanceLike {
  sourceKind: ResolvedFieldSourceKind;
  sourceId?: string;
  sourceLabel: string;
  quality?: string;
  origin?: string;
  author?: string | null;
  model?: string | null;
  originUrl?: string | null;
  updatedAt?: string | null;
}

export interface ResolvedTextFieldLike {
  text: string;
  provenance?: FieldProvenanceLike;
  stale?: boolean;
  sourceTextSha256?: string;
}

export interface ResolveFieldWithOfficialBackoffInput {
  fieldKey: string;
  officialText: string;
  explicitUntranslated?: boolean;
  untranslatedFields?: ReadonlySet<string> | readonly string[] | null;
  /** Resolved field from Rust WikiLocalizationResolver (merges manual / community / AI by priority). */
  resolvedField?: ResolvedTextFieldLike | null;
  /** Local manual override text (highest non-official priority). */
  manualText?: string | null;
  /** Local AI translation fallback when resolver entry is absent. */
  aiText?: string | null;
  /** When false, disables non-official overlay and returns official text. Defaults to true. */
  overlayEnabled?: boolean;
  /**
   * Strict §1.3 #2 & §9.2 #5 red line: structured numeric battle/skill effect tables
   * must NEVER read translated or community text.
   */
  isStructuredBattleData?: boolean;
}

export interface ResolvedFieldDisplayResult {
  text: string;
  sourceKind: ResolvedFieldSourceKind;
  sourceLabel: string;
  stale: boolean;
  isOfficial: boolean;
  provenance: FieldProvenanceLike | null;
}

const ALLOWED_TEXT_FIELD_KEY_RE =
  /^(svt|form|np|skill|passive|extra|append|overwriteGroup|extraEvent|trait|lore|voice|ce|mc|cc|item):[A-Za-z0-9_.:-]{1,120}$/;

const STRUCTURED_BATTLE_KEY_RE =
  /(?:^|:)(?:effect|effects|metric|metrics|rawValue|rawValues|values|multiplier|rate|useRate|coolDown|cooldown|atk|hp|npGain|starGen|starAbsorb|hit|hits|damage|numeric|stat|stats)(?:$|:)/i;

function twc(key: string, fallback: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) {
    if (!options) return fallback;
    return fallback.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
  }
  return i18n.t(key, { ns: 'fgaa', defaultValue: fallback, ...options });
}

/**
 * Resolve a single Wiki display field with strict official-CN backoff and
 * structured combat numeric data isolation (§1.3 #2, §2.2 A, §9.2 #5).
 */
export function resolveFieldWithOfficialBackoff(
  input: ResolveFieldWithOfficialBackoffInput,
): ResolvedFieldDisplayResult {
  const { fieldKey, officialText } = input;

  // Hard red line: structured battle / numeric skill effect data NEVER uses translated text.
  if (
    input.isStructuredBattleData ||
    !ALLOWED_TEXT_FIELD_KEY_RE.test(fieldKey) ||
    STRUCTURED_BATTLE_KEY_RE.test(fieldKey)
  ) {
    return {
      text: officialText,
      sourceKind: 'upstream',
      sourceLabel: twc('wiki.aiTranslate.provenance.officialData', 'Official Data'),
      stale: false,
      isOfficial: true,
      provenance: null,
    };
  }

  // Official upstream CN ALWAYS wins per-field over community / manual / AI overlays.
  if (
    officialText.trim().length > 0 &&
    !isTextNeedingTranslation(officialText, {
      needsTranslation: input.explicitUntranslated,
      fieldKey,
      untranslatedFields: input.untranslatedFields,
    })
  ) {
    return {
      text: officialText,
      sourceKind: 'upstream',
      sourceLabel: twc('wiki.aiTranslate.provenance.officialText', 'Official'),
      stale: false,
      isOfficial: true,
      provenance: null,
    };
  }

  if (input.overlayEnabled === false) {
    return {
      text: officialText,
      sourceKind: 'upstream',
      sourceLabel: twc('wiki.aiTranslate.provenance.original', 'Original'),
      stale: false,
      isOfficial: true,
      provenance: null,
    };
  }

  const manualTrimmed = input.manualText?.trim();
  if (manualTrimmed) {
    const manualLabel = twc('wiki.aiTranslate.provenance.localManual', 'Local Manual');
    return {
      text: manualTrimmed,
      sourceKind: 'local_manual',
      sourceLabel: manualLabel,
      stale: false,
      isOfficial: false,
      provenance: {
        sourceKind: 'local_manual',
        sourceLabel: manualLabel,
      },
    };
  }

  const resolvedTrimmed = input.resolvedField?.text?.trim();
  if (resolvedTrimmed) {
    const prov = input.resolvedField?.provenance ?? null;
    const sk: ResolvedFieldSourceKind = prov?.sourceKind ?? 'subscription';
    return {
      text: resolvedTrimmed,
      sourceKind: sk,
      sourceLabel:
        prov?.sourceLabel || twc('wiki.aiTranslate.provenance.community', 'Community Localization'),
      stale: Boolean(input.resolvedField?.stale) && sk !== 'local_manual',
      isOfficial: false,
      provenance: prov,
    };
  }

  const aiTrimmed = input.aiText?.trim();
  if (aiTrimmed) {
    const aiLabel = twc('wiki.aiTranslate.provenance.localAi', 'Local AI');
    return {
      text: aiTrimmed,
      sourceKind: 'local_ai',
      sourceLabel: aiLabel,
      stale: false,
      isOfficial: false,
      provenance: {
        sourceKind: 'local_ai',
        sourceLabel: aiLabel,
      },
    };
  }

  return {
    text: officialText,
    sourceKind: 'upstream',
    sourceLabel: twc('wiki.aiTranslate.provenance.original', 'Original'),
    stale: false,
    isOfficial: true,
    provenance: null,
  };
}

export interface LocalizationFieldPickerBundle {
  pick: AiFieldPicker;
  resolve: (
    fieldKey: string,
    officialText: string,
    explicitUntranslated?: boolean,
  ) => ResolvedFieldDisplayResult;
}

export function createLocalizationFieldPicker(params: {
  resolvedFields?: Record<string, ResolvedTextFieldLike> | null;
  manualFields?: Record<string, string> | null;
  aiFields?: Record<string, string> | null;
  untranslatedFields?: ReadonlySet<string> | readonly string[] | null;
  overlayEnabled?: boolean;
}): LocalizationFieldPickerBundle {
  const untranslatedSet = buildUntranslatedFieldSet(params.untranslatedFields);
  const lookupMap = <T,>(map: Record<string, T> | null | undefined, key: string): T | undefined => {
    if (!map) return undefined;
    return map[key] ?? (key.startsWith('ce:skill:') ? map[key.slice(3)] : undefined);
  };

  const resolve = (
    fieldKey: string,
    officialText: string,
    explicitUntranslated?: boolean,
  ): ResolvedFieldDisplayResult =>
    resolveFieldWithOfficialBackoff({
      fieldKey,
      officialText,
      explicitUntranslated,
      untranslatedFields: untranslatedSet,
      resolvedField: lookupMap(params.resolvedFields, fieldKey) ?? null,
      manualText: lookupMap(params.manualFields, fieldKey) ?? null,
      aiText: lookupMap(params.aiFields, fieldKey) ?? null,
      overlayEnabled: params.overlayEnabled,
    });

  const pick: AiFieldPicker = (fieldKey, officialText, explicitUntranslated) =>
    resolve(fieldKey, officialText, explicitUntranslated).text;

  return { pick, resolve };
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
      reason: twc('wiki.aiTranslate.errors.emptyReply', 'AI returned empty content'),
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
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      validJsonObject: false,
      matched: {},
      missingKeys: [...expectedKeys],
      invalidValueKeys: [],
      unexpectedKeys: [],
      reason: twc(
        'wiki.aiTranslate.errors.invalidJson',
        `Reply is not a valid JSON object (${errMsg})`,
        { error: errMsg },
      ),
    };
  }

  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return {
      validJsonObject: false,
      matched: {},
      missingKeys: [...expectedKeys],
      invalidValueKeys: [],
      unexpectedKeys: [],
      reason: twc(
        'wiki.aiTranslate.errors.notJsonObject',
        'Reply is not a JSON object (key-value map required)',
      ),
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
  const moreSuffix = twc('wiki.aiTranslate.errors.moreSuffix', ' ...');
  if (missingKeys.length > 0) {
    const sample = missingKeys.slice(0, 5).join(', ');
    reasons.push(
      twc(
        'wiki.aiTranslate.errors.missingKeys',
        `Missing keys (${missingKeys.length}: ${sample}${missingKeys.length > 5 ? moreSuffix : ''})`,
        {
          count: missingKeys.length,
          sample: `${sample}${missingKeys.length > 5 ? moreSuffix : ''}`,
        },
      ),
    );
  }
  if (invalidValueKeys.length > 0) {
    const sample = invalidValueKeys.slice(0, 5).join(', ');
    reasons.push(
      twc(
        'wiki.aiTranslate.errors.invalidValues',
        `Empty or invalid values (${invalidValueKeys.length}: ${sample}${invalidValueKeys.length > 5 ? moreSuffix : ''})`,
        {
          count: invalidValueKeys.length,
          sample: `${sample}${invalidValueKeys.length > 5 ? moreSuffix : ''}`,
        },
      ),
    );
  }
  if (reasons.length > 0 && unexpectedKeys.length > 0) {
    const sample = unexpectedKeys.slice(0, 5).join(', ');
    reasons.push(
      twc(
        'wiki.aiTranslate.errors.unexpectedKeys',
        `Unexpected keys (${unexpectedKeys.length}: ${sample}${unexpectedKeys.length > 5 ? moreSuffix : ''})`,
        {
          count: unexpectedKeys.length,
          sample: `${sample}${unexpectedKeys.length > 5 ? moreSuffix : ''}`,
        },
      ),
    );
  }

  return {
    validJsonObject: true,
    matched,
    missingKeys,
    invalidValueKeys,
    unexpectedKeys,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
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
    lastError =
      validation.reason ||
      twc('wiki.aiTranslate.errors.keyFormatMismatch', 'AI returned mismatched keys or format');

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
