import { invoke } from '@tauri-apps/api/core';
import { ensureChaldeaWarmup, getChaldeaWindow } from './chaldeaSettings';
import { chaldeaRegions, type ChaldeaRegion } from './chaldeaConfig';

export type CatalogKind = 'servant' | 'craftEssence' | 'commandCode' | 'item' | 'mysticCode' | 'quest' | 'skill';
export type SkillTargetMode =
  | 'none'
  | 'ally'
  | 'choice2'
  | 'choice3'
  | 'np_type_change'
  | 'transform'
  | 'order_change';
export type CatalogSkillHandEffect = 'owners' | 'colors' | 'usable' | 'crit_rates' | 'np_usable';
export interface CatalogSkillChoice {
  id: number;
  slot: number;
  name: string;
  strengthStatus: number;
  icon?: string | null;
  coolDown?: number[];
  detail?: string;
  targetMode?: SkillTargetMode;
  needsAlly?: boolean;
  choiceOptions?: string[];
  handEffects?: CatalogSkillHandEffect[];
  card?: number;
  ruby?: string;
  npType?: string;
  releasedInRegion?: boolean;
  isRegionDefault?: boolean;
}
export interface CatalogMysticCodeSkill {
  slot: number;
  id: number;
  name: string;
  icon: string | null;
  coolDown: number[];
  detail: string;
  targetMode: SkillTargetMode;
  needsAlly: boolean;
  isOrderChange: boolean;
  handEffects?: CatalogSkillHandEffect[];
}
export interface CatalogClassBoard { id: number; name: string; grand: boolean; squares: { id: number; name: string; level: number }[] }
export interface CatalogExtraPassive { id: number; name: string; events: string[]; minBond: number; hidden: boolean }
export interface CatalogAllowedExtraSkill { id: number; name: string; eventId: number; eventName: string; groupId: number }
export interface CatalogEntry {
  allowedExtraSkills?: CatalogAllowedExtraSkill[];
  extraPassives?: CatalogExtraPassive[];
  classBoards?: CatalogClassBoard[];
  id: number;
  name: string;
  originalName: string;
  translated: boolean;
  aliases: string[];
  icon: string | null;
  maxLevel?: number;
  skillType?: string;
  collectionNo?: number;
  transformId?: number;
  rarity?: number;
  cost?: number;
  classId?: number;
  classIcon?: string | null;
  cards?: number[];
  statusIcons?: string[];
  commandIcons?: string[];
  narrowFigure?: string | null;
  equipFace?: string | null;
  masterFace?: string | null;
  masterFaceMale?: string | null;
  masterFaceFemale?: string | null;
  masterFigure?: string | null;
  skills?: CatalogMysticCodeSkill[];
  category?: string;
  warId?: number;
  questType?: string;
  phases?: number[];
  phasesWithEnemies?: number[];
  skillChoices?: CatalogSkillChoice[];
  npChoices?: CatalogSkillChoice[];
}
export interface CatalogQuery {
  kind: CatalogKind;
  region: ChaldeaRegion;
  search?: string;
  filters?: Record<string, string | number>;
  offset?: number;
  limit?: number;
  ids?: number[];
}
export interface CatalogResult {
  kind: CatalogKind;
  region: ChaldeaRegion;
  dataVersion: number;
  entries: CatalogEntry[];
  total: number;
  offset: number;
  nextOffset: number | null;
  facets: Record<string, (string | number)[]>;
  missingIds: number[];
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown, min = 0): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const integers = (v: unknown): v is number[] => Array.isArray(v) && v.every(n => integer(n, 1));

const nullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string');
const nonNegIntegers = (v: unknown): v is number[] => Array.isArray(v) && v.every(n => integer(n, 0));
const skillTargetModes = new Set<string>(['none', 'ally', 'choice2', 'choice3', 'np_type_change', 'transform', 'order_change']);
const skillHandEffects = new Set<string>(['owners', 'colors', 'usable', 'crit_rates', 'np_usable']);
const isSkillHandEffects = (v: unknown): v is CatalogSkillHandEffect[] =>
  Array.isArray(v) && v.every(e => typeof e === 'string' && skillHandEffects.has(e));

