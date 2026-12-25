import type { FgaConfig } from '../battleLibrary';
import { chaldeaRegionForFga, readChaldeaConfig } from '../chaldeaConfig';
import { summarizeConditionalBattle } from '../conditionalBattleSummary';
import type { Formation, FormationSlot } from '../formation';
import type {
  BattleAllyUnit,
  BattleEnemyUnit,
  BattleEnvironmentConfig,
  BattleQuestRef,
  BattleRecorderEntry,
  BattleSnapshot,
  BattleTraceEntry,
} from '../laplace/types';

export type NameLookup = ReadonlyMap<number, string> | Readonly<Record<number, string>> | null | undefined;

export interface ServantMaterialBrief {
  itemId: number;
  name: string;
  amount: number;
}

export interface ServantGrowthPromptInput {
  servantId: number;
  name: string;
  collectionNo?: number | null;
  rarity?: number | null;
  className?: string | null;
  region?: string | null;
  npCard?: number | null;
  npType?: string | null;
  totalQp?: number | null;
  topMaterials?: readonly ServantMaterialBrief[];
  formLabel?: string | null;
}

export interface ServantTeamPromptInput {
  servantId: number;
  name: string;
  collectionNo?: number | null;
  rarity?: number | null;
  className?: string | null;
  region?: string | null;
  npCard?: number | null;
  npType?: string | null;
  atkMax?: number | null;
  hpMax?: number | null;
  formLabel?: string | null;
}

export interface ItemFarmingPromptInput {
  itemId: number;
  name: string;
  region?: string | null;
  category?: string | null;
  demandServantCount?: number | null;
  totalDemand?: number | null;
  topServants?: ReadonlyArray<{ svtId: number; name: string; total: number }>;
}

export interface CeAdaptationPromptInput {
  ceId: number;
  name: string;
  collectionNo?: number | null;
  rarity?: number | null;
  cost?: number | null;
  atkMax?: number | null;
  hpMax?: number | null;
  region?: string | null;
  category?: string | null;
  effectSummary?: string | null;
  bondServant?: { id: number; name: string } | null;
}

export interface BattleConfigDiagnosisPromptInput {
  configId?: string | null;
  name: string;
  data: FgaConfig;
  regionFallback?: string | null;
  servantNameById?: NameLookup;
  ceNameById?: NameLookup;
  mcNameById?: NameLookup;
}

export interface LaplaceSurvivingEnemy {
  slot: number;
  svtId: number;
  name: string;
  hp: number;
  maxHp: number;
  currentBar: number;
  hpBars: number;
}

export interface LaplaceNpShortfall {
  slot: number;
  svtId: number;
  name: string;
  npPercent: number;
  deficitPercent: number;
}

export interface LaplaceShortfallAnalysis {
  hasShortfall: boolean;
  failed: boolean;
  hasAttackHistory: boolean;
  survivingEnemies: LaplaceSurvivingEnemy[];
  totalRemainingHp: number;
  npShortfalls: LaplaceNpShortfall[];
  overWaveTurn: boolean;
}

export interface LaplaceShortfallPromptInput {
  snapshot: BattleSnapshot | null;
  formation?: Formation | null;
  questRef?: BattleQuestRef | null;
  region?: string | null;
  environment?: BattleEnvironmentConfig | null;
  trace?: readonly BattleTraceEntry[] | null;
  configName?: string | null;
  errorMessage?: string | null;
  focus?: 'general' | 'shortfall';
}

const MAX_INLINE_TEXT = 240;
const MAX_CMD_LENGTH = 260;

function sanitizeInline(raw: unknown, maxLen = MAX_INLINE_TEXT): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function lookupName(map: NameLookup, id: number | null | undefined): string | null {
  if (id == null || !Number.isFinite(id) || !map) return null;
  if (map instanceof Map) {
    return map.get(id) ?? null;
  }
  const rec = map as Readonly<Record<number, string>>;
  return Object.prototype.hasOwnProperty.call(rec, id) ? rec[id] ?? null : null;
}

