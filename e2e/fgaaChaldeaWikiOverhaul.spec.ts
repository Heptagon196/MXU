import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import type {
  WikiCeDetail,
  WikiItemDetail,
  WikiServantDetail,
  WikiServantLore,
  WikiServantSummary,
} from '../src/fgaa/chaldea/chaldeaDataStore';

const SHOT_DIR =
  'C:/Users/hepta/.gemini/antigravity/brain/a243f9c8-7c5a-4e0b-b8e5-0550d9a2de79';

function makeSvgDataUri(label: string, bg: string, fg = '#ffffff', w = 64, h = 64): string {
  const safeLabel = label.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" rx="10" fill="${bg}"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="${fg}" font-family="sans-serif" font-size="${Math.round(Math.min(w, h) * 0.34)}" font-weight="700">${safeLabel}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const CLASS_META: Array<{ id: number; name: string; short: string; color: string }> = [
  { id: 1, name: 'saber', short: 'Sb', color: '#2563eb' },
  { id: 2, name: 'archer', short: 'Ar', color: '#dc2626' },
  { id: 3, name: 'lancer', short: 'Ln', color: '#0284c7' },
  { id: 4, name: 'rider', short: 'Rd', color: '#059669' },
  { id: 5, name: 'caster', short: 'Cs', color: '#7c3aed' },
  { id: 6, name: 'assassin', short: 'As', color: '#475569' },
  { id: 7, name: 'berserker', short: 'Bz', color: '#b91c1c' },
  { id: 8, name: 'shielder', short: 'Sh', color: '#4f46e5' },
  { id: 9, name: 'ruler', short: 'Rl', color: '#ca8a04' },
  { id: 11, name: 'avenger', short: 'Av', color: '#312e81' },
  { id: 10, name: 'alterego', short: 'AE', color: '#be185d' },
  { id: 23, name: 'moonCancer', short: 'MC', color: '#9333ea' },
  { id: 25, name: 'foreigner', short: 'Fr', color: '#0f766e' },
  { id: 28, name: 'pretender', short: 'Pr', color: '#6d28d9' },
  { id: 33, name: 'beast', short: 'Bs', color: '#991b1b' },
];

const CLASS_ICON_BY_ID: Record<number, string> = Object.fromEntries(
  CLASS_META.map((c) => [c.id, makeSvgDataUri(c.short, c.color, '#ffffff', 40, 40)]),
);

const ICON_BONE = makeSvgDataUri('骨', '#78716c', '#ffffff', 48, 48);
const ICON_SEED = makeSvgDataUri('种', '#15803d', '#ffffff', 48, 48);
const ICON_CE = makeSvgDataUri('礼', '#b45309', '#ffffff', 48, 48);
const PORTRAIT_STAGE_1 = makeSvgDataUri('再临1', '#1d4ed8', '#ffffff', 256, 362);
const PORTRAIT_STAGE_2 = makeSvgDataUri('再临2', '#0f766e', '#ffffff', 256, 362);
const PORTRAIT_STAGE_3 = makeSvgDataUri('最终', '#7c2d12', '#ffffff', 256, 362);

const SERVANT_MEDUSA_ID = 105600; // No.382
const SERVANT_CASTORIA_ID = 504500; // No.284
const SERVANT_MELUSINE_ID = 304800; // No.312 (Multi-form showcase)
const SERVANT_MASH_ID = 800100; // No.001 (cost: 0)
const SERVANT_MISSING_ID = 901500; // No.448 (missing npType & attribute)
const SERVANT_LONG_NAME_ID = 109900; // No.449 (very long name & highest ATK)
const ITEM_EVIL_BONE_ID = 6503;

function buildMockServants(): WikiServantSummary[] {
  const servants: WikiServantSummary[] = [
    // Highest collectionNo = 449: Very long name + highest ATK + Saber 5* Buster (Dragon + Divine) -> Combo A
    {
      id: SERVANT_LONG_NAME_ID,
      collectionNo: 449,
      nameCn: '超长名称测试·阿尔托莉雅·潘德拉贡·圣剑使·完全解放形态·极昼之王（Alter·Lily·Santa）',
      nameTw: '超長名稱測試·阿爾托莉雅·潘德拉貢·聖劍使·完全解放形態·極晝之王（Alter·Lily·Santa）',
      nameJp: '超長名前テスト・アルトリア・ペンドラゴン・聖剣使い・完全解放形態・極昼の王',
      nameEn:
        'Super Long Name Verification Servant Altria Pendragon Excalibur Unsealed Sovereign of Dawn Alter Lily Santa',
      nameKr: '초장문 이름 테스트 아르토리아 펜드래건 성검사용자 완전해방형태 극주의 왕',
      aliases: ['超长名测试'],
      classId: 1,
      className: 'saber',
      rarity: 5,
      cost: 16,
      cards: [1, 2, 2, 3, 3],
      npCard: 2,
      npType: 'aoe',
      atkMax: 15890,
      hpMax: 16200,
      gender: 'female',
      attribute: 'sky',
      traitIds: [2, 300, 303, 200, 2002, 2000, 2113, 2008],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('449', '#2563eb'),
      classIcon: CLASS_ICON_BY_ID[1],
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 's_109900.json',
    },
    // No.448: Missing npType & attribute -> must display '—'
    {
      id: SERVANT_MISSING_ID,
      collectionNo: 448,
      nameCn: '缺省字段测试从者',
      nameTw: '缺省欄位測試從者',
      nameJp: '欠損フィールドテストサーヴァント',
      nameEn: 'Missing Fields Verification Servant',
      nameKr: '결손 필드 테스트 서번트',
      aliases: ['缺省测试'],
      classId: 9,
      className: 'ruler',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 2, 2, 3],
      npCard: 2,
      npType: '',
      atkMax: 11200,
      hpMax: 13900,
      gender: '',
      attribute: '',
      traitIds: [],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('448', '#ca8a04'),
      classIcon: CLASS_ICON_BY_ID[9],
      obtain: '',
      svtType: 'normal',
      shardFile: 's_901500.json',
    },
    // Saber 5* Buster Combo B (Dragon ONLY, no Divine)
    {
      id: 109801,
      collectionNo: 447,
      nameCn: '龙族剑士·齐格飞(Alter)',
      nameTw: '龍族劍士·齊格飛(Alter)',
      nameJp: '竜族剣士・ジークフリート(オルタ)',
      nameEn: 'Dragon Saber Siegfried (Alter)',
      nameKr: '용족 검사 지크프리트(얼터)',
      aliases: ['飞哥Alter'],
      classId: 1,
      className: 'saber',
      rarity: 5,
      cost: 16,
      cards: [1, 2, 2, 3, 3],
      npCard: 2,
      npType: 'aoe',
      atkMax: 12410,
      hpMax: 14800,
      gender: 'male',
      attribute: 'earth',
      traitIds: [1, 301, 304, 201, 2002, 2008],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('447', '#1d4ed8'),
      classIcon: CLASS_ICON_BY_ID[1],
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 's_109801.json',
    },
    // Saber 5* Buster Combo C (Divine ONLY, no Dragon)
    {
      id: 109802,
      collectionNo: 446,
      nameCn: '神性剑豪·须佐之男',
      nameTw: '神性劍豪·須佐之男',
      nameJp: '神性剣豪・スサノオ',
      nameEn: 'Divine Blade Susanoo',
      nameKr: '신성 검호 스사노오',
      aliases: ['神性剑'],
      classId: 1,
      className: 'saber',
      rarity: 5,
      cost: 16,
      cards: [1, 2, 2, 2, 3],
      npCard: 2,
      npType: 'st',
      atkMax: 12650,
      hpMax: 13650,
      gender: 'male',
      attribute: 'sky',
      traitIds: [1, 300, 303, 200, 2000, 2008],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('446', '#1e40af'),
      classIcon: CLASS_ICON_BY_ID[1],
      obtain: 'permanent',
      svtType: 'normal',
      shardFile: 's_109802.json',
    },
    // Saber 5* Buster Combo D (NEITHER Dragon NOR Divine)
    {
      id: 109803,
      collectionNo: 445,
      nameCn: '无特性剑士·罗兰(EX)',
      nameTw: '無特性劍士·羅蘭(EX)',
      nameJp: '無特性剣士・ローラン(EX)',
      nameEn: 'Plain Blade Roland (EX)',
      nameKr: '무특성 검사 롤랑(EX)',
      aliases: ['罗兰EX'],
      classId: 1,
      className: 'saber',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 2, 2, 3],
      npCard: 2,
      npType: 'aoe',
      atkMax: 11850,
      hpMax: 14100,
      gender: 'male',
      attribute: 'human',
      traitIds: [1, 300, 303, 202, 2008],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('445', '#3b82f6'),
      classIcon: CLASS_ICON_BY_ID[1],
      obtain: 'storyLocked',
      svtType: 'normal',
      shardFile: 's_109803.json',
    },
    // Multi-form showcase Servant (Melusine No.312 -> positioned near top via No.444? No, keep authentic No.312, we place No.312 in top 48!)
    {
      id: SERVANT_MELUSINE_ID,
      collectionNo: 444,
      nameCn: '妖精骑士兰斯洛特',
      nameTw: '妖精騎士蘭斯洛特',
      nameJp: '妖精騎士ランスロット',
      nameEn: 'Melusine',
      nameKr: '요정기사 랜슬롯',
      aliases: ['妖兰', '梅柳齐娜'],
      classId: 3,
      className: 'lancer',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 2, 3, 3],
      npCard: 1,
      npType: 'st',
      atkMax: 12146,
      hpMax: 14175,
      gender: 'female',
      attribute: 'earth',
      traitIds: [2, 302, 304, 201, 2002, 2000, 1177, 2795, 2008],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('妖兰', '#0284c7'),
      classIcon: CLASS_ICON_BY_ID[3],
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 's_304800.json',
    },
    // Medusa (Saber) No.382 — positioned past index 48 (see extra servants 390..443 = 54 servants!) so Row 6 naturally loads it past PAGE_STEP=48!
    {
      id: SERVANT_MEDUSA_ID,
      collectionNo: 382,
      nameCn: '美杜莎(Saber)',
      nameTw: '美杜莎(Saber)',
      nameJp: 'メドゥーサ(セイバー)',
      nameEn: 'Medusa (Saber)',
      nameKr: '메두사(세이버)',
      aliases: ['剑R姐', '剑美杜莎'],
      classId: 1,
      className: 'saber',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 2, 3, 3],
      npCard: 3,
      npType: 'st',
      atkMax: 12183,
      hpMax: 14450,
      gender: 'female',
      attribute: 'earth',
      traitIds: [2, 302, 303, 201, 2000, 1110, 2008],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('剑R', '#059669'),
      classIcon: CLASS_ICON_BY_ID[1],
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 's_105600.json',
    },
    // Altria Caster (Castoria) No.284
    {
      id: SERVANT_CASTORIA_ID,
      collectionNo: 284,
      nameCn: '阿尔托莉雅·卡斯特',
      nameTw: '阿爾托莉雅·卡斯特',
      nameJp: 'アルトリア・キャスター',
      nameEn: 'Altria Caster',
      nameKr: '알트리아 캐스터',
      aliases: ['术呆', 'C呆'],
      classId: 5,
      className: 'caster',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 1, 2, 3],
      npCard: 1,
      npType: 'support',
      atkMax: 10546,
      hpMax: 14553,
      gender: 'female',
      attribute: 'star',
      traitIds: [2, 302, 303, 203, 2002, 2007, 2010, 2113, 1177],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('术呆', '#7c3aed'),
      classIcon: CLASS_ICON_BY_ID[5],
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 's_504500.json',
    },
    // Mash No.1 (cost: 0!)
    {
      id: SERVANT_MASH_ID,
      collectionNo: 1,
      nameCn: '玛修·基列莱特',
      nameTw: '瑪修·基列萊特',
      nameJp: 'マシュ・キリエライト',
      nameEn: 'Mash Kyrielight',
      nameKr: '마슈 키리에라이트',
      aliases: ['玛修', '学妹'],
      classId: 8,
      className: 'shielder',
      rarity: 4,
      cost: 0,
      cards: [1, 1, 2, 2, 3],
      npCard: 1,
      npType: 'support',
      atkMax: 8730,
      hpMax: 12877,
      gender: 'female',
      attribute: 'earth',
      traitIds: [2, 300, 303, 201, 2009, 2795],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri('玛修', '#4f46e5'),
      classIcon: CLASS_ICON_BY_ID[8],
      obtain: 'heroine',
      svtType: 'normal',
      shardFile: 's_800100.json',
    },
  ];

  // Generate 55 deterministic filler servants (No.390..443 and No.100) across ALL classes/rarities/cards.
  // Deliberately avoid Saber + 5* + Buster so Combo A/B/C/D counts (4 total) remain exact!
  const attrs = ['sky', 'earth', 'human', 'star', 'beast'];
  const npTypes = ['aoe', 'st', 'support'];
  const obtains = ['permanent', 'limited', 'storyLocked', 'eventReward', 'friendPoint'];
  for (let i = 0; i < 55; i += 1) {
    const colNo = i < 54 ? 390 + i : 100;
    const id = 200000 + colNo * 100;
    const cls = CLASS_META[(i % (CLASS_META.length - 1)) + 1]; // never Saber(1) for 5* Buster collisions
    const rarity = (i % 5) + 1;
    const npCard = (i % 3) + 1;
    const attr = attrs[i % attrs.length];
    const gender = i % 3 === 0 ? 'male' : i % 3 === 1 ? 'female' : 'unknown';
    const genderTrait = gender === 'male' ? 1 : gender === 'female' ? 2 : 3;
    const attrTrait = 200 + (i % 5);
    const extraTraits = i % 2 === 0 ? [2009] : [2019];
    servants.push({
      id,
      collectionNo: colNo,
      nameCn: `测试从者 ${colNo} 号`,
      nameTw: `測試從者 ${colNo} 號`,
      nameJp: `テストサーヴァント ${colNo}`,
      nameEn: `Test Servant #${colNo}`,
      nameKr: `테스트 서번트 ${colNo}`,
      aliases: [`测试${colNo}`],
      classId: cls.id,
      className: cls.name,
      rarity,
      cost: rarity === 5 ? 16 : rarity === 4 ? 12 : rarity === 3 ? 7 : rarity === 2 ? 4 : 3,
      cards: [1, 1, 2, 2, 3],
      npCard,
      npType: npTypes[i % npTypes.length],
      atkMax: 6000 + i * 95,
      hpMax: 8500 + i * 110,
      gender,
      attribute: attr,
      traitIds: [genderTrait, 300 + (i % 3), 303 + (i % 3), attrTrait, ...extraTraits],
      fieldCreateIds: [],
      fieldEffectIds: [],
      icon: makeSvgDataUri(String(colNo), cls.color),
      classIcon: CLASS_ICON_BY_ID[cls.id],
      obtain: obtains[i % obtains.length],
      svtType: 'normal',
      shardFile: `s_${id}.json`,
    });
  }

  return servants;
}

