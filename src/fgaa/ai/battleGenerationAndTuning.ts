import type { AccountSnapshotStore } from './accountSnapshot';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type {
  AccountSnapshotData,
  BattleDraftData,
  QuestRefData,
  ValidationReportData,
} from './verifyBattleTools';

export interface CatalogEntity {
  id: number;
  kind: 'servant' | 'ce' | 'mystic_code';
  name: string;
  aliases: string[];
  className?: string;
  roles?: string[];
  npChargePercent?: number;
  cost?: number;
  effectsSummary: string;
}

export interface PublicTeamRecord {
  teamId: string;
  author: string;
  source: 'chaldea_public' | 'local_template';
  region: string;
  questId: number;
  phase: number;
  enemyHash?: string;
  title: string;
  notes: string;
  likes: number;
  bonusCeCount: number;
  requiresFixedNpc?: boolean;
  requiresConditionalCards?: boolean;
  draft: BattleDraftData;
}

export type TeamMatchBucket =
  | 'reproducible'
  | 'conditional_support_or_cards'
  | 'needs_upgrade'
  | 'insufficient_data'
  | 'incompatible';

export interface MatchedTeamEntry {
  teamId: string;
  author: string;
  source: string;
  exactQuestMatch: boolean;
  isTemplateOnly: boolean;
  bucket: TeamMatchBucket;
  missingItems: string[];
  upgradeSuggestions: string[];
  capabilityMatrix: ValidationReportData['capabilityMatrix'];
  firstFailure?: ValidationReportData['firstFailure'];
  reportRef?: string;
}

export interface BattleToolDataset {
  catalog: CatalogEntity[];
  publicTeams: PublicTeamRecord[];
}

export const DEFAULT_BATTLE_DATASET: BattleToolDataset = {
  catalog: [
    {
      id: 504500,
      kind: 'servant',
      name: '阿尔托莉雅·卡斯特',
      aliases: ['术呆', 'c呆', 'castoria'],
      className: 'Caster',
      roles: ['arts_support', 'np_charger_50', 'attack_buff'],
      npChargePercent: 50,
      cost: 16,
      effectsSummary: '全队30NP+单体20NP，蓝魔放50%',
    },
    {
      id: 2800100,
      kind: 'servant',
      name: '奥伯龙',
      aliases: ['奥伯龙', 'oberon'],
      className: 'Pretender',
      roles: ['universal_support', 'np_charger_70', 'np_damage_boost'],
      npChargePercent: 70,
      cost: 16,
      effectsSummary: '全队20NP+单体50NP，宝具威力翻倍',
    },
    {
      id: 105600,
      kind: 'servant',
      name: '美杜莎〔Saber〕',
      aliases: ['剑美杜莎', 'medusa saber'],
      className: 'Saber',
      roles: ['quick_st_dps'],
      npChargePercent: 50,
      cost: 16,
      effectsSummary: '单体绿卡宝具，三绿一蓝一红配卡',
    },
    {
      id: 100600,
      kind: 'servant',
      name: '尼禄〔花嫁〕',
      aliases: ['花嫁尼禄', '花嫁'],
      className: 'Saber',
      roles: ['support', 'np_charger_30'],
      npChargePercent: 30,
      cost: 16,
      effectsSummary: '单体30NP+40%攻击+45%NP获得率',
    },
    {
      id: 100500,
      kind: 'servant',
      name: '尼禄·克劳狄乌斯',
      aliases: ['红尼禄', '尼禄'],
      className: 'Saber',
      roles: ['arts_aoe_dps'],
      npChargePercent: 30,
      cost: 12,
      effectsSummary: '光炮蓝卡剑阶',
    },
    {
      id: 104400,
      kind: 'servant',
      name: '山南敬助',
      aliases: ['山南'],
      className: 'Saber',
      roles: ['support', 'quick_arts_buff'],
      npChargePercent: 20,
      cost: 12,
      effectsSummary: '全队20NP+蓝绿魔放与特攻',
    },
    {
      id: 103600,
      kind: 'servant',
      name: '兰陵王',
      aliases: ['兰陵王'],
      className: 'Saber',
      roles: ['support', 'np_charger_20'],
      npChargePercent: 20,
      cost: 12,
      effectsSummary: '单体20NP+全队蓝魔放与攻击',
    },
    {
      id: 500300,
      kind: 'servant',
      name: '诸葛孔明',
      aliases: ['孔明', 'waver'],
      className: 'Caster',
      roles: ['universal_support', 'np_charger_50', 'attack_buff'],
      npChargePercent: 50,
      cost: 16,
      effectsSummary: '全队20NP+单体30NP+攻击30%',
    },
    {
      id: 940001,
      kind: 'ce',
      name: '万华镜',
      aliases: ['宝石翁', 'kscope'],
      cost: 12,
      effectsSummary: '初始NP 80%（满破 100%）',
    },
    {
      id: 940010,
      kind: 'ce',
      name: '黑之圣杯',
      aliases: ['黑杯', 'black grail'],
      cost: 12,
      effectsSummary: '宝具威力+60%（满破 80%）',
    },
    {
      id: 940500,
      kind: 'ce',
      name: '活动六加成礼装',
      aliases: ['活动加成礼装', '6加成'],
      cost: 12,
      effectsSummary: '活动掉落+1（满破+2），初始NP 50%',
    },
  ],
  publicTeams: [],
};

