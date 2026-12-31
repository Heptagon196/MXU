import type {
  TraitExprNode,
  WikiCeSummary,
  WikiCommandCodeSummary,
  WikiEnemySummary,
  WikiIndexPayload,
  WikiIndexSection,
  WikiItemSummary,
  WikiMysticCodeSummary,
  WikiServantSummary,
  WikiTraitCatalogEntry,
} from '../chaldea/chaldeaDataStore';
import {
  buildAdvancedTraitTransfer,
  EMPTY_SERVANT_PANEL_FILTERS,
  filterServants,
  sortServants,
  type ServantPanelFilters,
  type ServantSortKey,
} from '../chaldea/servantListLogic';
import {
  MAIN_CLASS_FILTER_ORDER,
  MOONCELL_ATTRIBUTE_OPTIONS,
  MOONCELL_GENDER_OPTIONS,
  MOONCELL_OTHER_TRAIT_OPTIONS,
  MOONCELL_PERSONALITY_OPTIONS,
  MOONCELL_POLICY_OPTIONS,
  battleTraitOptionLabel,
  ceCategoryLabel,
  classNameDisplay,
  itemCategoryLabel,
  matchesLocalizedEntityQuery,
  obtainLabel,
  pickLocalizedEntityName,
  type BattleTraitOption,
} from '../chaldea/wikiHelpers';
import {
  collectExprTraitIds,
  evaluateTraitExpr,
  formatTraitExprFormula,
  hasActiveTraitTerms,
  serializeTraitExprCompact,
} from '../chaldea/wikiTraitExpr';
import type { AccountSnapshotStore } from './accountSnapshot';
import { tai } from './aiLocaleText';
import { formatEntityMarkdownLink } from './fgaaDeepLinks';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';

export type WikiIndexLoadStatus = 'ok' | 'not_downloaded' | 'service_unavailable';

export interface WikiIndexProvider {
  ensureWikiIndex: (
    sections: readonly WikiIndexSection[],
    signal?: AbortSignal,
  ) => Promise<{
    index: WikiIndexPayload | null;
    status: WikiIndexLoadStatus;
    errorMessage?: string;
  }>;
}

export type WikiFilterTarget =
  | 'servant'
  | 'enemy'
  | 'craftEssence'
  | 'item'
  | 'mysticCode'
  | 'commandCode';

export type WikiTraitExprInput =
  | {
      kind?: 'term';
      traitId?: number;
      trait?: number | string;
      negated?: boolean;
      not?: boolean;
    }
  | {
      kind?: 'group';
      op: 'and' | 'or';
      negated?: boolean;
      not?: boolean;
      children: WikiTraitExprInput[];
    }
  | {
      not: WikiTraitExprInput;
    };

const ALL_MOONCELL_OPTION_GROUPS: ReadonlyArray<{
  category: 'gender' | 'alignment' | 'attribute' | 'trait';
  options: readonly BattleTraitOption[];
}> = [
  { category: 'gender', options: MOONCELL_GENDER_OPTIONS },
  { category: 'alignment', options: MOONCELL_POLICY_OPTIONS },
  { category: 'alignment', options: MOONCELL_PERSONALITY_OPTIONS },
  { category: 'attribute', options: MOONCELL_ATTRIBUTE_OPTIONS },
  { category: 'trait', options: MOONCELL_OTHER_TRAIT_OPTIONS },
];

const EXTRA_TRAIT_SYNONYMS: Readonly<Record<string, number>> = {
  // Gender
  male: 1,
  男: 1,
  男性: 1,
  female: 2,
  女: 2,
  女性: 2,
  unknown: 3,
  othergender: 3,
  性别不明: 3,
  无性别: 3,
  // Policy
  lawful: 300,
  秩序: 300,
  chaotic: 301,
  混沌: 301,
  neutral: 302,
  中立: 302,
  // Personality
  good: 303,
  善: 303,
  evil: 304,
  恶: 304,
  惡: 304,
  balanced: 305,
  中庸: 305,
  // Attribute
  sky: 200,
  heaven: 200,
  天: 200,
  天属性: 200,
  earth: 201,
  地: 201,
  地属性: 201,
  human: 202,
  man: 202,
  人: 202,
  人属性: 202,
  star: 203,
  星: 203,
  星属性: 203,
  beastattr: 204,
  兽属性: 204,
  獸屬性: 204,
  // Verified Mooncell / servantListLogic shortcuts
  eaimmune: -2008,
  ea不特攻: -2008,
  乖离剑不特攻: -2008,
  ea弱点除外: -2008,
  ea特攻: 2008,
  从者ea特攻: 2008,
  weaktoea: 2008,
  呆毛脸: 2007,
  阿爾托莉雅臉: 2007,
  龍: 2002,
  騎乘: 2009,
  猛獸: 2005,
  羅馬: 2004,
  亞瑟: 2010,
  所愛之人: 2012,
  希臘神話男性: 2114,
  人類的威脅: 1172,
  阿爾戈號相關: 2466,
  魔獸型: 2632,
  孩童: 2667,
  領域外生命: 2731,
  持有灵衣: 2780,
  持有靈衣之人: 2780,
  機械: 2781,
  圓桌騎士: 2795,
  神靈: 2797,
  童话: 2810,
  童話特性: 2810,
  獸科: 2821,
  泳装从者: 2838,
  夏日模式: 2838,
  新選組: 2839,
  櫻系列: 2925,
};

const CLASS_NAME_ALIASES: Readonly<Record<string, number>> = {
  saber: 1,
  剑: 1,
  劍: 1,
  剑阶: 1,
  archer: 2,
  弓: 2,
  弓阶: 2,
  lancer: 3,
  枪: 3,
  槍: 3,
  枪阶: 3,
  rider: 4,
  骑: 4,
  騎: 4,
  骑阶: 4,
  caster: 5,
  术: 5,
  術: 5,
  术阶: 5,
  assassin: 6,
  杀: 6,
  殺: 6,
  杀阶: 6,
  berserker: 7,
  狂: 7,
  狂阶: 7,
  shielder: 8,
  盾: 8,
  盾阶: 8,
  ruler: 9,
  裁: 9,
  尺: 9,
  裁定者: 9,
  尺阶: 9,
  alterego: 10,
  ae: 10,
  丑: 10,
  丑阶: 10,
  avenger: 11,
  仇: 11,
  仇阶: 11,
  复仇者: 11,
  mooncancer: 23,
  mc: 23,
  月: 23,
  月癌: 23,
  月阶: 23,
  foreigner: 25,
  降: 25,
  降临者: 25,
  降阶: 25,
  pretender: 28,
  伪: 28,
  偽: 28,
  伪阶: 28,
  欺骗者: 28,
  beast: 33,
  unbeast: 33,
  兽: 33,
  獸: 33,
  兽阶: 33,
};

const OBTAIN_ALIASES: Readonly<Record<string, string>> = {
  permanent: 'permanent',
  常驻: 'permanent',
  常駐: 'permanent',
  limited: 'limited',
  限定: 'limited',
  storylocked: 'storyLocked',
  story: 'storyLocked',
  剧情限定: 'storyLocked',
  劇情限定: 'storyLocked',
  欧证: 'storyLocked',
  eventreward: 'eventReward',
  welfare: 'eventReward',
  活动赠送: 'eventReward',
  活動贈送: 'eventReward',
  赠送: 'eventReward',
  活动从者: 'eventReward',
  friendpoint: 'friendPoint',
  fp: 'friendPoint',
  友情池: 'friendPoint',
  友情点: 'friendPoint',
  heroine: 'heroine',
  初始从者: 'heroine',
};

function normalizeLookupKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .replace(/^(?:场地|場地|特性|性别|性別|阵营|陣營|属性|屬性|职阶|職階)\s*[:：]\s*/i, '')
    .replace(/[\s·・•\-–—_（）()「」『』【】〔〕\[\]:：]+/g, '')
    .toLowerCase();
}