export function validateCatalogResult(value: unknown, query: CatalogQuery): CatalogResult {
  if (!record(value) || value.kind !== query.kind || value.region !== query.region ||
      !chaldeaRegions.includes(value.region as ChaldeaRegion) || !integer(value.dataVersion, 1) ||
      !integer(value.total) || !integer(value.offset) ||
      !(value.nextOffset === null || integer(value.nextOffset, 1)) ||
      !integers(value.missingIds) || !record(value.facets) ||
      !Object.values(value.facets).every(values => Array.isArray(values) && values.every(v => typeof v === 'string' || integer(v))) ||
      !Array.isArray(value.entries) || value.entries.length > 100)
    throw new Error('invalid_catalog_result');
  const seen = new Set<number>();
  for (const row of value.entries) {
    if (!record(row) || !integer(row.id, 1) || seen.has(row.id) || typeof row.name !== 'string' ||
        typeof row.originalName !== 'string' || typeof row.translated !== 'boolean' ||
        !Array.isArray(row.aliases) || !row.aliases.every(a => typeof a === 'string') ||
        !nullableString(row.icon) ||
        ['maxLevel', 'collectionNo', 'rarity', 'cost', 'classId', 'warId', 'transformId'].some(key => key in row && !integer(row[key])) ||
        ['skillType', 'category', 'questType'].some(key => key in row && typeof row[key] !== 'string') ||
        ['classIcon', 'narrowFigure', 'equipFace', 'masterFace', 'masterFaceMale', 'masterFaceFemale', 'masterFigure'].some(key => key in row && !nullableString(row[key])) ||
        ['statusIcons', 'commandIcons'].some(key => key in row && !strings(row[key])) ||
        ('cards' in row && !nonNegIntegers(row.cards)) ||
        ['phases', 'phasesWithEnemies'].some(key => key in row && !integers(row[key])) ||
        ['skillChoices', 'npChoices'].some(key => key in row && (!Array.isArray(row[key]) ||
          !row[key].every(choice => record(choice) && integer(choice.id, 1) && integer(choice.slot, 1) &&
            typeof choice.name === 'string' && integer(choice.strengthStatus) &&
            (!('icon' in choice) || nullableString(choice.icon)) &&
            (!('coolDown' in choice) || nonNegIntegers(choice.coolDown)) &&
            (!('detail' in choice) || typeof choice.detail === 'string') &&
            (!('targetMode' in choice) || (typeof choice.targetMode === 'string' && skillTargetModes.has(choice.targetMode))) &&
            (!('needsAlly' in choice) || typeof choice.needsAlly === 'boolean') &&
            (!('choiceOptions' in choice) || strings(choice.choiceOptions)) &&
            (!('handEffects' in choice) || isSkillHandEffects(choice.handEffects)) &&
            (!('card' in choice) || integer(choice.card, 0)) &&
            (!('ruby' in choice) || typeof choice.ruby === 'string') &&
            (!('npType' in choice) || typeof choice.npType === 'string') &&
            (!('releasedInRegion' in choice) || typeof choice.releasedInRegion === 'boolean') &&
            (!('isRegionDefault' in choice) || typeof choice.isRegionDefault === 'boolean')))))
      throw new Error('invalid_catalog_entry');
    if ('skills' in row) {
      if (!Array.isArray(row.skills) || !row.skills.every(skill =>
        record(skill) && integer(skill.slot, 1) && integer(skill.id, 1) && typeof skill.name === 'string' &&
        nullableString(skill.icon) && nonNegIntegers(skill.coolDown) && typeof skill.detail === 'string' &&
        typeof skill.targetMode === 'string' && skillTargetModes.has(skill.targetMode) &&
        typeof skill.needsAlly === 'boolean' && typeof skill.isOrderChange === 'boolean' &&
        (!('handEffects' in skill) || isSkillHandEffects(skill.handEffects))))
        throw new Error('invalid_catalog_entry');
    }
    if ('allowedExtraSkills' in row) {
      if (!Array.isArray(row.allowedExtraSkills)) throw new Error('invalid_catalog_entry');
      const keys=new Set<string>();
      for(const skill of row.allowedExtraSkills) {
        if(!record(skill)||!integer(skill.id,1)||!integer(skill.eventId,1)||!integer(skill.groupId)||typeof skill.name!=='string'||typeof skill.eventName!=='string') throw new Error('invalid_catalog_entry');
        const key=`${skill.eventId}:${skill.id}`;
        if(keys.has(key)) throw new Error('invalid_catalog_entry');
        keys.add(key);
      }
    }
    if ('extraPassives' in row) {
      if (!Array.isArray(row.extraPassives)) throw new Error('invalid_catalog_entry');
      const ids=new Set<number>();
      for(const skill of row.extraPassives){
        if(!record(skill)||!integer(skill.id,1)||ids.has(skill.id)||typeof skill.name!=='string'||!integer(skill.minBond)||typeof skill.hidden!=='boolean'||!Array.isArray(skill.events)||!skill.events.every(e=>typeof e==='string'))throw new Error('invalid_catalog_entry');
        ids.add(skill.id);
      }
    }
    if ('classBoards' in row) {
      if (!Array.isArray(row.classBoards)) throw new Error('invalid_catalog_entry');
      const boardIds=new Set<number>();
      for (const board of row.classBoards) {
        if (!record(board) || !integer(board.id,1) || boardIds.has(board.id) || typeof board.name!=='string' || typeof board.grand!=='boolean' || !Array.isArray(board.squares)) throw new Error('invalid_catalog_entry');
        boardIds.add(board.id);const squareIds=new Set<number>();
        for (const square of board.squares) {
          if (!record(square) || !integer(square.id,1) || squareIds.has(square.id) || typeof square.name!=='string' || !integer(square.level)) throw new Error('invalid_catalog_entry');
          squareIds.add(square.id);
        }
      }
    }
    seen.add(row.id);
  }
  return structuredClone(value) as unknown as CatalogResult;
}

