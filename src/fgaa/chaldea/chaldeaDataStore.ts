import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import i18n from 'i18next';
import { markStartup } from '../startupMetrics';
import { useHostReadinessStore } from '../hostReadinessStore';
import { LruCache } from '@/utils/lruCache';
import { registerMemoryTrimHandler } from '@/utils/memoryTrim';

export const CHALDEA_DATA_STATUS_EVENT = 'fgaa-chaldea-data-status';

export type WikiDataRegion = 'cn' | 'jp' | 'na' | 'tw' | 'kr';
export const ALL_WIKI_DATA_REGIONS: readonly WikiDataRegion[] = [
  'cn',
  'jp',
  'na',
  'tw',
  'kr',
] as const;

const WIKI_REGION_STORAGE_KEY = 'fgaa-wiki-region';

function readStoredWikiRegion(): WikiDataRegion {
  try {
    if (typeof localStorage === 'undefined') return 'cn';
    const raw = (localStorage.getItem(WIKI_REGION_STORAGE_KEY) ?? '').trim().toLowerCase();
    if (ALL_WIKI_DATA_REGIONS.includes(raw as WikiDataRegion)) {
      return raw as WikiDataRegion;
    }
  } catch {
    // ignore storage errors
  }
  return 'cn';
}

function writeStoredWikiRegion(region: WikiDataRegion): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(WIKI_REGION_STORAGE_KEY, region);
    }
  } catch {
    // ignore storage errors
  }
}

export function resolveActiveWikiLang(overrideLang?: string): string {
  const raw = (overrideLang ?? i18n.language ?? 'zh-CN').trim();
  return raw || 'zh-CN';
}

export type ChaldeaEnginePhase =
  | 'checking'
  | 'missing'
  | 'downloading'
  | 'compiling'
  | 'ready'
  | 'error';

export interface ChaldeaDataStatus {
  phase: ChaldeaEnginePhase;
  ready: boolean;
  hasCache: boolean;
  dataVersion: number;
  updatedUtc: string;
  progress: number;
  completedFiles: number;
  totalFiles: number;
  currentFile: string;
  detail: string;
  error: string | null;
  mirrorCn: boolean;
  atlasMirrorCn: boolean;
  servantCount: number;
  ceCount: number;
  itemCount: number;
  mcCount: number;
  ccCount: number;
  cacheSizeBytes: number;
}

export interface WikiServantSummary {
  id: number;
  collectionNo: number;
  nameCn: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  aliases: string[];
  classId: number;
  className: string;
  rarity: number;
  cost: number;
  cards: number[];
  npCard: number;
  npType: 'aoe' | 'st' | 'support' | string;
  atkMax: number;
  hpMax: number;
  gender: string;
  attribute: string;
  traitIds?: number[];
  fieldCreateIds?: number[];
  fieldEffectIds?: number[];
  icon: string | null;
  classIcon: string | null;
  obtain: string;
  svtType: string;
  shardFile: string;
}

export interface WikiCeSummary {
  id: number;
  collectionNo: number;
  nameCn: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  aliases: string[];
  rarity: number;
  cost: number;
  atkMax: number;
  hpMax: number;
  icon: string | null;
  equipFace: string | null;
  category: 'normal' | 'bond' | 'exp' | 'valentine' | string;
  bondSvtId: number | null;
  skillBrief: string;
  shardFile: string;
}

export interface WikiItemSummary {
  id: number;
  nameCn: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  aliases: string[];
  rarity: number;
  itemType: string;
  category: string;
  icon: string | null;
  detail: string;
  priority: number;
}

export interface WikiMysticCodeSummary {
  id: number;
  nameCn: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  aliases: string[];
  icon: string | null;
  masterFaceMale: string | null;
  masterFaceFemale: string | null;
  skillNames: string[];
}

export interface WikiCommandCodeSummary {
  id: number;
  collectionNo: number;
  nameCn: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  aliases: string[];
  rarity: number;
  icon: string | null;
  skillBrief: string;
}

export interface WikiEnemySummary {
  id: number;
  nameCn: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  classId: number;
  className: string;
  rarity: number;
  attribute: string;
  gender: string;
  svtType: string;
  traitIds: number[];
  icon: string | null;
  classIcon: string | null;
  hasDetail?: boolean;
}

export interface WikiTraitCatalogEntry {
  id: number;
  name: string;
  category: 'class' | 'gender' | 'attribute' | 'alignment' | 'field' | 'trait' | string;
  servantCount: number;
  enemyCount: number;
}

export interface WikiTraitRef {
  id: number;
  name: string;
}

export interface TraitExprTerm {
  kind: 'term';
  traitId: number;
  name: string;
  negated?: boolean;
}

export interface TraitExprGroup {
  kind: 'group';
  op: 'and' | 'or';
  negated?: boolean;
  children: TraitExprNode[];
}

export type TraitExprNode = TraitExprTerm | TraitExprGroup;

export interface WikiTraitLink {
  slot: 'condition' | 'label' | 'value' | string;
  text: string;
  title: string;
  expr: TraitExprNode;
}

export type WikiIndexSection = 'core' | 'craftEssences' | 'items' | 'misc' | 'enemies';

export const ALL_WIKI_INDEX_SECTIONS: readonly WikiIndexSection[] = [
  'core',
  'craftEssences',
  'items',
  'misc',
  'enemies',
] as const;

export type WikiSectionStateMap = Record<WikiIndexSection, boolean>;
export type WikiSectionErrorMap = Record<WikiIndexSection, string | null>;

function createEmptySectionMap(): WikiSectionStateMap {
  return {
    core: false,
    craftEssences: false,
    items: false,
    misc: false,
    enemies: false,
  };
}

function createEmptySectionErrorMap(): WikiSectionErrorMap {
  return {
    core: null,
    craftEssences: null,
    items: null,
    misc: null,
    enemies: null,
  };
}

function createAllLoadedSectionMap(): WikiSectionStateMap {
  return {
    core: true,
    craftEssences: true,
    items: true,
    misc: true,
    enemies: true,
  };
}

export interface WikiIndexPayload {
  dataVersion: number;
  updatedUtc: string;
  atlasMirrorCn: boolean;
  servants: WikiServantSummary[];
  enemies?: WikiEnemySummary[];
  traitCatalog?: WikiTraitCatalogEntry[];
  craftEssences: WikiCeSummary[];
  items: WikiItemSummary[];
  mysticCodes: WikiMysticCodeSummary[];
  commandCodes: WikiCommandCodeSummary[];
  classNames: Record<string, string>;
}