function toArrayParam(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function expandClassIds(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    let baseId: number | null = null;
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
      baseId = raw;
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) {
        baseId = Number(trimmed);
      } else {
        const key = normalizeLookupKey(trimmed);
        if (key in CLASS_NAME_ALIASES) {
          baseId = CLASS_NAME_ALIASES[key];
        } else {
          const found = MAIN_CLASS_FILTER_ORDER.find(
            (c) => normalizeLookupKey(c.name) === key || normalizeLookupKey(c.short) === key,
          );
          if (found) baseId = found.id;
        }
      }
    }
    if (baseId === null) continue;
    const entry = MAIN_CLASS_FILTER_ORDER.find((c) => c.id === baseId);
    if (entry?.matchIds) {
      for (const id of entry.matchIds) out.add(id);
    } else {
      out.add(baseId);
    }
  }
  return Array.from(out);
}

function normalizeNpCards(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    if (raw === 1 || raw === 2 || raw === 3) {
      out.add(raw);
      continue;
    }
    if (typeof raw === 'string') {
      const key = normalizeLookupKey(raw);
      if (key === '1' || key === 'a' || key === 'arts' || key === '蓝' || key === '藍' || key === '蓝卡' || key === '蓝宝具') {
        out.add(1);
      } else if (key === '2' || key === 'b' || key === 'buster' || key === '红' || key === '紅' || key === '红卡' || key === '红宝具') {
        out.add(2);
      } else if (key === '3' || key === 'q' || key === 'quick' || key === '绿' || key === '綠' || key === '绿卡' || key === '绿宝具') {
        out.add(3);
      }
    }
  }
  return Array.from(out);
}

function normalizeNpTypes(values: unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const key = normalizeLookupKey(raw);
    if (key === 'aoe' || key === 'all' || key === '群体' || key === '群體' || key === '全体' || key === '光炮') {
      out.add('aoe');
    } else if (key === 'st' || key === 'single' || key === '单体' || key === '單體') {
      out.add('st');
    } else if (key === 'support' || key === 'aux' || key === '辅助' || key === '輔助') {
      out.add('support');
    }
  }
  return Array.from(out);
}

function normalizeGenders(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    if (raw === 1 || raw === 2 || raw === 3) {
      out.add(raw);
      continue;
    }
    if (typeof raw === 'string') {
      const key = normalizeLookupKey(raw);
      if (key === '1' || key === 'male' || key === '男' || key === '男性') out.add(1);
      else if (key === '2' || key === 'female' || key === '女' || key === '女性') out.add(2);
      else if (
        key === '3' ||
        key === 'other' ||
        key === 'unknown' ||
        key === '其他' ||
        key === '无' ||
        key === '未知'
      ) {
        out.add(3);
      }
    }
  }
  return Array.from(out);
}

function normalizePolicies(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    if (raw === 300 || raw === 301 || raw === 302) {
      out.add(raw);
      continue;
    }
    if (typeof raw === 'string') {
      const key = normalizeLookupKey(raw);
      if (key === '300' || key === 'lawful' || key === '秩序') out.add(300);
      else if (key === '301' || key === 'chaotic' || key === '混沌') out.add(301);
      else if (key === '302' || key === 'neutral' || key === '中立') out.add(302);
    }
  }
  return Array.from(out);
}

function normalizePersonalities(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    if (raw === 303 || raw === 304 || raw === 305 || raw === -303) {
      out.add(raw);
      continue;
    }
    if (typeof raw === 'string') {
      const key = normalizeLookupKey(raw);
      if (key === '303' || key === 'good' || key === '善') out.add(303);
      else if (key === '304' || key === 'evil' || key === '恶' || key === '惡') out.add(304);
      else if (key === '305' || key === 'balanced' || key === '中庸') out.add(305);
      else if (
        key === '303other' ||
        key === 'other' ||
        key === 'otherpers' ||
        key === '其他' ||
        key === '狂' ||
        key === '夏' ||
        key === '花嫁'
      ) {
        out.add(-303);
      }
    }
  }
  return Array.from(out);
}

function normalizeAttributes(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    if (typeof raw === 'number' && raw >= 200 && raw <= 204) {
      out.add(raw);
      continue;
    }
    if (typeof raw === 'string') {
      const key = normalizeLookupKey(raw);
      if (key === '200' || key === 'sky' || key === 'heaven' || key === '天') out.add(200);
      else if (key === '201' || key === 'earth' || key === '地') out.add(201);
      else if (key === '202' || key === 'human' || key === 'man' || key === '人') out.add(202);
      else if (key === '203' || key === 'star' || key === '星') out.add(203);
      else if (key === '204' || key === 'beast' || key === '兽' || key === '獸') out.add(204);
    }
  }
  return Array.from(out);
}

function normalizeObtains(values: unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const key = normalizeLookupKey(raw);
    const mapped = OBTAIN_ALIASES[key] ?? raw.trim();
    if (mapped) out.add(mapped);
  }
  return Array.from(out);
}

function normalizeRarities(values: unknown[]): number[] {
  const out = new Set<number>();
  for (const raw of values) {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
    if (Number.isSafeInteger(n) && n >= 0 && n <= 5) {
      out.add(n);
    }
  }
  return Array.from(out);
}

function normalizeCeCategories(values: unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const key = normalizeLookupKey(raw);
    if (key === 'normal' || key === '常规' || key === '常规礼装') out.add('normal');
    else if (key === 'bond' || key === '羁绊' || key === '羁绊礼装') out.add('bond');
    else if (key === 'exp' || key === '经验' || key === '经验礼装') out.add('exp');
    else if (key === 'valentine' || key === '情人节' || key === '情人节礼装') out.add('valentine');
    else if (raw.trim()) out.add(raw.trim().toLowerCase());
  }
  return Array.from(out);
}

function normalizeItemCategories(values: unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const key = normalizeLookupKey(raw);
    if (key === 'material' || key === '素材' || key === '再临技能素材') out.add('material');
    else if (key === 'gem' || key === '技能石' || key === '辉石' || key === '魔石' || key === '秘石') out.add('gem');
    else if (key === 'piece' || key === '棋子' || key === '职阶棋子') out.add('piece');
    else if (key === 'currency' || key === '货币' || key === '回复') out.add('currency');
    else if (key === 'special' || key === '特殊' || key === '圣杯' || key === '结晶') out.add('special');
    else if (key === 'event' || key === '活动' || key === '活动道具') out.add('event');
    else if (key === 'coin' || key === '硬币' || key === '从者硬币') out.add('coin');
    else if (key === 'other' || key === '其他') out.add('other');
    else if (raw.trim()) out.add(raw.trim().toLowerCase());
  }
  return Array.from(out);
}

function buildTraitNameMap(traitCatalog: readonly WikiTraitCatalogEntry[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const grp of ALL_MOONCELL_OPTION_GROUPS) {
    for (const opt of grp.options) {
      if (opt.traitId > 0) {
        map.set(opt.traitId, battleTraitOptionLabel(opt));
      }
    }
  }
  map.set(2008, tai('wiki.traits.eaWeak', '从者(EA特攻)'));
  for (const entry of traitCatalog) {
    if (entry.id > 0 && entry.name.trim()) {
      map.set(entry.id, entry.name.trim());
    }
  }
  return map;
}

function specialTraitIdToNode(
  traitId: number,
  negated: boolean,
  traitNameMap: ReadonlyMap<number, string>,
): TraitExprNode {
  if (traitId === -2008) {
    return {
      kind: 'term',
      traitId: 2008,
      name: traitNameMap.get(2008) ?? '从者(EA特攻)',
      negated: !negated,
    };
  }
  if (traitId === -303) {
    return {
      kind: 'group',
      op: 'and',
      negated,
      children: [
        { kind: 'term', traitId: 303, name: traitNameMap.get(303) ?? '善', negated: true },
        { kind: 'term', traitId: 304, name: traitNameMap.get(304) ?? '恶', negated: true },
        { kind: 'term', traitId: 305, name: traitNameMap.get(305) ?? '中庸', negated: true },
      ],
    };
  }
  return {
    kind: 'term',
    traitId,
    name: traitNameMap.get(traitId) ?? `#${traitId}`,
    negated,
  };
}