/**
 * Picks the active region's default skill or NP choice from a catalog choice list:
 * 1) Prefers choices marked `isRegionDefault === true` (highest `strengthStatus` if multiple).
 * 2) Otherwise filters to `releasedInRegion !== false` (when non-empty) and picks highest `strengthStatus`.
 * 3) Falls back to highest `strengthStatus` across all choices for backward-compatible fixtures.
 */
export function pickDefaultCatalogChoice(
  choices: readonly CatalogSkillChoice[],
): CatalogSkillChoice | null {
  if (choices.length === 0) return null;
  const regionDefaults = choices.filter((c) => c.isRegionDefault === true);
  if (regionDefaults.length > 0) {
    return [...regionDefaults].sort((a, b) => b.strengthStatus - a.strengthStatus)[0] ?? null;
  }
  const released = choices.filter((c) => c.releasedInRegion !== false);
  const pool = released.length > 0 ? released : choices;
  const normal = pool.filter((c) => c.slot < 90);
  const effective = normal.length > 0 ? normal : pool;
  return [...effective].sort((a, b) => b.strengthStatus - a.strengthStatus)[0] ?? null;
}

/**
 * Read-only catalog query.
 * Uses the Native Rust Chaldea Data Engine directly in Tauri/WebUI (~5-15ms, zero Flutter),
 * falling back to the same-origin postMessage bridge when a mock/iframe window is bound.
 */
export async function queryChaldeaCatalog(
  query: CatalogQuery,
  signal?: AbortSignal,
): Promise<CatalogResult> {
  if (signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }

  // Primary path: Native Rust Chaldea Engine on Tauri (Android + Desktop)
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && !getChaldeaWindow()) {
    const raw = await invoke<unknown>('chaldea_query_catalog', { query });
    if (signal?.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }
    return validateCatalogResult(raw, query);
  }

  // Legacy/Test postMessage path when a Chaldea iframe/mock window is bound
  if (getChaldeaWindow()) {
    return queryChaldeaCatalogViaBridge(query, signal);
  }

  // Standalone WebUI HTTP fallback
  try {
    const resp = await fetch('/api/chaldea/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
      signal,
    });
    if (resp.ok) {
      const raw = (await resp.json()) as unknown;
      return validateCatalogResult(raw, query);
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
  }

  return queryChaldeaCatalogViaBridge(query, signal);
}

function queryChaldeaCatalogViaBridge(
  query: CatalogQuery,
  signal?: AbortSignal,
): Promise<CatalogResult> {
  ensureChaldeaWarmup();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Cancelled', 'AbortError')); return; }
    const id = crypto.randomUUID();
    let target: Window | null = null;
    const origin = window.location.origin;
    const message = JSON.stringify({ type: 'fgaa.chaldea.catalog', version: 1, id, query });
    const cleanup = () => {
      clearInterval(retry); clearTimeout(timeout);
      window.removeEventListener('message', receive);
      signal?.removeEventListener('abort', abort);
    };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const abort = () => fail(new DOMException('Cancelled', 'AbortError'));
    const receive = (event: MessageEvent) => {
      if (!target || event.source !== target || event.origin !== origin ||
          typeof event.data !== 'string' || event.data.length > 1024 * 1024) return;
      let response;
      try { response = JSON.parse(event.data); } catch { return; }
      if (response?.type !== 'fgaa.chaldea.catalog.result' || response.version !== 1 || response.id !== id) return;
      cleanup();
      try {
        if (typeof response.error === 'string') throw new Error(response.error);
        resolve(validateCatalogResult(response.result, query));
      } catch (error) { reject(error); }
    };
    const send = () => {
      const current = getChaldeaWindow();
      if (target && target !== current) { fail(new Error('catalog_reloaded')); return; }
      target = current;
      target?.postMessage(message, origin);
    };
    const retry = setInterval(send, 1000);
    const timeout = setTimeout(() => fail(new Error('catalog_unavailable')), 30000);
    window.addEventListener('message', receive);
    signal?.addEventListener('abort', abort, { once: true });
    send();
  });
}