const MOCK_SERVANTS = buildMockServants();

const MOCK_CHALDEA_STATUS = {
  phase: 'ready',
  ready: true,
  hasCache: true,
  dataVersion: 20261226,
  updatedUtc: '2026-12-26T00:00:00Z',
  progress: 100,
  completedFiles: 10,
  totalFiles: 10,
  currentFile: '',
  detail: 'ready',
  error: null,
  mirrorCn: true,
  atlasMirrorCn: true,
  servantCount: MOCK_SERVANTS.length,
  ceCount: 2,
  itemCount: 2,
  mcCount: 1,
  ccCount: 0,
  cacheSizeBytes: 512000,
};

const MOCK_CLASS_NAMES = Object.fromEntries(
  CLASS_META.map((c) => [c.name, c.name.charAt(0).toUpperCase() + c.name.slice(1)]),
);

const MOCK_TRAIT_CATALOG = [
  { id: 1, name: '男性', category: 'gender', servantCount: 20, enemyCount: 1 },
  { id: 2, name: '女性', category: 'gender', servantCount: 30, enemyCount: 1 },
  { id: 200, name: '天', category: 'attribute', servantCount: 12, enemyCount: 1 },
  { id: 201, name: '地', category: 'attribute', servantCount: 15, enemyCount: 1 },
  { id: 2000, name: '神性', category: 'trait', servantCount: 8, enemyCount: 1 },
  { id: 2002, name: '龙', category: 'trait', servantCount: 8, enemyCount: 1 },
  { id: 1177, name: '妖精', category: 'trait', servantCount: 2, enemyCount: 0 },
  { id: 2795, name: '圆桌骑士', category: 'trait', servantCount: 2, enemyCount: 0 },
];

const MOCK_CES = [
  {
    id: 48,
    collectionNo: 48,
    nameCn: '黑之圣杯',
    nameTw: '黑之聖杯',
    nameJp: '黒の聖杯',
    nameEn: 'The Black Grail',
    nameKr: '검은 성배',
    aliases: ['黑杯'],
    rarity: 5,
    cost: 12,
    atkMax: 2400,
    hpMax: 0,
    category: 'normal',
    bondSvtId: null,
    skillBrief: '自身宝具威力提升60%(满破80%)',
    icon: ICON_CE,
    equipFace: ICON_CE,
    shardFile: 'ce_48.json',
  },
  {
    id: 1412,
    collectionNo: 1412,
    nameCn: '白龙之瞳',
    nameTw: '白龍之瞳',
    nameJp: '白竜の瞳',
    nameEn: 'Eyes of the White Dragon',
    nameKr: '백룡의 눈동자',
    aliases: ['妖兰羁绊礼装'],
    rarity: 4,
    cost: 9,
    atkMax: 100,
    hpMax: 100,
    category: 'bond',
    bondSvtId: SERVANT_MELUSINE_ID,
    skillBrief: '妖精骑士兰斯洛特装备时，己方全体宝具威力提升15%',
    icon: ICON_CE,
    equipFace: ICON_CE,
    shardFile: 'ce_1412.json',
  },
];

const MOCK_ITEMS = [
  {
    id: ITEM_EVIL_BONE_ID,
    nameCn: '凶骨',
    nameTw: '凶骨',
    nameJp: '凶骨',
    nameEn: 'Evil Bone',
    nameKr: '흉골',
    aliases: ['骨头'],
    rarity: 1,
    itemType: 'item',
    category: 'material',
    icon: ICON_BONE,
    detail: '散落在战场上的枯骨。',
    priority: 1,
  },
  {
    id: 6505,
    nameCn: '世界树之种',
    nameTw: '世界樹之種',
    nameJp: '世界樹の種',
    nameEn: 'Seed of Yggdrasil',
    nameKr: '세계수의 씨앗',
    aliases: ['核桃'],
    rarity: 2,
    itemType: 'item',
    category: 'material',
    icon: ICON_SEED,
    detail: '生命之树的种子。',
    priority: 2,
  },
];

const MOCK_MCS = [
  {
    id: 160,
    nameCn: '决战用迦勒底制服',
    nameTw: '決戰用迦勒底制服',
    nameJp: '決戦用カルデア制服',
    nameEn: 'Decisive-Battle Chaldea Uniform',
    nameKr: '결전용 칼데아 제복',
    aliases: ['决战服'],
    icon: ICON_CE,
    masterFaceMale: ICON_CE,
    masterFaceFemale: ICON_CE,
    skillNames: ['决战强化', '全体加攻', '战斗服换人'],
  },
];

const MOCK_ENEMIES = [
  {
    id: 990001,
    nameCn: '巨龙敌方样本',
    nameJp: 'ドラゴン',
    nameEn: 'Dragon',
    classId: 4,
    className: 'rider',
    rarity: 3,
    attribute: 'earth',
    gender: 'unknown',
    svtType: 'enemyCollectionDetail',
    traitIds: [2002, 201],
    icon: ICON_BONE,
    classIcon: CLASS_ICON_BY_ID[4],
  },
];

function makeUpgradeStages(prefix: string, count: number): WikiServantDetail['ascensionMaterials'] {
  return Array.from({ length: count }, (_, idx) => ({
    stage: `${prefix} ${idx + 1}→${idx + 2}`,
    qp: (idx + 1) * 1000000,
    items: [
      { itemId: ITEM_EVIL_BONE_ID, name: '凶骨', icon: ICON_BONE, amount: 12 + idx * 4 },
      { itemId: 6505, name: '世界树之种', icon: ICON_SEED, amount: 5 + idx * 2 },
    ],
  }));
}