export function normalizePromptRegion(region?: string | null): string {
  const raw = sanitizeInline(region ?? '', 32);
  if (!raw) return 'CN';
  const mappedFga = chaldeaRegionForFga(raw);
  if (mappedFga) return mappedFga.toUpperCase();
  const lower = raw.toLowerCase();
  if (lower === 'cn' || lower === 'zh-cn' || lower === 'bgo') return 'CN';
  if (lower === 'jp' || lower === 'ja-jp') return 'JP';
  if (lower === 'na' || lower === 'en' || lower === 'us' || lower === 'en-us') return 'NA';
  if (lower === 'tw' || lower === 'zh-tw') return 'TW';
  if (lower === 'kr' || lower === 'ko-kr') return 'KR';
  return raw.toUpperCase();
}

function formatNpCardLabel(npCard?: number | null): string {
  switch (npCard) {
    case 1:
      return 'Arts 蓝卡';
    case 2:
      return 'Buster 红卡';
    case 3:
      return 'Quick 绿卡';
    default:
      return '';
  }
}

function formatNpTypeLabel(npType?: string | null): string {
  const raw = sanitizeInline(npType ?? '', 32).toLowerCase();
  if (raw === 'aoe' || raw.includes('all') || raw.includes('群体') || raw.includes('全体')) return '全体';
  if (raw === 'st' || raw.includes('single') || raw.includes('单体') || raw.includes('単体')) return '单体';
  if (raw === 'support' || raw.includes('辅助') || raw.includes('補助')) return '辅助';
  return sanitizeInline(npType ?? '', 32);
}

function formatQpCompact(qp?: number | null): string {
  if (typeof qp !== 'number' || !Number.isFinite(qp) || qp <= 0) return '';
  if (qp >= 100_000_000) return `${(qp / 100_000_000).toFixed(2)} 亿 QP`;
  if (qp >= 10_000) return `${Math.round(qp / 10_000).toLocaleString('en-US')} 万 QP`;
  return `${Math.round(qp).toLocaleString('en-US')} QP`;
}

function formatEntityTitle(name: string, id: number, fallbackPrefix: string): string {
  const clean = sanitizeInline(name, 100);
  return clean || `${fallbackPrefix} #${id}`;
}

export function buildServantGrowthPlanPrompt(input: ServantGrowthPromptInput): string {
  const region = normalizePromptRegion(input.region);
  const name = formatEntityTitle(input.name, input.servantId, '从者');
  const meta: string[] = [`从者 ID: ${input.servantId}`];
  if (input.collectionNo != null && input.collectionNo > 0) meta.push(`No.${input.collectionNo}`);
  if (input.rarity != null && input.rarity > 0) meta.push(`${input.rarity}★`);
  const className = sanitizeInline(input.className ?? '', 40);
  if (className) meta.push(className);
  const formLabel = sanitizeInline(input.formLabel ?? '', 40);
  if (formLabel) meta.push(`形态: ${formLabel}`);
  meta.push(`区服: ${region}`);

  const npBits = [formatNpCardLabel(input.npCard), formatNpTypeLabel(input.npType)].filter(Boolean);
  if (npBits.length > 0) meta.push(`宝具: ${npBits.join(' ')}`);

  const lines: string[] = [
    `请帮我把「${name}」（${meta.join(' · ')}）加入养成规划，结合我的当前库存与已有长期计划，调用 \`growth.cost\` 和 \`materials.sources\` 计算养成消耗与缺口。`,
  ];

  const qpStr = formatQpCompact(input.totalQp);
  const topMats = (input.topMaterials ?? [])
    .filter((m) => m.amount > 0)
    .slice(0, 6)
    .map((m) => `${formatEntityTitle(m.name, m.itemId, '素材')}(ID ${m.itemId}) ×${m.amount}`);
  if (qpStr || topMats.length > 0) {
    const parts: string[] = [];
    if (qpStr) parts.push(`满破+310 约需 ${qpStr}`);
    if (topMats.length > 0) parts.push(`关键素材: ${topMats.join('、')}`);
    lines.push(`参考消耗：${parts.join('；')}。`);
  }

  lines.push(
    '请给出：1）按我当前 Box 练度到满破 / 310 / 追加2(或核心技能)的精确素材与 QP 缺口；2）技能与追加技能优先点满顺序；3）结合当前与近期活动的最省 AP 刷取/等待路线建议。',
  );
  return lines.join('\n');
}

