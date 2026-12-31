import type {
  WikiCeSummary,
  WikiIndexPayload,
  WikiItemSummary,
  WikiServantSummary,
} from '../chaldea/chaldeaDataStore';
import { pickLocalizedEntityName } from '../chaldea/wikiHelpers';

/**
 * Extended normalizer for scanned OCR names: strips all CJK/ASCII bracket variants
 * (including mismatched OCR pairs like `兽之足迹【剑士]` vs `兽之足迹【剑士】` / `〔剑士〕`),
 * dots, dashes, punctuation, and whitespace before matching against `wikiIndex`.
 */
function normalizeScanCompareName(name?: string | null): string {
  if (!name) return '';
  return name
    .normalize('NFKC')
    .replace(/[\s\u3000·・•\-–—_（）()「」『』【】\[\]〔〕〈〉《》<>｛｝{}:：/／,，.。]+/g, '')
    .toLowerCase();
}

/**
 * Official Bilibili FGO CN item renames that differ from Chaldea/Atlas standard `nameCn`
 * (e.g. Assassin `杀` -> `暗`, Evil Bone `凶骨` -> `祸骨`, Bloodstone Tear `血之泪石` -> `绯之泪石`).
 */
const BILIBILI_CN_ITEM_ALIASES: Readonly<
  Record<string, { canonicalName: string; itemId?: number }>
> = {
  暗之辉石: { canonicalName: '杀之辉石', itemId: 6006 },
  暗之輝石: { canonicalName: '杀之辉石', itemId: 6006 },
  暗之魔石: { canonicalName: '杀之魔石', itemId: 6106 },
  暗之秘石: { canonicalName: '杀之秘石', itemId: 6206 },
  暗阶银棋: { canonicalName: '杀阶银棋', itemId: 7006 },
  暗階銀棋: { canonicalName: '杀阶银棋', itemId: 7006 },
  暗阶金像: { canonicalName: '杀阶金像', itemId: 7106 },
  暗階金像: { canonicalName: '杀阶金像', itemId: 7106 },
  祸骨: { canonicalName: '凶骨', itemId: 6516 },
  禍骨: { canonicalName: '凶骨', itemId: 6516 },
  绯之泪石: { canonicalName: '血之泪石', itemId: 6520 },
  緋之淚石: { canonicalName: '血之泪石', itemId: 6520 },
  蛮神心核: { canonicalName: '蛮神心脏', itemId: 6517 },
  蠻神心核: { canonicalName: '蛮神心脏', itemId: 6517 },
};

/**
 * Bilibili FGO CN class labels inside class-tagged items (e.g. `兽之足迹【剑士】`, `星冠结晶【暗匿者】`,
 * `回归沙漏【特殊职阶Ⅰ】`) mapped to the canonical Chaldea normalized class suffix (`saber`..`额外职阶ii`).
 */
const BILIBILI_CN_CLASS_SUFFIX_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/剑士$|劍士$|剑阶$|劍階$/, 'saber'],
  [/弓兵$|弓阶$|弓階$/, 'archer'],
  [/枪兵$|槍兵$|枪阶$|槍階$/, 'lancer'],
  [/骑兵$|騎兵$|骑阶$|騎階$/, 'rider'],
  [/魔术师$|魔術師$|术阶$|術階$/, 'caster'],
  [/暗匿者$|杀阶$|殺階$/, 'assassin'],
  [/狂战士$|狂戰士$|狂阶$|狂階$/, 'berserker'],
  [/(?:特殊职阶|特殊職階|额外职阶|額外職階|extra)(?:ii|2)$/, '额外职阶ii'],
  [/(?:特殊职阶|特殊職階|额外职阶|額外職階|extra)(?:i|1)$/, '额外职阶i'],
];

function rewriteBilibiliClassSuffix(normQuery: string): string | null {
  for (const [pattern, replacement] of BILIBILI_CN_CLASS_SUFFIX_MAP) {
    if (pattern.test(normQuery)) {
      const rewritten = normQuery.replace(pattern, replacement);
      if (rewritten !== normQuery) return rewritten;
    }
  }
  return null;
}