export interface EffectMetricRow {
  key: string;
  label: string;
  unit: string;
  divisor: number;
  isOc: boolean;
  varies: boolean;
  values: string[];
  rawValues?: Array<number | null>;
  matrixValues?: string[][];
}

export interface TriggerMeta {
  timing: string;
  skillId: number;
  skillIds?: number[];
  skillName?: string;
  levels?: number[];
  state: 'resolved' | 'cycle' | 'missing' | 'truncated' | string;
}

export interface SkillEffectRow {
  funcId?: number;
  position?: number;
  funcType?: string;
  buffType?: string;
  targetType?: string;
  targetTeam?: string;
  label: string;
  target: string;
  values: string[];
  isOc: boolean;
  duration?: string;
  rate?: string;
  useRate?: string;
  condition?: string;
  stateModifiers?: string[];
  optionKind?: 'select' | 'random' | string;
  optionGroup?: number;
  optionLabel?: string;
  randomWeight?: number;
  metrics?: EffectMetricRow[];
  trigger?: TriggerMeta;
  subEffects?: SkillEffectRow[];
  traitLinks?: WikiTraitLink[];
  unresolvedNotes?: string[];
}

export interface SkillNameVariant {
  name: string;
  originalName: string;
  nameUntranslated?: boolean;
  condQuestId?: number;
  condQuestName?: string;
  condQuestNameUntranslated?: boolean;
  condSummary?: string;
}

export interface SkillUnlockCondition {
  condQuestId?: number;
  condQuestPhase?: number;
  condQuestName?: string;
  condLimitCount?: number;
  condLv?: number;
  condFriendshipRank?: number;
  summary?: string;
  summaryUntranslated?: boolean;
  jpReleaseDate?: string;
  regionReleaseDate?: string;
  regionReleaseRegion?: string;
}

export interface SkillOptionButton {
  index: number;
  name: string;
  originalName: string;
  nameUntranslated?: boolean;
}

export interface SkillSelectOptionInfo {
  title?: string;
  originalTitle?: string;
  titleUntranslated?: boolean;
  buttons: SkillOptionButton[];
}

export interface WikiSkillDetail {
  id: number;
  slot: number;
  strengthStatus: number;
  priority: number;
  name: string;
  originalName: string;
  nameUntranslated?: boolean;
  icon: string | null;
  coolDown: number[];
  detail: string;
  detailUntranslated?: boolean;
  effects: SkillEffectRow[];
  variantLabel?: string;
  unlockCondition?: SkillUnlockCondition;
  nameVariants?: SkillNameVariant[];
  castConditions?: string[];
  selectOptions?: SkillSelectOptionInfo;
  scriptNotes?: string[];
  isMlb?: boolean;
  isDefault?: boolean;
  releasedInRegion?: boolean;
}

export interface WikiNpGainRates {
  arts: number;
  buster: number;
  quick: number;
  extra: number;
  np: number;
  defence: number;
}

export interface WikiNpOverwriteVariant {
  label: string;
  ascensions?: number[];
  costumeIds?: number[];
  name?: string;
  originalName?: string;
  nameUntranslated?: boolean;
  ruby?: string;
  rubyUntranslated?: boolean;
  rank?: string;
  npTypeLabel?: string;
}

export interface WikiNpDetail {
  id: number;
  slot: number;
  strengthStatus: number;
  priority: number;
  card: number;
  rank: string;
  npTypeLabel: string;
  npCategory: string;
  name: string;
  originalName: string;
  nameUntranslated?: boolean;
  ruby: string;
  rubyUntranslated?: boolean;
  detail: string;
  detailUntranslated?: boolean;
  npHits: number;
  npDistribution?: number[];
  npGain?: WikiNpGainRates;
  unlockCondition?: SkillUnlockCondition;
  castConditions?: string[];
  overwriteVariants?: WikiNpOverwriteVariant[];
  scriptNotes?: string[];
  effects: SkillEffectRow[];
  isDefault?: boolean;
  releasedInRegion?: boolean;
}

export interface MaterialAmount {
  itemId: number;
  name: string;
  icon: string | null;
  amount: number;
}

export interface UpgradeStageCost {
  stage: string;
  qp: number;
  items: MaterialAmount[];
}

export interface WikiPortrait {
  label: string;
  url: string;
}

export interface WikiCombatForm {
  id: string;
  label: string;
  npIds: number[];
  skillIds: number[];
  classPassiveIds?: number[];
  defaultSelected: boolean;
  displayName?: string;
}

export interface WikiOverwritePassiveGroup {
  key: string;
  label: string;
  labelUntranslated?: boolean;
  costumeIds?: number[];
  ascensions?: number[];
  passiveIds: number[];
  skills: WikiSkillDetail[];
}

export interface WikiExtraPassiveEntry {
  category: 'fixed' | 'main' | 'event' | string;
  eventId?: number;
  eventName?: string;
  startedAt?: number;
  endedAt?: number;
  isExpired: boolean;
  skill: WikiSkillDetail;
}

export interface WikiBattlePointPhase {
  phase: number;
  value: number;
  displayValue: string;
  name: string;
  originalName: string;
}

export interface WikiBattlePoint {
  id: number;
  name: string;
  originalName: string;
  isPercentage?: boolean;
  phases: WikiBattlePointPhase[];
}

export interface WikiServantDetail {
  id: number;
  collectionNo: number;
  name: string;
  nameCn?: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  aliases: string[];
  classId: number;
  className: string;
  classIcon: string | null;
  rarity: number;
  cost: number;
  lvMax: number;
  gender: string;
  attribute: string;
  policy: string;
  personality: string;
  cv: string;
  illustrator: string;
  obtain: string;
  icon: string | null;
  portraits: WikiPortrait[];
  cards: number[];
  cardHits: Record<string, number>;
  atkBase: number;
  atkMax: number;
  hpBase: number;
  hpMax: number;
  starAbsorb: number;
  starGen: number;
  instantDeathChance: number;
  npGainAtk: number;
  npGainDef: number;
  npGain?: WikiNpGainRates;
  params: Record<string, string>;
  traits: string[];
  traitItems?: WikiTraitRef[];
  noblePhantasms: WikiNpDetail[];
  battlePoints?: WikiBattlePoint[];
  activeSkills: WikiSkillDetail[];
  combatForms?: WikiCombatForm[];
  classPassives: WikiSkillDetail[];
  overwriteClassPassives?: WikiOverwritePassiveGroup[];
  extraPassivesFixed?: WikiExtraPassiveEntry[];
  extraPassivesMain?: WikiExtraPassiveEntry[];
  extraPassivesEvent?: WikiExtraPassiveEntry[];
  appendSkills: WikiSkillDetail[];
  ascensionMaterials: UpgradeStageCost[];
  skillMaterials: UpgradeStageCost[];
  appendMaterials: UpgradeStageCost[];
  totalAscensionSkillMaterials: MaterialAmount[];
  totalQp: number;
  bondCeId: number | null;
  bondCeName: string | null;
  bondCeIcon: string | null;
  costumes: WikiPortrait[];
  mcLink: string | null;
  untranslatedFields?: string[];
}