interface TraitResolutionIssue {
  input: string;
  reason: 'not_found' | 'ambiguous';
  candidates: Array<{
    id: number;
    name: string;
    category: string;
    servantCount: number;
    enemyCount: number;
  }>;
}

function resolveSingleTrait(
  raw: number | string,
  negated: boolean,
  traitCatalog: readonly WikiTraitCatalogEntry[],
  traitNameMap: ReadonlyMap<number, string>,
): { ok: true; node: TraitExprNode } | { ok: false; issue: TraitResolutionIssue } {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw !== 0) {
    return { ok: true, node: specialTraitIdToNode(raw, negated, traitNameMap) };
  }
  const str = String(raw ?? '').trim();
  if (!str) {
    return { ok: false, issue: { input: str, reason: 'not_found', candidates: [] } };
  }
  if (/^-?\d+$/.test(str)) {
    const parsedId = Number(str);
    if (Number.isSafeInteger(parsedId) && parsedId !== 0) {
      return { ok: true, node: specialTraitIdToNode(parsedId, negated, traitNameMap) };
    }
  }

  const key = normalizeLookupKey(str);
  if (!key) {
    return { ok: false, issue: { input: str, reason: 'not_found', candidates: [] } };
  }

  // 1. Exact match in live traitCatalog (highest fidelity for canonical names & field traits)
  const exactCatalog = traitCatalog.filter((entry) => normalizeLookupKey(entry.name) === key);
  if (exactCatalog.length === 1) {
    return {
      ok: true,
      node: specialTraitIdToNode(exactCatalog[0].id, negated, traitNameMap),
    };
  }
  if (exactCatalog.length > 1) {
    // Prefer higher total entity count only if identical ID; otherwise report ambiguity cleanly.
    const uniqueIds = Array.from(new Set(exactCatalog.map((e) => e.id)));
    if (uniqueIds.length === 1) {
      return { ok: true, node: specialTraitIdToNode(uniqueIds[0], negated, traitNameMap) };
    }
    return {
      ok: false,
      issue: {
        input: str,
        reason: 'ambiguous',
        candidates: exactCatalog.slice(0, 10).map((e) => ({
          id: e.id,
          name: e.name,
          category: e.category,
          servantCount: e.servantCount,
          enemyCount: e.enemyCount,
        })),
      },
    };
  }

  // 2. Exact match in verified Mooncell option tables (key / default label / localized label)
  for (const grp of ALL_MOONCELL_OPTION_GROUPS) {
    for (const opt of grp.options) {
      if (
        normalizeLookupKey(opt.key) === key ||
        normalizeLookupKey(opt.label) === key ||
        normalizeLookupKey(battleTraitOptionLabel(opt)) === key
      ) {
        return { ok: true, node: specialTraitIdToNode(opt.traitId, negated, traitNameMap) };
      }
    }
  }

  // 3. Verified synonym table (multilingual aliases of verified IDs only)
  if (key in EXTRA_TRAIT_SYNONYMS) {
    return {
      ok: true,
      node: specialTraitIdToNode(EXTRA_TRAIT_SYNONYMS[key], negated, traitNameMap),
    };
  }

  // 4. Unambiguous substring match in live traitCatalog
  const partialMatches = traitCatalog.filter((entry) => normalizeLookupKey(entry.name).includes(key));
  if (partialMatches.length === 1) {
    return {
      ok: true,
      node: specialTraitIdToNode(partialMatches[0].id, negated, traitNameMap),
    };
  }
  if (partialMatches.length > 1) {
    return {
      ok: false,
      issue: {
        input: str,
        reason: 'ambiguous',
        candidates: partialMatches
          .sort((a, b) => b.servantCount + b.enemyCount - (a.servantCount + a.enemyCount))
          .slice(0, 10)
          .map((e) => ({
            id: e.id,
            name: e.name,
            category: e.category,
            servantCount: e.servantCount,
            enemyCount: e.enemyCount,
          })),
      },
    };
  }

  return {
    ok: false,
    issue: {
      input: str,
      reason: 'not_found',
      candidates: [],
    },
  };
}

function resolveTraitExprInput(
  input: unknown,
  traitCatalog: readonly WikiTraitCatalogEntry[],
  traitNameMap: ReadonlyMap<number, string>,
  issues: TraitResolutionIssue[],
  depth = 0,
): TraitExprNode | null {
  if (depth > 8 || input === null || input === undefined) return null;
  if (typeof input === 'number' || typeof input === 'string') {
    const res = resolveSingleTrait(input, false, traitCatalog, traitNameMap);
    if (res.ok) return res.node;
    issues.push(res.issue);
    return null;
  }
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;

  // Shorthand negation wrapper: { not: <subExpr> }
  if (obj.not && typeof obj.not === 'object') {
    const inner = resolveTraitExprInput(obj.not, traitCatalog, traitNameMap, issues, depth + 1);
    if (!inner) return null;
    return { ...inner, negated: !inner.negated };
  }

  const negated = Boolean(obj.negated ?? (typeof obj.not === 'boolean' ? obj.not : false));

  // Group node
  if (obj.kind === 'group' || Array.isArray(obj.children) || obj.op === 'and' || obj.op === 'or') {
    const op: 'and' | 'or' = obj.op === 'or' ? 'or' : 'and';
    const rawChildren = Array.isArray(obj.children) ? obj.children : [];
    const children: TraitExprNode[] = [];
    for (const child of rawChildren) {
      const resolved = resolveTraitExprInput(child, traitCatalog, traitNameMap, issues, depth + 1);
      if (resolved) children.push(resolved);
    }
    if (children.length === 0) return null;
    return {
      kind: 'group',
      op,
      negated,
      children,
    };
  }

  // Term node
  const rawTrait = obj.traitId ?? obj.trait ?? obj.id ?? obj.name;
  if (typeof rawTrait === 'number' || typeof rawTrait === 'string') {
    const res = resolveSingleTrait(rawTrait, negated, traitCatalog, traitNameMap);
    if (res.ok) return res.node;
    issues.push(res.issue);
    return null;
  }

  return null;
}

function matchEffectKeywords(text: string | undefined | null, effectQuery: string): boolean {
  const tokens = effectQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = (text ?? '').toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

function npCardName(card: number): 'Arts' | 'Buster' | 'Quick' | 'Unknown' {
  if (card === 1) return 'Arts';
  if (card === 2) return 'Buster';
  if (card === 3) return 'Quick';
  return 'Unknown';
}

function sortGenericByKey<
  T extends {
    id: number;
    collectionNo?: number;
    rarity?: number;
    atkMax?: number;
    hpMax?: number;
    cost?: number;
  },
>(list: readonly T[], sortBy: string, sortDesc: boolean): T[] {
  const dir = sortDesc ? -1 : 1;
  return [...list].sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'no') cmp = (a.collectionNo ?? a.id) - (b.collectionNo ?? b.id);
    else if (sortBy === 'rarity') cmp = (a.rarity ?? 0) - (b.rarity ?? 0);
    else if (sortBy === 'atk') cmp = (a.atkMax ?? 0) - (b.atkMax ?? 0);
    else if (sortBy === 'hp') cmp = (a.hpMax ?? 0) - (b.hpMax ?? 0);
    else if (sortBy === 'cost') cmp = (a.cost ?? 0) - (b.cost ?? 0);
    else cmp = a.id - b.id;
    if (cmp !== 0) return cmp * dir;
    return (a.id - b.id) * dir;
  });
}

function buildWikiTraitDeepLink(expr: TraitExprNode | null, formula: string): string | undefined {
  if (!expr || !hasActiveTraitTerms(expr)) return undefined;
  const compact = serializeTraitExprCompact(expr);
  if (!compact) return undefined;
  const params = new URLSearchParams();
  params.set('expr', compact);
  if (formula) {
    params.set('title', formula.length > 40 ? `${formula.slice(0, 40)}…` : formula);
  }
  return `fgaa://page/chaldea/traits?${params.toString()}`;
}