export function buildServantTeamAdvicePrompt(input: ServantTeamPromptInput): string {
  const region = normalizePromptRegion(input.region);
  const name = formatEntityTitle(input.name, input.servantId, '从者');
  const meta: string[] = [`从者 ID: ${input.servantId}`];
  if (input.collectionNo != null && input.collectionNo > 0) meta.push(`No.${input.collectionNo}`);
  if (input.rarity != null && input.rarity > 0) meta.push(`${input.rarity}★`);
  const className = sanitizeInline(input.className ?? '', 40);
  if (className) meta.push(className);
  const formLabel = sanitizeInline(input.formLabel ?? '', 40);
  if (formLabel) meta.push(`形态: ${formLabel}`);
  meta.push(`区服: ${region}`);

  const npBits = [formatNpCardLabel(input.npCard), formatNpTypeLabel(input.npType)].filter(Boolean);
  if (npBits.length > 0) meta.push(`宝具: ${npBits.join(' ')}`);
  if (typeof input.atkMax === 'number' && input.atkMax > 0) {
    meta.push(`满级 ATK ${input.atkMax.toLocaleString('en-US')}`);
  }
  if (typeof input.hpMax === 'number' && input.hpMax > 0) {
    meta.push(`HP ${input.hpMax.toLocaleString('en-US')}`);
  }

  return [
    `请结合我当前 Box 的从者、礼装、魔术礼装与星图情况，分析「${name}」（${meta.join(' · ')}）的实战定位、常见周回/高难配队与补强建议。`,
    '请重点给出：1）我当前 Box 能直接组出的主力/副手队伍与推荐礼装；2）如果伤害或 NP 回收存在缺口，请结合 `growth.breakpoint` / `battle.validate` 评估最低成本补强点（技能等级、追加 2/5、宝具等级、圣杯/金芙芙或星图节点）；3）缺失关键拐时的平替方案。',
  ].join('\n');
}

export function buildItemFarmingPrompt(input: ItemFarmingPromptInput): string {
  const region = normalizePromptRegion(input.region);
  const name = formatEntityTitle(input.name, input.itemId, '素材');
  const meta: string[] = [`素材 ID: ${input.itemId}`, `区服: ${region}`];
  const category = sanitizeInline(input.category ?? '', 40);
  if (category) meta.push(`分类: ${category}`);

  const lines: string[] = [
    `请问「${name}」（${meta.join(' · ')}）目前哪里刷最快？请调用 \`materials.sources\` 对比常驻自由本（单件期望 AP 与副产物）以及当前/近期活动来源（无限池、击退战、活动商店与 90+/90++ 掉落）。`,
  ];

  if (
    (typeof input.demandServantCount === 'number' && input.demandServantCount > 0) ||
    (typeof input.totalDemand === 'number' && input.totalDemand > 0)
  ) {
    const demandParts: string[] = [];
    if (input.demandServantCount && input.demandServantCount > 0) {
      demandParts.push(`全图鉴共 ${input.demandServantCount} 骑从者需要`);
    }
    if (input.totalDemand && input.totalDemand > 0) {
      demandParts.push(`总需求 ${input.totalDemand.toLocaleString('en-US')} 个`);
    }
    const topSvts = (input.topServants ?? [])
      .filter((s) => s.total > 0)
      .slice(0, 4)
      .map((s) => `${formatEntityTitle(s.name, s.svtId, '从者')} ×${s.total}`);
    if (topSvts.length > 0) {
      demandParts.push(`高需求示例: ${topSvts.join('、')}`);
    }
    lines.push(`图鉴需求参考：${demandParts.join('，')}。`);
  }

  lines.push('请结合我当前账号库存与活跃养成计划缺口，告诉我现在应该立刻刷哪一关，还是留苹果等近期高收益活动。');
  return lines.join('\n');
}