export interface WikiCeDetail {
  id: number;
  collectionNo: number;
  name: string;
  nameCn?: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  rarity: number;
  cost: number;
  lvMax: number;
  atkBase: number;
  atkMax: number;
  hpBase: number;
  hpMax: number;
  illustrator: string;
  obtain: string;
  category: string;
  icon: string | null;
  portrait: string | null;
  profile: string;
  skills: WikiSkillDetail[];
  bondSvtId: number | null;
  bondSvtName: string | null;
  bondSvtIcon: string | null;
  untranslatedFields?: string[];
}

export interface ItemUsageEntry {
  svtId: number;
  collectionNo: number;
  nameCn: string;
  nameTw?: string;
  nameJp?: string;
  nameEn?: string;
  nameKr?: string;
  icon: string | null;
  rarity: number;
  ascension: number;
  skill: number;
  append: number;
  total: number;
}

export interface WikiItemDetail {
  id: number;
  name: string;
  nameCn?: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  rarity: number;
  itemType: string;
  category: string;
  icon: string | null;
  detail: string;
  usedBy: ItemUsageEntry[];
  untranslatedFields?: string[];
}

export interface WikiMysticCodeDetail {
  id: number;
  name: string;
  nameCn?: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  detail: string;
  maxLv: number;
  totalExp: number;
  icon: string | null;
  figureMale: string | null;
  figureFemale: string | null;
  faceMale: string | null;
  faceFemale: string | null;
  skills: WikiSkillDetail[];
  untranslatedFields?: string[];
}

export interface WikiCommandCodeDetail {
  id: number;
  collectionNo: number;
  name: string;
  nameCn?: string;
  nameTw?: string;
  nameJp: string;
  nameEn: string;
  nameKr?: string;
  rarity: number;
  illustrator: string;
  comment: string;
  icon: string | null;
  portrait: string | null;
  skills: WikiSkillDetail[];
  untranslatedFields?: string[];
}

export interface WikiLoreComment {
  id: number;
  title: string;
  condMessage: string;
  comment: string;
}

export interface WikiVoiceLine {
  key: string;
  name: string;
  subtitle: string;
  audioUrl: string | null;
  condHint?: string;
  svtId?: number;
  groupType?: string;
  voicePrefix?: number;
  form?: number[];
  voiceIds?: string[];
  audioAssets?: string[];
  delay?: number[];
  subtitleJp?: string | null;
  subtitleCn?: string | null;
  jpSource?: string | null;
  cnSource?: string | null;
  relatedSvtIds?: number[];
}

export interface WikiVoiceGroup {
  groupType: string;
  label: string;
  lines: WikiVoiceLine[];
}

export interface WikiServantLore {
  id: number;
  sourceRegion: string;
  comments: WikiLoreComment[];
  voiceGroups: WikiVoiceGroup[];
}

export type WikiTranslationKind = 'servant' | 'craftEssence' | 'commandCode' | 'mysticCode' | 'item';

export type WikiAiTargetLang = 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR';

export function normalizeWikiAiTargetLang(lang?: string | null): WikiAiTargetLang {
  const raw = (lang ?? (i18n.isInitialized ? i18n.language : '') ?? 'zh-CN')
    .trim()
    .toLowerCase();
  if (raw.startsWith('zh-tw') || raw.startsWith('zh-hk') || raw.startsWith('zh-hant')) {
    return 'zh-TW';
  }
  if (raw.startsWith('en')) return 'en-US';
  if (raw.startsWith('ja')) return 'ja-JP';
  if (raw.startsWith('ko')) return 'ko-KR';
  return 'zh-CN';
}

export function isWikiAiTranslationSkippedForLang(lang?: string | null): boolean {
  return normalizeWikiAiTargetLang(lang) === 'ja-JP';
}

function wikiAiTranslationStorageKey(
  kind: WikiTranslationKind,
  id: number,
  targetLang: WikiAiTargetLang,
): string {
  // Preserve legacy key path for zh-CN for 100% backward compatibility with existing cached Chinese translations.
  return targetLang === 'zh-CN'
    ? `fgaa_wiki_tr_${kind}_${id}`
    : `fgaa_wiki_tr_${kind}_${id}_${targetLang}`;
}

export interface WikiAiTranslationRecord {
  kind: WikiTranslationKind;
  id: number;
  enabled: boolean;
  model: string;
  updatedAt: string;
  targetLang?: string;
  fields: Record<string, string>;
  manualFields?: Record<string, string>;
}

const DEFAULT_STATUS: ChaldeaDataStatus = {
  phase: 'checking',
  ready: false,
  hasCache: false,
  dataVersion: 0,
  updatedUtc: '',
  progress: 0,
  completedFiles: 0,
  totalFiles: 0,
  currentFile: '',
  detail: '',
  error: null,
  mirrorCn: true,
  atlasMirrorCn: true,
  servantCount: 0,
  ceCount: 0,
  itemCount: 0,
  mcCount: 0,
  ccCount: 0,
  cacheSizeBytes: 0,
};

const isTauriRuntime = () =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function callWithTimeoutRetry<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  maxAttempts: number,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const p = fn();
      void p.catch(() => {});
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('IPC_TIMEOUT')), timeoutMs);
        }),
      ]);
    } catch (err) {
      lastError = err;
      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 150));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'IPC_TIMEOUT'));
}

async function fetchStatusBackend(): Promise<ChaldeaDataStatus> {
  if (isTauriRuntime()) {
    return callWithTimeoutRetry(() => invoke<ChaldeaDataStatus>('chaldea_data_status'), 600, 6);
  }
  const resp = await fetch('/api/chaldea/status');
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return (await resp.json()) as ChaldeaDataStatus;
}