function sectionsNeededForTarget(target: WikiFilterTarget): WikiIndexSection[] {
  switch (target) {
    case 'servant':
      return ['core'];
    case 'enemy':
      return ['core', 'enemies'];
    case 'craftEssence':
      return ['core', 'craftEssences'];
    case 'item':
      return ['core', 'items'];
    case 'mysticCode':
    case 'commandCode':
      return ['core', 'misc'];
  }
}

export function registerWikiFilterTools(
  registry: HostToolRegistry,
  deps: {
    wikiIndexProvider?: WikiIndexProvider;
    snapshotStore: AccountSnapshotStore;
  },
): void {
  const loadWikiIndex = async (
    sections: readonly WikiIndexSection[],
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; index: WikiIndexPayload }
    | { ok: false; output: StructuredToolOutput }
  > => {
    if (!deps.wikiIndexProvider) {
      return {
        ok: false,
        output: {
          status: 'failed',
          summary: tai(
            'ai.tools.wiki.unavailable',
            'Chaldea 图鉴本地索引暂未就绪，请先在 Chaldea 页同步数据后重试',
          ),
          failureReason: 'WIKI_INDEX_UNAVAILABLE',
        },
      };
    }
    const res = await deps.wikiIndexProvider.ensureWikiIndex(sections, signal);
    if (res.status === 'ok' && res.index) {
      return { ok: true, index: res.index };
    }
    const reason =
      res.status === 'not_downloaded' ? 'CHALDEA_NOT_DOWNLOADED' : 'WIKI_INDEX_UNAVAILABLE';
    return {
      ok: false,
      output: {
        status: 'failed',
        summary:
          res.errorMessage ||
          (res.status === 'not_downloaded'
            ? tai(
                'ai.tools.gen.chaldeaNotDownloaded',
                'Chaldea 本地数据尚未下载，请先在 Chaldea 页完成数据同步',
              )
            : tai(
                'ai.tools.wiki.unavailable',
                'Chaldea 图鉴本地索引暂未就绪，请先在 Chaldea 页同步数据后重试',
              )),
        failureReason: reason,
      },
    };
  };

  registry.register({
    name: 'wiki.traits',
    label: tai('ai.tools.wiki.traitsLabel', '查询图鉴特性词表与特性 ID'),
    description:
      'Search and browse the local Chaldea Wiki trait catalog (class, gender, attribute, alignment, battle field traits, and combat traits) with exact trait IDs and servant/enemy counts. Use before wiki.filter when looking up unfamiliar or field trait IDs.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional substring to match trait name, category, Mooncell key, or numeric trait ID.',
        },
        category: {
          type: 'string',
          enum: ['all', 'class', 'gender', 'attribute', 'alignment', 'field', 'trait'],
          description: 'Filter traits by taxonomy category (e.g. "field" for battle field traits, "trait" for combat traits).',
        },
        limit: {
          type: 'number',
          description: 'Max trait entries to return (1..100, default 40).',
        },
      },
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const loaded = await loadWikiIndex(['core'], ctx.signal);
      if (!loaded.ok) return loaded.output;
      const idx = loaded.index;
      const catalog = idx.traitCatalog ?? [];
      const category = typeof params.category === 'string' ? params.category.trim() : 'all';
      const qRaw = typeof params.query === 'string' ? params.query.trim() : '';
      const qNorm = normalizeLookupKey(qRaw);
      const limit = Math.min(100, Math.max(1, Number(params.limit ?? 40) || 40));

      const filtered = catalog
        .filter((entry) => {
          if (category !== 'all' && entry.category !== category) return false;
          if (!qNorm) return true;
          return (
            normalizeLookupKey(entry.name).includes(qNorm) ||
            normalizeLookupKey(entry.category).includes(qNorm) ||
            String(entry.id).includes(qNorm)
          );
        })
        .sort((a, b) => {
          const aExact = qNorm && normalizeLookupKey(a.name) === qNorm ? 1 : 0;
          const bExact = qNorm && normalizeLookupKey(b.name) === qNorm ? 1 : 0;
          if (aExact !== bExact) return bExact - aExact;
          return b.servantCount + b.enemyCount - (a.servantCount + a.enemyCount) || a.id - b.id;
        });

      const mooncellShortcuts = ALL_MOONCELL_OPTION_GROUPS.flatMap((grp) =>
        grp.options
          .filter((opt) => {
            if (category !== 'all' && grp.category !== category) return false;
            if (!qNorm) return true;
            return (
              normalizeLookupKey(opt.label).includes(qNorm) ||
              normalizeLookupKey(opt.key).includes(qNorm) ||
              normalizeLookupKey(battleTraitOptionLabel(opt)).includes(qNorm) ||
              String(opt.traitId).includes(qNorm)
            );
          })
          .map((opt) => ({
            traitId: opt.traitId,
            key: opt.key,
            name: battleTraitOptionLabel(opt),
            category: grp.category,
          })),
      );

      const categoryCounts: Record<string, number> = {};
      for (const entry of catalog) {
        categoryCounts[entry.category] = (categoryCounts[entry.category] ?? 0) + 1;
      }

      const items = filtered.slice(0, limit).map((e) => ({
        id: e.id,
        name: e.name,
        category: e.category,
        servantCount: e.servantCount,
        enemyCount: e.enemyCount,
      }));

      return {
        status: 'ok',
        summary: tai(
          'ai.tools.wiki.traitsSummary',
          '图鉴特性词表匹配到 {{total}} 项（返回 {{shown}} 项，词表总计 {{catalogTotal}} 项）',
          {
            total: filtered.length,
            shown: items.length,
            catalogTotal: catalog.length,
          },
        ),
        data: {
          source: 'chaldea_wiki_index',
          dataVersion: idx.dataVersion,
          updatedUtc: idx.updatedUtc,
          query: qRaw || undefined,
          category,
          catalogTotal: catalog.length,
          categoryCounts,
          totalMatched: filtered.length,
          traits: items,
          ...(mooncellShortcuts.length > 0 ? { mooncellShortcuts: mooncellShortcuts.slice(0, 30) } : {}),
        },
      };
    },
  });

  registry.register({
    name: 'wiki.filter',
    label: tai('ai.tools.wiki.filterLabel', '图鉴高级筛选与特性反查'),
    description:
      'Run full Chaldea Wiki advanced filtering & boolean trait queries locally over servants, enemies, craft essences, items, mystic codes, or command codes. Supports rarity, class, NP color/scope, gender, alignment (policy/personality), sky/earth/human/star/beast attribute, obtain method, combat & field traits (AND/OR/NOT nested traitExpr, fieldRole: all/create/effect), CE/CC effect keywords, optional ownedOnly intersection with account snapshot, sorting, and pagination.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['servant', 'enemy', 'craftEssence', 'item', 'mysticCode', 'commandCode'],
          description: 'Entity type to filter (default "servant"). Use "enemy" for enemy trait reverse lookup.',
        },
        search: {
          type: 'string',
          description: 'Optional name, alias, collectionNo, or ID substring filter.',
        },
        effectQuery: {
          type: 'string',
          description: 'Keyword(s) (space-separated AND) matched against CE/CC skillBrief or Mystic Code skillNames.',
        },
        rarities: {
          type: 'array',
          items: { type: 'number' },
          description: 'Rarity filter (0..5), e.g. [5] or [4, 5].',
        },
        classes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Class filter (names or numeric ID strings such as "Saber", "剑", "Berserker", "Beast", "1").',
        },
        npCards: {
          type: 'array',
          items: { type: 'string' },
          description: 'NP card color filter: "arts"/"buster"/"quick", "蓝"/"红"/"绿", or "1"/"2"/"3".',
        },
        npTypes: {
          type: 'array',
          items: { type: 'string' },
          description: 'NP target scope filter: "aoe" (群体), "st" (单体), "support" (辅助).',
        },
        genders: {
          type: 'array',
          items: { type: 'string' },
          description: 'Gender filter: "male"/"female"/"other" or "1"/"2"/"3".',
        },
        policies: {
          type: 'array',
          items: { type: 'string' },
          description: 'Alignment policy filter: "lawful" (秩序), "neutral" (中立), "chaotic" (混沌), or "300"/"302"/"301".',
        },
        personalities: {
          type: 'array',
          items: { type: 'string' },
          description: 'Alignment personality filter: "good" (善), "balanced" (中庸), "evil" (恶), "other" (其他/"-303").',
        },
        attributes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Hidden attribute filter: "sky" (天), "earth" (地), "human" (人), "star" (星), "beast" (兽), or "200".."204".',
        },
        obtain: {
          type: 'array',
          items: { type: 'string' },
          description: 'Servant obtainability filter: "permanent" (常驻), "limited" (限定), "storyLocked" (剧情限定), "eventReward" (活动赠送), "friendPoint" (友情池).',
        },
        traits: {
          type: 'array',
          items: { type: 'string' },
          description: 'Trait names or numeric trait ID strings (e.g. ["龙", "神性"], ["EA不特攻"], ["2002", "2000"]). Combine via traitMode/traitInvert.',
        },
        traitMode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'How multiple `traits` combine: "all" (AND, default) or "any" (OR).',
        },
        traitInvert: {
          type: 'boolean',
          description: 'Negate the `traits` group match (default false).',
        },
        traitExpr: {
          type: 'object',
          description:
            'Advanced nested boolean trait expression AST: { kind: "group", op: "and"|"or", negated?: boolean, children: [...] } or { kind: "term", traitId?: number, trait?: number|string, negated?: boolean }.',
        },
        fieldRole: {
          type: 'string',
          enum: ['all', 'create', 'effect'],
          description: 'For battle field traits on servants: "all" (default), "create" (creates field), or "effect" (has effect triggered on field).',
        },
        ceCategories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Craft Essence category filter: "normal", "bond", "exp", "valentine".',
        },
        bondServantId: {
          type: 'number',
          description: 'Filter Bond Craft Essences belonging to a specific servant ID.',
        },
        costMin: { type: 'number', description: 'Minimum cost filter (servant or CE).' },
        costMax: { type: 'number', description: 'Maximum cost filter (servant or CE).' },
        itemCategories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Item category filter: "material", "gem", "piece", "currency", "special", "event", "coin", "other".',
        },
        ownedOnly: {
          type: 'boolean',
          description: 'When true, intersect servant or CE results with the current profile AccountSnapshot.',
        },
        requireMlb: {
          type: 'boolean',
          description: 'For craftEssence with ownedOnly=true, keep only confirmed MLB copies in AccountSnapshot.',
        },
        sortBy: {
          type: 'string',
          enum: ['no', 'rarity', 'atk', 'hp', 'cost', 'id'],
          description: 'Sort field (default "no").',
        },
        sortDir: {
          type: 'string',
          enum: ['asc', 'desc'],
          description: 'Sort direction (default "desc").',
        },
        offset: { type: 'number', description: 'Pagination offset (default 0).' },
        limit: { type: 'number', description: 'Page size (1..50, default 25).' },
      },
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const targetRaw = typeof params.target === 'string' ? params.target.trim() : 'servant';
      const target: WikiFilterTarget =
        targetRaw === 'enemy' ||
        targetRaw === 'craftEssence' ||
        targetRaw === 'item' ||
        targetRaw === 'mysticCode' ||
        targetRaw === 'commandCode'
          ? targetRaw
          : 'servant';

      const loaded = await loadWikiIndex(sectionsNeededForTarget(target), ctx.signal);
      if (!loaded.ok) return loaded.output;
      const idx = loaded.index;

      const search = typeof params.search === 'string' ? params.search.trim() : '';
      const effectQuery = typeof params.effectQuery === 'string' ? params.effectQuery.trim() : '';
      const rarities = normalizeRarities(toArrayParam(params.rarities));
      const classIds = expandClassIds(toArrayParam(params.classes));
      const npCards = normalizeNpCards(toArrayParam(params.npCards));
      const npTypes = normalizeNpTypes(toArrayParam(params.npTypes));
      const genders = normalizeGenders(toArrayParam(params.genders));
      const policies = normalizePolicies(toArrayParam(params.policies));
      const personalities = normalizePersonalities(toArrayParam(params.personalities));
      const attributes = normalizeAttributes(toArrayParam(params.attributes));
      const obtains = normalizeObtains(toArrayParam(params.obtain));
      const traitMode: 'all' | 'any' = params.traitMode === 'any' ? 'any' : 'all';
      const traitInvert = Boolean(params.traitInvert);
      const fieldRole: 'all' | 'create' | 'effect' =
        params.fieldRole === 'create' || params.fieldRole === 'effect' ? params.fieldRole : 'all';
      const ceCategories = normalizeCeCategories(toArrayParam(params.ceCategories));
      const itemCategories = normalizeItemCategories(toArrayParam(params.itemCategories));
      const bondServantId =
        typeof params.bondServantId === 'number' && Number.isSafeInteger(params.bondServantId)
          ? params.bondServantId
          : null;
      const costMin =
        typeof params.costMin === 'number' && Number.isFinite(params.costMin) ? params.costMin : null;
      const costMax =
        typeof params.costMax === 'number' && Number.isFinite(params.costMax) ? params.costMax : null;
      const ownedOnly = Boolean(params.ownedOnly);
      const requireMlb = Boolean(params.requireMlb);
      const sortBy =
        typeof params.sortBy === 'string' &&
        ['no', 'rarity', 'atk', 'hp', 'cost', 'id'].includes(params.sortBy)
          ? params.sortBy
          : 'no';
      const sortDesc = params.sortDir === 'asc' ? false : true;
      const offset = Math.max(0, Math.floor(Number(params.offset ?? 0) || 0));
      const limit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 25) || 25)));

      const traitCatalog = idx.traitCatalog ?? [];
      const traitNameMap = buildTraitNameMap(traitCatalog);
      const fieldTraitIdSet = new Set<number>(
        traitCatalog.filter((e) => e.category === 'field').map((e) => e.id),
      );

      // Resolve traits & traitExpr (for servant / enemy targets)
      const traitIssues: TraitResolutionIssue[] = [];
      const traitClauses: TraitExprNode[] = [];
      const rawTraits = toArrayParam(params.traits);
      if (rawTraits.length > 0) {
        const resolvedTerms: TraitExprNode[] = [];
        for (const t of rawTraits) {
          if (typeof t === 'number' || typeof t === 'string') {
            const res = resolveSingleTrait(t, false, traitCatalog, traitNameMap);
            if (res.ok) resolvedTerms.push(res.node);
            else traitIssues.push(res.issue);
          }
        }
        if (resolvedTerms.length === 1 && !traitInvert) {
          traitClauses.push(resolvedTerms[0]);
        } else if (resolvedTerms.length > 0) {
          traitClauses.push({
            kind: 'group',
            op: traitMode === 'any' ? 'or' : 'and',
            negated: traitInvert,
            children: resolvedTerms,
          });
        }
      }

      if (params.traitExpr !== undefined && params.traitExpr !== null) {
        const parsedExpr = resolveTraitExprInput(
          params.traitExpr,
          traitCatalog,
          traitNameMap,
          traitIssues,
        );
        if (parsedExpr) {
          traitClauses.push(parsedExpr);
        }
      }

      if (traitIssues.length > 0) {
        return {
          status: 'incomplete',
          summary: tai(
            'ai.tools.wiki.traitResolveFailed',
            '有 {{count}} 个特性未能唯一解析（{{names}}），请用 wiki.traits 查询精确特性 ID 后重试',
            {
              count: traitIssues.length,
              names: traitIssues.map((i) => i.input || '?').join('、'),
            },
          ),
          data: {
            source: 'chaldea_wiki_index',
            dataVersion: idx.dataVersion,
            unresolvedTraits: traitIssues,
          },
          missingFields: traitIssues.map((i) => `trait:${i.input}`),
          suggestedNext: ['wiki.traits'],
        };
      }

      const customTraitExpr: TraitExprNode | null =
        traitClauses.length === 0
          ? null
          : traitClauses.length === 1
            ? traitClauses[0]
            : { kind: 'group', op: 'and', negated: false, children: traitClauses };

      // ------------------------------------------------------------------
      // 1. SERVANT TARGET
      // ------------------------------------------------------------------
      if (target === 'servant') {
        const panel: ServantPanelFilters = {
          ...EMPTY_SERVANT_PANEL_FILTERS,
          npTypes,
          genders,
          policies,
          personalities,
          attributes,
        };

        // Reuse the canonical Chaldea Wiki filterServants() for playable filter, Mooncell panel, and search.
        let candidates: WikiServantSummary[] = filterServants(idx.servants, {
          search,
          quick: { rarity: null, classId: null, npCard: null },
          panel,
        });

        // Multi-select extensions (rarities, classes, npCards, obtain, cost)
        if (rarities.length > 0) {
          candidates = candidates.filter((s) => rarities.includes(s.rarity));
        }
        if (classIds.length > 0) {
          candidates = candidates.filter((s) => classIds.includes(s.classId));
        }
        if (npCards.length > 0) {
          candidates = candidates.filter((s) => npCards.includes(s.npCard));
        }
        if (obtains.length > 0) {
          candidates = candidates.filter((s) => {
            const tokens = (s.obtain ?? '')
              .split(',')
              .map((tok) => tok.trim().toLowerCase())
              .filter(Boolean);
            return obtains.some((want) => tokens.includes(want.toLowerCase()));
          });
        }
        if (costMin !== null) {
          candidates = candidates.filter((s) => s.cost >= costMin);
        }
        if (costMax !== null) {
          candidates = candidates.filter((s) => s.cost <= costMax);
        }

        // Owned-only intersection with current profile AccountSnapshot
        const snap = ownedOnly ? deps.snapshotStore.getOrCreate(ctx.scope) : null;
        const ownedServantIds = snap
          ? new Set(Object.values(snap.servants).map((entry) => entry.servantId))
          : null;
        const missingFields: string[] = [];
        if (ownedOnly && ownedServantIds) {
          if (ownedServantIds.size === 0) {
            missingFields.push('account:servants');
          }
          candidates = candidates.filter((s) => ownedServantIds.has(s.id));
        }

        // Evaluate custom boolean trait expression + fieldRole (matching WikiTraitFilterView)
        const referencedTraitIds = collectExprTraitIds(customTraitExpr);
        const referencedFieldIds = referencedTraitIds.filter((tid) => fieldTraitIdSet.has(tid));
        const hasFieldFilter = referencedFieldIds.length > 0;

        const evalServantExpr = (
          s: WikiServantSummary,
          role: 'all' | 'create' | 'effect',
        ): boolean => {
          if (!customTraitExpr || !hasActiveTraitTerms(customTraitExpr)) return true;
          const set = new Set<number>(s.traitIds ?? []);
          if (role === 'all' || role === 'create') {
            for (const fid of s.fieldCreateIds ?? []) set.add(fid);
          }
          if (role === 'all' || role === 'effect') {
            for (const fid of s.fieldEffectIds ?? []) set.add(fid);
          }
          return evaluateTraitExpr(customTraitExpr, set);
        };

        let fieldRoleBreakdown: { all: number; create: number; effect: number } | undefined;
        if (hasFieldFilter) {
          let all = 0;
          let create = 0;
          let effect = 0;
          for (const s of candidates) {
            if (evalServantExpr(s, 'all')) all += 1;
            if (evalServantExpr(s, 'create')) create += 1;
            if (evalServantExpr(s, 'effect')) effect += 1;
          }
          fieldRoleBreakdown = { all, create, effect };
        }

        if (customTraitExpr && hasActiveTraitTerms(customTraitExpr)) {
          const effectiveRole = hasFieldFilter ? fieldRole : 'all';
          candidates = candidates.filter((s) => evalServantExpr(s, effectiveRole));
        }

        // Sort (reuse Wiki sortServants for canonical keys, generic fallback for cost/id)
        const sorted: WikiServantSummary[] =
          sortBy === 'no' || sortBy === 'rarity' || sortBy === 'atk' || sortBy === 'hp'
            ? sortServants(candidates, sortBy as ServantSortKey, sortDesc)
            : sortGenericByKey(candidates, sortBy, sortDesc);

        const total = sorted.length;
        const page = sorted.slice(offset, offset + limit);
        const nextOffset = offset + limit < total ? offset + limit : null;

        // Build combined TraitExprNode for Wiki Trait Filter deep link
        const panelTransfer = buildAdvancedTraitTransfer({
          search: '',
          quick: { rarity: null, classId: null, npCard: null },
          panel,
        });
        const deepLinkClauses: TraitExprNode[] = [];
        if (panelTransfer.expr) deepLinkClauses.push(panelTransfer.expr);
        if (customTraitExpr && hasActiveTraitTerms(customTraitExpr)) {
          deepLinkClauses.push(customTraitExpr);
        }
        const combinedExpr: TraitExprNode | null =
          deepLinkClauses.length === 0
            ? null
            : deepLinkClauses.length === 1
              ? deepLinkClauses[0]
              : { kind: 'group', op: 'and', negated: false, children: deepLinkClauses };
        const appliedFormula = formatTraitExprFormula(combinedExpr);
        const wikiDeepLink =
          buildWikiTraitDeepLink(combinedExpr, appliedFormula) ??
          (search
            ? `fgaa://page/chaldea/servants?q=${encodeURIComponent(search)}`
            : 'fgaa://page/chaldea/servants');

        const items = page.map((s) => {
          const traitSet = new Set<number>(s.traitIds ?? []);
          const matchedTraits = referencedTraitIds
            .filter((tid) => traitSet.has(tid))
            .map((tid) => traitNameMap.get(tid) ?? `#${tid}`);
          const fieldCreate = hasFieldFilter
            ? (s.fieldCreateIds ?? [])
                .filter((fid) => referencedFieldIds.includes(fid))
                .map((fid) => traitNameMap.get(fid) ?? `#${fid}`)
            : [];
          const fieldEffect = hasFieldFilter
            ? (s.fieldEffectIds ?? [])
                .filter((fid) => referencedFieldIds.includes(fid))
                .map((fid) => traitNameMap.get(fid) ?? `#${fid}`)
            : [];
          const localizedName = pickLocalizedEntityName(s);
          const link = formatEntityMarkdownLink('servant', s.id, localizedName);
          return {
            id: s.id,
            collectionNo: s.collectionNo,
            name: localizedName,
            ...(link ? { link } : {}),
            ...(s.nameJp && s.nameJp !== localizedName ? { originalName: s.nameJp } : {}),
            classId: s.classId,
            className: classNameDisplay(s.className),
            rarity: s.rarity,
            cost: s.cost,
            npCard: npCardName(s.npCard),
            npType: s.npType,
            atkMax: s.atkMax,
            hpMax: s.hpMax,
            gender: s.gender,
            attribute: s.attribute,
            obtain: obtainLabel(s.obtain),
            ...(matchedTraits.length > 0 ? { matchedTraits } : {}),
            ...(fieldCreate.length > 0 ? { fieldCreate } : {}),
            ...(fieldEffect.length > 0 ? { fieldEffect } : {}),
            ...(ownedServantIds ? { owned: ownedServantIds.has(s.id) } : {}),
          };
        });

        return {
          status: missingFields.length > 0 ? 'incomplete' : 'ok',
          summary: tai(
            'ai.tools.wiki.filterServantsSummary',
            '图鉴从者筛选命中 {{total}} 位（当前返回第 {{from}}–{{to}} 位）{{formulaPart}}',
            {
              total,
              from: total === 0 ? 0 : offset + 1,
              to: offset + items.length,
              formulaPart: appliedFormula ? `；特性条件：${appliedFormula}` : '',
            },
          ),
          data: {
            source: 'chaldea_wiki_index',
            target: 'servant',
            dataVersion: idx.dataVersion,
            updatedUtc: idx.updatedUtc,
            total,
            offset,
            limit,
            nextOffset,
            ...(appliedFormula ? { appliedFormula } : {}),
            ...(hasFieldFilter ? { fieldRole, fieldRoleBreakdown } : {}),
            ...(ownedOnly
              ? { ownedOnly: true, ownedSnapshotCount: ownedServantIds?.size ?? 0 }
              : {}),
            wikiDeepLink,
            items,
          },
          ...(missingFields.length > 0 ? { missingFields } : {}),
        };
      }

      // ------------------------------------------------------------------
      // 2. ENEMY TARGET
      // ------------------------------------------------------------------
      if (target === 'enemy') {
        const allEnemies: WikiEnemySummary[] = idx.enemies ?? [];
        const q = search.toLowerCase();

        const enemyPanelClauses: TraitExprNode[] = [];
        if (genders.length > 0) {
          const gNodes = genders.map((tid) => specialTraitIdToNode(tid, false, traitNameMap));
          enemyPanelClauses.push(
            gNodes.length === 1
              ? gNodes[0]
              : { kind: 'group', op: 'or', negated: false, children: gNodes },
          );
        }
        if (attributes.length > 0) {
          const aNodes = attributes.map((tid) => specialTraitIdToNode(tid, false, traitNameMap));
          enemyPanelClauses.push(
            aNodes.length === 1
              ? aNodes[0]
              : { kind: 'group', op: 'or', negated: false, children: aNodes },
          );
        }
        if (customTraitExpr && hasActiveTraitTerms(customTraitExpr)) {
          enemyPanelClauses.push(customTraitExpr);
        }
        const combinedExpr: TraitExprNode | null =
          enemyPanelClauses.length === 0
            ? null
            : enemyPanelClauses.length === 1
              ? enemyPanelClauses[0]
              : { kind: 'group', op: 'and', negated: false, children: enemyPanelClauses };

        const filtered = allEnemies.filter((e) => {
          if (classIds.length > 0 && !classIds.includes(e.classId)) return false;
          if (combinedExpr && hasActiveTraitTerms(combinedExpr)) {
            const set = new Set<number>(e.traitIds ?? []);
            if (!evaluateTraitExpr(combinedExpr, set)) return false;
          }
          if (!q) return true;
          return (
            matchesLocalizedEntityQuery(e, q) ||
            String(e.id).includes(q) ||
            classNameDisplay(e.className).toLowerCase().includes(q)
          );
        });

        const sorted = sortGenericByKey(filtered, sortBy === 'no' ? 'id' : sortBy, sortDesc);
        const total = sorted.length;
        const page = sorted.slice(offset, offset + limit);
        const nextOffset = offset + limit < total ? offset + limit : null;
        const appliedFormula = formatTraitExprFormula(combinedExpr);
        const wikiDeepLink =
          buildWikiTraitDeepLink(combinedExpr, appliedFormula) ?? 'fgaa://page/chaldea/traits';
        const needsEnemySync = allEnemies.length <= 20;

        const items = page.map((e) => ({
          id: e.id,
          name: pickLocalizedEntityName(e),
          ...(e.nameJp && e.nameJp !== pickLocalizedEntityName(e) ? { originalName: e.nameJp } : {}),
          classId: e.classId,
          className: classNameDisplay(e.className),
          attribute: e.attribute,
          gender: e.gender,
          traits: (e.traitIds ?? [])
            .map((tid) => traitNameMap.get(tid))
            .filter((n): n is string => Boolean(n))
            .slice(0, 16),
        }));

        return {
          status: needsEnemySync && total === 0 ? 'incomplete' : 'ok',
          summary: tai(
            'ai.tools.wiki.filterEnemiesSummary',
            '图鉴敌人筛选命中 {{total}} 条（当前返回第 {{from}}–{{to}} 条）{{formulaPart}}',
            {
              total,
              from: total === 0 ? 0 : offset + 1,
              to: offset + items.length,
              formulaPart: appliedFormula ? `；特性条件：${appliedFormula}` : '',
            },
          ),
          data: {
            source: 'chaldea_wiki_index',
            target: 'enemy',
            dataVersion: idx.dataVersion,
            updatedUtc: idx.updatedUtc,
            enemyCatalogSize: allEnemies.length,
            ...(needsEnemySync ? { needsEnemySync: true } : {}),
            total,
            offset,
            limit,
            nextOffset,
            ...(appliedFormula ? { appliedFormula } : {}),
            wikiDeepLink,
            items,
          },
          ...(needsEnemySync ? { missingFields: ['wiki:enemies_sync'] } : {}),
        };
      }

      // ------------------------------------------------------------------
      // 3. CRAFT ESSENCE TARGET
      // ------------------------------------------------------------------
      if (target === 'craftEssence') {
        const q = search.toLowerCase();
        let candidates: WikiCeSummary[] = idx.craftEssences ?? [];
        if (rarities.length > 0) {
          candidates = candidates.filter((c) => rarities.includes(c.rarity));
        }
        if (ceCategories.length > 0) {
          candidates = candidates.filter((c) => ceCategories.includes(c.category));
        }
        if (bondServantId !== null) {
          candidates = candidates.filter((c) => c.bondSvtId === bondServantId);
        }
        if (costMin !== null) {
          candidates = candidates.filter((c) => c.cost >= costMin);
        }
        if (costMax !== null) {
          candidates = candidates.filter((c) => c.cost <= costMax);
        }
        if (effectQuery) {
          candidates = candidates.filter((c) => matchEffectKeywords(c.skillBrief, effectQuery));
        }
        if (q) {
          candidates = candidates.filter(
            (c) =>
              matchesLocalizedEntityQuery(c, q) ||
              (c.skillBrief ?? '').toLowerCase().includes(q) ||
              String(c.collectionNo).includes(q) ||
              String(c.id).includes(q),
          );
        }

        const snap = ownedOnly ? deps.snapshotStore.getOrCreate(ctx.scope) : null;
        const missingFields: string[] = [];
        const ownedCeMap = new Map<number, { count: number; mlb: boolean }>();
        if (snap) {
          for (const rec of Object.values(snap.craftEssences)) {
            const prev = ownedCeMap.get(rec.ceId);
            const mlb = Boolean(rec.mlb || prev?.mlb);
            ownedCeMap.set(rec.ceId, { count: (prev?.count ?? 0) + rec.count, mlb });
          }
          if (ownedCeMap.size === 0) {
            missingFields.push('account:craftEssences');
          }
          candidates = candidates.filter((c) => {
            const owned = ownedCeMap.get(c.id);
            if (!owned) return false;
            if (requireMlb && !owned.mlb) return false;
            return true;
          });
        }

        const sorted = sortGenericByKey(candidates, sortBy, sortDesc);
        const total = sorted.length;
        const page = sorted.slice(offset, offset + limit);
        const nextOffset = offset + limit < total ? offset + limit : null;
        const wikiDeepLink = search
          ? `fgaa://page/chaldea/craftEssences?q=${encodeURIComponent(search)}`
          : 'fgaa://page/chaldea/craftEssences';

        const items = page.map((c) => {
          const localizedName = pickLocalizedEntityName(c);
          const link = formatEntityMarkdownLink('craftEssence', c.id, localizedName);
          return {
            id: c.id,
            collectionNo: c.collectionNo,
            name: localizedName,
            ...(link ? { link } : {}),
            rarity: c.rarity,
            cost: c.cost,
            category: c.category,
            categoryLabel: ceCategoryLabel(c.category),
            atkMax: c.atkMax,
            hpMax: c.hpMax,
            ...(c.bondSvtId ? { bondServantId: c.bondSvtId } : {}),
            skillBrief: c.skillBrief,
            ...(ownedOnly ? { owned: ownedCeMap.get(c.id) ?? null } : {}),
          };
        });

        return {
          status: missingFields.length > 0 ? 'incomplete' : 'ok',
          summary: tai(
            'ai.tools.wiki.filterCesSummary',
            '图鉴礼装筛选命中 {{total}} 张（当前返回第 {{from}}–{{to}} 张）',
            {
              total,
              from: total === 0 ? 0 : offset + 1,
              to: offset + items.length,
            },
          ),
          data: {
            source: 'chaldea_wiki_index',
            target: 'craftEssence',
            dataVersion: idx.dataVersion,
            updatedUtc: idx.updatedUtc,
            total,
            offset,
            limit,
            nextOffset,
            ...(ownedOnly ? { ownedOnly: true, requireMlb } : {}),
            wikiDeepLink,
            items,
          },
          ...(missingFields.length > 0 ? { missingFields } : {}),
        };
      }

      // ------------------------------------------------------------------
      // 4. ITEM TARGET
      // ------------------------------------------------------------------
      if (target === 'item') {
        const q = search.toLowerCase();
        let candidates: WikiItemSummary[] = idx.items ?? [];
        if (rarities.length > 0) {
          candidates = candidates.filter((it) => rarities.includes(it.rarity));
        }
        if (itemCategories.length > 0) {
          candidates = candidates.filter((it) => itemCategories.includes(it.category));
        }
        if (q) {
          candidates = candidates.filter(
            (it) =>
              matchesLocalizedEntityQuery(it, q) ||
              (it.detail ?? '').toLowerCase().includes(q) ||
              String(it.id).includes(q),
          );
        }

        const sorted = [...candidates].sort((a, b) => {
          if (sortBy === 'rarity') {
            const cmp = (a.rarity - b.rarity) * (sortDesc ? -1 : 1);
            if (cmp !== 0) return cmp;
          }
          if (sortBy === 'id') {
            return (a.id - b.id) * (sortDesc ? -1 : 1);
          }
          return (a.priority - b.priority) * (sortDesc ? 1 : -1) || a.id - b.id;
        });

        const total = sorted.length;
        const page = sorted.slice(offset, offset + limit);
        const nextOffset = offset + limit < total ? offset + limit : null;
        const wikiDeepLink = search
          ? `fgaa://page/chaldea/items?q=${encodeURIComponent(search)}`
          : 'fgaa://page/chaldea/items';

        const items = page.map((it) => {
          const localizedName = pickLocalizedEntityName(it);
          const link = formatEntityMarkdownLink('item', it.id, localizedName);
          return {
            id: it.id,
            name: localizedName,
            ...(link ? { link } : {}),
            rarity: it.rarity,
            category: it.category,
            categoryLabel: itemCategoryLabel(it.category),
            ...(it.detail ? { detail: it.detail.slice(0, 120) } : {}),
          };
        });

        return {
          status: 'ok',
          summary: tai(
            'ai.tools.wiki.filterItemsSummary',
            '图鉴素材/道具筛选命中 {{total}} 项（当前返回第 {{from}}–{{to}} 项）',
            {
              total,
              from: total === 0 ? 0 : offset + 1,
              to: offset + items.length,
            },
          ),
          data: {
            source: 'chaldea_wiki_index',
            target: 'item',
            dataVersion: idx.dataVersion,
            updatedUtc: idx.updatedUtc,
            total,
            offset,
            limit,
            nextOffset,
            wikiDeepLink,
            items,
          },
        };
      }

      // ------------------------------------------------------------------
      // 5. MYSTIC CODE TARGET
      // ------------------------------------------------------------------
      if (target === 'mysticCode') {
        const q = search.toLowerCase();
        let candidates: WikiMysticCodeSummary[] = idx.mysticCodes ?? [];
        if (effectQuery) {
          candidates = candidates.filter((mc) =>
            matchEffectKeywords((mc.skillNames ?? []).join(' '), effectQuery),
          );
        }
        if (q) {
          candidates = candidates.filter(
            (mc) =>
              matchesLocalizedEntityQuery(mc, q) ||
              (mc.skillNames ?? []).some((sn) => sn.toLowerCase().includes(q)) ||
              String(mc.id).includes(q),
          );
        }
        const sorted = sortGenericByKey(candidates, 'id', sortDesc);
        const total = sorted.length;
        const page = sorted.slice(offset, offset + limit);
        const nextOffset = offset + limit < total ? offset + limit : null;
        const wikiDeepLink = search
          ? `fgaa://page/chaldea/mysticCodes?q=${encodeURIComponent(search)}`
          : 'fgaa://page/chaldea/mysticCodes';

        const items = page.map((mc) => {
          const localizedName = pickLocalizedEntityName(mc);
          const link = formatEntityMarkdownLink('mysticCode', mc.id, localizedName);
          return {
            id: mc.id,
            name: localizedName,
            ...(link ? { link } : {}),
            skillNames: mc.skillNames,
          };
        });

        return {
          status: 'ok',
          summary: tai(
            'ai.tools.wiki.filterMcsSummary',
            '图鉴御主礼装筛选命中 {{total}} 件（当前返回第 {{from}}–{{to}} 件）',
            {
              total,
              from: total === 0 ? 0 : offset + 1,
              to: offset + items.length,
            },
          ),
          data: {
            source: 'chaldea_wiki_index',
            target: 'mysticCode',
            dataVersion: idx.dataVersion,
            updatedUtc: idx.updatedUtc,
            total,
            offset,
            limit,
            nextOffset,
            wikiDeepLink,
            items,
          },
        };
      }

      // ------------------------------------------------------------------
      // 6. COMMAND CODE TARGET
      // ------------------------------------------------------------------
      const q = search.toLowerCase();
      let candidates: WikiCommandCodeSummary[] = idx.commandCodes ?? [];
      if (rarities.length > 0) {
        candidates = candidates.filter((cc) => rarities.includes(cc.rarity));
      }
      if (effectQuery) {
        candidates = candidates.filter((cc) => matchEffectKeywords(cc.skillBrief, effectQuery));
      }
      if (q) {
        candidates = candidates.filter(
          (cc) =>
            matchesLocalizedEntityQuery(cc, q) ||
            (cc.skillBrief ?? '').toLowerCase().includes(q) ||
            String(cc.collectionNo).includes(q) ||
            String(cc.id).includes(q),
        );
      }
      const sorted = sortGenericByKey(candidates, sortBy, sortDesc);
      const total = sorted.length;
      const page = sorted.slice(offset, offset + limit);
      const nextOffset = offset + limit < total ? offset + limit : null;
      const wikiDeepLink = search
        ? `fgaa://page/chaldea/commandCodes?q=${encodeURIComponent(search)}`
        : 'fgaa://page/chaldea/commandCodes';

      const items = page.map((cc) => {
        const localizedName = pickLocalizedEntityName(cc);
        const link = formatEntityMarkdownLink('commandCode', cc.id, localizedName);
        return {
          id: cc.id,
          collectionNo: cc.collectionNo,
          name: localizedName,
          ...(link ? { link } : {}),
          rarity: cc.rarity,
          skillBrief: cc.skillBrief,
        };
      });

      return {
        status: 'ok',
        summary: tai(
          'ai.tools.wiki.filterCcsSummary',
          '图鉴指令纹章筛选命中 {{total}} 枚（当前返回第 {{from}}–{{to}} 枚）',
          {
            total,
            from: total === 0 ? 0 : offset + 1,
            to: offset + items.length,
          },
        ),
        data: {
          source: 'chaldea_wiki_index',
          target: 'commandCode',
          dataVersion: idx.dataVersion,
          updatedUtc: idx.updatedUtc,
          total,
          offset,
          limit,
          nextOffset,
          wikiDeepLink,
          items,
        },
      };
    },
  });
}