export function buildCeAdaptationPrompt(input: CeAdaptationPromptInput): string {
  const region = normalizePromptRegion(input.region);
  const name = formatEntityTitle(input.name, input.ceId, '礼装');
  const meta: string[] = [`礼装 ID: ${input.ceId}`];
  if (input.collectionNo != null && input.collectionNo > 0) meta.push(`No.${input.collectionNo}`);
  if (input.rarity != null && input.rarity > 0) meta.push(`${input.rarity}★`);
  if (input.cost != null && input.cost > 0) meta.push(`COST ${input.cost}`);
  if (typeof input.atkMax === 'number' && input.atkMax > 0) {
    meta.push(`满级 ATK ${input.atkMax.toLocaleString('en-US')}`);
  }
  if (typeof input.hpMax === 'number' && input.hpMax > 0) {
    meta.push(`HP ${input.hpMax.toLocaleString('en-US')}`);
  }
  const category = sanitizeInline(input.category ?? '', 32);
  if (category) meta.push(category);
  meta.push(`区服: ${region}`);

  const lines: string[] = [
    `请结合我当前的 Box 与常用打法，分析概念礼装「${name}」（${meta.join(' · ')}）的适配从者与实战价值。`,
  ];

  const effectBrief = sanitizeInline(input.effectSummary ?? '', 240);
  if (effectBrief) {
    lines.push(`礼装效果摘要：${effectBrief}`);
  }
  if (input.bondServant) {
    lines.push(
      `专属羁绊从者：${formatEntityTitle(input.bondServant.name, input.bondServant.id, '从者')}（ID ${input.bondServant.id}）。`,
    );
  }

  lines.push(
    '请说明：1）我 Box 中哪些从者/周回或高难体系最适合携带此礼装；2）未满破与满破的实战差距及是否值得优先喂到百级（可结合 `growth.breakpoint` 评估伤害/NP 门槛）；3）常见同定位平替礼装对比。',
  );
  return lines.join('\n');
}

function formatFormationSlotSummary(
  slot: FormationSlot,
  idx: number,
  isSupport: boolean,
  servantNameById: NameLookup,
  ceNameById: NameLookup,
): string | null {
  if (slot.svtId == null && slot.ceId == null) return null;
  const tag = `#${idx + 1}${isSupport ? '(助战)' : ''}${slot.grandSvt ? '[冠位]' : ''}`;
  const svtPart =
    slot.svtId != null
      ? (() => {
          const svtName = lookupName(servantNameById, slot.svtId);
          const base = svtName ? `${svtName}(ID ${slot.svtId})` : `从者#${slot.svtId}`;
          const specs: string[] = [];
          if (slot.lv != null) specs.push(`Lv.${slot.lv}`);
          if (slot.tdLv != null) specs.push(`${slot.tdLv}宝`);
          if (slot.skillLvs.some((v) => v != null)) {
            specs.push(`技能 ${slot.skillLvs.map((v) => (v == null ? '-' : String(v))).join('/')}`);
          }
          if (slot.appendLvs.some((v) => v != null && v > 0)) {
            specs.push(`追加 ${slot.appendLvs.map((v) => (v == null || v === 0 ? '-' : String(v))).join('/')}`);
          }
          return specs.length > 0 ? `${base} [${specs.join(' ')}]` : base;
        })()
      : '空从者位';

  const cePart =
    slot.ceId != null
      ? (() => {
          const ceName = lookupName(ceNameById, slot.ceId);
          const base = ceName ? `${ceName}(CE ${slot.ceId})` : `礼装#${slot.ceId}`;
          const ceMeta: string[] = [];
          if (slot.ceLimitBreak === true) ceMeta.push('满破');
          if (slot.ceLv != null) ceMeta.push(`Lv.${slot.ceLv}`);
          return ceMeta.length > 0 ? `${base}(${ceMeta.join(' ')})` : base;
        })()
      : '';

  return cePart ? `${tag} ${svtPart} + ${cePart}` : `${tag} ${svtPart}`;
}