async function fetchIndexBackend(): Promise<WikiIndexPayload> {
  if (isTauriRuntime()) {
    return callWithTimeoutRetry(() => invoke<WikiIndexPayload>('chaldea_get_wiki_index'), 6000, 2);
  }
  const resp = await fetch('/api/chaldea/index');
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return (await resp.json()) as WikiIndexPayload;
}

type SectionFetchResult =
  | { kind: 'section'; payload: Record<string, unknown> }
  | { kind: 'legacyFull'; payload: WikiIndexPayload };

function decodeSectionResponse(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof ArrayBuffer) {
    const text = new TextDecoder().decode(new Uint8Array(raw));
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  }
  if (ArrayBuffer.isView(raw)) {
    const text = new TextDecoder().decode(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    );
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function isValidLegacyWikiIndex(raw: unknown): raw is WikiIndexPayload {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Array.isArray((raw as WikiIndexPayload).servants),
  );
}

async function invokeWithTimeoutOnlyRetry<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  maxAttempts: number,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const p = fn();
      void p.catch(() => {});
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('IPC_TIMEOUT')), timeoutMs);
        }),
      ]);
    } catch (err) {
      lastError = err;
      const isTimeout = err instanceof Error && err.message === 'IPC_TIMEOUT';
      if (!isTimeout || attempt + 1 >= maxAttempts) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'IPC_TIMEOUT'));
}

async function fetchWikiSectionBackend(section: WikiIndexSection): Promise<SectionFetchResult> {
  if (isTauriRuntime()) {
    let sectionErr: unknown = null;
    try {
      const raw = await invokeWithTimeoutOnlyRetry(
        () => invoke<unknown>('chaldea_get_wiki_section', { section }),
        6000,
        2,
      );
      const decoded = decodeSectionResponse(raw);
      if (decoded) {
        return { kind: 'section', payload: decoded };
      }
    } catch (err) {
      sectionErr = err;
    }

    // Backward-compatible fallback for legacy mocks or hosts that only implement `chaldea_get_wiki_index`.
    try {
      const legacy = await fetchIndexBackend();
      if (isValidLegacyWikiIndex(legacy)) {
        return { kind: 'legacyFull', payload: legacy };
      }
    } catch (legacyErr) {
      throw sectionErr ?? legacyErr;
    }

    throw sectionErr ?? new Error(`Empty response for wiki section "${section}"`);
  }

  const resp = await fetch(`/api/chaldea/index/${encodeURIComponent(section)}`);
  if (resp.ok) {
    const raw = (await resp.json()) as unknown;
    const decoded = decodeSectionResponse(raw);
    if (decoded) {
      return { kind: 'section', payload: decoded };
    }
  }
  if (resp.status === 404 || resp.status === 405) {
    const legacy = await fetchIndexBackend();
    if (isValidLegacyWikiIndex(legacy)) {
      return { kind: 'legacyFull', payload: legacy };
    }
  }
  throw new Error(`HTTP ${resp.status}`);
}

function createBaseWikiIndex(
  meta: {
    dataVersion?: number;
    updatedUtc?: string;
    atlasMirrorCn?: boolean;
  },
  fallbackStatus: ChaldeaDataStatus,
): WikiIndexPayload {
  return {
    dataVersion: meta.dataVersion ?? fallbackStatus.dataVersion ?? 0,
    updatedUtc: meta.updatedUtc ?? fallbackStatus.updatedUtc ?? '',
    atlasMirrorCn: meta.atlasMirrorCn ?? fallbackStatus.atlasMirrorCn,
    servants: [],
    enemies: [],
    traitCatalog: [],
    craftEssences: [],
    items: [],
    mysticCodes: [],
    commandCodes: [],
    classNames: {},
  };
}

function mergeSectionIntoWikiIndex(
  prev: WikiIndexPayload | null,
  section: WikiIndexSection,
  raw: Record<string, unknown>,
  status: ChaldeaDataStatus,
): WikiIndexPayload {
  const incomingVersion = typeof raw.dataVersion === 'number' ? raw.dataVersion : undefined;
  const incomingUpdatedUtc = typeof raw.updatedUtc === 'string' ? raw.updatedUtc : undefined;
  const incomingAtlasMirrorCn =
    typeof raw.atlasMirrorCn === 'boolean' ? raw.atlasMirrorCn : undefined;

  const base: WikiIndexPayload = prev
    ? {
        ...prev,
        ...(incomingVersion !== undefined ? { dataVersion: incomingVersion } : {}),
        ...(incomingUpdatedUtc !== undefined ? { updatedUtc: incomingUpdatedUtc } : {}),
        ...(incomingAtlasMirrorCn !== undefined ? { atlasMirrorCn: incomingAtlasMirrorCn } : {}),
      }
    : createBaseWikiIndex(
        {
          dataVersion: incomingVersion,
          updatedUtc: incomingUpdatedUtc,
          atlasMirrorCn: incomingAtlasMirrorCn,
        },
        status,
      );

  switch (section) {
    case 'core':
      return {
        ...base,
        servants: Array.isArray(raw.servants)
          ? (raw.servants as WikiServantSummary[])
          : base.servants,
        traitCatalog: Array.isArray(raw.traitCatalog)
          ? (raw.traitCatalog as WikiTraitCatalogEntry[])
          : (base.traitCatalog ?? []),
        classNames:
          raw.classNames && typeof raw.classNames === 'object' && !Array.isArray(raw.classNames)
            ? (raw.classNames as Record<string, string>)
            : base.classNames,
      };
    case 'craftEssences':
      return {
        ...base,
        craftEssences: Array.isArray(raw.craftEssences)
          ? (raw.craftEssences as WikiCeSummary[])
          : base.craftEssences,
      };
    case 'items':
      return {
        ...base,
        items: Array.isArray(raw.items) ? (raw.items as WikiItemSummary[]) : base.items,
      };
    case 'misc':
      return {
        ...base,
        mysticCodes: Array.isArray(raw.mysticCodes)
          ? (raw.mysticCodes as WikiMysticCodeSummary[])
          : base.mysticCodes,
        commandCodes: Array.isArray(raw.commandCodes)
          ? (raw.commandCodes as WikiCommandCodeSummary[])
          : base.commandCodes,
      };
    case 'enemies':
      return {
        ...base,
        enemies: Array.isArray(raw.enemies)
          ? (raw.enemies as WikiEnemySummary[])
          : (base.enemies ?? []),
      };
  }
}

export const CHALDEA_DETAIL_CACHE_LIMITS = {
  servant: 64,
  skill: 128,
  ce: 96,
  item: 128,
  mc: 64,
  cc: 96,
  lore: 64,
} as const;