export type AccountScanCatalogIndex = Pick<
  WikiIndexPayload,
  'servants' | 'craftEssences' | 'items'
>;

export interface ResolvedMaterialMatch {
  itemId: string;
  displayName: string;
  matchType: 'id' | 'exact' | 'fuzzy_ocr' | 'qp';
  correctedFrom?: string;
  item?: WikiItemSummary;
}

export interface ResolvedServantMatch {
  servantId: number;
  displayName: string;
  matchType: 'id' | 'exact';
  servant: WikiServantSummary;
}

export interface ResolvedCraftEssenceMatch {
  ceId: number;
  displayName: string;
  matchType: 'id' | 'exact';
  craftEssence: WikiCeSummary;
}

/**
 * Bidirectional single-character visual OCR confusion pairs frequently seen in FGO CN/TW/JP
 * PaddleOCR output (e.g. `木之辉石` -> `术之辉石`, `英雄之正` -> `英雄之证`, `混沌之八` -> `混沌之爪`).
 * Used strictly as a tie-breaker or guard when edit distance == 1 against `wikiIndex.items`.
 */
const OCR_VISUAL_CONFUSION_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['木', '术'],
  ['木', '術'],
  ['木', '本'],
  ['木', '禾'],
  ['未', '末'],
  ['未', '术'],
  ['末', '术'],
  ['剑', '创'],
  ['剑', '险'],
  ['剑', '检'],
  ['剑', '敛'],
  ['剑', '剂'],
  ['剑', '划'],
  ['剑', '刻'],
  ['劍', '創'],
  ['弓', '引'],
  ['弓', '弘'],
  ['弓', '巧'],
  ['弓', '亏'],
  ['弓', '弯'],
  ['枪', '抢'],
  ['枪', '苍'],
  ['枪', '仓'],
  ['枪', '舱'],
  ['枪', '抡'],
  ['槍', '搶'],
  ['骑', '奇'],
  ['骑', '倚'],
  ['骑', '崎'],
  ['骑', '寄'],
  ['骑', '椅'],
  ['骑', '琦'],
  ['騎', '奇'],
  ['杀', '杂'],
  ['杀', '茶'],
  ['杀', '刹'],
  ['杀', '条'],
  ['杀', '朵'],
  ['狂', '旺'],
  ['狂', '往'],
  ['狂', '汪'],
  ['狂', '枉'],
  ['狂', '王'],
  ['狂', '匡'],
  ['狂', '逛'],
  ['辉', '挥'],
  ['辉', '浑'],
  ['辉', '晖'],
  ['辉', '军'],
  ['輝', '揮'],
  ['魔', '磨'],
  ['魔', '麻'],
  ['魔', '靡'],
  ['秘', '密'],
  ['秘', '泌'],
  ['秘', '必'],
  ['石', '右'],
  ['石', '后'],
  ['石', '古'],
  ['石', '百'],
  ['棋', '旗'],
  ['棋', '期'],
  ['棋', '其'],
  ['棋', '基'],
  ['像', '象'],
  ['像', '橡'],
  ['像', '缘'],
  ['爪', '瓜'],
  ['爪', '八'],
  ['爪', '入'],
  ['爪', '人'],
  ['证', '正'],
  ['证', '征'],
  ['证', '症'],
  ['證', '正'],
  ['牙', '矛'],
  ['牙', '穿'],
  ['牙', '乐'],
  ['骨', '滑'],
  ['骨', '肯'],
  ['骨', '胃'],
  ['尘', '尖'],
  ['尘', '小'],
  ['塵', '鹿'],
  ['锁', '销'],
  ['锁', '镇'],
  ['镜', '境'],
  ['镜', '竟'],
  ['钢', '铜'],
  ['钢', '刚'],
  ['钢', '网'],
  ['铁', '秩'],
  ['银', '很'],
  ['银', '根'],
  ['金', '全'],
  ['金', '余'],
  ['泪', '汨'],
  ['泪', '泊'],
  ['泪', '酒'],
  ['泪', '油'],
  ['泪', '泣'],
  ['鳞', '麟'],
  ['鳞', '磷'],
  ['核', '树'],
  ['核', '孩'],
  ['核', '该'],
  ['髓', '随'],
  ['髓', '堕'],
  ['壳', '売'],
  ['壳', '亮'],
  ['壳', '尧'],
  ['羽', '习'],
  ['羽', '扇'],
  ['毛', '手'],
  ['毛', '屯'],
  ['针', '钉'],
  ['针', '计'],
  ['铃', '铭'],
  ['铃', '邻'],
  ['铃', '领'],
  ['火', '灭'],
  ['灰', '炭'],
  ['冰', '水'],
  ['冰', '永'],
  ['卵', '印'],
  ['卵', '即'],
  ['冠', '寇'],
  ['冠', '完'],
  ['瓣', '辩'],
  ['瓣', '辨'],
  ['花', '化'],
  ['贝', '见'],
  ['贝', '具'],
  ['星', '皇'],
  ['星', '呈'],
  ['日', '曰'],
  ['日', '目'],
  ['己', '已'],
  ['己', '巳'],
  ['土', '士'],
  ['大', '太'],
  ['大', '犬'],
  ['刃', '刀'],
  ['刃', '忍'],
  ['书', '画'],
  ['页', '贝'],
  ['页', '顶'],
  ['灯', '打'],
  ['灯', '订'],
  ['线', '钱'],
  ['线', '浅'],
  ['丝', '丛'],
  ['药', '约'],
  ['药', '芍'],
  ['胆', '但'],
  ['胆', '担'],
  ['心', '必'],
  ['根', '很'],
  ['根', '恨'],
  ['酒', '洒'],
  ['神', '伸'],
  ['神', '袖'],
  ['鬼', '魂'],
  ['鬼', '魅'],
  ['圣', '坚'],
  ['杯', '坏'],
  ['杯', '怀'],
  ['结', '洁'],
  ['晶', '品'],
  ['晶', '昌'],
  ['果', '里'],
  ['果', '巢'],
  ['实', '买'],
  ['种', '冲'],
  ['种', '钟'],
  ['轮', '论'],
  ['轮', '伦'],
  ['齿', '出'],
  ['炉', '护'],
  ['炉', '户'],
  ['眼', '眠'],
  ['眼', '银'],
  ['玉', '王'],
  ['玉', '主'],
  ['宝', '实'],
  ['角', '用'],
  ['蹄', '啼'],
  ['毒', '每'],
  ['胎', '抬'],
  ['胎', '始'],
  ['脂', '指'],
  ['脂', '旨'],
  ['液', '夜'],
  ['液', '腋'],
  ['光', '先'],
  ['极', '级'],
  ['极', '吸'],
  ['暗', '音'],
  ['晓', '浇'],
  ['晓', '烧'],
  ['龙', '尤'],
  ['龙', '宠'],
  ['龍', '寵'],
  ['凤', '风'],
  ['鳳', '風'],
  ['血', '皿'],
  ['之', '乏'],
  ['之', '芝'],
];