const MELUSINE_DETAIL: WikiServantDetail = {
  id: SERVANT_MELUSINE_ID,
  collectionNo: 444,
  name: '妖精骑士兰斯洛特',
  nameCn: '妖精骑士兰斯洛特',
  nameTw: '妖精騎士蘭斯洛特',
  nameJp: '妖精騎士ランスロット',
  nameEn: 'Melusine',
  nameKr: '요정기사 랜슬롯',
  aliases: ['妖兰', '梅柳齐娜', '兰斯洛特(妖精)'],
  classId: 3,
  className: 'lancer',
  classIcon: CLASS_ICON_BY_ID[3],
  rarity: 5,
  cost: 16,
  lvMax: 90,
  gender: 'female',
  attribute: 'earth',
  policy: 'neutral',
  personality: 'evil',
  cv: '高野麻里佳',
  illustrator: 'CHOCO',
  obtain: 'limited',
  icon: makeSvgDataUri('妖兰', '#0284c7'),
  portraits: [
    { label: '灵基再临 1', url: PORTRAIT_STAGE_1 },
    { label: '灵基再临 2', url: PORTRAIT_STAGE_2 },
    { label: '最终再临', url: PORTRAIT_STAGE_3 },
  ],
  cards: [1, 1, 2, 3, 3],
  cardHits: { Arts: 3, Buster: 3, Quick: 4, Extra: 5 },
  atkBase: 1877,
  atkMax: 12146,
  hpBase: 2078,
  hpMax: 14175,
  starAbsorb: 88,
  starGen: 121,
  instantDeathChance: 240,
  npGainAtk: 0.65,
  npGainDef: 4.0,
  params: { 筋力: 'A', 耐久: 'B', 敏捷: 'A+', 魔力: 'A', 幸运: 'C', 宝具: 'EX' },
  traits: ['女性', '龙', '神性', '妖精', '圆桌骑士'],
  traitItems: [
    { id: 2, name: '女性' },
    { id: 2002, name: '龙' },
    { id: 2000, name: '神性' },
    { id: 1177, name: '妖精' },
    { id: 2795, name: '圆桌骑士' },
  ],
  combatForms: [
    {
      id: 'form-1',
      label: '第一 / 二再临（单体蓝）',
      npIds: [304801, 304802],
      skillIds: [304811, 304812, 304821, 304831],
      defaultSelected: true,
      displayName: '妖精骑士兰斯洛特',
    },
    {
      id: 'form-2',
      label: '第三再临（全体红）',
      npIds: [304803],
      skillIds: [304811, 304812, 304821, 304832],
      defaultSelected: false,
      displayName: '梅柳齐娜（白龙）',
    },
  ],
  noblePhantasms: [
    {
      id: 304801,
      slot: 1,
      strengthStatus: 1,
      priority: 1,
      card: 1,
      rank: 'A',
      npTypeLabel: '对人宝具',
      npCategory: 'st',
      name: '至今仍未触及的无垢湖光',
      originalName: '今は知らず、無垢なる湖光',
      ruby: 'Innocence Arondight',
      detail: '对敌方单体发动超强力攻击＆赋予每回合获得暴击星状态（3回合）＆自身Arts指令卡性能提升（3回合）<OC效果提升>',
      npHits: 10,
      npDistribution: [5, 5, 5, 10, 10, 10, 10, 15, 15, 15],
      effects: [
        {
          label: '宝具倍率',
          target: '敌方单体',
          values: ['900%', '1200%', '1350%', '1425%', '1500%'],
          isOc: false,
        },
        {
          label: 'Arts指令卡性能提升',
          target: '自身',
          duration: '3回合',
          values: ['10%', '15%', '20%', '25%', '30%'],
          isOc: true,
        },
      ],
    },
    {
      id: 304802,
      slot: 1,
      strengthStatus: 2,
      priority: 2,
      card: 1,
      rank: 'A+',
      npTypeLabel: '对人宝具',
      npCategory: 'st',
      name: '至今仍未触及的无垢湖光（强化）',
      originalName: '今は知らず、無垢なる湖光',
      ruby: 'Innocence Arondight+',
      detail: '自身Arts指令卡性能提升（3回合）<OC效果提升>＆对敌方单体发动更强力攻击＆获得大量暴击星',
      npHits: 10,
      npDistribution: [5, 5, 5, 10, 10, 10, 10, 15, 15, 15],
      isDefault: true,
      effects: [
        {
          label: '宝具倍率',
          target: '敌方单体',
          values: ['1200%', '1500%', '1650%', '1725%', '1800%'],
          isOc: false,
        },
        {
          label: 'Arts指令卡性能提升',
          target: '自身',
          duration: '3回合',
          values: ['20%', '25%', '30%', '35%', '40%'],
          isOc: true,
        },
      ],
    },
    {
      id: 304803,
      slot: 2,
      strengthStatus: 2,
      priority: 1,
      card: 2,
      rank: 'EX',
      npTypeLabel: '对城宝具',
      npCategory: 'aoe',
      name: '纯洁绽放之光',
      originalName: '誰も知らぬ、無垢なる鼓動',
      ruby: 'Hollow Heart Albion',
      detail: '自身宝具威力提升（3回合）<OC效果提升>＆对敌方全体发动强力攻击',
      npHits: 4,
      npDistribution: [10, 20, 30, 40],
      effects: [
        {
          label: '宝具倍率',
          target: '敌方全体',
          values: ['300%', '400%', '450%', '475%', '500%'],
          isOc: false,
        },
        {
          label: '宝具威力提升',
          target: '自身',
          duration: '3回合',
          values: ['20%', '25%', '30%', '35%', '40%'],
          isOc: true,
        },
      ],
    },
  ],
  activeSkills: [
    {
      id: 304811,
      slot: 1,
      strengthStatus: 1,
      priority: 1,
      name: '龙心 B',
      originalName: '竜の炉心 B',
      icon: ICON_CE,
      coolDown: [7, 6, 5],
      detail: '自身攻击力提升（3回合）＆NP增加',
      effects: [
        {
          label: '攻击力提升',
          target: '自身',
          duration: '3回合',
          values: ['20%', '22%', '24%', '26%', '28%', '30%', '32%', '34%', '36%', '40%'],
          isOc: false,
        },
        {
          label: 'NP增加',
          target: '自身',
          values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
          isOc: false,
        },
      ],
    },
    {
      id: 304812,
      slot: 1,
      strengthStatus: 2,
      priority: 2,
      name: '龙心 A',
      originalName: '竜の炉心 A',
      icon: ICON_CE,
      coolDown: [7, 6, 5],
      isDefault: true,
      detail: '自身攻击力提升（3回合）＆NP增加＆暴击威力提升（3回合）',
      effects: [
        {
          label: '攻击力提升',
          target: '自身',
          duration: '3回合',
          values: ['25%', '27%', '29%', '31%', '33%', '35%', '37%', '39%', '41%', '45%'],
          isOc: false,
        },
        {
          label: 'NP增加',
          target: '自身',
          values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
          isOc: false,
        },
      ],
    },
    {
      id: 304821,
      slot: 2,
      strengthStatus: 1,
      priority: 1,
      name: '无垢之脉动 A',
      originalName: 'ペリー・ダンサー A',
      icon: ICON_CE,
      coolDown: [6, 5, 4],
      detail: '自身暴击星集中度提升（1回合）＆获得暴击星＆赋予回避状态（1次·3回合）',
      effects: [
        {
          label: '获得暴击星',
          target: '自身',
          values: ['10', '11', '12', '13', '14', '15', '16', '17', '18', '20'],
          isOc: false,
        },
      ],
    },
    {
      id: 304831,
      slot: 3,
      strengthStatus: 1,
      priority: 1,
      name: '光辉之境界 A',
      originalName: 'レイ・ホライゾン A',
      icon: ICON_CE,
      coolDown: [8, 7, 6],
      detail: '自身变身为第三再临形态＆NP大幅增加＆宝具威力提升（3回合）',
      effects: [
        {
          label: 'NP增加',
          target: '自身',
          values: ['50%', '55%', '60%', '65%', '70%', '75%', '80%', '85%', '90%', '100%'],
          isOc: false,
        },
      ],
    },
    {
      id: 304832,
      slot: 3,
      strengthStatus: 1,
      priority: 1,
      name: '白龙之翼 EX',
      originalName: 'アルビオンの翼 EX',
      icon: ICON_CE,
      coolDown: [8, 7, 6],
      detail: '自身のBusterカード性能をアップ(3ターン)＆無敵状態を付与(1ターン)',
      detailUntranslated: true,
      effects: [
        {
          label: 'Buster指令卡性能提升',
          target: '自身',
          duration: '3回合',
          values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
          isOc: false,
        },
      ],
    },
  ],
  classPassives: [
    {
      id: 901,
      slot: 1,
      strengthStatus: 0,
      priority: 1,
      name: '对魔力 B',
      originalName: '対魔力 B',
      icon: ICON_CE,
      coolDown: [],
      detail: '自身弱化耐性提升17.5%',
      effects: [{ label: '弱化耐性提升', target: '自身', values: ['17.5%'], isOc: false }],
    },
    {
      id: 902,
      slot: 2,
      strengthStatus: 0,
      priority: 1,
      name: '妖精骑士 A',
      originalName: '妖精騎士 A',
      icon: ICON_CE,
      coolDown: [],
      detail: '自身暴击威力提升10%',
      effects: [{ label: '暴击威力提升', target: '自身', values: ['10%'], isOc: false }],
    },
  ],
  appendSkills: [
    {
      id: 951,
      slot: 1,
      strengthStatus: 0,
      priority: 1,
      name: '追击技巧提升',
      originalName: '追撃技巧向上',
      icon: ICON_CE,
      coolDown: [],
      detail: '自身Extra指令卡威力提升',
      effects: [
        {
          label: 'Extra指令卡性能提升',
          target: '自身',
          values: ['30%', '32%', '34%', '36%', '38%', '40%', '42%', '44%', '46%', '50%'],
          isOc: false,
        },
      ],
    },
    {
      id: 952,
      slot: 2,
      strengthStatus: 0,
      priority: 1,
      name: '魔力装填',
      originalName: '魔力装填',
      icon: ICON_CE,
      coolDown: [],
      detail: '自身以NP已充能状态开始战斗',
      effects: [
        {
          label: '初始NP',
          target: '自身',
          values: ['10%', '11%', '12%', '13%', '14%', '15%', '16%', '17%', '18%', '20%'],
          isOc: false,
        },
      ],
    },
  ],
  ascensionMaterials: makeUpgradeStages('突破', 4),
  skillMaterials: makeUpgradeStages('Lv.', 9),
  appendMaterials: makeUpgradeStages('附加 Lv.', 9),
  totalAscensionSkillMaterials: [
    { itemId: ITEM_EVIL_BONE_ID, name: '凶骨', icon: ICON_BONE, amount: 154 },
    { itemId: 6505, name: '世界树之种', icon: ICON_SEED, amount: 45 },
  ],
  totalQp: 167600000,
  bondCeId: 1412,
  bondCeName: '白龙之瞳',
  bondCeIcon: ICON_CE,
  costumes: [],
  mcLink: '妖精骑士兰斯洛特',
  untranslatedFields: ['skill:304832:detail'],
};

const MEDUSA_DETAIL: WikiServantDetail = {
  ...MELUSINE_DETAIL,
  id: SERVANT_MEDUSA_ID,
  collectionNo: 382,
  name: '美杜莎(Saber)',
  nameCn: '美杜莎(Saber)',
  nameTw: '美杜莎(Saber)',
  nameJp: 'メドゥーサ(セイバー)',
  nameEn: 'Medusa (Saber)',
  nameKr: '메두사(세이버)',
  aliases: ['剑R姐', '剑美杜莎'],
  classId: 1,
  className: 'saber',
  classIcon: CLASS_ICON_BY_ID[1],
  atkMax: 12183,
  hpMax: 14450,
  cv: '浅川悠',
  illustrator: '武内崇',
  icon: makeSvgDataUri('剑R', '#059669'),
  combatForms: [
    {
      id: 'medusa-f1',
      label: '通常形态',
      npIds: [105601],
      skillIds: [105611, 105621, 105631],
      defaultSelected: true,
    },
    {
      id: 'medusa-f2',
      label: '第三再临解放形态',
      npIds: [105601],
      skillIds: [105611, 105621, 105632],
      defaultSelected: false,
    },
  ],
  noblePhantasms: [
    {
      id: 105601,
      slot: 1,
      strengthStatus: 1,
      priority: 1,
      card: 3,
      rank: 'A+',
      npTypeLabel: '对人宝具',
      npCategory: 'st',
      name: '怪物的黄金剑',
      originalName: '怪物の黄金剣',
      ruby: 'Chrysaor',
      detail: '对敌方单体发动超强力攻击＆概率赋予眩晕状态',
      npHits: 6,
      effects: [
        {
          label: '宝具倍率',
          target: '敌方单体',
          values: ['1200%', '1600%', '1800%', '1900%', '2000%'],
          isOc: false,
        },
      ],
    },
  ],
  activeSkills: [
    {
      id: 105611,
      slot: 1,
      strengthStatus: 1,
      priority: 1,
      name: '魔眼（石化）A',
      originalName: '魔眼',
      icon: ICON_CE,
      coolDown: [7, 6, 5],
      detail: '赋予敌方单体眩晕状态',
      effects: [],
    },
    {
      id: 105621,
      slot: 2,
      strengthStatus: 1,
      priority: 1,
      name: '怪力 A',
      originalName: '怪力',
      icon: ICON_CE,
      coolDown: [6, 5, 4],
      detail: '自身攻击力提升',
      effects: [],
    },
    {
      id: 105631,
      slot: 3,
      strengthStatus: 1,
      priority: 1,
      name: '黄金之剑 A',
      originalName: '黄金の剣',
      icon: ICON_CE,
      coolDown: [8, 7, 6],
      detail: '自身NP增加50%',
      effects: [],
    },
    {
      id: 105632,
      slot: 3,
      strengthStatus: 1,
      priority: 1,
      name: '黄金之剑（解放）EX',
      originalName: '黄金の剣EX',
      icon: ICON_CE,
      coolDown: [8, 7, 6],
      detail: '自身Quick性能提升＆NP增加50%',
      effects: [],
    },
  ],
  untranslatedFields: [],
};

const CASTORIA_DETAIL: WikiServantDetail = {
  ...MEDUSA_DETAIL,
  id: SERVANT_CASTORIA_ID,
  collectionNo: 284,
  name: '阿尔托莉雅·卡斯特',
  nameCn: '阿尔托莉雅·卡斯特',
  nameTw: '阿爾托莉雅·卡斯特',
  nameJp: 'アルトリア・キャスター',
  nameEn: 'Altria Caster',
  nameKr: '알트리아 캐스터',
  aliases: ['术呆', 'C呆'],
  classId: 5,
  className: 'caster',
  classIcon: CLASS_ICON_BY_ID[5],
  atkMax: 10546,
  hpMax: 14553,
  cv: '川澄绫子',
  illustrator: '武内崇',
  icon: makeSvgDataUri('术呆', '#7c3aed'),
  combatForms: undefined,
};

