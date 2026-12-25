import type { WikiItemSummary } from '../chaldea/chaldeaDataStore';

export type MaterialRarityTier = 'gold' | 'silver' | 'bronze' | 'common';

export interface MaterialStripInput {
  itemId?: number | null;
  rawTarget?: string;
  name: string;
  owned?: number;
  required?: number;
  deficit?: number;
  progressPct?: number;
  sourceHint?: string;
}

export interface ResolvedMaterialStripItem {
  key: string;
  itemId: number | null;
  name: string;
  icon: string | null;
  rarity: number;
  rarityTier: MaterialRarityTier;
  category: string;
  priority: number;
  owned?: number;
  required?: number;
  deficit?: number;
  progressPct?: number;
  sourceHint?: string;
}

function normalizeLookup(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[〔〕【】\[\]（）()「」『』·・･\s\-_:：]/g, '');
}

export function rarityToTier(rarity: number): MaterialRarityTier {
  if (rarity >= 3) return 'gold';
  if (rarity === 2) return 'silver';
  if (rarity === 1) return 'bronze';
  return 'common';
}

function pickLocalizedItemName(item: WikiItemSummary, lang: string): string {
  const lower = lang.toLowerCase();
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk')) {
    return item.nameTw || item.nameCn || item.nameJp || item.nameEn || `#${item.id}`;
  }
  if (lower.startsWith('zh')) {
    return item.nameCn || item.nameTw || item.nameJp || item.nameEn || `#${item.id}`;
  }
  if (lower.startsWith('ja')) {
    return item.nameJp || item.nameCn || item.nameEn || `#${item.id}`;
  }
  if (lower.startsWith('ko')) {
    return item.nameKr || item.nameEn || item.nameJp || `#${item.id}`;
  }
  return item.nameEn || item.nameCn || item.nameJp || `#${item.id}`;
}

function categorySortWeight(category: string): number {
  switch (category) {
    case 'material':
      return 0;
    case 'gem':
      return 1;
    case 'currency':
      return 2;
    case 'event':
      return 3;
    default:
      return 4;
  }
}

/**
 * Resolves material references against the Chaldea wiki item index, deduplicates them,
 * and sorts strictly by rarity descending (gold 3 -> silver 2 -> bronze 1 -> common 0 -> unknown -1),
 * then category, priority, and ID.
 */
export function resolveAndSortMaterialsByRarity(
  inputs: readonly MaterialStripInput[],
  wikiItems: readonly WikiItemSummary[] | undefined,
  displayLang = 'zh-CN',
): ResolvedMaterialStripItem[] {
  const byId = new Map<number, WikiItemSummary>();
  const byNormName = new Map<string, WikiItemSummary>();

  if (wikiItems && wikiItems.length > 0) {
    for (const item of wikiItems) {
      byId.set(item.id, item);
      const candidates = [
        item.nameCn,
        item.nameTw,
        item.nameJp,
        item.nameEn,
        item.nameKr,
        ...(item.aliases ?? []),
      ];
      for (const c of candidates) {
        if (!c) continue;
        const norm = normalizeLookup(c);
        if (norm && !byNormName.has(norm)) {
          byNormName.set(norm, item);
        }
      }
    }
  }

  const seenKeys = new Set<string>();
  const resolved: ResolvedMaterialStripItem[] = [];

  for (let i = 0; i < inputs.length; i += 1) {
    const entry = inputs[i];
    const explicitId =
      typeof entry.itemId === 'number' && Number.isSafeInteger(entry.itemId) && entry.itemId > 0
        ? entry.itemId
        : null;
    const wikiItem =
      (explicitId !== null ? byId.get(explicitId) : undefined) ??
      (entry.rawTarget ? byNormName.get(normalizeLookup(entry.rawTarget)) : undefined) ??
      (entry.name ? byNormName.get(normalizeLookup(entry.name)) : undefined);

    const resolvedId = wikiItem?.id ?? explicitId;
    const rawDisplay =
      entry.name.trim() && !/^#?\d+$/.test(entry.name.trim())
        ? entry.name.trim()
        : wikiItem
          ? pickLocalizedItemName(wikiItem, displayLang)
          : entry.rawTarget?.trim() || (resolvedId ? `#${resolvedId}` : '');
    if (!rawDisplay) continue;

    const dedupKey = resolvedId !== null ? `id:${resolvedId}` : `name:${normalizeLookup(rawDisplay)}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const rarity = typeof wikiItem?.rarity === 'number' ? wikiItem.rarity : -1;
    resolved.push({
      key: `${dedupKey}_${i}`,
      itemId: resolvedId,
      name: rawDisplay,
      icon: wikiItem?.icon ?? null,
      rarity,
      rarityTier: rarityToTier(rarity),
      category: wikiItem?.category ?? 'other',
      priority: typeof wikiItem?.priority === 'number' ? wikiItem.priority : Number.MAX_SAFE_INTEGER,
      ...(entry.owned !== undefined ? { owned: entry.owned } : {}),
      ...(entry.required !== undefined ? { required: entry.required } : {}),
      ...(entry.deficit !== undefined ? { deficit: entry.deficit } : {}),
      ...(entry.progressPct !== undefined ? { progressPct: entry.progressPct } : {}),
      ...(entry.sourceHint ? { sourceHint: entry.sourceHint } : {}),
    });
  }

  resolved.sort((a, b) => {
    if (b.rarity !== a.rarity) return b.rarity - a.rarity;
    const catDiff = categorySortWeight(a.category) - categorySortWeight(b.category);
    if (catDiff !== 0) return catDiff;
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.itemId !== null && b.itemId !== null && a.itemId !== b.itemId) {
      return a.itemId - b.itemId;
    }
    return a.name.localeCompare(b.name);
  });

  return resolved;
}