const OCR_CONFUSION_SET = (() => {
  const map = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    let setA = map.get(a);
    if (!setA) {
      setA = new Set<string>();
      map.set(a, setA);
    }
    setA.add(b);
  };
  for (const [a, b] of OCR_VISUAL_CONFUSION_PAIRS) {
    add(a, b);
    add(b, a);
  }
  return map;
})();

function areVisuallyConfusableChars(a: string, b: string): boolean {
  if (a === b) return true;
  return Boolean(OCR_CONFUSION_SET.get(a)?.has(b));
}

function editDistanceAtMostOne(a: string, b: string): {
  dist: number;
  substitutedPair?: [string, string];
} {
  if (a === b) return { dist: 0 };
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return { dist: 2 };

  if (lenA === lenB) {
    let diffIdx = -1;
    for (let i = 0; i < lenA; i++) {
      if (a[i] !== b[i]) {
        if (diffIdx >= 0) return { dist: 2 };
        diffIdx = i;
      }
    }
    return diffIdx >= 0
      ? { dist: 1, substitutedPair: [a[diffIdx], b[diffIdx]] }
      : { dist: 0 };
  }

  // Single insertion or deletion
  const shorter = lenA < lenB ? a : b;
  const longer = lenA < lenB ? b : a;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else {
      edits++;
      if (edits > 1) return { dist: 2 };
      j++;
    }
  }
  return { dist: 1 };
}