const MOCK_ITEM_EVIL_BONE_DETAIL: WikiItemDetail = {
  id: ITEM_EVIL_BONE_ID,
  name: '凶骨',
  nameCn: '凶骨',
  nameTw: '凶骨',
  nameJp: '凶骨',
  nameEn: 'Evil Bone',
  nameKr: '흉골',
  rarity: 1,
  itemType: 'item',
  category: 'material',
  icon: ICON_BONE,
  detail: '散落在战场上的枯骨。众多从者再临与技能强化都需要大量凶骨。',
  usedBy: [
    {
      svtId: SERVANT_MEDUSA_ID,
      collectionNo: 382,
      nameCn: '美杜莎(Saber)',
      nameTw: '美杜莎(Saber)',
      nameJp: 'メドゥーサ(セイバー)',
      nameEn: 'Medusa (Saber)',
      nameKr: '메두사(세이버)',
      icon: makeSvgDataUri('剑R', '#059669'),
      rarity: 5,
      ascension: 22,
      skill: 132,
      append: 0,
      total: 154,
    },
    {
      svtId: SERVANT_CASTORIA_ID,
      collectionNo: 284,
      nameCn: '阿尔托莉雅·卡斯特',
      nameTw: '阿爾托莉雅·卡斯特',
      nameJp: 'アルトリア・キャスター',
      nameEn: 'Altria Caster',
      nameKr: '알트리아 캐스터',
      icon: makeSvgDataUri('术呆', '#7c3aed'),
      rarity: 5,
      ascension: 18,
      skill: 108,
      append: 0,
      total: 126,
    },
  ],
};

const MOCK_CE_DETAIL: WikiCeDetail = {
  id: 1412,
  collectionNo: 1412,
  name: '白龙之瞳',
  nameCn: '白龙之瞳',
  nameJp: '白竜の瞳',
  nameEn: 'Eyes of the White Dragon',
  rarity: 4,
  cost: 9,
  lvMax: 80,
  atkBase: 100,
  atkMax: 100,
  hpBase: 100,
  hpMax: 100,
  illustrator: 'CHOCO',
  obtain: 'bond',
  category: 'bond',
  icon: ICON_CE,
  portrait: PORTRAIT_STAGE_3,
  profile: '妖精骑士兰斯洛特的羁绊礼装。',
  skills: [],
  bondSvtId: SERVANT_MELUSINE_ID,
  bondSvtName: '妖精骑士兰斯洛特',
  bondSvtIcon: makeSvgDataUri('妖兰', '#0284c7'),
};

function buildMockLore(id: number): WikiServantLore {
  return {
    id,
    sourceRegion: 'CN',
    comments: [
      {
        id: 1,
        title: '角色详细',
        condMessage: '初始解锁',
        comment: '作为妖精国最强的骑士之一，在战场上以极速剑技与龙息驰骋。',
      },
      {
        id: 2,
        title: '羁绊故事 1',
        condMessage: '羁绊 Lv.1 开放',
        comment: '身高/体重：147cm·20kg，平时沉着冷静，但在御主面前会流露坦率的一面。',
      },
    ],
    voiceGroups: [
      {
        groupType: 'myRoom',
        label: '个人空间',
        lines: [
          {
            key: `${id}_myroom_1`,
            name: '对话 1',
            subtitle: '御主，随时可以出发。无论前方是什么敌人，我都会为你开辟道路。',
            subtitleCn: '御主，随时可以出发。无论前方是什么敌人，我都会为你开辟道路。',
            subtitleJp: 'マスター、いつでも出撃できるよ。',
            audioUrl: 'https://example.invalid/mock-voice-1.mp3',
            groupType: 'myRoom',
          },
          {
            key: `${id}_myroom_2`,
            name: '对话 2',
            subtitle: '喜欢的东西？当然是闪闪发光的宝物，还有御主专注的样子。',
            subtitleCn: '喜欢的东西？当然是闪闪发光的宝物，还有御主专注的样子。',
            subtitleJp: '好きなもの？もちろんキラキラしたものさ。',
            audioUrl: 'https://example.invalid/mock-voice-2.mp3',
            groupType: 'myRoom',
          },
        ],
      },
    ],
  };
}

interface MockRouteTracker {
  servantDetailRequests: string[];
  servantLoreRequests: string[];
  itemsFetchCount: number;
}

async function setupWikiMocks(
  page: Page,
  opts?: {
    android?: boolean;
    language?: 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR';
    theme?: 'light' | 'dark';
    accentColor?: string;
    failItemsFirstTime?: boolean;
  },
): Promise<MockRouteTracker> {
  const tracker: MockRouteTracker = {
    servantDetailRequests: [],
    servantLoreRequests: [],
    itemsFetchCount: 0,
  };

  const lang = opts?.language ?? 'zh-CN';
  const theme = opts?.theme ?? 'light';
  const accentColor = opts?.accentColor ?? 'deepsea';

  const mockMxuConfig = {
    version: '1.0',
    instances: [{ id: 'default', name: '国服主号', tasks: [], schedulePolicies: [] }],
    settings: {
      language: lang,
      theme,
      accentColor,
    },
    lastActiveInstanceId: 'default',
  };

  await page.route('**/api/interface', (route) =>
    route.fulfill({
      json: {
        interface: createFgaInterface(),
        translations: {},
        basePath: '',
        dataPath: '/fixture',
      },
    }),
  );
  let mockConfigRev = 1;
  let latestConfig: Record<string, unknown> = mockMxuConfig;
  await page.route('**/api/config/snapshot', (route) =>
    route.fulfill({ json: { revision: `mock-rev-${mockConfigRev}`, config: latestConfig } }),
  );
  await page.route('**/api/config', (route) => {
    mockConfigRev += 1;
    try {
      const body = route.request().postDataJSON() as { config?: Record<string, unknown> } | null;
      if (body?.config) latestConfig = body.config;
    } catch {
      // keep latestConfig
    }
    return route.fulfill({
      json: { revision: `mock-rev-${mockConfigRev}`, config: latestConfig },
    });
  });
  await page.route('**/api/maa/**', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/logs', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/focus/pending', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/local-file*', (route) => route.fulfill({ status: 404 }));
  await page.routeWebSocket('**/api/ws', () => {});
  await page.route('**/api/chaldea/status', (route) =>
    route.fulfill({ json: MOCK_CHALDEA_STATUS }),
  );
  await page.route('**/api/chaldea/index/core', (route) =>
    route.fulfill({
      json: {
        dataVersion: MOCK_CHALDEA_STATUS.dataVersion,
        updatedUtc: MOCK_CHALDEA_STATUS.updatedUtc,
        atlasMirrorCn: true,
        servants: MOCK_SERVANTS,
        traitCatalog: MOCK_TRAIT_CATALOG,
        classNames: MOCK_CLASS_NAMES,
      },
    }),
  );
  await page.route('**/api/chaldea/index/craftEssences', (route) =>
    route.fulfill({ json: { craftEssences: MOCK_CES } }),
  );
  await page.route('**/api/chaldea/index/items', (route) => {
    tracker.itemsFetchCount += 1;
    if (opts?.failItemsFirstTime && tracker.itemsFetchCount === 1) {
      return route.fulfill({ status: 500, body: 'Simulated section load error' });
    }
    return route.fulfill({ json: { items: MOCK_ITEMS } });
  });
  await page.route('**/api/chaldea/index/misc', (route) =>
    route.fulfill({ json: { mysticCodes: MOCK_MCS, commandCodes: [] } }),
  );
  await page.route('**/api/chaldea/index/enemies', (route) =>
    route.fulfill({ json: { enemies: MOCK_ENEMIES } }),
  );
  await page.route('**/api/chaldea/index', (route) =>
    route.fulfill({
      json: {
        dataVersion: MOCK_CHALDEA_STATUS.dataVersion,
        updatedUtc: MOCK_CHALDEA_STATUS.updatedUtc,
        atlasMirrorCn: true,
        servants: MOCK_SERVANTS,
        traitCatalog: MOCK_TRAIT_CATALOG,
        craftEssences: MOCK_CES,
        items: MOCK_ITEMS,
        mysticCodes: MOCK_MCS,
        commandCodes: [],
        enemies: MOCK_ENEMIES,
        classNames: MOCK_CLASS_NAMES,
      },
    }),
  );
  await page.route('**/api/chaldea/servant/*/lore*', (route) => {
    const url = route.request().url();
    tracker.servantLoreRequests.push(url);
    const match = /\/servant\/(\d+)\/lore/.exec(url);
    const id = match ? Number(match[1]) : SERVANT_MELUSINE_ID;
    return route.fulfill({ json: buildMockLore(id) });
  });
  await page.route('**/api/chaldea/servant/*', (route) => {
    const url = route.request().url();
    if (url.includes('/lore')) {
      return route.fallback();
    }
    tracker.servantDetailRequests.push(url);
    const match = /\/servant\/(\d+)/.exec(url);
    const id = match ? Number(match[1]) : SERVANT_MELUSINE_ID;
    const detail =
      id === SERVANT_MELUSINE_ID
        ? MELUSINE_DETAIL
        : id === SERVANT_MEDUSA_ID
          ? MEDUSA_DETAIL
          : id === SERVANT_CASTORIA_ID
            ? CASTORIA_DETAIL
            : { ...MEDUSA_DETAIL, id, name: `测试从者 ${id}`, nameCn: `测试从者 ${id}` };
    return route.fulfill({ json: detail });
  });
  await page.route('**/api/chaldea/item/*', (route) =>
    route.fulfill({ json: MOCK_ITEM_EVIL_BONE_DETAIL }),
  );
  await page.route('**/api/chaldea/ce/*', (route) => route.fulfill({ json: MOCK_CE_DETAIL }));

  await page.addInitScript(
    ({ android, lang: initLang, theme: initTheme, accentColor: initAccent }) => {
      if (android) {
        (window as unknown as Record<string, unknown>).__FGAA_ANDROID__ = true;
      }
      localStorage.setItem('mxu-language', initLang);
      localStorage.setItem('fgaa-wiki-region', 'cn');
      localStorage.setItem(
        'mxu-webui-appearance',
        JSON.stringify({
          theme: initTheme,
          accentColor: initAccent,
          skinId: 'default',
          skinReducedMotion: false,
          language: initLang,
          backgroundOpacity: 50,
          customAccents: [],
        }),
      );
      localStorage.removeItem('mxu-config-FGAA');

      // Spy on Audio / HTMLMediaElement play to verify zero auto-play on TOC voice jumps
      (window as unknown as Record<string, number>).__MOCK_AUDIO_PLAY_COUNT__ = 0;
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function patchedPlay(...args) {
        (window as unknown as Record<string, number>).__MOCK_AUDIO_PLAY_COUNT__ += 1;
        return origPlay.apply(this, args);
      };
    },
    { android: Boolean(opts?.android), lang, theme, accentColor },
  );

  return tracker;
}

async function openChaldeaServants(page: Page) {
  await page.goto('/');
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await skipBtn.click();
  }
  await page.locator('#fgaa-tab-chaldea').click();
  await expect(page.locator('#fgaa-page-chaldea')).toBeVisible();
  await expect(page.locator('#fgaa-wiki-search-input')).toBeVisible({ timeout: 15000 });
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(2);
}

async function assertNoDocumentVerticalScroll(page: Page) {
  const verticalOverflow = await page.evaluate(
    () => document.documentElement.scrollHeight - document.documentElement.clientHeight,
  );
  expect(verticalOverflow).toBeLessThanOrEqual(2);
}

async function getListScrollElement(page: Page) {
  const listContainer = page
    .locator('#fgaa-page-chaldea .overflow-y-auto')
    .filter({ has: page.locator('[data-wiki-item-key]') })
    .first();
  await expect(listContainer).toBeVisible();
  return listContainer;
}