function toAccountSnapshotData(
  store: AccountSnapshotStore,
  scope: { profileId: string; region: string },
): AccountSnapshotData {
  const snap = store.getOrCreate({
    profileId: scope.profileId,
    region: scope.region as 'CN',
  });
  const classBoardSquares: AccountSnapshotData['classBoardSquares'] = {};
  for (const [k, b] of Object.entries(snap.classBoards)) {
    classBoardSquares[k] = b.nodes;
  }
  const grandClassBoardSquares: AccountSnapshotData['grandClassBoardSquares'] = {};
  for (const [k, b] of Object.entries(snap.grandClassBoards)) {
    grandClassBoardSquares[k] = b.nodes;
  }
  return {
    profileId: snap.profileId,
    region: snap.region,
    snapshotVersion: snap.version,
    servants: Object.values(snap.servants).map((s) => ({
      instanceId: s.instanceId,
      servantId: s.servantId,
      name: s.name,
      level: s.level ?? 1,
      npLevel: s.npLevel ?? 1,
      skills: s.skills,
      appendSkills: s.appendSkills,
      skillUpgrades: s.skillUpgrades,
      npUpgraded: s.npUpgraded,
    })),
    craftEssences: Object.values(snap.craftEssences).map((c) => ({
      ceId: c.ceId,
      name: c.name,
      mlb: c.mlb === true,
      count: c.count,
      level: c.level ?? undefined,
    })),
    classBoardSquares,
    grandClassBoardSquares,
  };
}

/**
 * Registers AI-3 tools:
 * - guide.extract, catalog.resolve, catalog.effects
 * - teams.search, teams.get, teams.match, teams.substitute, support.derive
 * - battle.draft, battle.patch, battle.optimize, growth.breakpoint
 */