interface CatalogLookupCache {
  itemsById: Map<number, WikiItemSummary>;
  itemsByNormName: Map<string, WikiItemSummary>;
  itemNameEntries: Array<{ norm: string; item: WikiItemSummary }>;
  servantsById: Map<number, WikiServantSummary>;
  servantsByNormName: Map<string, WikiServantSummary>;
  cesById: Map<number, WikiCeSummary>;
  cesByNormName: Map<string, WikiCeSummary>;
}

const catalogCache = new WeakMap<AccountScanCatalogIndex, CatalogLookupCache>();

function collectNormalizedNames(entity: {
  nameCn?: string;
  nameTw?: string;
  nameJp?: string;
  nameEn?: string;
  nameKr?: string;
  aliases?: string[];
}): string[] {
  const raw = [
    entity.nameCn,
    entity.nameTw,
    entity.nameJp,
    entity.nameEn,
    entity.nameKr,
    ...(entity.aliases ?? []),
  ];
  const out = new Set<string>();
  for (const name of raw) {
    const norm = normalizeScanCompareName(name);
    if (norm) out.add(norm);
  }
  return [...out];
}

function getCatalogLookup(index: AccountScanCatalogIndex): CatalogLookupCache {
  const cached = catalogCache.get(index);
  if (cached) return cached;

  const itemsById = new Map<number, WikiItemSummary>();
  const itemsByNormName = new Map<string, WikiItemSummary>();
  const itemNameEntries: Array<{ norm: string; item: WikiItemSummary }> = [];
  for (const item of index.items ?? []) {
    itemsById.set(item.id, item);
    for (const norm of collectNormalizedNames(item)) {
      if (!itemsByNormName.has(norm)) {
        itemsByNormName.set(norm, item);
      }
      itemNameEntries.push({ norm, item });
    }
  }

  // Register official Bilibili FGO CN material aliases into both exact and fuzzy lookup tables
  for (const [aliasRaw, target] of Object.entries(BILIBILI_CN_ITEM_ALIASES)) {
    const aliasNorm = normalizeScanCompareName(aliasRaw);
    if (!aliasNorm || itemsByNormName.has(aliasNorm)) continue;
    const matchedItem =
      itemsByNormName.get(normalizeScanCompareName(target.canonicalName)) ??
      (target.itemId !== undefined ? itemsById.get(target.itemId) : undefined);
    if (matchedItem) {
      itemsByNormName.set(aliasNorm, matchedItem);
      itemNameEntries.push({ norm: aliasNorm, item: matchedItem });
    }
  }

  const servantsById = new Map<number, WikiServantSummary>();
  const servantsByNormName = new Map<string, WikiServantSummary>();
  for (const svt of index.servants ?? []) {
    servantsById.set(svt.id, svt);
    for (const norm of collectNormalizedNames(svt)) {
      if (!servantsByNormName.has(norm)) {
        servantsByNormName.set(norm, svt);
      }
    }
  }

  const cesById = new Map<number, WikiCeSummary>();
  const cesByNormName = new Map<string, WikiCeSummary>();
  for (const ce of index.craftEssences ?? []) {
    cesById.set(ce.id, ce);
    for (const norm of collectNormalizedNames(ce)) {
      if (!cesByNormName.has(norm)) {
        cesByNormName.set(norm, ce);
      }
    }
  }

  const built: CatalogLookupCache = {
    itemsById,
    itemsByNormName,
    itemNameEntries,
    servantsById,
    servantsByNormName,
    cesById,
    cesByNormName,
  };
  catalogCache.set(index, built);
  return built;
}