// ============================================================================
// Row 1: 1280×720 Desktop Table Alignment, Long Name, Sort Sync, Zero Requests
// ============================================================================
test('Row 1 (Desktop 1280x720): table column alignment, long name, ATK sort sync, zero detail fetches, cost=0 & missing fields', async ({
  page,
}) => {
  test.setTimeout(90000);
  const tracker = await setupWikiMocks(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openChaldeaServants(page);

  const table = page.getByTestId('servant-desktop-table');
  await expect(table).toBeVisible();
  await expect(table).toHaveAttribute('data-table-tier', 'standard');
  await assertNoHorizontalOverflow(page);
  await assertNoDocumentVerticalScroll(page);

  const longNameRow = page.getByTestId(`wiki-servant-row-${SERVANT_LONG_NAME_ID}`);
  await expect(longNameRow).toBeVisible();

  // Compare header [role="columnheader"] horizontal bounds with row column children bounds
  const alignment = await page.evaluate((longRowId) => {
    const header = document.querySelector('[data-testid="servant-desktop-table-header"]');
    const row = document.querySelector(`[data-testid="wiki-servant-row-${longRowId}"]`);
    if (!header || !row) return null;
    const hCols = Array.from(header.children).map((el) => el.getBoundingClientRect());
    const rCols = Array.from(row.children).map((el) => el.getBoundingClientRect());
    return {
      headerCount: hCols.length,
      rowCount: rCols.length,
      deltas: hCols.map((hc, idx) => ({
        idx,
        leftDiff: Math.abs(hc.left - (rCols[idx]?.left ?? -999)),
        rightDiff: Math.abs(hc.right - (rCols[idx]?.right ?? -999)),
      })),
      nameRight: rCols[0]?.right ?? 0,
      atkLeft: rCols[6]?.left ?? 0,
      hpLeft: rCols[7]?.left ?? 0,
    };
  }, SERVANT_LONG_NAME_ID);

  expect(alignment).not.toBeNull();
  expect(alignment!.headerCount).toBe(8);
  expect(alignment!.rowCount).toBe(8);
  for (const d of alignment!.deltas) {
    expect(d.leftDiff, `col ${d.idx} left diff`).toBeLessThanOrEqual(2);
    expect(d.rightDiff, `col ${d.idx} right diff`).toBeLessThanOrEqual(2);
  }
  expect(alignment!.nameRight).toBeLessThanOrEqual(alignment!.atkLeft + 1);
  expect(alignment!.atkLeft).toBeLessThan(alignment!.hpLeft);

  // Verify missing npType & attribute render '—'
  const missingRow = page.getByTestId(`wiki-servant-row-${SERVANT_MISSING_ID}`);
  await expect(missingRow).toBeVisible();
  const missingColsText = await missingRow.evaluate((el) =>
    Array.from(el.children).map((c) => (c.textContent ?? '').trim()),
  );
  // standard tier cols: [0]=servant, [1]=rarity, [2]=class, [3]=np, [4]=cards, [5]=attribute, [6]=atk, [7]=hp
  expect(missingColsText[3]).toContain('—');
  expect(missingColsText[5]).toBe('—');

  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-desktop-1280-table.png` });

  // Scroll list down, then click ATK column header -> toolbar sort syncs & scrollTop resets to 0
  const listScroll = await getListScrollElement(page);
  await listScroll.evaluate((el) => {
    el.scrollTop = 420;
  });
  await expect.poll(() => listScroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(200);

  await page.getByTestId('servant-table-sort-atk').click();
  await expect(page.getByTestId('wiki-sort-menu-btn')).toContainText('ATK ↓');
  await expect.poll(() => listScroll.evaluate((el) => el.scrollTop)).toBe(0);

  // First rendered row must be highest-ATK servant (15,890)
  const firstRowTestId = await table
    .locator('[data-testid^="wiki-servant-row-"]')
    .first()
    .getAttribute('data-testid');
  expect(firstRowTestId).toBe(`wiki-servant-row-${SERVANT_LONG_NAME_ID}`);

  // Widen viewport to verify COST column preserves 0 for Mash (No.1) and does NOT show '—'
  await page.setViewportSize({ width: 1400, height: 720 });
  await expect(table).toHaveAttribute('data-table-tier', 'wide');
  await page.locator('#fgaa-wiki-search-input').fill('玛修');
  const mashRow = page.getByTestId(`wiki-servant-row-${SERVANT_MASH_ID}`);
  await expect(mashRow).toBeVisible();
  const mashCols = await mashRow.evaluate((el) =>
    Array.from(el.children).map((c) => (c.textContent ?? '').trim()),
  );
  // wide tier col 8 is COST
  expect(mashCols[8]).toBe('0');

  // Verify Medusa Saber (No.382) fields from summary (earth -> 地, st -> 单体, cost -> 16)
  await page.locator('#fgaa-wiki-search-input').fill('美杜莎');
  const medusaRow = page.getByTestId(`wiki-servant-row-${SERVANT_MEDUSA_ID}`);
  await expect(medusaRow).toBeVisible();
  const medusaCols = await medusaRow.evaluate((el) =>
    Array.from(el.children).map((c) => (c.textContent ?? '').trim()),
  );
  expect(medusaCols[3]).toContain('绿');
  expect(medusaCols[3]).toContain('单体');
  expect(medusaCols[5]).toBe('地');
  expect(medusaCols[6]).toBe('12,183');
  expect(medusaCols[7]).toBe('14,450');
  expect(medusaCols[8]).toBe('16');

  // Resize back to 1280x720 and assert ZERO servant detail/lore requests fired during scroll/sort/resize!
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(tracker.servantDetailRequests).toHaveLength(0);
  expect(tracker.servantLoreRequests).toHaveLength(0);
});

// ============================================================================
// Row 2 & Row 3: 390×844 Android Portrait & 844×390 Android Landscape
// ============================================================================
test('Row 2 & 3 (Android 390x844 Portrait & 844x390 Landscape): mobile reachability, filter sheet, >=2 full landscape cards & sticky filters', async ({
  page,
}) => {
  test.setTimeout(90000);
  await setupWikiMocks(page, { android: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await openChaldeaServants(page);

  // Single topbar iron law
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await assertNoHorizontalOverflow(page);
  await assertNoDocumentVerticalScroll(page);

  // Region selector stays inside viewport at right end
  const regionSelect = page.getByTestId('fgaa-wiki-region-select');
  await expect(regionSelect).toBeVisible();
  const regionRect = await regionSelect.boundingBox();
  expect(regionRect).not.toBeNull();
  expect(regionRect!.x + regionRect!.width).toBeLessThanOrEqual(391);
  expect(regionRect!.x).toBeGreaterThan(240);

  // 3 quick filter groups directly reachable + key mobile buttons >= 40px height
  const searchInput = page.locator('#fgaa-wiki-search-input');
  const classAllBtn = page.getByTestId('wiki-class-filter-all');
  const classSaberBtn = page.getByTestId('wiki-class-filter-1');
  const rarity5Btn = page.getByTestId('wiki-rarity-filter-5');
  const npBusterBtn = page.getByTestId('wiki-np-card-filter-2');
  const npQuickBtn = page.getByTestId('wiki-np-card-filter-3');
  const filterBtn = page.getByTestId('wiki-filter-btn');
  const sortBtn = page.getByTestId('wiki-sort-menu-btn');
  const viewBtn = page.getByTestId('wiki-view-toggle-btn');
  const locDrawerBtn = page.getByTestId('wiki-open-localization-drawer-btn');

  for (const btn of [
    classAllBtn,
    classSaberBtn,
    rarity5Btn,
    npBusterBtn,
    npQuickBtn,
    filterBtn,
    sortBtn,
    viewBtn,
    locDrawerBtn,
  ]) {
    await expect(btn).toBeVisible();
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(40);
  }

  // Verify portrait toolbar stays on ONE single horizontal row at 390px and '绿宝具' is not clipped
  const searchBox = await searchInput.boundingBox();
  expect(searchBox).not.toBeNull();
  for (const btn of [filterBtn, sortBtn, viewBtn, locDrawerBtn]) {
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.abs(box!.y - searchBox!.y)).toBeLessThanOrEqual(4);
    expect(box!.x + box!.width).toBeLessThanOrEqual(391);
  }
  const npQuickBox = await npQuickBtn.boundingBox();
  expect(npQuickBox).not.toBeNull();
  expect(npQuickBox!.x + npQuickBox!.width).toBeLessThanOrEqual(391);

  // Verify portrait class grid displays all 16 items (All + 15 classes) in exactly 2 rows with zero horizontal scroll
  const classGridMetrics = await page.getByTestId('wiki-mobile-class-grid').evaluate((grid) => {
    const buttons = Array.from(grid.querySelectorAll<HTMLElement>('[data-class-filter-id]'));
    const rowTops = new Set(buttons.map((b) => Math.round(b.getBoundingClientRect().top / 4) * 4));
    const gridRect = grid.getBoundingClientRect();
    const allWithinViewport = buttons.every((b) => {
      const r = b.getBoundingClientRect();
      return r.left >= gridRect.left - 1 && r.right <= gridRect.right + 1 && r.right <= 391;
    });
    return {
      count: buttons.length,
      rowCount: rowTops.size,
      noHorizontalScroll: grid.scrollWidth <= grid.clientWidth + 1,
      allWithinViewport,
    };
  });
  expect(classGridMetrics.count).toBe(16);
  expect(classGridMetrics.rowCount).toBe(2);
  expect(classGridMetrics.noHorizontalScroll).toBe(true);
  expect(classGridMetrics.allWithinViewport).toBe(true);

  // Verify quick filter card scrolls away cleanly when browsing down the portrait list
  const portraitList = await getListScrollElement(page);
  const filterCardBefore = await page.getByTestId('wiki-mobile-quick-filter-card').boundingBox();
  await portraitList.evaluate((el) => {
    el.scrollTop = 260;
  });
  await expect.poll(() => portraitList.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(200);
  const filterCardAfter = await page.getByTestId('wiki-mobile-quick-filter-card').boundingBox();
  expect(filterCardBefore).not.toBeNull();
  expect(filterCardAfter).not.toBeNull();
  expect(filterCardAfter!.y).toBeLessThan(filterCardBefore!.y - 100);
  await portraitList.evaluate((el) => {
    el.scrollTop = 0;
  });

  // Trigger a quick filter so Reset button appears & is reachable inside viewport with >= 40px height
  await rarity5Btn.click();
  const resetBtn = page.getByTestId('wiki-servant-reset-filters-btn');
  await expect(resetBtn).toBeVisible();
  const resetBox = await resetBtn.boundingBox();
  expect(resetBox).not.toBeNull();
  expect(resetBox!.height).toBeGreaterThanOrEqual(40);
  expect(resetBox!.x + resetBox!.width).toBeLessThanOrEqual(391);
  await resetBtn.click();

  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-android-390-portrait.png` });

  // Open filter bottom sheet -> verify header does NOT squeeze vertically, search/confirm/close work
  await filterBtn.click();
  const filterModal = page.getByTestId('servant-trait-filter-modal');
  await expect(filterModal).toBeVisible();

  const closeBtn = page.getByTestId('servant-trait-modal-close-btn');
  await expect(closeBtn).toBeVisible();
  const headerCheck = await filterModal.evaluate((modal) => {
    const titleEl = modal.querySelector('h2, h3');
    const closeEl = modal.querySelector('[data-testid="servant-trait-modal-close-btn"]');
    if (!titleEl || !closeEl) return null;
    const tRect = titleEl.getBoundingClientRect();
    const cRect = closeEl.getBoundingClientRect();
    return {
      titleWidth: tRect.width,
      titleHeight: tRect.height,
      verticalOverlap: Math.min(tRect.bottom, cRect.bottom) - Math.max(tRect.top, cRect.top),
      nonOverlappingHorizontal: tRect.right <= cRect.left + 2,
    };
  });
  expect(headerCheck).not.toBeNull();
  expect(headerCheck!.titleWidth).toBeGreaterThanOrEqual(70);
  expect(headerCheck!.titleHeight).toBeLessThanOrEqual(44);
  expect(headerCheck!.verticalOverlap).toBeGreaterThan(0);
  expect(headerCheck!.nonOverlappingHorizontal).toBe(true);

  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-android-390-filter-sheet.png` });

  // Trait search, pick, confirm, and close
  const traitSearch = page.getByTestId('servant-trait-search-input');
  await traitSearch.fill('龙');
  await expect(page.getByTestId('servant-trait-other-dragon')).toBeVisible();
  await page.getByTestId('servant-trait-other-dragon').click();
  await page.getByTestId('servant-trait-apply-btn').click();
  await expect(filterModal).toBeHidden();
  await expect(page.getByTestId('wiki-filter-badge')).toHaveText('1');

  // Reopen and close via close button
  await filterBtn.click();
  await expect(filterModal).toBeVisible();
  await closeBtn.click();
  await expect(filterModal).toBeHidden();

  // Reset filters before switching to Landscape
  await page.getByTestId('wiki-servant-reset-filters-btn').click();
  await expect(page.getByTestId('wiki-servant-reset-filters-btn')).toBeHidden();

  // === Row 3: 844×390 Android Landscape ===
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByTestId('wiki-landscape-toolbar')).toBeVisible();
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await assertNoHorizontalOverflow(page);
  await assertNoDocumentVerticalScroll(page);

  const landscapeList = await getListScrollElement(page);
  // Assert at least 2 full servant cards completely inside the list scroll container viewport!
  const visibleCardsMetrics = await landscapeList.evaluate((listEl) => {
    const listRect = listEl.getBoundingClientRect();
    const cards = Array.from(listEl.querySelectorAll<HTMLElement>('[data-testid^="wiki-servant-card-"]'));
    const fullCards = cards.filter((card) => {
      const r = card.getBoundingClientRect();
      return r.height > 0 && r.top >= listRect.top - 1 && r.bottom <= listRect.bottom + 1;
    });
    return {
      listHeight: listRect.height,
      totalRendered: cards.length,
      fullVisibleCount: fullCards.length,
    };
  });
  expect(
    visibleCardsMetrics.fullVisibleCount,
    `Expected >= 2 full cards in 844x390 landscape, got ${JSON.stringify(visibleCardsMetrics)}`,
  ).toBeGreaterThanOrEqual(2);

  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-android-844-landscape.png` });

  // Scroll list down -> class, rarity, and NP card quick filters remain visible & interactive
  await landscapeList.evaluate((el) => {
    el.scrollTop = 300;
  });
  await expect.poll(() => landscapeList.evaluate((el) => el.scrollTop)).toBeGreaterThan(150);

  await expect(page.getByTestId('wiki-class-filter-1')).toBeVisible();
  await expect(page.getByTestId('wiki-rarity-filter-5')).toBeVisible();
  await expect(page.getByTestId('wiki-np-card-filter-2')).toBeVisible();

  await page.getByTestId('wiki-class-filter-1').click();
  await expect(page.getByTestId('wiki-class-filter-1')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('wiki-rarity-filter-5').click();
  await expect(page.getByTestId('wiki-rarity-filter-5')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('wiki-np-card-filter-2').click();
  await expect(page.getByTestId('wiki-np-card-filter-2')).toHaveAttribute('aria-pressed', 'true');
});