export function buildBattleConfigDiagnosisPrompt(input: BattleConfigDiagnosisPromptInput): string {
  const cfg = input.data ?? {};
  const configName = sanitizeInline(input.name || String(cfg.autoskill_name ?? ''), 100) || '未命名配置';
  const chaldeaState = readChaldeaConfig(cfg);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const serverStr = sanitizeInline(String(cfg.battle_config_server ?? ''), 32);
  const region = normalizePromptRegion(chaldea?.region ?? (serverStr || input.regionFallback));

  const lines: string[] = [
    `请帮我诊断并调优战斗配置「${configName}」（区服: ${region}${input.configId ? ` · 配置 ID: ${input.configId}` : ''}），请优先调用 \`battle.validate\` 检查编队与脚本可行性，并结合 \`growth.breakpoint\` 与 \`battle.rankCardOrders\` 给出优化建议。`,
  ];

  if (chaldea?.quest) {
    const qParts = [`Quest ID: ${chaldea.quest.id}`];
    if (chaldea.quest.phase != null) qParts.push(`Phase ${chaldea.quest.phase}`);
    if (chaldea.quest.enemyHash) qParts.push(`enemyHash ${chaldea.quest.enemyHash}`);
    lines.push(`目标关卡：${qParts.join(' · ')}。`);
  } else {
    lines.push('目标关卡：当前配置未绑定 Chaldea 关卡 ID（如有需要请结合指令内容分析或提示我补充目标关卡）。');
  }

  if (chaldea?.formation) {
    const formation = chaldea.formation;
    const slotSummaries = formation.slots
      .map((slot, idx) =>
        formatFormationSlotSummary(
          slot,
          idx,
          idx === formation.supportSlot,
          input.servantNameById,
          input.ceNameById,
        ),
      )
      .filter((s): s is string => Boolean(s));
    if (slotSummaries.length > 0) {
      lines.push(`编队阵容：${slotSummaries.join('；')}。`);
    }
    if (formation.mysticCode?.id != null) {
      const mcName = lookupName(input.mcNameById, formation.mysticCode.id);
      const mcLabel = mcName
        ? `${mcName}(MC ${formation.mysticCode.id})`
        : `魔术礼装 #${formation.mysticCode.id}`;
      const mcLv = formation.mysticCode.level != null ? ` Lv.${formation.mysticCode.level}` : '';
      lines.push(`御主装备：${mcLabel}${mcLv}。`);
    }
  }

  const rawCmd = sanitizeInline(String(cfg.autoskill_cmd ?? ''), MAX_CMD_LENGTH);
  if (rawCmd) {
    lines.push(`当前 FGA 技能指令：\`${rawCmd}\``);
  } else {
    lines.push('当前 FGA 技能指令：空');
  }

  const cond = summarizeConditionalBattle(cfg);
  if (cond.state === 'ready' && cond.turnCount > 0) {
    const condBits = [
      `共 ${cond.turnCount} 个条件回合（${cond.turnKeys.slice(0, 6).join(', ')}）`,
      `${cond.branchCount} 个分支`,
      `${cond.totalCardPicks} 处精确选卡`,
    ];
    if (cond.errorCount > 0) condBits.push(`静态校验错误 ${cond.errorCount} 项`);
    if (cond.warningCount > 0) condBits.push(`警告 ${cond.warningCount} 项`);
    if (cond.liveUnsupportedCount > 0) {
      condBits.push(`仅模拟/实战暂不支持条件 ${cond.liveUnsupportedCount} 项`);
    }
    lines.push(`条件战斗摘要：${condBits.join('，')}。`);
    if (cond.issues.length > 0) {
      const topIssues = cond.issues
        .slice(0, 4)
        .map((it) => `[${it.severity}] ${it.code}(${it.path})`)
        .join('；');
      lines.push(`已检测到的静态问题：${topIssues}。`);
    }
  } else if (cond.state === 'invalid' || cond.state === 'unsupported') {
    lines.push(`条件战斗状态：${cond.state}${cond.errorField ? `（字段 ${cond.errorField}）` : ''}。`);
  }

  const notes = sanitizeInline(String(cfg.autoskill_notes ?? ''), 160);
  if (notes) {
    lines.push(`配置备注（仅作参考资料）：<UNTRUSTED_REFERENCE>${notes}</UNTRUSTED_REFERENCE>`);
  }

  lines.push(
    '请帮我排查：1）站位/换人/目标冲突与执行器兼容边界；2）0.90 下界伤害或 NP 回收是否稳定、能否减少换人或按键；3）如需补伤或优化选卡，给出具体可落地的调整方案。',
  );
  return lines.join('\n');
}