function cleanScannedMaterialName(raw: string): string {
  return raw
    .trim()
    .replace(/\s*[x×✕]\s*\d[\d,]*(?:\/\d+)?\s*$/i, '')
    .replace(/\s*\d[\d,]*(?:\/\d+)?\s*[个個枚本张張冊]\s*$/, '')
    .replace(/【([^】\]]+)\]/g, '【$1】')
    .replace(/\[([^】\]]+)】/g, '【$1】')
    .replace(/〔([^〕\]]+)\]/g, '〔$1〕')
    .replace(/（([^）)]+)\)/g, '（$1）')
    .trim();
}

/**
 * Resolves a scanned material name / optional numeric ID against local Chaldea `wikiIndex.items`,
 * including Bilibili FGO CN official item aliases, mismatched OCR bracket normalization,
 * and unambiguous single-character OCR typo correction (e.g. `木之辉石 -> 术之辉石`).
 */
export function resolveScannedMaterial(params: {
  rawName?: string | null;
  rawEntityId?: number | string | null;
  wikiIndex?: AccountScanCatalogIndex | null;
  language?: string | null;
}): ResolvedMaterialMatch | null {
  const cleanedName = cleanScannedMaterialName(String(params.rawName ?? ''));
  const normQuery = normalizeScanCompareName(cleanedName);
  const rawIdStr = String(params.rawEntityId ?? '').trim().toLowerCase();

  if (rawIdStr === 'qp' || normQuery === 'qp') {
    return {
      itemId: 'qp',
      displayName: 'QP',
      matchType: 'qp',
    };
  }

  if (!params.wikiIndex || !params.wikiIndex.items?.length) {
    return null;
  }
  const lookup = getCatalogLookup(params.wikiIndex);

  // 1. Numeric entityId lookup
  const numericId =
    typeof params.rawEntityId === 'number' && Number.isFinite(params.rawEntityId)
      ? Math.trunc(params.rawEntityId)
      : typeof params.rawEntityId === 'string' && /^\d+$/.test(params.rawEntityId.trim())
        ? Number(params.rawEntityId.trim())
        : null;
  if (numericId !== null && numericId > 0) {
    const byId = lookup.itemsById.get(numericId);
    if (byId) {
      return {
        itemId: String(byId.id),
        displayName: pickLocalizedEntityName(byId, params.language) || cleanedName || String(byId.id),
        matchType: 'id',
        item: byId,
      };
    }
  }

  if (!normQuery) return null;

  // 2. Exact normalized match across CN/TW/JP/EN/KR, Bilibili CN aliases & class-tagged variants
  const exact = lookup.itemsByNormName.get(normQuery);
  if (exact) {
    return {
      itemId: String(exact.id),
      displayName: pickLocalizedEntityName(exact, params.language) || cleanedName,
      matchType: 'exact',
      item: exact,
    };
  }
  const classRewritten = rewriteBilibiliClassSuffix(normQuery);
  if (classRewritten) {
    const byClassVariant = lookup.itemsByNormName.get(classRewritten);
    if (byClassVariant) {
      return {
        itemId: String(byClassVariant.id),
        displayName: pickLocalizedEntityName(byClassVariant, params.language) || cleanedName,
        matchType: 'exact',
        item: byClassVariant,
      };
    }
  }

  // 3. Fuzzy single-character OCR typo correction (edit distance == 1)
  if (normQuery.length < 2) return null;

  const distOneItems = new Map<number, { item: WikiItemSummary; visualMatch: boolean }>();
  for (const entry of lookup.itemNameEntries) {
    if (Math.abs(entry.norm.length - normQuery.length) > 1) continue;
    const { dist, substitutedPair } = editDistanceAtMostOne(normQuery, entry.norm);
    if (dist !== 1) continue;
    const visualMatch = Boolean(
      substitutedPair && areVisuallyConfusableChars(substitutedPair[0], substitutedPair[1]),
    );
    const prev = distOneItems.get(entry.item.id);
    if (!prev || (visualMatch && !prev.visualMatch)) {
      distOneItems.set(entry.item.id, { item: entry.item, visualMatch });
    }
  }

  if (distOneItems.size === 0) return null;

  const visualMatches = [...distOneItems.values()].filter((c) => c.visualMatch);
  if (visualMatches.length === 1) {
    const matched = visualMatches[0].item;
    return {
      itemId: String(matched.id),
      displayName: pickLocalizedEntityName(matched, params.language) || cleanedName,
      matchType: 'fuzzy_ocr',
      correctedFrom: cleanedName,
      item: matched,
    };
  }

  // For >= 3-character names with zero ambiguity across the entire item catalog, accept the unique edit-1 match.
  if (normQuery.length >= 3 && visualMatches.length === 0 && distOneItems.size === 1) {
    const matched = [...distOneItems.values()][0].item;
    return {
      itemId: String(matched.id),
      displayName: pickLocalizedEntityName(matched, params.language) || cleanedName,
      matchType: 'fuzzy_ocr',
      correctedFrom: cleanedName,
      item: matched,
    };
  }

  return null;
}