// ============================================================================
// Row 4: Combined Filters (任一 / 同时满足 / 反向筛选 + Preview === Applied + Cancel)
// ============================================================================
test('Row 4 (Desktop): combined quick + trait modal filters (any / all / invert), preview === applied count, cancel preserves list & scroll', async ({
  page,
}) => {
  test.setTimeout(90000);
  await setupWikiMocks(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openChaldeaServants(page);

  // First verify cancel (Escape + Close) preserves scrollTop and original list untouched
  const listScroll = await getListScrollElement(page);
  await listScroll.evaluate((el) => {
    el.scrollTop = 260;
  });
  await expect.poll(() => listScroll.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(200);
  const initialCount = await page.locator('[data-testid^="wiki-servant-row-"]').count();

  await page.getByTestId('wiki-filter-btn').click();
  const modal = page.getByTestId('servant-trait-filter-modal');
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-other-dragon').click();
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  expect(await page.locator('[data-testid^="wiki-servant-row-"]').count()).toBe(initialCount);
  await expect.poll(() => listScroll.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(200);

  // Now select quick filters: Saber + 5★ + Buster -> exact 4 servants (Combo A, B, C, D)
  await page.getByTestId('wiki-class-filter-1').click();
  await page.getByTestId('wiki-rarity-filter-5').click();
  await page.getByTestId('wiki-np-card-filter-2').click();
  await expect(page.locator('[data-testid^="wiki-servant-row-"]')).toHaveCount(4);

  // Open modal and select 2 other traits: Dragon + Divine
  await page.getByTestId('wiki-filter-btn').click();
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-other-dragon').click();
  await page.getByTestId('servant-trait-other-divine').click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-desktop-1280-filter-modal.png` });

  // 1) 任一 (any): matches A, B, C -> 3
  const applyBtn = page.getByTestId('servant-trait-apply-btn');
  await expect(applyBtn).toContainText('3');
  await applyBtn.click();
  await expect(modal).toBeHidden();
  await expect(page.locator('[data-testid^="wiki-servant-row-"]')).toHaveCount(3);
  await expect(page.getByTestId('wiki-applied-other-traits-mode')).toContainText('任一');

  // 2) 同时满足 (all): matches A only -> 1
  await page.getByTestId('wiki-filter-btn').click();
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-match-all-btn').click();
  await expect(applyBtn).toContainText('1');
  await applyBtn.click();
  await expect(page.locator('[data-testid^="wiki-servant-row-"]')).toHaveCount(1);
  await expect(page.getByTestId('wiki-applied-other-traits-mode')).toContainText('同时满足');

  // 3) 反向筛选 + 任一 (invert any): excludes A, B, C -> matches D only -> 1
  await page.getByTestId('wiki-filter-btn').click();
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-match-any-btn').click();
  await modal.getByRole('switch', { name: '反向筛选' }).click();
  await expect(page.getByTestId('servant-trait-invert-status')).toHaveText('开');
  await expect(applyBtn).toContainText('1');
  await applyBtn.click();
  await expect(page.locator('[data-testid^="wiki-servant-row-"]')).toHaveCount(1);
  await expect(page.getByTestId('wiki-servant-row-109803')).toBeVisible();
  await expect(page.getByTestId('wiki-applied-other-traits-mode')).toContainText('排除');

  // 4) 反向筛选 + 同时满足 (invert all): excludes A -> matches B, C, D -> 3
  await page.getByTestId('wiki-filter-btn').click();
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-match-all-btn').click();
  await expect(applyBtn).toContainText('3');
  await applyBtn.click();
  await expect(page.locator('[data-testid^="wiki-servant-row-"]')).toHaveCount(3);

  // 5) Reopen, modify draft, close via button -> list untouched (still 3)
  await page.getByTestId('wiki-filter-btn').click();
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-reset-draft-btn').click();
  await expect(applyBtn).toContainText('4');
  await page.getByTestId('servant-trait-modal-close-btn').click();
  await expect(modal).toBeHidden();
  await expect(page.locator('[data-testid^="wiki-servant-row-"]')).toHaveCount(3);
});

// ============================================================================
// Row 5: Empty State, Error Retry, Advanced Roundtrip & Tab Search Preservation
// ============================================================================
test('Row 5 (Desktop): empty state clear/reset separation, section error retry, advanced trait roundtrip & tab switch preserves search', async ({
  page,
}) => {
  test.setTimeout(90000);
  await setupWikiMocks(page, { failItemsFirstTime: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await openChaldeaServants(page);

  const searchInput = page.locator('#fgaa-wiki-search-input');

  // Search '术呆' + Saber -> zero match -> click '重置筛选' keeps '术呆' and shows Castoria
  await searchInput.fill('术呆');
  await page.getByTestId('wiki-class-filter-1').click();
  await expect(page.getByTestId('wiki-empty-state')).toBeVisible();
  await page.getByTestId('wiki-empty-reset-filters-btn').click();
  await expect(searchInput).toHaveValue('术呆');
  await expect(page.getByTestId(`wiki-servant-row-${SERVANT_CASTORIA_ID}`)).toBeVisible();

  // Re-select Saber -> zero match -> click '清空搜索' clears ONLY search and keeps Saber
  await page.getByTestId('wiki-class-filter-1').click();
  await expect(page.getByTestId('wiki-empty-state')).toBeVisible();
  await page.getByTestId('wiki-empty-clear-search-btn').click();
  await expect(searchInput).toHaveValue('');
  await expect(page.getByTestId('wiki-class-filter-1')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId(`wiki-servant-row-${SERVANT_LONG_NAME_ID}`)).toBeVisible();

  // Tab switching preserves per-tab search
  await page.getByTestId('wiki-servant-reset-filters-btn').click();
  await searchInput.fill('术呆');
  await page.locator('#fgaa-page-chaldea aside').getByRole('button', { name: '概念礼装' }).click();
  await expect(searchInput).toHaveValue('');
  await page.locator('#fgaa-page-chaldea aside').getByRole('button', { name: '从者图鉴' }).click();
  await expect(searchInput).toHaveValue('术呆');

  // Section error (HTTP 500 on items) -> role="alert" + Retry recovers
  await page.locator('#fgaa-page-chaldea aside').getByRole('button', { name: '素材道具' }).click();
  const sectionError = page.getByTestId('wiki-section-error');
  await expect(sectionError).toBeVisible();
  await expect(sectionError).toHaveAttribute('role', 'alert');
  await page.getByTestId('wiki-retry-section-btn').click();
  await expect(sectionError).toBeHidden();
  await expect(page.locator('#fgaa-page-chaldea').getByText('凶骨')).toBeVisible();

  // Switch back to Servants -> Advanced Trait Combo roundtrip
  await page.locator('#fgaa-page-chaldea aside').getByRole('button', { name: '从者图鉴' }).click();
  await expect(searchInput).toHaveValue('术呆');
  await page.getByTestId('wiki-rarity-filter-5').click();
  await page.getByTestId('wiki-np-card-filter-1').click();

  await page.getByTestId('wiki-filter-btn').click();
  const modal = page.getByTestId('servant-trait-filter-modal');
  await expect(modal).toBeVisible();
  await page.getByTestId('servant-trait-np-support').click();
  await page.getByTestId('servant-trait-gender-female').click();

  // Scroll modal body down and pick another trait before opening Advanced
  const modalBody = modal.locator('[data-modal-body="true"]');
  await modalBody.evaluate((el) => {
    el.scrollTop = 220;
  });
  const savedModalScrollTop = await modalBody.evaluate((el) => el.scrollTop);
  expect(savedModalScrollTop).toBeGreaterThan(100);
  await page.getByTestId('servant-trait-other-dragon').click();

  await page.getByTestId('servant-trait-open-advanced-btn').click();
  await expect(modal).toBeHidden();

  // Verify omitted notice lists omitted conditions (search, rarity, npCard, npType)
  const omittedNotice = page.getByTestId('wiki-trait-omitted-notice');
  await expect(omittedNotice).toBeVisible();
  await expect(omittedNotice).toContainText('搜索词');
  await expect(omittedNotice).toContainText('星级');
  await expect(omittedNotice).toContainText('宝具颜色');
  await expect(omittedNotice).toContainText('宝具范围');

  // Click Back -> filter modal reopens with preserved draft & scrollTop, main list untouched
  await page.locator('#fgaa-page-chaldea').getByRole('button', { name: /返回列表/ }).click();
  await expect(modal).toBeVisible();
  await expect(page.getByTestId('servant-trait-np-support')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('servant-trait-gender-female')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('servant-trait-other-dragon')).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => modal.locator('[data-modal-body="true"]').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(80);

  // Close modal -> main list still has no panel filter badge applied
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('wiki-filter-badge')).toHaveCount(0);
});

// ============================================================================
// Row 6: Long List & Cross-Page Navigation Stack (Desktop & Android)
// ============================================================================
test('Row 6 (Desktop & Android): long list infinite load, cross-page stack back labels, preserved tab/form/scrollTop/focus', async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  await setupWikiMocks(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openChaldeaServants(page);

  // Initially loaded 48 items; Medusa Saber (No.382) is past index 48
  const rowLocator = page.locator('[data-testid^="wiki-servant-row-"]');
  await expect(rowLocator).toHaveCount(48);

  const listScroll = await getListScrollElement(page);
  await listScroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect.poll(() => rowLocator.count()).toBe(MOCK_SERVANTS.length);

  // Scroll Medusa Saber into view and capture scrollTop before opening
  const medusaRow = page.getByTestId(`wiki-servant-row-${SERVANT_MEDUSA_ID}`);
  await medusaRow.scrollIntoViewIfNeeded();
  const savedScrollTop = await listScroll.evaluate((el) => el.scrollTop);
  expect(savedScrollTop).toBeGreaterThan(300);

  await medusaRow.click();
  const detailRoot = page.locator('#fgaa-page-chaldea');
  await expect(detailRoot.getByRole('button', { name: '返回列表' })).toBeVisible();

  // Switch combat form to Form 2, then switch to '再临与素材'
  await detailRoot.getByRole('button', { name: '第三再临解放形态' }).click();
  await detailRoot.getByRole('tab', { name: '再临与素材' }).click();
  await expect(detailRoot.getByRole('tab', { name: '再临与素材' })).toHaveAttribute(
    'aria-selected',
    'true',
  );

  // Click Material '凶骨' -> verify contextual back label '返回美杜莎(Saber)'
  await detailRoot.getByRole('button', { name: /凶骨/ }).first().click();
  await expect(detailRoot.getByRole('button', { name: '返回美杜莎(Saber)' })).toBeVisible();

  // Click linked Servant '阿尔托莉雅·卡斯特' -> verify contextual back label '返回凶骨'
  await detailRoot.getByRole('button', { name: /阿尔托莉雅·卡斯特/ }).first().click();
  await expect(detailRoot.getByRole('button', { name: '返回凶骨' })).toBeVisible();

  // Pop layer 1: Castoria -> 凶骨
  await detailRoot.getByRole('button', { name: '返回凶骨' }).click();
  await expect(detailRoot.getByRole('button', { name: '返回美杜莎(Saber)' })).toBeVisible();

  // Pop layer 2: 凶骨 -> Medusa Saber (verify tab & combat form preserved!)
  await detailRoot.getByRole('button', { name: '返回美杜莎(Saber)' }).click();
  await expect(detailRoot.getByRole('button', { name: '返回列表' })).toBeVisible();
  await expect(detailRoot.getByRole('tab', { name: '再临与素材' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  // Check combat form 2 stayed selected
  await detailRoot.getByRole('tab', { name: '宝具与技能' }).click();
  await expect(detailRoot.getByRole('heading', { name: '黄金之剑（解放）EX' })).toBeVisible();

  // Pop layer 3: Medusa Saber -> List (verify loaded count, scrollTop, and restored keyboard focus!)
  await detailRoot.getByRole('button', { name: '返回列表' }).click();
  await expect(rowLocator).toHaveCount(MOCK_SERVANTS.length);
  const restoredScrollTop = await listScroll.evaluate((el) => el.scrollTop);
  expect(Math.abs(restoredScrollTop - savedScrollTop)).toBeLessThanOrEqual(8);
  const activeTestId = await page.evaluate(() =>
    document.activeElement?.getAttribute('data-testid'),
  );
  expect(activeTestId).toBe(`wiki-servant-row-${SERVANT_MEDUSA_ID}`);

  // === Android contextual #fgaa-mobile-back-button aria-label stack ===
  const androidCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const androidPage = await androidCtx.newPage();
  await setupWikiMocks(androidPage, { android: true });
  await openChaldeaServants(androidPage);

  await androidPage.locator('#fgaa-wiki-search-input').fill('美杜莎');
  await androidPage.getByTestId(`wiki-servant-card-${SERVANT_MEDUSA_ID}`).click();
  const mobileBack = androidPage.locator('#fgaa-mobile-back-button');
  await expect(mobileBack).toHaveAttribute('aria-label', '返回列表');
  await expect(androidPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);

  await androidPage.locator('#fgaa-page-chaldea').getByRole('tab', { name: '再临与素材' }).click();
  await androidPage.locator('#fgaa-page-chaldea').getByRole('button', { name: /凶骨/ }).first().click();
  await expect(mobileBack).toHaveAttribute('aria-label', '返回美杜莎(Saber)');

  await androidPage.locator('#fgaa-page-chaldea').getByRole('button', { name: /阿尔托莉雅·卡斯特/ }).first().click();
  await expect(mobileBack).toHaveAttribute('aria-label', '返回凶骨');

  await mobileBack.click();
  await expect(mobileBack).toHaveAttribute('aria-label', '返回美杜莎(Saber)');
  await mobileBack.click();
  await expect(mobileBack).toHaveAttribute('aria-label', '返回列表');
  await mobileBack.click();
  await expect(androidPage.locator('#fgaa-wiki-search-input')).toBeVisible();
  await androidCtx.close();
});

// ============================================================================
// Row 7 & Row 8: Direct TOC Jump (目录直达) & TOC Adaptation (目录适配)
// ============================================================================
test('Row 7 & 8 (Desktop 1280/980 & Android): direct TOC jumps, lazy lore without autoplay, dynamic form TOC, narrow popover & mobile TOC sheet', async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const tracker = await setupWikiMocks(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openChaldeaServants(page);

  await page.getByTestId(`wiki-servant-row-${SERVANT_MELUSINE_ID}`).click();
  const tocRail = page.getByTestId('wiki-servant-toc-rail');
  await expect(tocRail).toBeVisible();
  await expect(page.getByTestId('wiki-detail-toc-desktop-btn')).toHaveCount(0);

  // Verify ZERO /lore requests initially
  expect(tracker.servantLoreRequests).toHaveLength(0);

  const detailScroll = page
    .locator('#fgaa-page-chaldea .overflow-y-auto')
    .filter({ has: page.getByRole('tab', { name: '宝具与技能' }) })
    .first();
  await expect(detailScroll).toBeVisible();

  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-desktop-1280-detail-toc.png` });

  // 1) Click TOC item '技能 3' -> heading sits below sticky tabs + form switcher
  const skill3Toc = tocRail.getByTestId('wiki-toc-item-combat:skill:3');
  await expect(skill3Toc).toContainText('光辉之境界 A');
  await skill3Toc.click();

  await expect
    .poll(async () => {
      return detailScroll.evaluate((scrollEl) => {
        const heading = scrollEl.querySelector<HTMLElement>('[data-wiki-anchor="combat:skill:3"]');
        const stickyEls = Array.from(scrollEl.querySelectorAll<HTMLElement>('.sticky'));
        if (!heading || stickyEls.length === 0) return -999;
        const stickyBottom = Math.max(...stickyEls.map((el) => el.getBoundingClientRect().bottom));
        return heading.getBoundingClientRect().top - stickyBottom;
      });
    })
    .toBeGreaterThanOrEqual(-2);

  // 2) Click '附加技能强化' -> switches to '再临与素材' and scrolls heading below sticky tabs
  await tocRail.getByTestId('wiki-toc-group-toggle-materials').click();
  await tocRail.getByTestId('wiki-toc-item-materials:append').click();
  await expect(page.locator('#fgaa-page-chaldea').getByRole('tab', { name: '再临与素材' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect
    .poll(async () => {
      return detailScroll.evaluate((scrollEl) => {
        const heading = scrollEl.querySelector<HTMLElement>('[data-wiki-anchor="materials:append"]');
        const stickyEls = Array.from(scrollEl.querySelectorAll<HTMLElement>('.sticky'));
        if (!heading || stickyEls.length === 0) return -999;
        const stickyBottom = Math.max(...stickyEls.map((el) => el.getBoundingClientRect().bottom));
        return heading.getBoundingClientRect().top - stickyBottom;
      });
    })
    .toBeGreaterThanOrEqual(-2);

  // 3) Click '个人空间对话与语音' -> switches to '资料与语音', expands voices, triggers /lore on demand, NO autoplay!
  await tocRail.getByTestId('wiki-toc-group-toggle-profile').click();
  await tocRail.getByTestId('wiki-toc-item-profile:voices').click();
  await expect(page.locator('#fgaa-page-chaldea').getByRole('tab', { name: '资料与语音' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect.poll(() => tracker.servantLoreRequests.length).toBeGreaterThanOrEqual(1);
  await expect(
    page.locator('[data-wiki-anchor="profile:voices"] button[aria-expanded="true"]'),
  ).toBeVisible();
  const playCalls = await page.evaluate(
    () => (window as unknown as Record<string, number>).__MOCK_AUDIO_PLAY_COUNT__,
  );
  expect(playCalls).toBe(0);

  // 4) Click '概览' -> scrolls to top while keeping '资料与语音' tab
  await tocRail.getByTestId('wiki-toc-item-overview').click();
  await expect.poll(() => detailScroll.evaluate((el) => el.scrollTop)).toBeLessThanOrEqual(2);
  await expect(page.locator('#fgaa-page-chaldea').getByRole('tab', { name: '资料与语音' })).toHaveAttribute(
    'aria-selected',
    'true',
  );

  // 5) Click Back ONCE -> returns straight to list (TOC jumps did NOT add history layers!)
  await page.locator('#fgaa-page-chaldea').getByRole('button', { name: '返回列表' }).click();
  await expect(page.getByTestId('servant-desktop-table')).toBeVisible();

  // === Row 8: TOC Adaptation ===
  await page.getByTestId(`wiki-servant-row-${SERVANT_MELUSINE_ID}`).click();
  await expect(tocRail).toBeVisible();

  // Switch combat form -> TOC skill 3 name updates dynamically, zero dead anchors
  await page.locator('#fgaa-page-chaldea').getByRole('button', { name: '第三再临（全体红）' }).click();
  await expect(tocRail.getByTestId('wiki-toc-item-combat:skill:3')).toContainText('白龙之翼 EX');

  const deadAnchors = await page.evaluate(() => {
    const rail = document.querySelector('[data-testid="wiki-servant-toc-rail"]');
    if (!rail) return ['NO_RAIL'];
    const combatButtons = Array.from(
      rail.querySelectorAll<HTMLElement>('[data-toc-parent-group="combat"]'),
    );
    const missing: string[] = [];
    for (const btn of combatButtons) {
      const id = btn.dataset.tocItemId ?? '';
      if (!document.querySelector(`[data-wiki-anchor="${id}"]`)) {
        missing.push(id);
      }
    }
    return missing;
  });
  expect(deadAnchors).toEqual([]);

  // Scroll to bottom -> last short section ('combat:append') gets aria-current="location"
  const activeDetailScroll = page
    .locator('#fgaa-page-chaldea .overflow-y-auto')
    .filter({ has: page.getByRole('tab', { name: '宝具与技能' }) })
    .first();
  await activeDetailScroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(tocRail.getByTestId('wiki-toc-item-combat:append')).toHaveAttribute(
    'aria-current',
    'location',
  );

  // Resize desktop narrower (980x720) -> rail hides, popover button appears, Esc preserves scrollTop
  await page.setViewportSize({ width: 980, height: 720 });
  await expect(tocRail).toHaveCount(0);
  const desktopTocBtn = page.getByTestId('wiki-detail-toc-desktop-btn');
  await expect(desktopTocBtn).toBeVisible();
  await assertNoHorizontalOverflow(page);

  const beforePopoverScrollTop = await activeDetailScroll.evaluate((el) => el.scrollTop);
  await desktopTocBtn.click();
  const popover = page.getByTestId('wiki-servant-toc-popover');
  await expect(popover).toBeVisible();
  await page.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-desktop-980-toc-popover.png` });

  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  expect(await activeDetailScroll.evaluate((el) => el.scrollTop)).toBe(beforePopoverScrollTop);

  // Android portrait & landscape TOC button inside single topbar + sheet open/close
  const androidCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const androidPage = await androidCtx.newPage();
  await androidPage.emulateMedia({ reducedMotion: 'reduce' });
  await setupWikiMocks(androidPage, { android: true });
  await openChaldeaServants(androidPage);
  await androidPage.getByTestId(`wiki-servant-card-${SERVANT_MELUSINE_ID}`).click();

  await expect(androidPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  const mobileTocBtn = androidPage
    .locator('header.fgaa-mobile-topbar')
    .getByTestId('wiki-detail-toc-mobile-btn');
  await expect(mobileTocBtn).toBeVisible();
  await mobileTocBtn.click();
  const mobileTocSheet = androidPage.getByTestId('wiki-servant-toc-sheet');
  await expect(mobileTocSheet).toBeVisible();
  await androidPage.screenshot({
    path: `${SHOT_DIR}/chaldea-wiki-android-390-detail-toc-sheet.png`,
  });
  await androidPage.keyboard.press('Escape');
  await expect(mobileTocSheet).toBeHidden();

  // Android Landscape 844x390 TOC sheet check
  await androidPage.setViewportSize({ width: 844, height: 390 });
  await expect(androidPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await expect(mobileTocBtn).toBeVisible();
  await assertNoHorizontalOverflow(androidPage);
  await mobileTocBtn.click();
  await expect(mobileTocSheet).toBeVisible();
  await androidPage.keyboard.press('Escape');
  await expect(mobileTocSheet).toBeHidden();
  await androidCtx.close();
});

// ============================================================================
// Row 9: Detail Parity & Multi-Form AI (Desktop & Android Grouped Menu)
// ============================================================================
test('Row 9 (Desktop & Android): detail parity (hero/portraits/OC/upgrades), multi-form AI menu & Android grouped actions menu', async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  await setupWikiMocks(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openChaldeaServants(page);

  await page.getByTestId(`wiki-servant-row-${SERVANT_MELUSINE_ID}`).click();
  const chaldeaRoot = page.locator('#fgaa-page-chaldea');

  // Verify hero card fields & portrait switch
  await expect(chaldeaRoot).toContainText('高野麻里佳');
  await expect(chaldeaRoot).toContainText('CHOCO');
  await expect(chaldeaRoot).toContainText('COST 16');
  await expect(chaldeaRoot).toContainText('12,146');
  await expect(chaldeaRoot).toContainText('14,175');

  const portraitImg = chaldeaRoot.locator('img[alt*="妖精骑士兰斯洛特"]').first();
  const stage1Src = await portraitImg.getAttribute('src');
  await chaldeaRoot.getByRole('button', { name: '灵基再临 2', exact: true }).click();
  const stage2Src = await portraitImg.getAttribute('src');
  expect(stage2Src).not.toBe(stage1Src);

  // Verify NP, OC scaling, skill upgrade toggle & Append skills
  await expect(chaldeaRoot).toContainText('至今仍未触及的无垢湖光');
  await expect(chaldeaRoot).toContainText('OC100%');
  await expect(chaldeaRoot).toContainText('1800%');
  await expect(
    chaldeaRoot.locator('[data-wiki-anchor="combat:np"]').getByRole('button', { name: '强化前' }),
  ).toBeVisible();
  await expect(
    chaldeaRoot.locator('[data-wiki-anchor="combat:skill:1"]').getByRole('button', { name: '强化前' }),
  ).toBeVisible();
  await expect(
    chaldeaRoot.locator('[data-wiki-anchor="combat:skill:1"]').getByRole('button', { name: '强化后' }),
  ).toBeVisible();
  await expect(chaldeaRoot).toContainText('魔力装填');

  // Switch to Form 2 -> open Ask AI menu (ZERO navigation on open!) -> click Growth Plan -> prompt has Form 2 label
  await chaldeaRoot.getByRole('button', { name: '第三再临（全体红）' }).click();
  await expect(chaldeaRoot).toContainText('纯洁绽放之光');

  const askAiBtn = page.getByTestId('wiki-servant-ask-ai-menu-btn');
  await askAiBtn.click();
  await expect(page.locator('#fgaa-page-chaldea')).toBeVisible();
  await expect(page.locator('#fgaa-page-assistant')).toBeHidden();
  await expect(page.getByTestId('wiki-servant-ai-growth-btn')).toBeVisible();
  await expect(page.getByTestId('wiki-servant-ai-team-btn')).toBeVisible();

  await page.getByTestId('wiki-servant-ai-growth-btn').click();
  await expect(page.locator('#fgaa-page-assistant')).toBeVisible();
  await expect(page.locator('#fgaa-page-assistant')).toContainText('第三再临（全体红）');
  await expect(page.locator('#fgaa-page-assistant')).toContainText(String(SERVANT_MELUSINE_ID));

  // === Android grouped actions menu ===
  const androidCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const androidPage = await androidCtx.newPage();
  await setupWikiMocks(androidPage, { android: true });
  await openChaldeaServants(androidPage);

  await androidPage.getByTestId(`wiki-servant-card-${SERVANT_MELUSINE_ID}`).click();
  await androidPage.locator('#fgaa-page-chaldea').getByRole('button', { name: '第三再临（全体红）' }).click();

  const actionsBtn = androidPage.getByTestId('wiki-servant-mobile-actions-btn');
  const tocBtn = androidPage.getByTestId('wiki-detail-toc-mobile-btn');
  await expect(actionsBtn).toBeVisible();
  await expect(tocBtn).toBeVisible();
  await expect(actionsBtn).toHaveAttribute('data-menu-icon', 'ai');
  await expect(androidPage.locator('#fgaa-mobile-menu-button')).toHaveCount(0);
  const [actionsRect, tocRect] = await Promise.all([
    actionsBtn.boundingBox(),
    tocBtn.boundingBox(),
  ]);
  expect(actionsRect).not.toBeNull();
  expect(tocRect).not.toBeNull();
  expect(tocRect!.x).toBeGreaterThan(actionsRect!.x);

  await actionsBtn.click();
  const actionsMenu = androidPage.getByTestId('fgaa-mobile-actions-menu');
  await expect(actionsMenu).toBeVisible();
  await expect(actionsMenu).toContainText('询问 AI');
  await expect(actionsMenu).toContainText('AI 翻译');
  await expect(actionsMenu).toContainText('社区汉化');
  await expect(androidPage.locator('#fgaa-page-chaldea')).toBeVisible();

  await androidPage.screenshot({
    path: `${SHOT_DIR}/chaldea-wiki-android-390-detail-actions-menu.png`,
  });

  await actionsMenu.getByTestId('wiki-servant-ai-growth-btn').click();
  await expect(androidPage.locator('#fgaa-page-assistant')).toBeVisible();
  await expect(androidPage.locator('#fgaa-page-assistant')).toContainText('第三再临（全体红）');
  await androidCtx.close();
});

// ============================================================================
// Row 10: Themes (Light / Dark / Pearl) & 5 Locales across 3 Viewports
// ============================================================================
test('Row 10: Light, Dark & Pearl themes + 5 locales across 1280x720, 390x844 & 844x390 with zero overflow & single topbar', async ({
  browser,
}) => {
  test.setTimeout(150000);

  // 1) Verify Light, Dark, and Pearl themes across Desktop 1280x720, Android 390x844 & 844x390
  const themes: Array<{ theme: 'light' | 'dark'; accentColor: string }> = [
    { theme: 'light', accentColor: 'deepsea' },
    { theme: 'dark', accentColor: 'deepsea' },
    { theme: 'light', accentColor: 'pearl' },
  ];

  for (const cfg of themes) {
    // Desktop
    const dCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const dPage = await dCtx.newPage();
    await setupWikiMocks(dPage, { theme: cfg.theme, accentColor: cfg.accentColor });
    await openChaldeaServants(dPage);
    await assertNoHorizontalOverflow(dPage);
    await assertNoDocumentVerticalScroll(dPage);

    if (cfg.theme === 'dark') {
      await expect(dPage.locator('html')).toHaveClass(/dark/);
    }
    if (cfg.accentColor === 'pearl') {
      // Ensure --color-on-accent on Pearl is dark ink, NOT white!
      const onAccent = await dPage.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--color-on-accent').trim(),
      );
      expect(onAccent.toLowerCase()).not.toBe('#ffffff');
      expect(onAccent.toLowerCase()).not.toBe('rgb(255, 255, 255)');
      await dPage.screenshot({ path: `${SHOT_DIR}/chaldea-wiki-desktop-pearl-theme.png` });
    }
    await dCtx.close();

    // Android Portrait 390x844 + Landscape 844x390
    const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mPage = await mCtx.newPage();
    await setupWikiMocks(mPage, {
      android: true,
      theme: cfg.theme,
      accentColor: cfg.accentColor,
    });
    await openChaldeaServants(mPage);
    await expect(mPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
    await assertNoHorizontalOverflow(mPage);
    await assertNoDocumentVerticalScroll(mPage);

    await mPage.setViewportSize({ width: 844, height: 390 });
    await expect(mPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
    await assertNoHorizontalOverflow(mPage);
    await assertNoDocumentVerticalScroll(mPage);
    await mCtx.close();
  }

  // 2) Verify all 5 locales (zh-CN, zh-TW, en-US, ja-JP, ko-KR) on Desktop & Android (Portrait + Landscape)
  const locales: Array<'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR'> = [
    'zh-CN',
    'zh-TW',
    'en-US',
    'ja-JP',
    'ko-KR',
  ];

  for (const locale of locales) {
    // Desktop 1280x720
    const dCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale });
    const dPage = await dCtx.newPage();
    await setupWikiMocks(dPage, { language: locale });
    await openChaldeaServants(dPage);
    await assertNoHorizontalOverflow(dPage);
    await assertNoDocumentVerticalScroll(dPage);

    // Verify icon buttons have non-empty accessible names & no raw untranslated 'wiki.' keys leaked
    const filterAria = await dPage.getByTestId('wiki-filter-btn').getAttribute('aria-label');
    const sortAria = await dPage.getByTestId('wiki-sort-menu-btn').getAttribute('aria-label');
    expect(filterAria?.trim().length).toBeGreaterThan(0);
    expect(sortAria?.trim().length).toBeGreaterThan(0);
    const bodyText = await dPage.locator('#fgaa-page-chaldea').innerText();
    expect(bodyText).not.toContain('wiki.table.');
    expect(bodyText).not.toContain('wiki.sort.');
    expect(bodyText).not.toContain('wiki.traitModal.');

    // Verify keyboard navigation on filter button opens modal cleanly
    await dPage.getByTestId('wiki-filter-btn').focus();
    await dPage.keyboard.press('Enter');
    await expect(dPage.getByTestId('servant-trait-filter-modal')).toBeVisible();
    await dPage.keyboard.press('Escape');
    await expect(dPage.getByTestId('servant-trait-filter-modal')).toBeHidden();
    await dCtx.close();

    // Android Portrait 390x844 & Landscape 844x390
    const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale });
    const mPage = await mCtx.newPage();
    await setupWikiMocks(mPage, { android: true, language: locale });
    await openChaldeaServants(mPage);
    await expect(mPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
    await assertNoHorizontalOverflow(mPage);
    await assertNoDocumentVerticalScroll(mPage);

    await mPage.setViewportSize({ width: 844, height: 390 });
    await expect(mPage.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
    await assertNoHorizontalOverflow(mPage);
    await assertNoDocumentVerticalScroll(mPage);
    await mCtx.close();
  }
});
