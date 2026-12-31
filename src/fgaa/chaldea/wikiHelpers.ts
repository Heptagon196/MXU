import i18n from 'i18next';

function tw(key: string, defaultValue: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) {
    if (!options) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
  }
  return i18n.t(key, { ns: 'fgaa', defaultValue, ...options });
}

export interface LocalizedEntityNameFields {
  nameCn?: string | null;
  nameTw?: string | null;
  nameJp?: string | null;
  nameEn?: string | null;
  nameKr?: string | null;
  name?: string | null;
  originalName?: string | null;
}

/**
 * Pick the display name of a Chaldea Wiki entity according to the unified
 * global UI language (`i18n.language`), with clean fallbacks when a locale
 * translation is absent (e.g. JP-only recent servants).
 */
export function pickLocalizedEntityName(
  entity: LocalizedEntityNameFields | null | undefined,
  language?: string | null,
): string {
  if (!entity) return '';
  const lang = (language || (i18n.isInitialized ? i18n.language : '') || 'zh-CN')
    .trim()
    .toLowerCase();

  let order: Array<string | null | undefined>;
  if (lang.startsWith('zh-tw') || lang.startsWith('zh-hk') || lang.startsWith('zh-hant')) {
    order = [
      entity.nameTw,
      entity.nameCn,
      entity.nameJp,
      entity.originalName,
      entity.nameEn,
      entity.nameKr,
      entity.name,
    ];
  } else if (lang.startsWith('ja')) {
    order = [
      entity.nameJp,
      entity.originalName,
      entity.nameEn,
      entity.nameCn,
      entity.nameTw,
      entity.nameKr,
      entity.name,
    ];
  } else if (lang.startsWith('en')) {
    order = [
      entity.nameEn,
      entity.nameJp,
      entity.originalName,
      entity.nameCn,
      entity.nameTw,
      entity.nameKr,
      entity.name,
    ];
  } else if (lang.startsWith('ko')) {
    order = [
      entity.nameKr,
      entity.nameEn,
      entity.nameJp,
      entity.originalName,
      entity.nameCn,
      entity.nameTw,
      entity.name,
    ];
  } else {
    order = [
      entity.nameCn,
      entity.nameTw,
      entity.nameJp,
      entity.originalName,
      entity.nameEn,
      entity.nameKr,
      entity.name,
    ];
  }

  for (const candidate of order) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * Pick an informative secondary subtitle name (distinct from `primaryName`)
 * for detail headers.
 */
export function pickSecondaryEntityName(
  entity: LocalizedEntityNameFields | null | undefined,
  primaryName: string,
  language?: string | null,
): string | null {
  if (!entity) return null;
  const lang = (language || (i18n.isInitialized ? i18n.language : '') || 'zh-CN')
    .trim()
    .toLowerCase();
  const primaryNorm = normalizeCompareName(primaryName);
  const candidates = lang.startsWith('ja')
    ? [entity.nameEn, entity.nameCn, entity.nameTw]
    : lang.startsWith('en')
      ? [entity.nameJp, entity.originalName, entity.nameCn]
      : [entity.nameJp, entity.originalName, entity.nameEn];

  for (const cand of candidates) {
    const trimmed = cand?.trim();
    if (trimmed && normalizeCompareName(trimmed) !== primaryNorm) {
      return trimmed;
    }
  }
  return null;
}

/** Match search query across all localized entity names and optional aliases. */
export function matchesLocalizedEntityQuery(
  entity: LocalizedEntityNameFields & { aliases?: string[] },
  lowerQuery: string,
): boolean {
  if (!lowerQuery) return true;
  return Boolean(
    entity.nameCn?.toLowerCase().includes(lowerQuery) ||
      entity.nameTw?.toLowerCase().includes(lowerQuery) ||
      entity.nameJp?.toLowerCase().includes(lowerQuery) ||
      entity.nameEn?.toLowerCase().includes(lowerQuery) ||
      entity.nameKr?.toLowerCase().includes(lowerQuery) ||
      entity.name?.toLowerCase().includes(lowerQuery) ||
      entity.originalName?.toLowerCase().includes(lowerQuery) ||
      entity.aliases?.some((a) => a.toLowerCase().includes(lowerQuery)),
  );
}

export function cardMeta(card: number): {
  code: 'A' | 'B' | 'Q';
  label: string;
  bg: string;
  border: string;
  text: string;
  headerBg: string;
} {
  switch (card) {
    case 1:
      return {
        code: 'A',
        label: 'Arts',
        bg: 'bg-blue-600/15',
        border: 'border-blue-500/40',
        text: 'text-blue-600 dark:text-blue-400',
        headerBg: 'from-blue-600/90 to-blue-700/90',
      };
    case 3:
      return {
        code: 'Q',
        label: 'Quick',
        bg: 'bg-emerald-600/15',
        border: 'border-emerald-500/40',
        text: 'text-emerald-600 dark:text-emerald-400',
        headerBg: 'from-emerald-600/90 to-emerald-700/90',
      };
    default:
      return {
        code: 'B',
        label: 'Buster',
        bg: 'bg-red-600/15',
        border: 'border-red-500/40',
        text: 'text-red-600 dark:text-red-400',
        headerBg: 'from-red-600/90 to-red-700/90',
      };
  }
}

export function npTypeLabel(npType?: string | null): string {
  const normalized = (npType ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'aoe':
      return tw('wiki.npType.aoe', '群体');
    case 'st':
      return tw('wiki.npType.st', '单体');
    case 'support':
      return tw('wiki.npType.support', '辅助');
    default:
      return '—';
  }
}

export function formatNumericStat(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString();
}

export function npCardShortLabel(card: number, language?: string | null): string {
  if (card !== 1 && card !== 2 && card !== 3) return '—';
  const lang = (language || (i18n.isInitialized ? i18n.language : '') || 'zh-CN')
    .trim()
    .toLowerCase();
  if (lang.startsWith('zh-tw') || lang.startsWith('zh-hk') || lang.startsWith('zh-hant')) {
    if (card === 1) return '藍';
    if (card === 3) return '綠';
    return '紅';
  }
  if (lang.startsWith('zh')) {
    if (card === 1) return '蓝';
    if (card === 3) return '绿';
    return '红';
  }
  return cardMeta(card).code;
}

export function rarityFrameClass(rarity: number): string {
  if (rarity >= 4) return 'border-amber-400/70 bg-amber-500/10';
  if (rarity === 3) return 'border-slate-400/70 bg-slate-400/10';
  if (rarity >= 1) return 'border-orange-700/50 bg-orange-700/10';
  return 'border-zinc-500/50 bg-zinc-500/10';
}

export function rarityTextClass(rarity: number): string {
  if (rarity >= 4) return 'text-amber-500 dark:text-amber-400';
  if (rarity === 3) return 'text-slate-500 dark:text-slate-300';
  if (rarity >= 1) return 'text-orange-700 dark:text-orange-400';
  return 'text-text-muted';
}

export function attributeLabelCn(attr?: string | null): string {
  const trimmed = (attr ?? '').trim();
  switch (trimmed.toLowerCase()) {
    case 'human':
      return tw('wiki.attribute.human', '人');
    case 'sky':
      return tw('wiki.attribute.sky', '天');
    case 'earth':
      return tw('wiki.attribute.earth', '地');
    case 'star':
      return tw('wiki.attribute.star', '星');
    case 'beast':
      return tw('wiki.attribute.beast', '兽');
    default:
      return trimmed || '—';
  }
}

export const attributeLabel = attributeLabelCn;

export function genderLabelCn(gender?: string | null): string {
  const trimmed = (gender ?? '').trim();
  switch (trimmed.toLowerCase()) {
    case 'male':
      return tw('wiki.gender.male', '男性');
    case 'female':
      return tw('wiki.gender.female', '女性');
    case 'unknown':
      return tw('wiki.gender.unknown', '无 / 未知');
    default:
      return trimmed || '—';
  }
}

export const genderLabel = genderLabelCn;

export function alignmentLabelCn(policy: string, personality: string): string {
  const pDefaults: Record<string, string> = {
    lawful: '秩序',
    neutral: '中立',
    chaotic: '混沌',
  };
  const sDefaults: Record<string, string> = {
    good: '善',
    balanced: '中庸',
    evil: '恶',
    madness: '狂',
    summer: '夏',
    bride: '花嫁',
    insane: '狂',
  };
  const a = policy
    ? pDefaults[policy]
      ? tw(`wiki.alignment.policy.${policy}`, pDefaults[policy])
      : policy
    : '';
  const b = personality
    ? sDefaults[personality]
      ? tw(`wiki.alignment.personality.${personality}`, sDefaults[personality])
      : personality
    : '';
  if (!a && !b) return '—';
  if (a && b) return `${a}·${b}`;
  return a || b;
}

export const alignmentLabel = alignmentLabelCn;

export function classNameDisplay(className: string): string {
  const trimmed = className.trim();
  if (!trimmed) return '';
  const map: Record<string, string> = {
    ビースト: 'Beast',
    アンビースト: 'Unbeast',
    シールダー: 'Shielder',
    セイバー: 'Saber',
    アーチャー: 'Archer',
    ランサー: 'Lancer',
    ライダー: 'Rider',
    キャスター: 'Caster',
    アサシン: 'Assassin',
    バーサーカー: 'Berserker',
    ルーラー: 'Ruler',
    アヴェンジャー: 'Avenger',
    ムーンキャンサー: 'MoonCancer',
    アルターエゴ: 'Alterego',
    フォーリナー: 'Foreigner',
    プリテンダー: 'Pretender',
    saber: 'Saber',
    archer: 'Archer',
    lancer: 'Lancer',
    rider: 'Rider',
    caster: 'Caster',
    assassin: 'Assassin',
    berserker: 'Berserker',
    shielder: 'Shielder',
    ruler: 'Ruler',
    avenger: 'Avenger',
    mooncancer: 'MoonCancer',
    alterego: 'Alterego',
    foreigner: 'Foreigner',
    pretender: 'Pretender',
    beast: 'Beast',
    unbeast: 'Unbeast',
  };
  return map[trimmed] ?? map[trimmed.toLowerCase()] ?? trimmed;
}

export function normalizeCompareName(name?: string | null): string {
  if (!name) return '';
  return name
    .normalize('NFKC')
    .replace(/[\s·・•\-–—_（）()「」『』【】\[\]]+/g, '')
    .toLowerCase();
}

export function obtainLabelCn(obtain?: string | null): string {
  const trimmed = (obtain ?? '').trim();
  if (!trimmed) return '—';
  const defaults: Record<string, string> = {
    permanent: '常驻',
    limited: '限定',
    storyLocked: '剧情限定',
    eventReward: '活动赠送',
    friendPoint: '友情池',
    heroine: '初始从者',
    unplayable: '不可召唤',
    campaign: '活动纪念',
    bond: '羁绊礼装',
    valentine: '情人节',
    eventShop: '活动兑换',
    eventDrop: '活动掉落',
    event: '活动限定',
    gacha: '卡池抽取',
    manaPrism: '绿方块兑换',
    rarePrism: '金方块兑换',
    welfare: '活动赠送',
    reward: '任务奖励',
    promo: '特典纪念',
    exp: '经验礼装',
  };
  const labels = trimmed
    .split(',')
    .map((x) => {
      const k = x.trim();
      if (!k) return '';
      return defaults[k] ? tw(`wiki.obtain.${k}`, defaults[k]) : k;
    })
    .filter(Boolean);
  const unique = Array.from(new Set(labels));
  return unique.length > 0 ? unique.join(' / ') : '—';
}

export const obtainLabel = obtainLabelCn;

export function itemCategoryLabelCn(cat: string): string {
  switch (cat) {
    case 'material':
      return tw('wiki.itemCategory.material', '再临/技能素材');
    case 'gem':
      return tw('wiki.itemCategory.gem', '辉石/魔石/秘石');
    case 'piece':
      return tw('wiki.itemCategory.piece', '职阶棋子');
    case 'currency':
      return tw('wiki.itemCategory.currency', '货币/回复');
    case 'special':
      return tw('wiki.itemCategory.special', '圣杯/结晶/特殊');
    case 'event':
      return tw('wiki.itemCategory.event', '活动道具');
    case 'coin':
      return tw('wiki.itemCategory.coin', '从者硬币');
    default:
      return tw('wiki.itemCategory.other', '其他');
  }
}

export const itemCategoryLabel = itemCategoryLabelCn;

export function ceCategoryLabelCn(cat: string): string {
  switch (cat) {
    case 'bond':
      return tw('wiki.ceCategory.bond', '羁绊礼装');
    case 'valentine':
      return tw('wiki.ceCategory.valentine', '情人节');
    case 'exp':
      return tw('wiki.ceCategory.exp', '经验礼装');
    default:
      return tw('wiki.ceCategory.normal', '常规礼装');
  }
}

export const ceCategoryLabel = ceCategoryLabelCn;

export function formatQp(qp: number): string {
  if (!qp) return '0';
  const lang = (i18n.isInitialized ? i18n.language : 'zh-CN').toLowerCase();
  if (lang.startsWith('en')) {
    if (qp >= 1_000_000_000) return `${(qp / 1_000_000_000).toFixed(2)}B`;
    if (qp >= 1_000_000) return `${(qp / 1_000_000).toFixed(2)}M`;
    if (qp >= 1_000) return `${Math.round(qp / 1_000)}K`;
    return qp.toLocaleString();
  }
  if (qp >= 100_000_000) {
    return tw('wiki.qp.hundredMillion', '{{value}} 亿', {
      value: (qp / 100_000_000).toFixed(2),
    });
  }
  if (qp >= 10_000) {
    return tw('wiki.qp.tenThousand', '{{value}} 万', {
      value: Math.round(qp / 10_000),
    });
  }
  return qp.toLocaleString();
}

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * Format an FGO Unix timestamp (seconds) as YYYY-MM-DD in JST (UTC+9),
 * avoiding the UTC off-by-one day shift from `.toISOString().slice(0, 10)`.
 */
export function formatEventDate(unixSec: number): string {
  const jst = new Date((unixSec + 9 * 3600) * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Chunk BattlePoint phases into equal-width rows padded with `null`,
 * matching Chaldea `td_tab.dart:236-263` (10 cols desktop when >5 phases, 5 cols mobile).
 */
export function chunkBattlePointPhases<T>(
  phases: readonly T[],
  perLine: number,
): Array<Array<T | null>> {
  const safePerLine = Math.max(1, Math.floor(perLine));
  if (!phases.length) return [];
  const totalRows = Math.ceil(phases.length / safePerLine);
  const rows: Array<Array<T | null>> = [];
  for (let row = 0; row < totalRows; row++) {
    const chunk: Array<T | null> = [];
    for (let col = 0; col < safePerLine; col++) {
      const idx = row * safePerLine + col;
      chunk.push(idx < phases.length ? phases[idx] : null);
    }
    rows.push(chunk);
  }
  return rows;
}

/**
 * Format JP and regional release dates from a SkillUnlockCondition into concise labels.
 * Avoids duplicating JP when the regional date is absent or belongs to JP.
 */
export function formatUnlockReleaseDates(
  unlock?: {
    jpReleaseDate?: string;
    regionReleaseDate?: string;
    regionReleaseRegion?: string;
  } | null,
): string[] {
  if (!unlock) return [];
  const out: string[] = [];
  if (unlock.jpReleaseDate) {
    out.push(`JP ${unlock.jpReleaseDate}`);
  }
  const regCode = (unlock.regionReleaseRegion || 'CN').toUpperCase();
  if (unlock.regionReleaseDate && regCode !== 'JP') {
    out.push(`${regCode} ${unlock.regionReleaseDate}`);
  }
  return out;
}

export const MAIN_CLASS_FILTER_ORDER: {
  id: number;
  short: string;
  name: string;
  matchIds?: number[];
}[] = [
  { id: 1, short: '剑', name: 'Saber' },
  { id: 2, short: '弓', name: 'Archer' },
  { id: 3, short: '枪', name: 'Lancer' },
  { id: 4, short: '骑', name: 'Rider' },
  { id: 5, short: '术', name: 'Caster' },
  { id: 6, short: '杀', name: 'Assassin' },
  { id: 7, short: '狂', name: 'Berserker' },
  { id: 8, short: '盾', name: 'Shielder' },
  { id: 9, short: '裁', name: 'Ruler' },
  { id: 11, short: '仇', name: 'Avenger' },
  { id: 10, short: '丑', name: 'Alter Ego' },
  { id: 23, short: '月', name: 'Moon Cancer' },
  { id: 25, short: '降', name: 'Foreigner' },
  { id: 28, short: '伪', name: 'Pretender' },
  {
    id: 33,
    short: '兽',
    name: 'Beast',
    matchIds: [33, 38, 40, 20, 22, 24, 26, 29, 43],
  },
];

export function classFilterShortLabel(cls: { id: number; short: string; name: string }): string {
  return tw(`wiki.classShort.${cls.id}`, cls.short);
}

export interface BattleTraitOption {
  key: string;
  label: string;
  /** Positive = must contain this FGO trait ID; Negative = special matcher */
  traitId: number;
}

export function battleTraitOptionLabel(opt: BattleTraitOption): string {
  return tw(`wiki.traits.${opt.key}`, opt.label);
}

export const MOONCELL_GENDER_OPTIONS: BattleTraitOption[] = [
  { key: 'male', label: '男性', traitId: 1 },
  { key: 'female', label: '女性', traitId: 2 },
  { key: 'other', label: '其他', traitId: 3 },
];

export const MOONCELL_POLICY_OPTIONS: BattleTraitOption[] = [
  { key: 'lawful', label: '秩序', traitId: 300 },
  { key: 'neutral', label: '中立', traitId: 302 },
  { key: 'chaotic', label: '混沌', traitId: 301 },
];

export const MOONCELL_PERSONALITY_OPTIONS: BattleTraitOption[] = [
  { key: 'good', label: '善', traitId: 303 },
  { key: 'balanced', label: '中庸', traitId: 305 },
  { key: 'evil', label: '恶', traitId: 304 },
  { key: 'other_pers', label: '其他', traitId: -303 },
];

export const MOONCELL_ATTRIBUTE_OPTIONS: BattleTraitOption[] = [
  { key: 'sky', label: '天', traitId: 200 },
  { key: 'earth', label: '地', traitId: 201 },
  { key: 'human', label: '人', traitId: 202 },
  { key: 'star', label: '星', traitId: 203 },
  { key: 'beast', label: '兽', traitId: 204 },
];

export const MOONCELL_OTHER_TRAIT_OPTIONS: BattleTraitOption[] = [
  { key: 'dragon', label: '龙', traitId: 2002 },
  { key: 'riding', label: '骑乘', traitId: 2009 },
  { key: 'divine', label: '神性', traitId: 2000 },
  { key: 'wild_beast', label: '猛兽', traitId: 2005 },
  { key: 'demonic', label: '魔性', traitId: 2019 },
  { key: 'king', label: '王', traitId: 2113 },
  { key: 'sky_earth_no_pseudo', label: '天地(拟似除外)', traitId: 2037 },
  { key: 'roman', label: '罗马', traitId: 2004 },
  { key: 'arthur', label: '亚瑟', traitId: 2010 },
  { key: 'saberface', label: '阿尔托莉雅脸', traitId: 2007 },
  { key: 'ea_immune', label: 'EA不特攻', traitId: -2008 },
  { key: 'brynhildr', label: '所爱之人', traitId: 2012 },
  { key: 'greek_male', label: '希腊神话男性', traitId: 2114 },
  { key: 'threat_humanity', label: '人类的威胁', traitId: 1172 },
  { key: 'argo', label: '阿尔戈号相关', traitId: 2466 },
  { key: 'hominidae', label: '人科', traitId: 2631 },
  { key: 'demonic_beast', label: '魔兽型', traitId: 2632 },
  { key: 'living_human', label: '活在当下人类', traitId: 2654 },
  { key: 'giant', label: '巨人', traitId: 2666 },
  { key: 'child', label: '孩童从者', traitId: 2667 },
  { key: 'outside_domain', label: '领域外生命', traitId: 2731 },
  { key: 'oni', label: '鬼', traitId: 1132 },
  { key: 'genji', label: '源氏', traitId: 2735 },
  { key: 'has_costume', label: '持有灵衣之人', traitId: 2780 },
  { key: 'mechanical', label: '机械', traitId: 2781 },
  { key: 'fairy', label: '妖精', traitId: 1177 },
  { key: 'round_table', label: '圆桌骑士', traitId: 2795 },
  { key: 'divine_spirit', label: '神灵', traitId: 2797 },
  { key: 'fairy_tale', label: '童话特性', traitId: 2810 },
  { key: 'animal_char', label: '兽科', traitId: 2821 },
  { key: 'summer', label: '夏日模式从者', traitId: 2838 },
  { key: 'valkyrie', label: '瓦尔基里', traitId: 2837 },
  { key: 'shinsengumi', label: '新选组', traitId: 2839 },
  { key: 'liangshan', label: '梁山泊', traitId: 2840 },
  { key: 'multi_svt', label: '多人', traitId: 2881 },
  { key: 'sakura', label: '樱系列', traitId: 2925 },
  { key: 'bunny', label: '兔女郎', traitId: 2919 },
  { key: 'snake', label: '蛇', traitId: 1110 },
];