/**
 * Resolves a scanned servant ID or raw name (e.g. JP manifest name `テュフォン・エフェメロス`)
 * into a localized Chaldea display name and canonical numeric `servantId`.
 */
export function resolveScannedServant(params: {
  servantId?: number | null;
  rawName?: string | null;
  wikiIndex?: AccountScanCatalogIndex | null;
  language?: string | null;
}): ResolvedServantMatch | null {
  if (!params.wikiIndex || !params.wikiIndex.servants?.length) return null;
  const lookup = getCatalogLookup(params.wikiIndex);

  if (typeof params.servantId === 'number' && Number.isFinite(params.servantId) && params.servantId > 0) {
    const svt = lookup.servantsById.get(Math.trunc(params.servantId));
    if (svt) {
      return {
        servantId: svt.id,
        displayName: pickLocalizedEntityName(svt, params.language) || String(params.rawName ?? svt.id),
        matchType: 'id',
        servant: svt,
      };
    }
  }

  const norm = normalizeScanCompareName(params.rawName);
  if (!norm) return null;
  const exact = lookup.servantsByNormName.get(norm);
  if (exact) {
    return {
      servantId: exact.id,
      displayName: pickLocalizedEntityName(exact, params.language) || String(params.rawName ?? exact.id),
      matchType: 'exact',
      servant: exact,
    };
  }
  return null;
}

/**
 * Resolves a scanned craft essence ID or raw name into a localized Chaldea display name
 * and canonical numeric `ceId`.
 */
export function resolveScannedCraftEssence(params: {
  ceId?: number | null;
  rawName?: string | null;
  wikiIndex?: AccountScanCatalogIndex | null;
  language?: string | null;
}): ResolvedCraftEssenceMatch | null {
  if (!params.wikiIndex || !params.wikiIndex.craftEssences?.length) return null;
  const lookup = getCatalogLookup(params.wikiIndex);

  if (typeof params.ceId === 'number' && Number.isFinite(params.ceId) && params.ceId > 0) {
    const ce = lookup.cesById.get(Math.trunc(params.ceId));
    if (ce) {
      return {
        ceId: ce.id,
        displayName: pickLocalizedEntityName(ce, params.language) || String(params.rawName ?? ce.id),
        matchType: 'id',
        craftEssence: ce,
      };
    }
  }

  const norm = normalizeScanCompareName(params.rawName);
  if (!norm) return null;
  const exact = lookup.cesByNormName.get(norm);
  if (exact) {
    return {
      ceId: exact.id,
      displayName: pickLocalizedEntityName(exact, params.language) || String(params.rawName ?? exact.id),
      matchType: 'exact',
      craftEssence: exact,
    };
  }
  return null;
}