const servantDetailCache = new LruCache<string, WikiServantDetail>(
  CHALDEA_DETAIL_CACHE_LIMITS.servant,
);
const skillDetailCache = new LruCache<string, WikiSkillDetail>(
  CHALDEA_DETAIL_CACHE_LIMITS.skill,
);
const ceDetailCache = new LruCache<string, WikiCeDetail>(CHALDEA_DETAIL_CACHE_LIMITS.ce);
const itemDetailCache = new LruCache<string, WikiItemDetail>(CHALDEA_DETAIL_CACHE_LIMITS.item);
const mcDetailCache = new LruCache<string, WikiMysticCodeDetail>(CHALDEA_DETAIL_CACHE_LIMITS.mc);
const ccDetailCache = new LruCache<string, WikiCommandCodeDetail>(CHALDEA_DETAIL_CACHE_LIMITS.cc);
const loreCache = new LruCache<string, WikiServantLore>(CHALDEA_DETAIL_CACHE_LIMITS.lore);

export interface WikiDetailFetchOptions {
  region?: WikiDataRegion | string;
  lang?: string;
}

function resolveFetchParams(opts?: WikiDetailFetchOptions): {
  region: WikiDataRegion;
  lang: string;
} {
  const rawRegion = (opts?.region ?? useChaldeaDataStore.getState().wikiRegion ?? 'cn')
    .trim()
    .toLowerCase();
  const region: WikiDataRegion = ALL_WIKI_DATA_REGIONS.includes(rawRegion as WikiDataRegion)
    ? (rawRegion as WikiDataRegion)
    : 'cn';
  const lang = resolveActiveWikiLang(opts?.lang);
  return { region, lang };
}

export function clearChaldeaDetailCaches(): void {
  servantDetailCache.clear();
  skillDetailCache.clear();
  ceDetailCache.clear();
  itemDetailCache.clear();
  mcDetailCache.clear();
  ccDetailCache.clear();
  loreCache.clear();
}

/**
 * Trims all 7 bounded Chaldea detail LRU caches down to at most `keepPerCache` entries each.
 * Triggered on `visibilitychange -> hidden` (full trim on Android or during active battle).
 */
export function trimChaldeaDetailCaches(keepPerCache = 0): number {
  return (
    servantDetailCache.trim(keepPerCache) +
    skillDetailCache.trim(keepPerCache) +
    ceDetailCache.trim(keepPerCache) +
    itemDetailCache.trim(keepPerCache) +
    mcDetailCache.trim(keepPerCache) +
    ccDetailCache.trim(keepPerCache) +
    loreCache.trim(keepPerCache)
  );
}

export function getChaldeaDetailCacheStats(): {
  servant: number;
  skill: number;
  ce: number;
  item: number;
  mc: number;
  cc: number;
  lore: number;
  total: number;
} {
  const servant = servantDetailCache.size;
  const skill = skillDetailCache.size;
  const ce = ceDetailCache.size;
  const item = itemDetailCache.size;
  const mc = mcDetailCache.size;
  const cc = ccDetailCache.size;
  const lore = loreCache.size;
  return {
    servant,
    skill,
    ce,
    item,
    mc,
    cc,
    lore,
    total: servant + skill + ce + item + mc + cc + lore,
  };
}

registerMemoryTrimHandler(({ android, battleRunning }) => {
  trimChaldeaDetailCaches(android || battleRunning ? 0 : 16);
});