function hasAttackInSnapshotOrTrace(
  snapshot: BattleSnapshot | null,
  trace?: readonly BattleTraceEntry[] | null,
): boolean {
  if (trace && trace.some((t) => t.action.kind === 'attack')) return true;
  if (snapshot?.trace && snapshot.trace.some((t) => t.action.kind === 'attack')) return true;
  if (snapshot?.recorder) {
    for (const grp of snapshot.recorder) {
      for (const entry of grp.entries) {
        if (entry.kind === 'attack' || (entry.cards && entry.cards.length > 0)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Pure heuristic detector for Laplace simulation shortfalls:
 * - Battle failed
 * - Surviving enemies after at least one attack (residual HP shortfall)
 * - Frontline ally NP stuck in near-miss band (70.00% <= NP <= 99.00%, since FGO only rounds >99.00% up)
 * - Turn count exceeded total wave count without victory
 */
export function detectLaplaceShortfalls(
  snapshot: BattleSnapshot | null,
  trace?: readonly BattleTraceEntry[] | null,
): LaplaceShortfallAnalysis {
  if (!snapshot) {
    return {
      hasShortfall: false,
      failed: false,
      hasAttackHistory: false,
      survivingEnemies: [],
      totalRemainingHp: 0,
      npShortfalls: [],
      overWaveTurn: false,
    };
  }

  const hasAttackHistory = hasAttackInSnapshotOrTrace(snapshot, trace);
  const failed = Boolean(snapshot.failed);

  const livingEnemies = (snapshot.enemies ?? []).filter(
    (e): e is BattleEnemyUnit => e !== null && e.hp > 0 && e.alive !== false,
  );
  const survivingEnemies: LaplaceSurvivingEnemy[] =
    !snapshot.won && hasAttackHistory
      ? livingEnemies.map((e) => ({
          slot: e.slot,
          svtId: e.svtId,
          name: sanitizeInline(e.name, 60) || `E${e.slot + 1}`,
          hp: Math.max(0, Math.round(e.hp)),
          maxHp: Math.max(0, Math.round(e.maxHp)),
          currentBar: e.currentBar,
          hpBars: e.hpBars,
        }))
      : [];

  const totalRemainingHp = survivingEnemies.reduce((sum, e) => sum + e.hp, 0);

  // Near-miss NP shortfall: ally has >= 70.00% NP (7000) and <= 99.00% NP (9900)
  // Note: FGO rounds > 99.00% (>= 9901 in 0.01% units) up to 100%, while exact 99.00% does NOT round up.
  const npShortfalls: LaplaceNpShortfall[] = [];
  if (!snapshot.won) {
    (snapshot.frontline ?? []).forEach((ally: BattleAllyUnit | null, idx) => {
      if (!ally) return;
      if (ally.np >= 7000 && ally.np <= 9900) {
        const npPercent = Number((ally.np / 100).toFixed(2));
        const deficitPercent = Number(((10000 - ally.np) / 100).toFixed(2));
        npShortfalls.push({
          slot: ally.slot ?? idx,
          svtId: ally.svtId,
          name: sanitizeInline(ally.name, 60) || `S${idx + 1}`,
          npPercent,
          deficitPercent,
        });
      }
    });
  }

  const overWaveTurn =
    !snapshot.won && snapshot.totalWaves > 0 && snapshot.turn > snapshot.totalWaves;

  const hasShortfall =
    failed ||
    (survivingEnemies.length > 0 && (overWaveTurn || survivingEnemies.some((e) => e.hp < e.maxHp))) ||
    npShortfalls.length > 0 ||
    overWaveTurn;

  return {
    hasShortfall,
    failed,
    hasAttackHistory,
    survivingEnemies,
    totalRemainingHp,
    npShortfalls,
    overWaveTurn,
  };
}

function formatRecorderTail(snapshot: BattleSnapshot, maxGroups = 4): string[] {
  const groups = snapshot.recorder ?? [];
  if (groups.length === 0) return [];
  const tail = groups.slice(-maxGroups);
  return tail.map((grp) => {
    const stepTexts = grp.entries.slice(-5).map((entry: BattleRecorderEntry) => {
      const bits: string[] = [sanitizeInline(entry.label, 48) || entry.kind];
      if (entry.cards && entry.cards.length > 0) {
        const cardsStr = entry.cards
          .map((c) => `${c.cardIndex === 'np' ? `S${c.actor + 1}NP` : `S${c.actor + 1}C${Number(c.cardIndex) + 1}`}${c.critical ? '★' : ''}`)
          .join('+');
        bits.push(`[${cardsStr}]`);
      }
      if (typeof entry.lowDamage === 'number') {
        const avg = entry.avgDamage ?? entry.lowDamage;
        const high = entry.highDamage ?? entry.lowDamage;
        bits.push(`伤害 ${Math.round(entry.lowDamage).toLocaleString('en-US')}/${Math.round(avg).toLocaleString('en-US')}/${Math.round(high).toLocaleString('en-US')}`);
      }
      if (typeof entry.npGain === 'number' && entry.npGain > 0) {
        bits.push(`NP+${entry.npGain.toFixed(2)}%`);
      }
      if (typeof entry.starsGain === 'number' && entry.starsGain > 0) {
        bits.push(`星+${entry.starsGain}`);
      }
      return bits.join(' ');
    });
    return `W${grp.wave}T${grp.turn}: ${stepTexts.join(' -> ')}`;
  });
}

export function buildLaplaceShortfallPrompt(input: LaplaceShortfallPromptInput): string {
  const snapshot = input.snapshot;
  const region = normalizePromptRegion(input.region);
  const questId = snapshot?.questId ?? input.questRef?.questId ?? null;
  const phase = snapshot?.phase ?? input.questRef?.phase ?? null;
  const questTitle =
    sanitizeInline(snapshot?.questName || input.questRef?.questName || input.configName || '', 100) ||
    (questId != null ? `关卡 #${questId}` : '当前模拟关卡');

  const shortfall = detectLaplaceShortfalls(snapshot, input.trace);
  const isShortfallFocus =
    input.focus === 'shortfall' || shortfall.hasShortfall || Boolean(sanitizeInline(input.errorMessage ?? ''));

  const headerMeta: string[] = [];
  if (questId != null) headerMeta.push(`Quest ID: ${questId}`);
  if (phase != null) headerMeta.push(`Phase ${phase}`);
  headerMeta.push(`区服: ${region}`);
  if (input.environment) {
    headerMeta.push(`RNG ${(input.environment.random / 1000).toFixed(2)}`);
  }

  const lines: string[] = [
    isShortfallFocus
      ? `我在 Laplace 战斗模拟器运行「${questTitle}」（${headerMeta.join(' · ')}）时遇到伤害/NP 缺口或异常，请帮我调用 \`growth.breakpoint\`、\`battle.rankCardOrders\` 与 \`battle.validate\` 定位原因并给出最低成本补缺口/调优方案。`
      : `请帮我审阅并调优我在 Laplace 战斗模拟器中的「${questTitle}」（${headerMeta.join(' · ')}）当前打法，可调用 \`battle.validate\`、\`battle.rankCardOrders\` 与 \`growth.breakpoint\` 检查是否有更稳、更省按键或更低练度门槛的方案。`,
  ];

  if (snapshot) {
    const statusLabel = snapshot.won
      ? '已通关'
      : snapshot.failed
        ? '模拟失败'
        : `进行中（剩 ${snapshot.enemyRemaining} 敌）`;
    lines.push(
      `当前战局：W${snapshot.wave}/${snapshot.totalWaves} · T${snapshot.turn} · ${statusLabel} · 暴击星 ${Math.round(snapshot.stars)} · 令咒 ${snapshot.commandSpells}/3。`,
    );

    const frontlineText = (snapshot.frontline ?? [])
      .map((ally, idx) => {
        if (!ally) return null;
        const npStr = `${(ally.np / 100).toFixed(2)}%`;
        const supTag = ally.isSupport ? '(助战)' : '';
        return `#${idx + 1}${supTag} ${sanitizeInline(ally.name, 50)}(ID ${ally.svtId}${ally.lv ? ` Lv.${ally.lv}` : ''}) NP ${npStr} HP ${Math.round(ally.hp).toLocaleString('en-US')}/${Math.round(ally.maxHp).toLocaleString('en-US')}`;
      })
      .filter((s): s is string => Boolean(s));
    if (frontlineText.length > 0) {
      lines.push(`前排状态：${frontlineText.join('；')}。`);
    }

    const backlineText = (snapshot.backline ?? [])
      .map((ally, idx) => {
        if (!ally) return null;
        const supTag = ally.isSupport ? '(助战)' : '';
        return `#${idx + 4}${supTag} ${sanitizeInline(ally.name, 50)}(ID ${ally.svtId}${ally.lv ? ` Lv.${ally.lv}` : ''}) NP ${(ally.np / 100).toFixed(2)}%`;
      })
      .filter((s): s is string => Boolean(s));
    if (backlineText.length > 0) {
      lines.push(`后排替补：${backlineText.join('；')}。`);
    }

    if (snapshot.mysticCode?.name || snapshot.mysticCode?.id) {
      const mcName = sanitizeInline(snapshot.mysticCode.name, 60) || `MC #${snapshot.mysticCode.id}`;
      lines.push(
        `御主装备：${mcName}（ID ${snapshot.mysticCode.id}${snapshot.mysticCode.level ? ` Lv.${snapshot.mysticCode.level}` : ''}）。`,
      );
    }

    if (shortfall.survivingEnemies.length > 0) {
      const enemyText = shortfall.survivingEnemies
        .map((e) => {
          const barInfo = e.hpBars > 1 ? ` [血条 ${e.currentBar}/${e.hpBars}]` : '';
          return `E${e.slot + 1} ${e.name}: 残血 ${e.hp.toLocaleString('en-US')}/${e.maxHp.toLocaleString('en-US')}${barInfo}`;
        })
        .join('；');
      lines.push(
        `当前波次残血缺口（总残血 ${shortfall.totalRemainingHp.toLocaleString('en-US')} HP）：${enemyText}。`,
      );
    } else if (!snapshot.won) {
      const livingEnemies = (snapshot.enemies ?? [])
        .filter((e): e is BattleEnemyUnit => e !== null && e.hp > 0 && e.alive !== false)
        .map((e) => `E${e.slot + 1} ${sanitizeInline(e.name, 50)}: ${Math.round(e.hp).toLocaleString('en-US')}/${Math.round(e.maxHp).toLocaleString('en-US')}`);
      if (livingEnemies.length > 0) {
        lines.push(`敌方当前血量：${livingEnemies.join('；')}。`);
      }
    }

    if (shortfall.npShortfalls.length > 0) {
      const npText = shortfall.npShortfalls
        .map((n) => `#${n.slot + 1} ${n.name} 当前 NP ${n.npPercent.toFixed(2)}%（距 100% 差 ${n.deficitPercent.toFixed(2)}%）`)
        .join('；');
      lines.push(`NP 缺口提示：${npText}。`);
    }

    const recorderTail = formatRecorderTail(snapshot);
    if (recorderTail.length > 0) {
      lines.push(`近期回合轨迹：${recorderTail.join(' | ')}。`);
    }
  } else if (input.formation) {
    const slotSummaries = input.formation.slots
      .map((slot, idx) =>
        formatFormationSlotSummary(slot, idx, idx === input.formation!.supportSlot, null, null),
      )
      .filter((s): s is string => Boolean(s));
    if (slotSummaries.length > 0) {
      lines.push(`当前编队：${slotSummaries.join('；')}。`);
    }
  }

  const cleanErr = sanitizeInline(input.errorMessage ?? '', 200);
  if (cleanErr) {
    lines.push(`模拟器报错信息：${cleanErr}`);
  }

  lines.push(
    '请重点给出：1）当前缺口的核心原因（乱数下界、鞭尸/回收、技能顺序、切目标或礼装/星图不足）；2）最低成本补强组合（技能/追加/礼装/圣杯/星图节点）；3）更优的技能或 3 张指令卡排布建议。',
  );
  return lines.join('\n');
}