export function registerBattleGenerationAndTuningTools(
  registry: HostToolRegistry,
  deps: {
    snapshotStore: AccountSnapshotStore;
    dataset?: BattleToolDataset;
  },
): void {
  const dataset = deps.dataset ?? DEFAULT_BATTLE_DATASET;

  registry.register({
    name: 'catalog.resolve',
    label: '消歧义解析从者与礼装',
    description:
      'Resolve a servant/CE name or alias against region catalog. Returns all ambiguous matches instead of guessing.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        kind: { type: 'string', enum: ['servant', 'ce', 'mystic_code'] },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const q = String(params.query).trim().toLowerCase();
      const kind = params.kind ? String(params.kind) : undefined;
      const matches = dataset.catalog.filter((e) => {
        if (kind && e.kind !== kind) return false;
        return (
          e.name.toLowerCase().includes(q) ||
          String(e.id) === q ||
          e.aliases.some((a) => a.toLowerCase().includes(q) || q.includes(a.toLowerCase()))
        );
      });
      if (matches.length === 0) {
        return {
          status: 'incomplete',
          summary: `未在图鉴中找到「${params.query}」`,
          missingFields: [`catalog:${params.query}`],
        };
      }
      if (matches.length > 1) {
        return {
          status: 'incomplete',
          summary: `名称「${params.query}」存在 ${matches.length} 个同名或相似候选，请确认精确形态`,
          data: { ambiguous: true, candidates: matches },
          missingFields: [`disambiguate:${params.query}`],
        };
      }
      return {
        status: 'ok',
        summary: `已解析：${matches[0].name} (ID ${matches[0].id})`,
        data: { ambiguous: false, entity: matches[0] },
      };
    },
  });

  registry.register({
    name: 'catalog.effects',
    label: '查询实体技能与效果',
    description: 'Return catalog effects summary and role tags for an entity ID.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { entityId: { type: 'number' } },
      required: ['entityId'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const entity = dataset.catalog.find((e) => e.id === Number(params.entityId));
      if (!entity) {
        return { status: 'failed', summary: `未找到实体 ID ${params.entityId}` };
      }
      return {
        status: 'ok',
        summary: `${entity.name}：${entity.effectsSummary}`,
        data: entity,
      };
    },
  });

  registry.register({
    name: 'guide.extract',
    label: '提取攻略或编队图实体',
    description:
      'Extract servants, CEs, and optional turn actions from text or annotated guide image regions. Never fabricates turns when only formation is provided.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        sourceType: { type: 'string', enum: ['text', 'formation_image', 'step_image'] },
        text: { type: 'string' },
        detectedNames: { type: 'array', items: { type: 'string' } },
        hasTurnSteps: { type: 'boolean' },
      },
      required: ['sourceType'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const sourceType = String(params.sourceType);
      const rawText = String(params.text ?? '');
      const names = Array.isArray(params.detectedNames)
        ? (params.detectedNames as string[])
        : dataset.catalog
            .filter(
              (e) =>
                rawText.includes(e.name) ||
                e.aliases.some((a) => rawText.toLowerCase().includes(a.toLowerCase())),
            )
            .map((e) => e.name);

      const resolved: CatalogEntity[] = [];
      const ambiguous: Array<{ query: string; candidates: CatalogEntity[] }> = [];
      for (const name of names) {
        const hits = dataset.catalog.filter(
          (e) =>
            e.name === name ||
            e.aliases.some((a) => a.toLowerCase() === name.toLowerCase()) ||
            e.name.includes(name),
        );
        if (hits.length === 1) resolved.push(hits[0]);
        else if (hits.length > 1) ambiguous.push({ query: name, candidates: hits });
      }

      const formationOnly = sourceType === 'formation_image' && !params.hasTurnSteps;
      const evidenceRef = ctx.artifacts.put({
        type: 'SourceEvidence',
        scope: ctx.scope,
        summary: `攻略提取(${sourceType})：识别 ${resolved.length} 项，歧义 ${ambiguous.length} 项`,
        source: 'guide.extract',
        data: {
          sourceType,
          resolved,
          ambiguous,
          formationOnly,
          fabricatedTurns: false,
        },
      });

      return {
        status: ambiguous.length > 0 ? 'incomplete' : 'ok',
        summary: formationOnly
          ? `已提取编队 ${resolved.length} 项；仅有编队图，未编造回合操作`
          : `已提取 ${resolved.length} 项（歧义 ${ambiguous.length} 项）`,
        data: { resolved, ambiguous, formationOnly, fabricatedTurns: false },
        artifactRef: evidenceRef.refId,
        untrustedExternalData: true,
      };
    },
  });

  registry.register({
    name: 'teams.search',
    label: '检索关卡公开队伍',
    description:
      'Search public teams by questId/phase/region. Clearly marks exact quest matches vs similar-quest templates.',
    effect: 'network_public_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questId: { type: 'number' },
        phase: { type: 'number' },
        enemyHash: { type: 'string' },
        includeSimilar: { type: 'boolean' },
      },
      required: ['questId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const questId = Number(params.questId);
      const phase = params.phase !== undefined ? Number(params.phase) : undefined;
      const enemyHash = params.enemyHash ? String(params.enemyHash) : undefined;
      const includeSimilar = Boolean(params.includeSimilar);

      const results = dataset.publicTeams
        .filter((team) => {
          const exact =
            team.region === ctx.scope.region &&
            team.questId === questId &&
            (phase === undefined || team.phase === phase) &&
            (!enemyHash || !team.enemyHash || team.enemyHash === enemyHash);
          if (exact) return true;
          return includeSimilar && team.region === ctx.scope.region;
        })
        .map((team) => {
          const exactQuestMatch =
            team.questId === questId &&
            (phase === undefined || team.phase === phase) &&
            (!enemyHash || !team.enemyHash || team.enemyHash === enemyHash);
          return {
            teamId: team.teamId,
            author: team.author,
            title: team.title,
            questId: team.questId,
            phase: team.phase,
            enemyHash: team.enemyHash,
            likes: team.likes,
            bonusCeCount: team.bonusCeCount,
            exactQuestMatch,
            isTemplateOnly: !exactQuestMatch,
          };
        });

      return {
        status: 'ok',
        summary: `检索到 ${results.length} 支公开队伍（精确匹配 ${results.filter((r) => r.exactQuestMatch).length} 支）`,
        data: { teams: results },
        untrustedExternalData: true,
      };
    },
  });

  registry.register({
    name: 'teams.get',
    label: '读取公开队伍详情',
    description: 'Fetch full public team record by teamId while wrapping untrusted notes.',
    effect: 'network_public_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const team = dataset.publicTeams.find((t) => t.teamId === String(params.teamId));
      if (!team) return { status: 'failed', summary: `未找到公开队伍 ${params.teamId}` };
      return {
        status: 'ok',
        summary: `公开队伍 ${team.teamId}（作者 ${team.author}）`,
        data: team,
        untrustedExternalData: true,
      };
    },
  });

  registry.register({
    name: 'teams.match',
    label: '按当前账号复算并分组公开队伍',
    description:
      'Match candidate public teams locally against actual AccountSnapshot (including classBoardSquares & grandClassBoardSquares), run battle.simulate, and bucket into reproducible / conditional / needs_upgrade / insufficient_data / incompatible.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questRef: { type: 'string' },
        snapshotRef: { type: 'string' },
        teamIds: { type: 'array', items: { type: 'string' } },
        minBonusCe: { type: 'number' },
      },
      required: ['questRef'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const questRec = ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope);
      const snapshotRefId = params.snapshotRef
        ? String(params.snapshotRef)
        : ctx.artifacts.put({
            type: 'AccountSnapshot',
            scope: ctx.scope,
            summary: '实时账号快照',
            source: 'teams.match',
            data: toAccountSnapshotData(deps.snapshotStore, ctx.scope),
          }).refId;

      const teamIds = Array.isArray(params.teamIds) ? (params.teamIds as string[]) : null;
      const minBonusCe = Number(params.minBonusCe ?? 0);
      const candidates = dataset.publicTeams.filter((t) => !teamIds || teamIds.includes(t.teamId));

      const matched: MatchedTeamEntry[] = [];
      for (const team of candidates) {
        const exactQuestMatch =
          team.region === questRec.data.region &&
          team.questId === questRec.data.questId &&
          team.phase === questRec.data.phase &&
          (!questRec.data.enemyHash || !team.enemyHash || team.enemyHash === questRec.data.enemyHash);

        const draftRef = ctx.artifacts.put<BattleDraftData>({
          type: 'BattleDraft',
          scope: ctx.scope,
          summary: `${team.title} (来源 ${team.teamId})`,
          source: `public_team:${team.teamId}`,
          data: team.draft,
        });

        const sim = await registry.invoke(
          'battle.simulate',
          { questRef: questRec.refId, draftRef: draftRef.refId, snapshotRef: snapshotRefId },
          {
            ...ctx,
            allowedTools: new Set([
              ...ctx.allowedTools,
              'boards.compare',
              'battle.validate',
              'battle.simulate',
            ]),
            idempotencyKey: undefined,
          },
        );
        const report = sim.data as ValidationReportData;
        const missingItems: string[] = [...(report.missingFields ?? [])];
        const upgradeSuggestions: string[] = [];

        let bucket: TeamMatchBucket;
        if (team.bonusCeCount < minBonusCe) {
          bucket = 'incompatible';
          missingItems.push(`bonus_ce:${team.bonusCeCount}<${minBonusCe}`);
        } else if (!report.capabilityMatrix.simulationSupported) {
          bucket = 'incompatible';
        } else if (report.outcome === 'incomplete') {
          bucket = 'insufficient_data';
        } else if (report.outcome === 'verified_for_scenarios') {
          const hasUnknownSupportOrCards =
            Boolean(team.requiresConditionalCards) ||
            team.draft.slots.some((s) => s.role === 'support' && s.unknownSupportNodes);
          bucket = hasUnknownSupportOrCards ? 'conditional_support_or_cards' : 'reproducible';
        } else {
          const hardErrors = report.hardErrors ?? [];
          const missingServantOrCe = hardErrors.some(
            (e) => e.includes('缺少自有从者') || e.includes('缺少礼装') || e.includes('禁用玩家助战'),
          );
          if (missingServantOrCe) {
            bucket = 'incompatible';
            missingItems.push(...hardErrors);
          } else {
            bucket = 'needs_upgrade';
            if (report.boardComparison.missingNodes.length > 0) {
              upgradeSuggestions.push(`补点星图节点：${report.boardComparison.missingNodes.join(', ')}`);
            }
            if (report.firstFailure) {
              upgradeSuggestions.push(`补强解决：${report.firstFailure.reason}`);
            }
          }
        }

        matched.push({
          teamId: team.teamId,
          author: team.author,
          source: team.source,
          exactQuestMatch,
          isTemplateOnly: !exactQuestMatch,
          bucket,
          missingItems,
          upgradeSuggestions,
          capabilityMatrix: report.capabilityMatrix,
          firstFailure: report.firstFailure,
          reportRef: sim.artifactRef,
        });
      }

      const bucketOrder: Record<TeamMatchBucket, number> = {
        reproducible: 0,
        conditional_support_or_cards: 1,
        needs_upgrade: 2,
        insufficient_data: 3,
        incompatible: 4,
      };
      matched.sort((a, b) => {
        if (a.exactQuestMatch !== b.exactQuestMatch) return a.exactQuestMatch ? -1 : 1;
        return bucketOrder[a.bucket] - bucketOrder[b.bucket];
      });

      return {
        status: 'ok',
        summary: `已评估 ${matched.length} 支队伍：可复现 ${matched.filter((m) => m.bucket === 'reproducible').length}，需条件/助战 ${matched.filter((m) => m.bucket === 'conditional_support_or_cards').length}，补强可用 ${matched.filter((m) => m.bucket === 'needs_upgrade').length}，资料不足 ${matched.filter((m) => m.bucket === 'insufficient_data').length}，不兼容 ${matched.filter((m) => m.bucket === 'incompatible').length}`,
        data: { matched },
      };
    },
  });

  registry.register({
    name: 'teams.substitute',
    label: '按作用寻找替代从者',
    description: 'Find owned servant substitutes matching required functional roles and NP charge.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        missingServantId: { type: 'number' },
        requiredRoles: { type: 'array', items: { type: 'string' } },
        minNpCharge: { type: 'number' },
      },
      required: ['missingServantId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const missing = dataset.catalog.find((e) => e.id === Number(params.missingServantId));
      const roles =
        Array.isArray(params.requiredRoles) && params.requiredRoles.length > 0
          ? (params.requiredRoles as string[])
          : (missing?.roles ?? []);
      const minCharge = Number(params.minNpCharge ?? missing?.npChargePercent ?? 0);
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const ownedIds = new Set(Object.values(snap.servants).map((s) => s.servantId));

      const substitutes = dataset.catalog
        .filter(
          (e) =>
            e.kind === 'servant' &&
            e.id !== Number(params.missingServantId) &&
            ownedIds.has(e.id) &&
            (e.npChargePercent ?? 0) >= minCharge &&
            (roles.length === 0 || roles.some((r) => e.roles?.includes(r))),
        )
        .map((e) => ({
          servantId: e.id,
          name: e.name,
          npChargePercent: e.npChargePercent ?? 0,
          matchedRoles: (e.roles ?? []).filter((r) => roles.includes(r)),
          effectsSummary: e.effectsSummary,
        }));

      return {
        status: substitutes.length > 0 ? 'ok' : 'failed',
        summary:
          substitutes.length > 0
            ? `找到 ${substitutes.length} 位自有替代人选：${substitutes.map((s) => s.name).join('、')}`
            : '当前自有仓库中未找到满足硬作用要求的替代从者',
        data: { missingServantId: Number(params.missingServantId), substitutes },
      };
    },
  });

  registry.register({
    name: 'support.derive',
    label: '推导助战筛选硬条件',
    description: 'Derive runtime support selection criteria and flag unidentifiable fields from a BattleDraft.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { draftRef: { type: 'string' } },
      required: ['draftRef'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const supportSlot = draftRec.data.slots.find((s) => s.role === 'support');
      if (!supportSlot) {
        return {
          status: 'ok',
          summary: '当前编队未指定玩家助战位',
          data: { hasSupport: false, unidentifiableRequirements: [] },
        };
      }
      const unidentifiable: string[] = [];
      if (supportSlot.unknownSupportNodes) {
        unidentifiable.push('助战星图具体强化节点（实战列表仅显示星图分值，无法验证单节点）');
      }
      return {
        status: 'ok',
        summary: `助战硬条件：${supportSlot.name ?? '不限从者'} / 礼装 ${supportSlot.ceId ?? '不限'}${supportSlot.ceMlb ? '(满破)' : ''}`,
        data: {
          hasSupport: true,
          position: supportSlot.position,
          servantId: supportSlot.servantId ?? null,
          ceId: supportSlot.ceId ?? null,
          ceMlb: Boolean(supportSlot.ceMlb),
          requireSkills: supportSlot.requireSkills ?? [null, null, null],
          requireNpLevel: supportSlot.requireNpLevel ?? null,
          unidentifiableRequirements: unidentifiable,
        },
      };
    },
  });

  registry.register({
    name: 'battle.draft',
    label: '创建独立战斗草稿',
    description: 'Create an isolated editable BattleDraft artifact without modifying active tasks.',
    effect: 'draft_write',
    allowedScopes: ['chat', 'mcp'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        draft: { type: 'object' },
        sourceNote: { type: 'string' },
      },
      required: ['draft'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const draft = params.draft as BattleDraftData;
      const ref = ctx.artifacts.put<BattleDraftData>({
        type: 'BattleDraft',
        scope: ctx.scope,
        summary: `独立草稿：${draft.name ?? draft.draftId}（未改动当前任务）`,
        source: String(params.sourceNote ?? 'battle.draft'),
        data: draft,
      });
      return {
        status: 'ok',
        summary: `已创建独立草稿 ${ref.refId}（不会修改当前运行中的任务）`,
        data: { refId: ref.refId, modifiedLiveTask: false },
        artifactRef: ref.refId,
      };
    },
  });

  registry.register({
    name: 'battle.patch',
    label: '局部修改战斗草稿',
    description: 'Apply localized patch edits to a BattleDraft while keeping unspecified fields intact.',
    effect: 'draft_write',
    allowedScopes: ['chat', 'mcp'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        draftRef: { type: 'string' },
        patchName: { type: 'string' },
        waveUpdates: { type: 'array', items: { type: 'object' } },
        slotUpdates: { type: 'array', items: { type: 'object' } },
      },
      required: ['draftRef'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const existing = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const next = structuredClone(existing.data);
      if (params.patchName) next.name = String(params.patchName);
      if (Array.isArray(params.waveUpdates)) {
        for (const upd of params.waveUpdates as Array<Partial<BattleDraftData['wavesPlan'][number]> & { wave: number }>) {
          const target = next.wavesPlan.find((w) => w.wave === upd.wave);
          if (target) Object.assign(target, upd);
        }
      }
      if (Array.isArray(params.slotUpdates)) {
        for (const upd of params.slotUpdates as Array<Partial<BattleDraftData['slots'][number]> & { position: number }>) {
          const target = next.slots.find((s) => s.position === upd.position);
          if (target) Object.assign(target, upd);
        }
      }
      const ref = ctx.artifacts.put<BattleDraftData>({
        refId: existing.refId,
        type: 'BattleDraft',
        scope: ctx.scope,
        summary: `局部修改：${next.name} (v${existing.version + 1})`,
        source: 'battle.patch',
        data: next,
      });
      return {
        status: 'ok',
        summary: `已更新草稿 ${ref.refId} -> v${ref.version}（未指定字段保持不变）`,
        data: { refId: ref.refId, version: ref.version, modifiedLiveTask: false },
        artifactRef: ref.refId,
      };
    },
  });

  registry.register({
    name: 'battle.optimize',
    label: '批量搜索与调优战斗方案',
    description:
      'Benchmark baseline BattleDraft, search reduced-skill candidates under locked constraints, and compare minimum damage & skill clicks on the exact same scenario set.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questRef: { type: 'string' },
        draftRef: { type: 'string' },
        snapshotRef: { type: 'string' },
        goal: { type: 'string', enum: ['min_clicks', 'max_min_damage'] },
      },
      required: ['questRef', 'draftRef', 'snapshotRef'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const questRef = String(params.questRef);
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const snapshotRef = String(params.snapshotRef);

      const simCtx = {
        ...ctx,
        allowedTools: new Set([...ctx.allowedTools, 'boards.compare', 'battle.validate', 'battle.simulate']),
        idempotencyKey: undefined,
      };

      const baselineSim = await registry.invoke(
        'battle.simulate',
        { questRef, draftRef: draftRec.refId, snapshotRef },
        simCtx,
      );
      const baselineReport = baselineSim.data as ValidationReportData;
      const baselineClicks = draftRec.data.wavesPlan.reduce((acc, w) => acc + w.skillClicks, 0);
      const baselineMinDamage = Math.min(...baselineReport.waveResults.map((w) => w.minDamage));

      // Generate candidate reductions: try removing 1 skill click from each wave (keeping damage >= targetHp)
      const candidates: Array<{
        label: string;
        draftRef: string;
        reportRef: string;
        totalClicks: number;
        minDamage: number;
        passed: boolean;
        savedClicks: number;
      }> = [];

      for (let i = 0; i < draftRec.data.wavesPlan.length; i += 1) {
        const wp = draftRec.data.wavesPlan[i];
        if (wp.skillClicks <= 1) continue;
        const mutated = structuredClone(draftRec.data);
        mutated.draftId = `${draftRec.data.draftId}_opt_w${wp.wave}`;
        mutated.name = `${draftRec.data.name} (W${wp.wave} 省1次技能)`;
        mutated.wavesPlan[i].skillClicks = wp.skillClicks - 1;
        // Removing one optional buff conservatively trims base NP damage by 10%
        mutated.wavesPlan[i].baseNpDamageAtNp1 = Math.round(wp.baseNpDamageAtNp1 * 0.9);

        const cRef = ctx.artifacts.put<BattleDraftData>({
          type: 'BattleDraft',
          scope: ctx.scope,
          summary: mutated.name,
          source: 'battle.optimize',
          data: mutated,
        });
        const cSim = await registry.invoke(
          'battle.simulate',
          { questRef, draftRef: cRef.refId, snapshotRef },
          simCtx,
        );
        const cReport = cSim.data as ValidationReportData;
        const totalClicks = mutated.wavesPlan.reduce((acc, w) => acc + w.skillClicks, 0);
        const minDamage = Math.min(...cReport.waveResults.map((w) => w.minDamage));
        candidates.push({
          label: mutated.name,
          draftRef: cRef.refId,
          reportRef: cSim.artifactRef!,
          totalClicks,
          minDamage,
          passed: cReport.outcome === 'verified_for_scenarios',
          savedClicks: baselineClicks - totalClicks,
        });
      }

      const passingBetter = candidates
        .filter((c) => c.passed && c.savedClicks > 0)
        .sort((a, b) => b.savedClicks - a.savedClicks || b.minDamage - a.minDamage);

      const best = passingBetter[0] ?? null;
      return {
        status: 'ok',
        summary: best
          ? `找到更优方案「${best.label}」：比基线少 ${best.savedClicks} 次技能，全部波次最低伤害达标`
          : '未找到满足全部硬条件的更优方案，保留原基线方案',
        data: {
          baseline: {
            draftRef: draftRec.refId,
            reportRef: baselineSim.artifactRef,
            totalClicks: baselineClicks,
            minDamage: baselineMinDamage,
            passed: baselineReport.outcome === 'verified_for_scenarios',
          },
          bestCandidate: best,
          evaluatedCount: candidates.length,
          candidates,
        },
        artifactRef: best?.draftRef ?? draftRec.refId,
      };
    },
  });

  registry.register({
    name: 'growth.breakpoint',
    label: '计算最低成本补强断点',
    description:
      'Compare minimal growth upgrades (skill +1, class board node, or MLB CE) to close a damage/NP deficit.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questRef: { type: 'string' },
        draftRef: { type: 'string' },
        snapshotRef: { type: 'string' },
      },
      required: ['questRef', 'draftRef', 'snapshotRef'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const questRef = String(params.questRef);
      const draftRef = String(params.draftRef);
      const snapshotRec = ctx.artifacts.get<AccountSnapshotData>(String(params.snapshotRef), ctx.scope);
      const draftRec = ctx.artifacts.get<BattleDraftData>(draftRef, ctx.scope);
      const simCtx = {
        ...ctx,
        allowedTools: new Set([...ctx.allowedTools, 'boards.compare', 'battle.validate', 'battle.simulate']),
        idempotencyKey: undefined,
      };

      const options: Array<{ upgrade: string; costRank: number; passes: boolean; remainingDeficit: number }> = [];

      // Option 1: Raise attacker skills by +1 (up to 10)
      const skillUpSnap = structuredClone(snapshotRec.data);
      for (const s of skillUpSnap.servants) {
        s.skills = s.skills.map((v) => (v !== null ? Math.min(10, v + 1) : v)) as [number | null, number | null, number | null];
      }
      const s1Ref = ctx.artifacts.put({
        type: 'AccountSnapshot',
        scope: ctx.scope,
        summary: '假设技能 +1 快照',
        source: 'growth.breakpoint',
        data: skillUpSnap,
      });
      const r1 = (await registry.invoke('battle.simulate', { questRef, draftRef, snapshotRef: s1Ref.refId }, simCtx))
        .data as ValidationReportData;
      options.push({
        upgrade: '主输出技能各升 1 级',
        costRank: 1,
        passes: r1.outcome === 'verified_for_scenarios',
        remainingDeficit: r1.firstFailure?.damageDeficit ?? 0,
      });

      // Option 2: Enhance missing class board nodes
      if ((draftRec.data.requiredClassBoardNodes ?? []).length > 0) {
        const boardSnap = structuredClone(snapshotRec.data);
        for (const req of draftRec.data.requiredClassBoardNodes ?? []) {
          const map = req.boardKind === 'grand' ? boardSnap.grandClassBoardSquares : boardSnap.classBoardSquares;
          const nodes = map[req.boardKey] ?? [];
          for (const n of nodes) {
            if (n.nodeId === req.nodeId) n.status = 'enhanced';
          }
        }
        const s2Ref = ctx.artifacts.put({
          type: 'AccountSnapshot',
          scope: ctx.scope,
          summary: '假设点亮所需星图节点快照',
          source: 'growth.breakpoint',
          data: boardSnap,
        });
        const r2 = (await registry.invoke('battle.simulate', { questRef, draftRef, snapshotRef: s2Ref.refId }, simCtx))
          .data as ValidationReportData;
        options.push({
          upgrade: '点亮所需职阶/冠位星图节点',
          costRank: 2,
          passes: r2.outcome === 'verified_for_scenarios',
          remainingDeficit: r2.firstFailure?.damageDeficit ?? 0,
        });
      }

      const passing = options.filter((o) => o.passes).sort((a, b) => a.costRank - b.costRank);
      return {
        status: 'ok',
        summary:
          passing.length > 0
            ? `最低成本补强建议：${passing[0].upgrade}`
            : '单步低成本补强仍未达标，需同时提升星图、宝具等级或更换礼装',
        data: { recommended: passing[0] ?? null, options },
      };
    },
  });
}