export async function fetchServantLore(
  id: number,
  forceRefresh = false,
  opts?: WikiDetailFetchOptions,
): Promise<WikiServantLore> {
  const { region, lang } = resolveFetchParams(opts);
  const cacheKey = `${region}:${lang}:${id}`;
  if (!forceRefresh) {
    const hit = loreCache.get(cacheKey);
    if (hit) return hit;
  }
  const data = isTauriRuntime()
    ? await invoke<WikiServantLore>('chaldea_get_servant_lore', {
        id,
        forceRefresh,
        region,
        lang,
      })
    : ((await (
        await fetch(
          `/api/chaldea/servant/${id}/lore?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiServantLore);
  loreCache.set(cacheKey, data);
  return data;
}

export async function fetchAiTranslation(
  kind: WikiTranslationKind,
  id: number,
  lang?: string | null,
): Promise<WikiAiTranslationRecord | null> {
  const targetLang = normalizeWikiAiTargetLang(lang);
  if (targetLang === 'ja-JP') {
    return null;
  }
  if (!isTauriRuntime()) {
    try {
      const raw = localStorage.getItem(wikiAiTranslationStorageKey(kind, id, targetLang));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as WikiAiTranslationRecord;
      const recLang = parsed.targetLang ? normalizeWikiAiTargetLang(parsed.targetLang) : 'zh-CN';
      if (recLang !== targetLang) return null;
      return parsed;
    } catch {
      return null;
    }
  }
  const rec = await invoke<WikiAiTranslationRecord | null>('chaldea_get_ai_translation', {
    kind,
    id,
    lang: targetLang,
  });
  if (!rec) return null;
  const recLang = rec.targetLang ? normalizeWikiAiTargetLang(rec.targetLang) : 'zh-CN';
  if (recLang !== targetLang) return null;
  return rec;
}

export async function saveAiTranslation(
  record: WikiAiTranslationRecord,
  lang?: string | null,
): Promise<WikiAiTranslationRecord> {
  const targetLang = normalizeWikiAiTargetLang(lang ?? record.targetLang);
  const nextRecord: WikiAiTranslationRecord = { ...record, targetLang };
  if (!isTauriRuntime()) {
    try {
      localStorage.setItem(
        wikiAiTranslationStorageKey(nextRecord.kind, nextRecord.id, targetLang),
        JSON.stringify(nextRecord),
      );
    } catch {
      // ignore storage quota errors
    }
    return nextRecord;
  }
  return invoke<WikiAiTranslationRecord>('chaldea_save_ai_translation', {
    record: nextRecord,
    lang: targetLang,
  });
}

export async function setAiTranslationEnabled(
  kind: WikiTranslationKind,
  id: number,
  enabled: boolean,
  lang?: string | null,
): Promise<WikiAiTranslationRecord | null> {
  const targetLang = normalizeWikiAiTargetLang(lang);
  if (targetLang === 'ja-JP') {
    return null;
  }
  if (!isTauriRuntime()) {
    const existing = await fetchAiTranslation(kind, id, targetLang);
    if (!existing) return null;
    return saveAiTranslation({ ...existing, enabled }, targetLang);
  }
  return invoke<WikiAiTranslationRecord | null>('chaldea_set_ai_translation_enabled', {
    kind,
    id,
    enabled,
    lang: targetLang,
  });
}

export async function deleteAiTranslation(
  kind: WikiTranslationKind,
  id: number,
  lang?: string | null,
): Promise<boolean> {
  const targetLang = normalizeWikiAiTargetLang(lang);
  if (!isTauriRuntime()) {
    try {
      localStorage.removeItem(wikiAiTranslationStorageKey(kind, id, targetLang));
      return true;
    } catch {
      return false;
    }
  }
  return invoke<boolean>('chaldea_delete_ai_translation', { kind, id, lang: targetLang });
}

export async function fetchServantDetail(
  id: number,
  opts?: WikiDetailFetchOptions,
): Promise<WikiServantDetail> {
  const { region, lang } = resolveFetchParams(opts);
  const key = `${region}:${lang}:${id}`;
  const hit = servantDetailCache.get(key);
  if (hit) return hit;
  const data = isTauriRuntime()
    ? await invoke<WikiServantDetail>('chaldea_get_servant_detail', { id, region, lang })
    : ((await (
        await fetch(
          `/api/chaldea/servant/${id}?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiServantDetail);
  servantDetailCache.set(key, data);
  return data;
}

export async function fetchSkillDetail(
  id: number,
  regionOrOpts?: WikiDataRegion | string | WikiDetailFetchOptions,
): Promise<WikiSkillDetail> {
  const opts: WikiDetailFetchOptions =
    typeof regionOrOpts === 'string' ? { region: regionOrOpts } : (regionOrOpts ?? {});
  const { region, lang } = resolveFetchParams(opts);
  const key = `${region}:${lang}:${id}`;
  const hit = skillDetailCache.get(key);
  if (hit) return hit;
  const data = isTauriRuntime()
    ? await invoke<WikiSkillDetail>('chaldea_get_skill_detail', { id, region, lang })
    : ((await (
        await fetch(
          `/api/chaldea/skill/${id}?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiSkillDetail);
  skillDetailCache.set(key, data);
  return data;
}

export async function fetchCeDetail(
  id: number,
  opts?: WikiDetailFetchOptions,
): Promise<WikiCeDetail> {
  const { region, lang } = resolveFetchParams(opts);
  const key = `${region}:${lang}:${id}`;
  const hit = ceDetailCache.get(key);
  if (hit) return hit;
  const data = isTauriRuntime()
    ? await invoke<WikiCeDetail>('chaldea_get_ce_detail', { id, region, lang })
    : ((await (
        await fetch(
          `/api/chaldea/ce/${id}?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiCeDetail);
  ceDetailCache.set(key, data);
  return data;
}

export async function fetchItemDetail(
  id: number,
  opts?: WikiDetailFetchOptions,
): Promise<WikiItemDetail> {
  const { region, lang } = resolveFetchParams(opts);
  const key = `${region}:${lang}:${id}`;
  const hit = itemDetailCache.get(key);
  if (hit) return hit;
  const data = isTauriRuntime()
    ? await invoke<WikiItemDetail>('chaldea_get_item_detail', { id, region, lang })
    : ((await (
        await fetch(
          `/api/chaldea/item/${id}?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiItemDetail);
  itemDetailCache.set(key, data);
  return data;
}

export async function fetchMysticCodeDetail(
  id: number,
  opts?: WikiDetailFetchOptions,
): Promise<WikiMysticCodeDetail> {
  const { region, lang } = resolveFetchParams(opts);
  const key = `${region}:${lang}:${id}`;
  const hit = mcDetailCache.get(key);
  if (hit) return hit;
  const data = isTauriRuntime()
    ? await invoke<WikiMysticCodeDetail>('chaldea_get_mystic_code_detail', { id, region, lang })
    : ((await (
        await fetch(
          `/api/chaldea/mc/${id}?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiMysticCodeDetail);
  mcDetailCache.set(key, data);
  return data;
}

export async function fetchCommandCodeDetail(
  id: number,
  opts?: WikiDetailFetchOptions,
): Promise<WikiCommandCodeDetail> {
  const { region, lang } = resolveFetchParams(opts);
  const key = `${region}:${lang}:${id}`;
  const hit = ccDetailCache.get(key);
  if (hit) return hit;
  const data = isTauriRuntime()
    ? await invoke<WikiCommandCodeDetail>('chaldea_get_command_code_detail', { id, region, lang })
    : ((await (
        await fetch(
          `/api/chaldea/cc/${id}?region=${encodeURIComponent(region)}&lang=${encodeURIComponent(lang)}`,
        )
      ).json()) as WikiCommandCodeDetail);
  ccDetailCache.set(key, data);
  return data;
}

interface ChaldeaDataStore {
  status: ChaldeaDataStatus;
  wikiIndex: WikiIndexPayload | null;
  loadedSections: WikiSectionStateMap;
  loadingSections: WikiSectionStateMap;
  sectionErrors: WikiSectionErrorMap;
  /** Active Wiki game server / data region for inspecting CN vs JP/NA/TW/KR release & buff data. */
  wikiRegion: WikiDataRegion;
  setWikiRegion: (region: WikiDataRegion) => void;
  /** True while the App Startup Screen is handling initial Chaldea check/download. */
  bootGateActive: boolean;
  /** True if user chose "暂不下载，先进入应用" on startup screen. */
  bootSkipped: boolean;
  /** True once initial boot check has started. */
  bootStarted: boolean;
  backgroundUpdating: boolean;
  initAtAppBoot: () => Promise<void>;
  refreshIndex: () => Promise<WikiIndexPayload | null>;
  ensureSection: (section: WikiIndexSection) => Promise<void>;
  syncData: (opts?: { force?: boolean; mirrorCn?: boolean; background?: boolean }) => Promise<void>;
  cancelSync: () => Promise<void>;
  clearCache: () => Promise<void>;
  trimCaches: (opts?: { keepPerCache?: number }) => number;
  skipBootDownload: (opts?: { cancel?: boolean }) => void;
  resetForTests: (overrides?: Partial<ChaldeaDataStore>) => void;
}

let statusUnlisten: UnlistenFn | null = null;
let statusListenerPending: Promise<void> | null = null;
let inFlightBoot: Promise<void> | null = null;
let inFlightIndexRefresh: Promise<WikiIndexPayload | null> | null = null;
const inFlightSections = new Map<WikiIndexSection, Promise<void>>();
let indexGeneration = 0;
let activeForegroundSyncSeq = 0;
let userCancelledSync = false;

function isPreHostReadyError(message: string): boolean {
  return message.includes('Mobile paths not initialized') || message.includes('IPC_TIMEOUT');
}

async function ensureStatusListener(): Promise<void> {
  if (!isTauriRuntime() || statusUnlisten) return;
  if (statusListenerPending) {
    await statusListenerPending;
    return;
  }

  const setup = (async () => {
    try {
      const listenPromise = listen<ChaldeaDataStatus>(CHALDEA_DATA_STATUS_EVENT, (event) => {
        const payload = event.payload;
        if (!payload) return;
        const prev = useChaldeaDataStore.getState();
        useChaldeaDataStore.setState({
          status: payload,
          ...(payload.ready && prev.bootGateActive ? { bootGateActive: false } : {}),
        });
        if (payload.ready) {
          const prevVersion = prev.wikiIndex?.dataVersion ?? 0;
          if (!prev.wikiIndex || payload.dataVersion !== prevVersion) {
            void useChaldeaDataStore.getState().refreshIndex();
          }
        }
      });

      void listenPromise.then(
        (unlisten) => {
          if (!statusUnlisten) {
            statusUnlisten = unlisten;
          } else {
            try {
              unlisten();
            } catch {
              // ignore duplicate unlisten
            }
          }
        },
        () => {
          // Allow retry on subsequent boot/sync calls if early Android IPC wasn't attached yet.
        },
      );

      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        listenPromise.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 500);
        }),
      ]);
      clearTimeout(timer);
    } catch {
      // Non-fatal in test/browser environments.
    } finally {
      statusListenerPending = null;
    }
  })();

  statusListenerPending = setup;
  await setup;
}

export const useChaldeaDataStore = create<ChaldeaDataStore>((set, get) => ({
  status: DEFAULT_STATUS,
  wikiIndex: null,
  loadedSections: createEmptySectionMap(),
  loadingSections: createEmptySectionMap(),
  sectionErrors: createEmptySectionErrorMap(),
  wikiRegion: readStoredWikiRegion(),
  setWikiRegion: (region) => {
    writeStoredWikiRegion(region);
    set({ wikiRegion: region });
  },
  bootGateActive: isTauriRuntime(),
  bootSkipped: false,
  bootStarted: false,
  backgroundUpdating: false,

  refreshIndex: async () => {
    if (inFlightIndexRefresh) return inFlightIndexRefresh;
    const gen = ++indexGeneration;
    inFlightSections.clear();
    set({
      loadedSections: createEmptySectionMap(),
      loadingSections: { ...createEmptySectionMap(), core: true },
      sectionErrors: createEmptySectionErrorMap(),
    });

    let refreshTask!: Promise<WikiIndexPayload | null>;
    refreshTask = (async () => {
      try {
        const t0 = performance.now();
        const res = await fetchWikiSectionBackend('core');
        if (gen !== indexGeneration) {
          return get().wikiIndex;
        }
        clearChaldeaDetailCaches();
        const idx =
          res.kind === 'legacyFull'
            ? res.payload
            : mergeSectionIntoWikiIndex(null, 'core', res.payload, get().status);
        const loaded =
          res.kind === 'legacyFull'
            ? createAllLoadedSectionMap()
            : { ...createEmptySectionMap(), core: true };
        set({
          wikiIndex: idx,
          loadedSections: loaded,
          loadingSections: createEmptySectionMap(),
          sectionErrors: createEmptySectionErrorMap(),
        });
        markStartup('chaldea_index_ready', {
          once: true,
          durationMs: performance.now() - t0,
          detail: {
            servants: idx.servants.length,
            craftEssences: idx.craftEssences.length,
            items: idx.items.length,
            sectionMode: res.kind === 'section' ? 'core' : 'legacyFull',
            nativeRust: true,
          },
        });
        return idx;
      } catch (err) {
        if (gen === indexGeneration) {
          const message = err instanceof Error ? err.message : String(err);
          set((prev) => ({
            loadingSections: { ...prev.loadingSections, core: false },
            sectionErrors: { ...prev.sectionErrors, core: message },
          }));
        }
        return null;
      } finally {
        if (inFlightIndexRefresh === refreshTask) {
          inFlightIndexRefresh = null;
        }
      }
    })();

    inFlightIndexRefresh = refreshTask;
    return refreshTask;
  },

  ensureSection: async (section) => {
    if (section === 'core') {
      if (get().loadedSections.core && get().wikiIndex) return;
      await get().refreshIndex();
      return;
    }

    if (inFlightIndexRefresh) {
      await inFlightIndexRefresh;
    }

    if (get().loadedSections[section] && get().wikiIndex) return;
    const existing = inFlightSections.get(section);
    if (existing) return existing;

    const gen = indexGeneration;
    set((prev) => ({
      loadingSections: { ...prev.loadingSections, [section]: true },
      sectionErrors: { ...prev.sectionErrors, [section]: null },
    }));

    let sectionTask!: Promise<void>;
    sectionTask = (async () => {
      try {
        const res = await fetchWikiSectionBackend(section);
        if (gen !== indexGeneration) return;
        if (res.kind === 'legacyFull') {
          set({
            wikiIndex: res.payload,
            loadedSections: createAllLoadedSectionMap(),
            loadingSections: createEmptySectionMap(),
            sectionErrors: createEmptySectionErrorMap(),
          });
          return;
        }
        set((prev) => ({
          wikiIndex: mergeSectionIntoWikiIndex(prev.wikiIndex, section, res.payload, prev.status),
          loadedSections: { ...prev.loadedSections, [section]: true },
          loadingSections: { ...prev.loadingSections, [section]: false },
          sectionErrors: { ...prev.sectionErrors, [section]: null },
        }));
      } catch (err) {
        if (gen === indexGeneration) {
          const message = err instanceof Error ? err.message : String(err);
          set((prev) => ({
            loadingSections: { ...prev.loadingSections, [section]: false },
            sectionErrors: { ...prev.sectionErrors, [section]: message },
          }));
        }
      } finally {
        if (inFlightSections.get(section) === sectionTask) {
          inFlightSections.delete(section);
        }
      }
    })();

    inFlightSections.set(section, sectionTask);
    return sectionTask;
  },

  initAtAppBoot: async () => {
    if (inFlightBoot) return inFlightBoot;
    if (get().bootStarted) return;
    set({ bootStarted: true });

    const run = (async () => {
      if (!isTauriRuntime()) {
        // Non-Tauri environment (tests or standalone web): try HTTP non-blockingly and dismiss boot gate.
        set({ bootGateActive: false });
        try {
          const st = await fetchStatusBackend();
          set({ status: st });
          if (st.ready) {
            await get().refreshIndex();
          }
        } catch {
          // Ignore in unit tests without backend.
        }
        return;
      }

      await ensureStatusListener();

      try {
        let st = await fetchStatusBackend();
        set({ status: st });

        // Wait briefly if Rust background prewarm is still finishing (normally < 15ms).
        let polls = 0;
        while (st.phase === 'checking' && polls < 40) {
          await new Promise((r) => setTimeout(r, 25));
          st = await fetchStatusBackend();
          set({ status: st });
          polls += 1;
        }

        // On Android cold start, init_mobile_paths may still be extracting embedded assets.
        // Defer cleanly instead of falling into an error state so ProductShell retries once pathsReady flips true.
        if (st.phase === 'checking' && !useHostReadinessStore.getState().pathsReady) {
          set({ bootStarted: false });
          return;
        }

        if (st.ready) {
          // Local cache HIT: load compact index (~10ms) and enter App immediately with ZERO inner loader!
          // Subsequent Chaldea updates are checked & downloaded via the Unified Background Update Center
          // so cellular/metered network policies are always respected.
          await get().refreshIndex();
          set({ bootGateActive: false });
          return;
        }

        if (userCancelledSync) return;

        // Local cache MISSING: keep user on App Startup Screen (unless already skipped) and download cleanly!
        // Even if the user dismissed the boot gate early, continue the ~5 MB download seamlessly in the background.
        if (!get().bootSkipped) {
          set({ bootGateActive: true });
        }
        await get().syncData({ force: false, mirrorCn: st.mirrorCn });
        if (get().status.ready) {
          if (!get().wikiIndex) {
            await get().refreshIndex();
          }
          if (get().bootGateActive) {
            set({ bootGateActive: false });
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPreHostReadyError(msg) && !useHostReadinessStore.getState().pathsReady) {
          set({ bootStarted: false });
          return;
        }
        if (userCancelledSync) return;
        set((prev) => ({
          status: {
            ...prev.status,
            phase: 'error',
            error: msg,
            detail: msg,
          },
        }));
      }
    })().finally(() => {
      inFlightBoot = null;
    });

    inFlightBoot = run;
    return run;
  },

  syncData: async (opts) => {
    const background = opts?.background === true;
    let mySeq = activeForegroundSyncSeq;
    if (background) {
      set((prev) => ({
        backgroundUpdating: true,
        status: {
          ...prev.status,
          error: null,
        },
      }));
    } else {
      userCancelledSync = false;
      mySeq = ++activeForegroundSyncSeq;
      set((prev) => ({
        status: {
          ...prev.status,
          error: null,
          ...(opts?.mirrorCn !== undefined ? { mirrorCn: opts.mirrorCn } : {}),
        },
      }));
    }
    try {
      await ensureStatusListener();
      const next = isTauriRuntime()
        ? await invoke<ChaldeaDataStatus>('chaldea_sync_data', {
            force: opts?.force ?? false,
            mirrorCn: opts?.mirrorCn ?? null,
          })
        : ((await (await fetch('/api/chaldea/sync', { method: 'POST' })).json()) as ChaldeaDataStatus);
      if (!background && mySeq !== activeForegroundSyncSeq) {
        return;
      }
      set({ status: next });
      if (next.ready) {
        const prevVersion = get().wikiIndex?.dataVersion ?? 0;
        if (!get().wikiIndex || next.dataVersion !== prevVersion || opts?.force) {
          await get().refreshIndex();
        }
        if (get().bootGateActive) {
          set({ bootGateActive: false });
        }
      }
    } catch (err) {
      if (!background && mySeq === activeForegroundSyncSeq) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPreHostReadyError(msg) && !useHostReadinessStore.getState().pathsReady) {
          set({ bootStarted: false });
          return;
        }
        set((prev) => ({
          status: {
            ...prev.status,
            phase: prev.status.hasCache ? 'ready' : 'error',
            error: msg,
            detail: msg,
          },
        }));
      } else if (background) {
        const msg = err instanceof Error ? err.message : String(err);
        set((prev) => ({
          status: {
            ...prev.status,
            phase: prev.status.hasCache ? 'ready' : 'error',
            error: msg,
            detail: msg,
          },
        }));
      }
    } finally {
      if (background) {
        set({ backgroundUpdating: false });
      }
    }
  },

  cancelSync: async () => {
    userCancelledSync = true;
    if (isTauriRuntime()) {
      await invoke('chaldea_cancel_sync').catch(() => {});
    }
  },

  clearCache: async () => {
    if (isTauriRuntime()) {
      const next = await invoke<ChaldeaDataStatus>('chaldea_clear_cache');
      indexGeneration += 1;
      inFlightSections.clear();
      clearChaldeaDetailCaches();
      set({
        status: next,
        wikiIndex: null,
        loadedSections: createEmptySectionMap(),
        loadingSections: createEmptySectionMap(),
        sectionErrors: createEmptySectionErrorMap(),
      });
    }
  },

  trimCaches: (opts) => trimChaldeaDetailCaches(opts?.keepPerCache ?? 0),

  skipBootDownload: (opts) => {
    if (opts?.cancel === true) {
      userCancelledSync = true;
      void get().cancelSync();
    }
    set({ bootSkipped: true, bootGateActive: false });
  },

  resetForTests: (overrides) => {
    inFlightBoot = null;
    inFlightIndexRefresh = null;
    inFlightSections.clear();
    indexGeneration += 1;
    statusListenerPending = null;
    activeForegroundSyncSeq = 0;
    userCancelledSync = false;
    const unlisten = statusUnlisten;
    statusUnlisten = null;
    if (unlisten) {
      try {
        void Promise.resolve(unlisten()).catch(() => {});
      } catch {
        // Ignore cleanup errors in mocked test environments.
      }
    }
    clearChaldeaDetailCaches();
    set({
      status: { ...DEFAULT_STATUS },
      wikiIndex: null,
      loadedSections: createEmptySectionMap(),
      loadingSections: createEmptySectionMap(),
      sectionErrors: createEmptySectionErrorMap(),
      bootGateActive: isTauriRuntime(),
      bootSkipped: false,
      bootStarted: false,
      backgroundUpdating: false,
      ...(overrides ?? {}),
    });
  },
}));
