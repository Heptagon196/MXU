import type { HostToolRegistry, StructuredToolOutput, ToolExecutionContext } from './toolRegistry';
import type { AccountSnapshotStore } from './accountSnapshot';
import { ensureAccountSnapshotArtifact } from './accountTools';
import type { ArtifactRecord } from './types';
import { tai } from './aiLocaleText';
import { emptyFormation, type Formation } from '../formation';
import { buildFormationRoster } from '../actionRoster';
import type { CardColor, ConditionalBattlePlan } from '../conditionalBattle';
import { runStressTest } from '../stress/runner';
import {
  DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
  normalizeGuardConstraints,
  synthesizeGuardPatches,
  type SlackSkillHint,
} from '../stress/synthesizer';
import type {
  GuardSynthesisConstraints,
  StressPlanInput,
  StressReport,
  StressTestConfig,
  StressTestProfile,
} from '../stress/types';
import {
  computeDamageRollKillRate,
  computeNpDeficitWithFgoRounding,
  estimateHighFromLowDamage,
  evaluateConditionalPlanSuccessRate,
  isCritGuaranteed,
  type ConditionalHandEnumerationReport,
  type OrderChangeColorMode,
} from '../handProbability';
import { runLinearPlanOnKernel } from '../laplace/battleIrDriver';
import {
  chaldeaBuildBattleBundle,
  getLaplaceWorkerClient,
  type LaplaceWorkerClient,
} from '../laplace/laplaceWorkerClient';
import { useBattleSessionStore } from '../laplace/useBattleSessionStore';
import {
  rankCardOrdersAnalytical,
  rankCardOrdersOnKernel,
  type AnalyticalCardInput,
  type AnalyticalServantProfile,
  type CardOrderCritMode,
  type CardOrderObjective,
  type CardOrderRankingReport,
  type KernelCardCandidate,
} from '../cardOrderOptimizer';
import type { BattleInputBundle, BattleStepAction } from '../laplace/types';

export interface ClassBoardNodeState {
  nodeId: string;
  effectType: 'np_damage' | 'card_buster' | 'card_arts' | 'card_quick' | 'crit' | 'star_gen' | 'np_gain';
  bonusPercent: number;
  status: 'locked' | 'unlocked' | 'enhanced' | 'unknown';
}

export interface AccountSnapshotData {
  profileId: string;
  region: string;
  snapshotVersion: number;
  servants: Array<{
    instanceId: string;
    servantId: number;
    name: string;
    level: number;
    npLevel: number;
    bondLevel?: number | null;
    skills: [number | null, number | null, number | null];
    appendSkills?: [number | null, number | null, number | null, number | null, number | null];
    skillUpgrades?: Record<number, number>;
    npUpgraded?: boolean;
  }>;
  craftEssences: Array<{
    ceId: number;
    name: string;
    mlb: boolean;
    count: number;
    level?: number;
  }>;
  classBoardSquares: Record<string, ClassBoardNodeState[]>;
  grandClassBoardSquares: Record<string, ClassBoardNodeState[]>;
  missingFields?: string[];
}

export interface QuestRefData {
  region: string;
  questId: number;
  phase: number;
  name: string;
  enemyHash?: string;
  waves: Array<{
    wave: number;
    enemies: Array<{
      name: string;
      hp: number;
      className: string;
    }>;
  }>;
  routeSupported?: boolean;
  supportDisabled?: boolean;
  grandEnabled?: boolean;
}

export interface BattleDraftData {
  draftId: string;
  name: string;
  slots: Array<{
    position: number;
    role: 'own' | 'support' | 'npc';
    servantId?: number;
    name?: string;
    instanceId?: string;
    ceId?: number;
    ceMlb?: boolean;
    requireSkills?: [number | null, number | null, number | null];
    requireNpLevel?: number;
    unknownSupportNodes?: boolean;
  }>;
  mysticCodeId?: number;
  wavesPlan: Array<{
    wave: number;
    attackerPosition: number;
    baseNpDamageAtNp1: number;
    npGainPercent: number;
    skillClicks: number;
    requiresOrderChange?: boolean;
    usesUnsupportedMechanic?: string;
    conditionalBranch?: boolean;
    /** Optional crit stars available before attack (>= 50 guarantees 100% crit on all 5 face cards). */
    starsAvailable?: number;
    /** Optional product of non-100% buff/skill success probabilities on this wave (0..1, default 1). */
    buffSuccessRate?: number;
  }>;
  fgaExpressible?: boolean;
  liveRecognizable?: boolean;
  requiredClassBoardNodes?: Array<{
    boardKey: string;
    boardKind: 'class' | 'grand';
    nodeId: string;
  }>;
  /** Optional real formation + command + pre-sliced bundle to execute on the headless Laplace kernel. */
  formation?: Formation;
  autoskillCmd?: string;
  battleBundle?: BattleInputBundle;
  /** Optional conditional battle plan & per-slot 5-card decks for exact C(15,5) Order-Change-aware success-rate evaluation. */
  conditionalBattle?: ConditionalBattlePlan;
  servantDecks?: Record<string, readonly CardColor[]>;
  /** Optional Order Change color-mapping assumption ('index_map' default vs 'uniform_subset' sensitivity bound; see backlog MECH-1). */
  orderChangeColorMode?: OrderChangeColorMode;
  /** Optional banished servant instanceIds (`donotSelectCommandcard`, e.g. Ciel S3 / Ruler Artoria S2). */
  banishedInstanceIds?: readonly string[];
  /** Optional incapacitated servant instanceIds (Stun/Charm: cards dealt as usable=false). */
  incapacitatedInstanceIds?: readonly string[];
}

export interface ValidationProbabilitySummary {
  /** Combined expected success rate (0..1) = damageRollKillRate * conditionalHandCoverageRate * buffStabilityRate. */
  overallSuccessRate: number;
  /** Combined uniform [0.9, 1.1) damage-roll kill probability across all waves (0..1). */
  damageRollKillRate: number;
  /** Exact C(15,5)=3003 hand coverage rate for conditional plans (with FGO Order Change slot card-count preservation); 1.0 when non-conditional. */
  conditionalHandCoverageRate: number;
  /** True when conditional enumeration modeled FGO's Order Change slot card-count preservation. */
  orderChangePreservedCardCount: boolean;
  /** Order Change color mapping mode used when conditional enumeration ran ('index_map' vs 'uniform_subset'). */
  orderChangeColorMode?: OrderChangeColorMode;
  /** Combined probability of non-100% buff/skill triggers across all waves (0..1). */
  buffStabilityRate: number;
  /** True when all waves with specified star counts reach the >= 50 stars guaranteed-crit threshold. */
  critGuaranteedAllWaves: boolean | null;
  /** Detailed C(15,5) branch & path distribution when a conditional plan was evaluated. */
  conditionalReport?: ConditionalHandEnumerationReport;
}

export interface ValidationReportData {
  outcome: 'verified_for_scenarios' | 'failed' | 'incomplete' | 'unsupported';
  questRef: string;
  draftRef: string;
  snapshotRef: string;
  missingFields: string[];
  hardErrors: string[];
  hardErrorCodes?: Array<
    'multi_support' | 'support_disabled' | 'missing_servant' | 'skill_too_low' | 'np_too_low' | 'missing_ce'
  >;
  capabilityMatrix: {
    simulationSupported: boolean;
    fgaExpressible: boolean;
    liveRecognizable: boolean;
    navigationReachable: boolean;
  };
  boardComparison: {
    matchedNodes: string[];
    missingNodes: string[];
    unknownNodes: string[];
    effectiveDamageBonusPercent: number;
  };
  waveResults: Array<{
    wave: number;
    targetHp: number;
    minDamage: number;
    maxDamage?: number;
    damageRollKillRate?: number;
    critGuaranteed?: boolean;
    damageDeficit: number;
    npAfterBuffs: number;
    npDeficit: number;
    passed: boolean;
    note?: string;
  }>;
  firstFailure?: {
    wave: number;
    reason: string;
    damageDeficit: number;
    npDeficit: number;
  };
  probabilitySummary?: ValidationProbabilitySummary;
  unverifiedAssumptions: string[];
}

function getAllNodes(
  snapshot: AccountSnapshotData,
  boardKind: 'class' | 'grand',
  boardKey: string,
): ClassBoardNodeState[] {
  const map = boardKind === 'grand' ? snapshot.grandClassBoardSquares : snapshot.classBoardSquares;
  return map[boardKey] ?? [];
}

export interface VerifyBattleKernelOptions {
  client?: LaplaceWorkerClient;
  snapshotStore?: AccountSnapshotStore;
}

/**
 * Resolves an AccountSnapshot artifact either from an explicit `snapshotRef` or,
 * when omitted, from the active profile's latest AccountSnapshot in ArtifactStore / snapshotStore.
 */
export function resolveAccountSnapshotRecord(
  rawSnapshotRef: unknown,
  ctx: ToolExecutionContext,
  snapshotStore: AccountSnapshotStore | undefined,
  source: string,
): ArtifactRecord<AccountSnapshotData> {
  const explicitRef = typeof rawSnapshotRef === 'string' ? rawSnapshotRef.trim() : '';
  if (explicitRef) {
    return ctx.artifacts.get<AccountSnapshotData>(explicitRef, ctx.scope);
  }
  const latest = ctx.artifacts.latestByType<AccountSnapshotData>(ctx.scope, 'AccountSnapshot');
  if (latest) {
    return latest;
  }
  if (snapshotStore) {
    const created = ensureAccountSnapshotArtifact(snapshotStore, ctx.artifacts, ctx.scope, source);
    return ctx.artifacts.get<AccountSnapshotData>(created.refId, ctx.scope);
  }
  throw new Error('ARTIFACT_NOT_FOUND: No AccountSnapshot artifact found for current profile');
}

/**
 * Registers the AI-1 `verify_battle` tool cluster:
 * - boards.compare
 * - battle.validate
 * - battle.simulate (uses headless Pure Dart Laplace kernel via `laplaceWorkerClient` + `battleIrDriver`
 *   and syncs to the unified `useBattleSessionStore` when formation/bundle is available)
 * - battle.explain
 */
export function registerVerifyBattleTools(
  registry: HostToolRegistry,
  kernelOptions?: VerifyBattleKernelOptions,
): void {
  registry.register({
    name: 'boards.compare',
    label: tai('ai.tools.battle.boardsCompareLabel', '核对职阶与冠位星图节点'),
    description:
      'Compare required classBoardSquares and grandClassBoardSquares against the bound AccountSnapshot. Never infers nodes from total score.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        snapshotRef: {
          type: 'string',
          description: 'Optional ArtifactRef for AccountSnapshot (defaults to active profile latest snapshot)',
        },
        draftRef: { type: 'string', description: 'ArtifactRef for BattleDraft' },
      },
      required: ['draftRef'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snapshotRec = resolveAccountSnapshotRecord(
        params.snapshotRef,
        ctx,
        kernelOptions?.snapshotStore,
        'boards.compare',
      );
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const required = draftRec.data.requiredClassBoardNodes ?? [];

      const matchedNodes: string[] = [];
      const missingNodes: string[] = [];
      const unknownNodes: string[] = [];
      let effectiveDamageBonusPercent = 0;

      for (const req of required) {
        const nodes = getAllNodes(snapshotRec.data, req.boardKind, req.boardKey);
        const node = nodes.find((n) => n.nodeId === req.nodeId);
        const key = `${req.boardKind}:${req.boardKey}:${req.nodeId}`;
        if (!node || node.status === 'unknown') {
          unknownNodes.push(key);
        } else if (node.status === 'enhanced') {
          matchedNodes.push(key);
          if (
            node.effectType === 'np_damage' ||
            node.effectType === 'card_buster' ||
            node.effectType === 'card_arts' ||
            node.effectType === 'card_quick'
          ) {
            effectiveDamageBonusPercent += node.bonusPercent;
          }
        } else {
          missingNodes.push(key);
        }
      }

      return {
        status: unknownNodes.length > 0 ? 'incomplete' : 'ok',
        summary: tai(
          'ai.tools.battle.boardsCompareSummary',
          '星图核对完成：已强化 {{matched}}，缺失 {{missing}}，未知 {{unknown}}，有效伤害加成 +{{bonus}}%',
          {
            matched: matchedNodes.length,
            missing: missingNodes.length,
            unknown: unknownNodes.length,
            bonus: effectiveDamageBonusPercent,
          },
        ),
        data: {
          matchedNodes,
          missingNodes,
          unknownNodes,
          effectiveDamageBonusPercent,
        },
        missingFields: unknownNodes.map((n) => `board_node:${n}`),
        evidence: [`snapshot:${snapshotRec.refId}@v${snapshotRec.version}`],
      };
    },
  });

  registry.register({
    name: 'battle.validate',
    label: tai('ai.tools.battle.validateLabel', '校验编队与执行能力'),
    description:
      'Validate BattleDraft structure, servant/CE ownership against AccountSnapshot, and separate simulation vs FGA vs live vs navigation capabilities.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questRef: { type: 'string', description: 'ArtifactRef for QuestRef (produced by quest.inspect or catalog.resolve)' },
        draftRef: { type: 'string', description: 'ArtifactRef for BattleDraft' },
        snapshotRef: {
          type: 'string',
          description: 'Optional ArtifactRef for AccountSnapshot (defaults to active profile latest snapshot)',
        },
      },
      required: ['questRef', 'draftRef'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const questRec = ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope);
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const snapshotRec = resolveAccountSnapshotRecord(
        params.snapshotRef,
        ctx,
        kernelOptions?.snapshotStore,
        'battle.validate',
      );

      const missingFields: string[] = [...(snapshotRec.data.missingFields ?? [])];
      const errors: string[] = [];
      const errorCodes: NonNullable<ValidationReportData['hardErrorCodes']> = [];
      const unsupportedReasons: string[] = [];

      const supportSlots = draftRec.data.slots.filter((s) => s.role === 'support');
      if (supportSlots.length > 1) {
        errorCodes.push('multi_support');
        errors.push(
          tai('ai.tools.battle.errMultiSupport', '编队包含多个玩家助战位，违反唯一助战约束'),
        );
      }
      if (questRec.data.supportDisabled && supportSlots.length > 0) {
        errorCodes.push('support_disabled');
        errors.push(tai('ai.tools.battle.errSupportDisabled', '目标关卡禁用玩家助战'));
      }

      for (const slot of draftRec.data.slots) {
        if (slot.role === 'own' && slot.servantId) {
          const owned = snapshotRec.data.servants.find(
            (s) =>
              (slot.instanceId && s.instanceId === slot.instanceId) ||
              s.servantId === slot.servantId,
          );
          if (!owned) {
            errorCodes.push('missing_servant');
            errors.push(
              tai('ai.tools.battle.errMissingServant', '槽位 {{position}} 缺少自有从者 {{servant}}', {
                position: slot.position,
                servant: slot.name ?? slot.servantId,
              }),
            );
          } else {
            owned.skills.forEach((lvl, idx) => {
              if (lvl === null) {
                missingFields.push(`servant:${owned.servantId}:skill${idx + 1}`);
              } else if (slot.requireSkills?.[idx] && lvl < slot.requireSkills[idx]!) {
                errorCodes.push('skill_too_low');
                errors.push(
                  tai(
                    'ai.tools.battle.errSkillTooLow',
                    '{{name}} 技能 {{skillIndex}} 为 {{level}}，低于方案要求 {{required}}',
                    {
                      name: owned.name,
                      skillIndex: idx + 1,
                      level: lvl,
                      required: slot.requireSkills[idx],
                    },
                  ),
                );
              }
            });
            if (slot.requireNpLevel && owned.npLevel < slot.requireNpLevel) {
              errorCodes.push('np_too_low');
              errors.push(
                tai(
                  'ai.tools.battle.errNpTooLow',
                  '{{name}} 宝具等级 {{level}} 低于要求 {{required}}',
                  {
                    name: owned.name,
                    level: owned.npLevel,
                    required: slot.requireNpLevel,
                  },
                ),
              );
            }
          }
        }
        if (slot.role === 'own' && slot.ceId) {
          const ce = snapshotRec.data.craftEssences.find(
            (c) => c.ceId === slot.ceId && (!slot.ceMlb || c.mlb),
          );
          if (!ce || ce.count < 1) {
            errorCodes.push('missing_ce');
            errors.push(
              tai('ai.tools.battle.errMissingCe', '槽位 {{position}} 缺少礼装 {{ceId}}{{mlb}}', {
                position: slot.position,
                ceId: slot.ceId,
                mlb: slot.ceMlb ? tai('ai.tools.battle.mlbTag', '（满破）') : '',
              }),
            );
          }
        }
        if (slot.role === 'support' && slot.unknownSupportNodes) {
          missingFields.push(`support_slot_${slot.position}:class_board_nodes`);
        }
      }

      for (const wp of draftRec.data.wavesPlan) {
        if (wp.usesUnsupportedMechanic) {
          unsupportedReasons.push(
            tai(
              'ai.tools.battle.errUnsupportedMechanic',
              '第 {{wave}} 波机制暂不支持模拟: {{mechanic}}',
              { wave: wp.wave, mechanic: wp.usesUnsupportedMechanic },
            ),
          );
        }
      }

      const capabilityMatrix = {
        simulationSupported: unsupportedReasons.length === 0,
        fgaExpressible: draftRec.data.fgaExpressible ?? !draftRec.data.wavesPlan.some((w) => w.conditionalBranch),
        liveRecognizable: draftRec.data.liveRecognizable ?? true,
        navigationReachable: questRec.data.routeSupported ?? false,
      };

      const status =
        unsupportedReasons.length > 0
          ? 'unsupported'
          : missingFields.length > 0
            ? 'incomplete'
            : errors.length > 0
              ? 'failed'
              : 'ok';

      return {
        status,
        summary:
          status === 'ok'
            ? tai('ai.tools.battle.validatePassed', '结构与账号硬条件校验通过')
            : status === 'incomplete'
              ? tai(
                  'ai.tools.battle.validateIncomplete',
                  '存在 {{count}} 项待补全资料，暂不能宣称稳定通过',
                  { count: missingFields.length },
                )
              : status === 'unsupported'
                ? unsupportedReasons.join('；')
                : errors.join('；'),
        data: {
          errors,
          errorCodes,
          unsupportedReasons,
          capabilityMatrix,
        },
        missingFields,
        failureReason: errors[0] ?? unsupportedReasons[0],
        evidence: [
          `quest:${questRec.refId}@v${questRec.version}`,
          `draft:${draftRec.refId}@v${draftRec.version}`,
          `snapshot:${snapshotRec.refId}@v${snapshotRec.version}`,
        ],
      };
    },
  });

  registry.register({
    name: 'battle.simulate',
    label: tai('ai.tools.battle.simulateLabel', '本地复算战斗伤害与 NP'),
    description:
      'Run deterministic wave-by-wave NP and minimum damage verification using actual AccountSnapshot growth and class/grand board nodes, and store ValidationReport artifact.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questRef: { type: 'string', description: 'ArtifactRef for QuestRef (produced by quest.inspect or catalog.resolve)' },
        draftRef: { type: 'string', description: 'ArtifactRef for BattleDraft' },
        snapshotRef: {
          type: 'string',
          description: 'Optional ArtifactRef for AccountSnapshot (defaults to active profile latest snapshot)',
        },
      },
      required: ['questRef', 'draftRef'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const questRec = ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope);
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const snapshotRec = resolveAccountSnapshotRecord(
        params.snapshotRef,
        ctx,
        kernelOptions?.snapshotStore,
        'battle.simulate',
      );

      const subCtx = { ...ctx, idempotencyKey: undefined };
      const boardRes = await registry.invoke(
        'boards.compare',
        { snapshotRef: snapshotRec.refId, draftRef: params.draftRef },
        subCtx,
      );
      const validateRes = await registry.invoke(
        'battle.validate',
        { questRef: params.questRef, draftRef: params.draftRef, snapshotRef: snapshotRec.refId },
        subCtx,
      );

      const boardData = (boardRes.data ?? {
        matchedNodes: [],
        missingNodes: [],
        unknownNodes: [],
        effectiveDamageBonusPercent: 0,
      }) as ValidationReportData['boardComparison'];
      const validateData = (validateRes.data ?? {
        errors: [],
        errorCodes: [],
        unsupportedReasons: [],
        capabilityMatrix: {
          simulationSupported: true,
          fgaExpressible: true,
          liveRecognizable: true,
          navigationReachable: false,
        },
      }) as {
        errors: string[];
        errorCodes?: ValidationReportData['hardErrorCodes'];
        unsupportedReasons: string[];
        capabilityMatrix: ValidationReportData['capabilityMatrix'];
      };

      const missingFields = [
        ...new Set([...(validateRes.missingFields ?? []), ...(boardRes.missingFields ?? [])]),
      ];
      const unverifiedAssumptions: string[] = [];
      if (boardData.unknownNodes.length > 0) {
        unverifiedAssumptions.push(
          tai('ai.tools.battle.assumeUnknownBoard', '部分星图节点未知，未计入确认伤害加成'),
        );
      }
      if (!validateData.capabilityMatrix.fgaExpressible) {
        unverifiedAssumptions.push(
          tai(
            'ai.tools.battle.assumeConditional',
            '包含条件分支，无法等价转为纯原版 FGA 字符串，需使用 FGAA 扩展执行器',
          ),
        );
      }

      const waveResults: ValidationReportData['waveResults'] = [];
      let firstFailure: ValidationReportData['firstFailure'];

      // Prefer real headless Laplace kernel execution when formation + command (or prebuilt bundle) are provided.
      let kernelSummaries:
        | Array<{ wave: number; lowDamage: number; highDamage?: number; npGain: number; starsGain?: number }>
        | null = null;
      if (draftRec.data.formation && draftRec.data.autoskillCmd) {
        try {
          const bundle =
            draftRec.data.battleBundle ??
            (await chaldeaBuildBattleBundle({
              region: questRec.data.region.toLowerCase(),
              formation: draftRec.data.formation,
              questRef: {
                questId: questRec.data.questId,
                phase: questRec.data.phase,
                enemyHash: questRec.data.enemyHash ?? null,
                questName: questRec.data.name,
              },
            }));
          const kernelRes = await runLinearPlanOnKernel({
            bundle,
            formation: draftRec.data.formation,
            command: draftRec.data.autoskillCmd,
            environment: { random: 900 },
            client: kernelOptions?.client ?? getLaplaceWorkerClient(),
          });
          kernelSummaries = kernelRes.waveSummaries.map((w) => ({
            wave: w.wave,
            lowDamage: w.lowDamage,
            highDamage: w.highDamage,
            npGain: w.npGain,
            starsGain: w.starsGain,
          }));
          useBattleSessionStore.getState().hydrateExternalSnapshot({
            sessionId: kernelRes.sessionId,
            snapshot: kernelRes.finalSnapshot,
            formation: draftRec.data.formation,
            questRef: {
              questId: questRec.data.questId,
              phase: questRec.data.phase,
              enemyHash: questRec.data.enemyHash ?? null,
              questName: questRec.data.name,
            },
          });
        } catch (err) {
          unverifiedAssumptions.push(
            tai(
              'ai.tools.battle.assumeLaplaceFallback',
              '无头 Laplace 核暂不可用，已回退静态估算 ({{error}})',
              { error: err instanceof Error ? err.message : String(err) },
            ),
          );
        }
      }

      for (const wp of draftRec.data.wavesPlan) {
        const questWave = questRec.data.waves.find((w) => w.wave === wp.wave);
        const targetHp = questWave
          ? Math.max(...questWave.enemies.map((e) => e.hp), 0)
          : 0;

        const kernelWave = kernelSummaries?.find((k) => k.wave === wp.wave);
        let minDamage: number;
        let maxDamage: number;
        let npAfterBuffs: number;
        if (kernelWave) {
          minDamage = kernelWave.lowDamage;
          maxDamage =
            typeof kernelWave.highDamage === 'number' && kernelWave.highDamage > 0
              ? kernelWave.highDamage
              : estimateHighFromLowDamage(minDamage);
          npAfterBuffs = kernelWave.npGain > 0 ? kernelWave.npGain : wp.npGainPercent;
        } else {
          const attackerSlot = draftRec.data.slots.find((s) => s.position === wp.attackerPosition);
          const ownedAttacker =
            attackerSlot?.role === 'own' && attackerSlot.servantId
              ? snapshotRec.data.servants.find(
                  (s) =>
                    (attackerSlot.instanceId && s.instanceId === attackerSlot.instanceId) ||
                    s.servantId === attackerSlot.servantId,
                )
              : undefined;

          const npLevel = ownedAttacker?.npLevel ?? attackerSlot?.requireNpLevel ?? 1;
          const npScaleTable = [1.0, 1.0, 1.333, 1.5, 1.583, 1.667];
          const npScale = npScaleTable[Math.min(5, Math.max(1, npLevel))] ?? 1.0;

          const skillValues = ownedAttacker?.skills.filter((v): v is number => v !== null) ?? [10, 10, 10];
          const avgSkill =
            skillValues.length > 0
              ? skillValues.reduce((a, b) => a + b, 0) / skillValues.length
              : 1;
          const skillFactor = 0.75 + 0.025 * avgSkill;
          const boardFactor = 1 + boardData.effectiveDamageBonusPercent / 100;
          const minRollFactor = 0.9;
          const maxRollFactor = 1.1;

          minDamage = Math.round(
            wp.baseNpDamageAtNp1 * npScale * skillFactor * boardFactor * minRollFactor,
          );
          maxDamage = Math.round(
            wp.baseNpDamageAtNp1 * npScale * skillFactor * boardFactor * maxRollFactor,
          );
          npAfterBuffs = wp.npGainPercent;
        }
        const damageRollKillRate = computeDamageRollKillRate(minDamage, maxDamage, targetHp);
        const critGuaranteed =
          typeof wp.starsAvailable === 'number'
            ? isCritGuaranteed(wp.starsAvailable)
            : typeof kernelWave?.starsGain === 'number' && kernelWave.starsGain > 0
              ? isCritGuaranteed(kernelWave.starsGain)
              : undefined;
        const damageDeficit = Math.max(0, targetHp - minDamage);
        const npDeficit = computeNpDeficitWithFgoRounding(npAfterBuffs);
        const passed = damageDeficit === 0 && npDeficit === 0 && !wp.usesUnsupportedMechanic;

        if (!passed && !firstFailure) {
          firstFailure = {
            wave: wp.wave,
            reason: wp.usesUnsupportedMechanic
              ? tai('ai.tools.battle.failMechanic', '机制不支持模拟: {{mechanic}}', {
                  mechanic: wp.usesUnsupportedMechanic,
                })
              : npDeficit > 0
                ? tai('ai.tools.battle.failNpDeficit', '第 {{wave}} 波充能不足（差 {{deficit}}% NP）', {
                    wave: wp.wave,
                    deficit: npDeficit,
                  })
                : tai(
                    'ai.tools.battle.failDamageDeficit',
                    '第 {{wave}} 波最低伤害不足（差 {{deficit}} HP）',
                    {
                      wave: wp.wave,
                      deficit: damageDeficit.toLocaleString(),
                    },
                  ),
            damageDeficit,
            npDeficit,
          };
        }

        waveResults.push({
          wave: wp.wave,
          targetHp,
          minDamage,
          maxDamage,
          damageRollKillRate: Number(damageRollKillRate.toFixed(4)),
          ...(critGuaranteed !== undefined ? { critGuaranteed } : {}),
          damageDeficit,
          npAfterBuffs,
          npDeficit,
          passed,
          note: wp.usesUnsupportedMechanic,
        });
      }

      // Compute exact combined probability summary:
      // - Uniform [0.9, 1.1) damage-roll kill rate across waves
      // - Exact C(15,5) conditional hand coverage WITH FGO Order Change slot card-count preservation
      // - Non-100% buff stability rate & >=50-star guaranteed crit check
      const combinedDamageRollKillRate = waveResults.reduce(
        (acc, w) => acc * (w.damageRollKillRate ?? (w.passed ? 1 : 0)),
        1,
      );
      const buffStabilityRate = draftRec.data.wavesPlan.reduce(
        (acc, w) =>
          acc *
          (typeof w.buffSuccessRate === 'number' && Number.isFinite(w.buffSuccessRate)
            ? Math.max(0, Math.min(1, w.buffSuccessRate))
            : 1),
        1,
      );
      const starCheckedWaves = waveResults.filter((w) => w.critGuaranteed !== undefined);
      const critGuaranteedAllWaves =
        starCheckedWaves.length > 0 ? starCheckedWaves.every((w) => w.critGuaranteed === true) : null;

      let conditionalReport: ConditionalHandEnumerationReport | undefined;
      if (draftRec.data.conditionalBattle && draftRec.data.conditionalBattle.turns.length > 0) {
        const roster = draftRec.data.formation
          ? buildFormationRoster(draftRec.data.formation)
          : {
              frontline: [0, 1, 2].map((idx) => {
                const s = draftRec.data.slots.find((sl) => sl.position === idx + 1);
                return s
                  ? {
                      instanceId: s.instanceId ?? `slot-${idx + 1}`,
                      svtId: s.servantId ?? null,
                      memberType: (s.role === 'support' ? 'player_support' : s.role === 'npc' ? 'story_npc' : 'own') as
                        | 'own'
                        | 'player_support'
                        | 'story_npc',
                      isSupport: s.role === 'support' || s.role === 'npc',
                      identityKnown: typeof s.servantId === 'number',
                      isOccupied: true,
                      initialSlot: idx,
                    }
                  : null;
              }),
              backline: [3, 4, 5].map((idx) => {
                const s = draftRec.data.slots.find((sl) => sl.position === idx + 1);
                return s
                  ? {
                      instanceId: s.instanceId ?? `slot-${idx + 1}`,
                      svtId: s.servantId ?? null,
                      memberType: (s.role === 'support' ? 'player_support' : s.role === 'npc' ? 'story_npc' : 'own') as
                        | 'own'
                        | 'player_support'
                        | 'story_npc',
                      isSupport: s.role === 'support' || s.role === 'npc',
                      identityKnown: typeof s.servantId === 'number',
                      isOccupied: true,
                      initialSlot: idx,
                    }
                  : null;
              }),
              retreated: [],
            };
        conditionalReport = evaluateConditionalPlanSuccessRate({
          plan: draftRec.data.conditionalBattle,
          turnIndex: 0,
          roster,
          servantDecks: draftRec.data.servantDecks,
          orderChangeColorMode: draftRec.data.orderChangeColorMode,
          banishedInstanceIds: draftRec.data.banishedInstanceIds,
          incapacitatedInstanceIds: draftRec.data.incapacitatedInstanceIds,
          starsAvailable: draftRec.data.wavesPlan[0]?.starsAvailable,
          baseKillProbability: combinedDamageRollKillRate,
          baseBuffSuccessRate: buffStabilityRate,
        });
        if (conditionalReport.usedOrderChange && conditionalReport.orderChangeColorMode === 'index_map') {
          unverifiedAssumptions.push(
            tai(
              'ai.tools.battle.assumeOrderChangeColorIndex',
              '换人后换入从者卡色暂按 Q→A→B 索引 0..4 一一对应估算（客户端实机复核待补项 MECH-1）',
            ),
          );
        }
      }

      const conditionalHandCoverageRate = conditionalReport ? conditionalReport.handCoverageRate : 1;
      const overallSuccessRate = conditionalReport
        ? conditionalReport.overallSuccessRate
        : combinedDamageRollKillRate * buffStabilityRate;

      const probabilitySummary: ValidationProbabilitySummary = {
        overallSuccessRate: Number(overallSuccessRate.toFixed(4)),
        damageRollKillRate: Number(combinedDamageRollKillRate.toFixed(4)),
        conditionalHandCoverageRate: Number(conditionalHandCoverageRate.toFixed(4)),
        orderChangePreservedCardCount: Boolean(conditionalReport?.orderChangePreservedCardCount),
        ...(conditionalReport ? { orderChangeColorMode: conditionalReport.orderChangeColorMode } : {}),
        buffStabilityRate: Number(buffStabilityRate.toFixed(4)),
        critGuaranteedAllWaves,
        ...(conditionalReport ? { conditionalReport } : {}),
      };

      let outcome: ValidationReportData['outcome'];
      if (!validateData.capabilityMatrix.simulationSupported) {
        outcome = 'unsupported';
      } else if (missingFields.length > 0) {
        outcome = 'incomplete';
      } else if (validateData.errors.length > 0 || firstFailure) {
        outcome = 'failed';
      } else {
        outcome = 'verified_for_scenarios';
      }

      const report: ValidationReportData = {
        outcome,
        questRef: questRec.refId,
        draftRef: draftRec.refId,
        snapshotRef: snapshotRec.refId,
        missingFields,
        hardErrors: validateData.errors,
        hardErrorCodes: validateData.errorCodes ?? [],
        capabilityMatrix: validateData.capabilityMatrix,
        boardComparison: boardData,
        waveResults,
        firstFailure,
        probabilitySummary,
        unverifiedAssumptions,
      };

      const reportRef = ctx.artifacts.put({
        type: 'ValidationReport',
        scope: ctx.scope,
        summary: `${questRec.data.name} / ${draftRec.data.name}: ${outcome}`,
        data: report,
        source: 'battle.simulate',
        dependencies: [
          { refId: questRec.refId, version: questRec.version },
          { refId: draftRec.refId, version: draftRec.version },
          { refId: snapshotRec.refId, version: snapshotRec.version },
        ],
      });

      return {
        status:
          outcome === 'verified_for_scenarios'
            ? 'ok'
            : outcome === 'incomplete'
              ? 'incomplete'
              : outcome === 'unsupported'
                ? 'unsupported'
                : 'failed',
        summary:
          outcome === 'verified_for_scenarios'
            ? tai(
                'ai.tools.battle.simPassed',
                '已验证通过：全部 {{waves}} 波最低伤害与 NP 达标（报告 {{refId}}）',
                { waves: waveResults.length, refId: reportRef.refId },
              )
            : firstFailure
              ? tai('ai.tools.battle.simFailedRef', '{{reason}}（报告 {{refId}}）', {
                  reason: firstFailure.reason,
                  refId: reportRef.refId,
                })
              : tai('ai.tools.battle.simOutcomeRef', '验证结果为 {{outcome}}（报告 {{refId}}）', {
                  outcome,
                  refId: reportRef.refId,
                }),
        data: report,
        artifactRef: reportRef.refId,
        missingFields,
        failureReason: firstFailure?.reason ?? validateData.errors[0],
        evidence: [
          reportRef.refId,
          `quest:${questRec.refId}@v${questRec.version}`,
          `draft:${draftRec.refId}@v${draftRec.version}`,
          `snapshot:${snapshotRec.refId}@v${snapshotRec.version}`,
        ],
      };
    },
  });

  registry.register({
    name: 'battle.explain',
    label: tai('ai.tools.battle.explainLabel', '解释验证报告与首次失败原因'),
    description:
      'Summarize a ValidationReport artifact, highlighting first failure step, NP/damage gap, capability boundaries, and actionable next steps.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        reportRef: { type: 'string', description: 'ArtifactRef for ValidationReport' },
      },
      required: ['reportRef'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const reportRec = ctx.artifacts.get<ValidationReportData>(String(params.reportRef), ctx.scope);
      const r = reportRec.data;
      const lines: string[] = [
        tai('ai.tools.battle.explainRef', '报告引用: {{refId}} (v{{version}}{{stale}})', {
          refId: reportRec.refId,
          version: reportRec.version,
          stale: reportRec.stale ? tai('ai.tools.battle.staleSuffix', ', 已过期') : '',
        }),
        tai('ai.tools.battle.explainOutcome', '结论: {{outcome}}', { outcome: r.outcome }),
        tai(
          'ai.tools.battle.explainCaps',
          '能力边界: 模拟={{sim}} / FGA={{fga}} / 实战识别={{live}} / 自动导航={{nav}}',
          {
            sim: r.capabilityMatrix.simulationSupported
              ? tai('ai.tools.battle.capSupported', '支持')
              : tai('ai.tools.battle.capUnsupported', '不支持'),
            fga: r.capabilityMatrix.fgaExpressible
              ? tai('ai.tools.battle.capExpressible', '可表达')
              : tai('ai.tools.battle.capNeedsExt', '需扩展'),
            live: r.capabilityMatrix.liveRecognizable
              ? tai('ai.tools.battle.capSupported', '支持')
              : tai('ai.tools.battle.capLimited', '受限'),
            nav: r.capabilityMatrix.navigationReachable
              ? tai('ai.tools.battle.capCovered', '已覆盖')
              : tai('ai.tools.battle.capManual', '需手动进入'),
          },
        ),
      ];
      if (r.firstFailure) {
        lines.push(
          tai('ai.tools.battle.explainFirstFail', '首次失败: 第 {{wave}} 波 — {{reason}}', {
            wave: r.firstFailure.wave,
            reason: r.firstFailure.reason,
          }),
        );
      }
      if (r.probabilitySummary) {
        const ps = r.probabilitySummary;
        lines.push(
          tai(
            'ai.tools.battle.explainProbability',
            '成功率估算: 综合={{overall}}%（乱数击杀={{kill}}% / 条件手牌覆盖={{hand}}% / 强化稳定={{buff}}%）',
            {
              overall: (ps.overallSuccessRate * 100).toFixed(1),
              kill: (ps.damageRollKillRate * 100).toFixed(1),
              hand: (ps.conditionalHandCoverageRate * 100).toFixed(1),
              buff: (ps.buffStabilityRate * 100).toFixed(1),
            },
          ),
        );
      }
      if (r.missingFields.length > 0) {
        lines.push(
          tai('ai.tools.battle.explainMissing', '缺项: {{fields}}', {
            fields: r.missingFields.join(', '),
          }),
        );
      }
      if (r.unverifiedAssumptions.length > 0) {
        lines.push(
          tai('ai.tools.battle.explainAssumptions', '未验证假设: {{assumptions}}', {
            assumptions: r.unverifiedAssumptions.join('；'),
          }),
        );
      }
      return {
        status: reportRec.stale ? 'incomplete' : 'ok',
        summary: lines.join('\n'),
        data: {
          reportRef: reportRec.refId,
          stale: reportRec.stale,
          outcome: r.outcome,
          firstFailure: r.firstFailure,
          missingFields: r.missingFields,
          capabilityMatrix: r.capabilityMatrix,
        },
        artifactRef: reportRec.refId,
        evidence: [reportRec.refId],
      };
    },
  });

  registry.register({
    name: 'battle.rankCardOrders',
    label: tai('ai.tools.battle.rankCardsLabel', '求解最优 3 卡出卡顺序（最高伤害/回收）'),
    description:
      'Exhaustively rank all ordered 3-card permutations P(M, 3) for a dealt hand + usable NPs to find the highest 0.9x floor damage, expected average damage (with crit), or NP/star refund order. Prefers the real headless Laplace kernel when a BattleDraft+QuestRef bundle or active Laplace session is available; otherwise uses the exact Chaldea-aligned FGO analytical formula.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questRef: { type: 'string', description: 'Optional ArtifactRef for QuestRef when running on Laplace kernel' },
        draftRef: { type: 'string', description: 'Optional ArtifactRef for BattleDraft containing formation/battleBundle' },
        useActiveLaplaceSession: {
          type: 'boolean',
          description: 'If true, rank cards against the currently active BattleSessionStore Laplace session snapshot',
        },
        preAttackActions: {
          type: 'array',
          description: 'Optional BattleStepAction[] executed on Laplace kernel before enumerating attack cards',
          items: { type: 'object' },
        },
        dealtFaceCards: {
          type: 'array',
          description: 'Optional explicit 5 dealt face cards for Laplace kernel mode ({actor, card, cardType, critRate?, actorName?})',
          items: { type: 'object' },
        },
        usableNpActors: {
          type: 'array',
          description: 'Optional frontline actor indices (0..2) whose NP is ready in kernel mode',
          items: { type: 'number' },
        },
        targetEnemy: { type: 'number', description: 'Optional enemy slot (0..5) to target in kernel mode' },
        servants: {
          type: 'array',
          description: 'Servant stat/buff profiles for direct offline analytical formula mode (supports grandClass: saber|archer|lancer|rider|caster|assassin|berserker|extra1|extra2)',
          items: { type: 'object' },
        },
        grandBattle: {
          type: 'boolean',
          description: 'Enable Grand Class Score (冠位星图) chain & per-attack stacking passives in analytical mode (auto-enabled if any servant specifies grandClass)',
        },
        cards: {
          type: 'array',
          description: 'Available face cards and NPs for direct offline analytical formula mode ({actor, card, color, critRate?})',
          items: { type: 'object' },
        },
        targetHp: { type: 'number', description: 'Target enemy HP for [0.9, 1.1) kill probability calculation' },
        starsAvailable: { type: 'number', description: 'Available crit stars (>= 50 guarantees 100% crit on all face cards)' },
        objective: {
          type: 'string',
          enum: ['max_min_damage', 'max_avg_damage', 'max_kill_prob_then_np', 'max_np_gain', 'max_stars_gain'],
        },
        critMode: {
          type: 'string',
          enum: ['guaranteed_only', 'expected_crit', 'all_crit', 'none'],
        },
        minNpCount: { type: 'number', description: 'Require at least this many NPs in each ranked 3-card order (default 0)' },
        topK: { type: 'number', description: 'How many top sequences to return (default 5)' },
      },
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const objective = (params.objective as CardOrderObjective | undefined) ?? 'max_min_damage';
      const critMode = (params.critMode as CardOrderCritMode | undefined) ?? 'expected_crit';
      const topK = typeof params.topK === 'number' && params.topK > 0 ? Math.min(20, Math.floor(params.topK)) : 5;
      const minNpCount = typeof params.minNpCount === 'number' && params.minNpCount >= 0 ? Math.floor(params.minNpCount) : 0;
      const starsAvailable = typeof params.starsAvailable === 'number' ? params.starsAvailable : undefined;
      const targetEnemy = typeof params.targetEnemy === 'number' ? params.targetEnemy : undefined;

      let report: CardOrderRankingReport | null = null;
      const evidence: string[] = [];

      // Mode 1: Active Laplace session in store
      if (params.useActiveLaplaceSession) {
        const storeState = useBattleSessionStore.getState();
        if (storeState.sessionId && storeState.snapshot) {
          try {
            report = await rankCardOrdersOnKernel({
              sessionId: storeState.sessionId,
              snapshot: storeState.snapshot,
              dealtFaceCards: Array.isArray(params.dealtFaceCards)
                ? (params.dealtFaceCards as KernelCardCandidate[])
                : undefined,
              usableNpActors: Array.isArray(params.usableNpActors)
                ? (params.usableNpActors as number[])
                : undefined,
              targetEnemy,
              starsAvailable,
              objective,
              critMode,
              minNpCount,
              topK,
              client: kernelOptions?.client ?? getLaplaceWorkerClient(),
            });
            evidence.push(`laplace_session:${storeState.sessionId}`);
          } catch {
            report = null;
          }
        }
      }

      // Mode 2: Draft + Quest bundle on headless Laplace kernel
      if (!report && params.draftRef && params.questRef) {
        const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
        const questRec = ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope);
        evidence.push(`draft:${draftRec.refId}@v${draftRec.version}`, `quest:${questRec.refId}@v${questRec.version}`);
        if (draftRec.data.formation) {
          try {
            const bundle =
              draftRec.data.battleBundle ??
              (await chaldeaBuildBattleBundle({
                region: questRec.data.region.toLowerCase(),
                formation: draftRec.data.formation,
                questRef: {
                  questId: questRec.data.questId,
                  phase: questRec.data.phase,
                  enemyHash: questRec.data.enemyHash ?? null,
                  questName: questRec.data.name,
                },
              }));
            report = await rankCardOrdersOnKernel({
              bundle,
              formation: draftRec.data.formation,
              preAttackActions: Array.isArray(params.preAttackActions)
                ? (params.preAttackActions as BattleStepAction[])
                : undefined,
              dealtFaceCards: Array.isArray(params.dealtFaceCards)
                ? (params.dealtFaceCards as KernelCardCandidate[])
                : undefined,
              usableNpActors: Array.isArray(params.usableNpActors)
                ? (params.usableNpActors as number[])
                : undefined,
              targetEnemy,
              starsAvailable,
              objective,
              critMode,
              minNpCount,
              topK,
              client: kernelOptions?.client ?? getLaplaceWorkerClient(),
            });
          } catch {
            report = null;
          }
        }
      }

      // Mode 3: Direct analytical FGO formula solver (zero-worker, instant)
      if (!report) {
        const rawCards = Array.isArray(params.cards) ? (params.cards as AnalyticalCardInput[]) : [];
        const rawServants = Array.isArray(params.servants) ? (params.servants as AnalyticalServantProfile[]) : [];
        if (rawCards.length < 3) {
          return {
            status: 'incomplete',
            summary: tai(
              'ai.tools.battle.rankCardsIncomplete',
              '缺少可用 Laplace 对局或至少 3 张指令卡输入，无法求解最优出卡顺序',
            ),
            missingFields: ['cards (at least 3) or active Laplace session / draftRef+questRef'],
            evidence,
          };
        }
        report = rankCardOrdersAnalytical({
          servants: rawServants,
          cards: rawCards,
          targetHp: typeof params.targetHp === 'number' ? params.targetHp : 0,
          starsAvailable,
          grandBattle: typeof params.grandBattle === 'boolean' ? params.grandBattle : undefined,
          objective,
          critMode,
          minNpCount,
          topK,
        });
      }

      const top1 = report.topOrders[0];
      const summary = top1
        ? tai(
            'ai.tools.battle.rankCardsSummary',
            '最优出卡({{engine}}, 共评估 {{evaluated}}/{{total}} 组): {{label}} — 0.9×保底 {{low}} / 期望均伤 {{avg}} / 峰值 {{high}} (NP {{np}} / 星 {{stars}})',
            {
              engine: report.engine === 'laplace_kernel' ? 'Laplace 真核' : 'FGO 解析公式',
              evaluated: report.evaluatedPermutations,
              total: report.totalPermutations,
              label: top1.label,
              low: top1.lowDamage.toLocaleString(),
              avg: top1.avgDamage.toLocaleString(),
              high: top1.highDamage.toLocaleString(),
              np: top1.npGain,
              stars: top1.starsGain,
            },
          )
        : tai('ai.tools.battle.rankCardsEmpty', '未找到满足条件的 3 卡出卡组合');

      return {
        status: top1 ? 'ok' : 'failed',
        summary,
        data: report,
        evidence,
      };
    },
  });

  // Helper to construct a StressPlanInput from a BattleDraftData without mutating the draft
  const buildStressInputFromDraft = async (params: {
    draft: BattleDraftData;
    quest?: QuestRefData;
    snapshotVersion?: number;
  }): Promise<StressPlanInput> => {
    const { draft, quest, snapshotVersion } = params;
    let formation: Formation;
    if (draft.formation) {
      formation = structuredClone(draft.formation);
    } else {
      formation = emptyFormation();
      for (const s of draft.slots) {
        const idx = Math.max(0, Math.min(5, (s.position ?? 1) - 1));
        formation.slots[idx].svtId = s.servantId ?? null;
        if (s.ceId) formation.slots[idx].ceId = s.ceId;
        if (s.role === 'support') formation.supportSlot = idx;
      }
    }

    let bundle = draft.battleBundle ?? null;
    if (!bundle && quest && draft.formation) {
      try {
        bundle = await chaldeaBuildBattleBundle({
          region: quest.region.toLowerCase(),
          formation,
          questRef: {
            questId: quest.questId,
            phase: quest.phase,
            enemyHash: quest.enemyHash ?? null,
            questName: quest.name,
          },
        });
      } catch {
        bundle = null;
      }
    }

    return {
      planId: draft.draftId,
      formation,
      skillCommand: draft.autoskillCmd,
      conditionalPlan: draft.conditionalBattle ? structuredClone(draft.conditionalBattle) : null,
      bundle,
      servantDecks: draft.servantDecks,
      chaldeaDataVersion: bundle?.dataVersion ?? '0',
      accountSnapshotVersion: snapshotVersion ?? 0,
    };
  };

  registry.register({
    name: 'battle.stressTest',
    label: tai('ai.tools.battle.stressTestLabel', '战局乱数与发牌压力测试'),
    description:
      'Run deterministic local stress test (0.90 min damage roll & card deal space: fast/standard/exhaustive) on a BattleDraft without modifying any saved plan, storing a StressReport artifact with pass rates, failure clusters, and reproducible counterexample seeds.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        draftRef: { type: 'string', description: 'ArtifactRef for BattleDraft' },
        questRef: {
          type: 'string',
          description: 'Optional ArtifactRef for QuestRef when draft has no pre-built battleBundle',
        },
        profile: {
          type: 'string',
          enum: ['fast', 'standard', 'exhaustive'],
          description: 'Stress test profile (default: fast)',
        },
        seedConfig: {
          type: 'object',
          description:
            'Optional stress test parameters ({ rngMode?, critPolicy?, sampleCount?, customWaveRandoms?, targetTurnLimit?, seed?, p0Only?, starsByTurn?, orderChangeColorMode? })',
        },
      },
      required: ['draftRef'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const questRec = params.questRef
        ? ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope)
        : undefined;
      const latestSnapshot = ctx.artifacts.latestByType<AccountSnapshotData>(
        ctx.scope,
        'AccountSnapshot',
      );

      const profile = (
        params.profile === 'standard' || params.profile === 'exhaustive' ? params.profile : 'fast'
      ) as StressTestProfile;
      const rawSeed =
        params.seedConfig && typeof params.seedConfig === 'object'
          ? (params.seedConfig as Record<string, unknown>)
          : {};

      const config: StressTestConfig = {
        profile,
        rngMode:
          rawSeed.rngMode === 'sampled' || rawSeed.rngMode === 'wave_custom'
            ? rawSeed.rngMode
            : 'min_0.9',
        critPolicy: rawSeed.critPolicy === 'star_weighted' ? 'star_weighted' : 'guaranteed_only',
        ...(typeof rawSeed.sampleCount === 'number' ? { sampleCount: rawSeed.sampleCount } : {}),
        ...(rawSeed.customWaveRandoms && typeof rawSeed.customWaveRandoms === 'object'
          ? { customWaveRandoms: rawSeed.customWaveRandoms as Record<number, number> }
          : {}),
        ...(typeof rawSeed.targetTurnLimit === 'number'
          ? { targetTurnLimit: rawSeed.targetTurnLimit }
          : {}),
        ...(typeof rawSeed.seed === 'number' || typeof rawSeed.seed === 'string'
          ? { seed: rawSeed.seed }
          : { seed: `tool:${draftRec.refId}:${profile}` }),
        ...(typeof rawSeed.p0Only === 'boolean' ? { p0Only: rawSeed.p0Only } : {}),
        ...(rawSeed.starsByTurn && typeof rawSeed.starsByTurn === 'object'
          ? { starsByTurn: rawSeed.starsByTurn as Record<number, number> }
          : {}),
        ...(rawSeed.orderChangeColorMode === 'uniform_subset' ||
        rawSeed.orderChangeColorMode === 'index_map'
          ? { orderChangeColorMode: rawSeed.orderChangeColorMode }
          : {}),
        allowLongTask: false,
      };

      const input = await buildStressInputFromDraft({
        draft: draftRec.data,
        quest: questRec?.data,
        snapshotVersion: latestSnapshot?.data.snapshotVersion,
      });

      const report = await runStressTest({
        input,
        config,
        client: kernelOptions?.client,
        signal: ctx.signal,
      });

      const deps = [{ refId: draftRec.refId, version: draftRec.version }];
      if (questRec) deps.push({ refId: questRec.refId, version: questRec.version });
      if (latestSnapshot) {
        deps.push({ refId: latestSnapshot.refId, version: latestSnapshot.version });
      }

      const simPct = (report.simPassRate * 100).toFixed(1);
      const execPct = (report.execSafePassRate * 100).toFixed(1);
      const reportRef = ctx.artifacts.put<StressReport>({
        type: 'StressReport',
        scope: ctx.scope,
        summary: `${draftRec.data.name} [${profile}]: sim ${simPct}% / execSafe ${execPct}% (${report.failureClusters.length} failure clusters)`,
        data: report,
        source: 'battle.stressTest',
        dependencies: deps,
      });

      return {
        status: 'ok',
        summary: tai(
          'ai.tools.battle.stressTestSummary',
          '压测完成({{profile}}, {{total}} 局): 0.90 模拟通过率 {{sim}}%，实战可执行通过率 {{exec}}%，最坏 {{worst}}T，发现 {{clusters}} 个翻车簇（报告 {{refId}}）',
          {
            profile,
            total: report.totalScenarios,
            sim: simPct,
            exec: execPct,
            worst: report.worstTurns,
            clusters: report.failureClusters.length,
            refId: reportRef.refId,
          },
        ),
        data: report,
        artifactRef: reportRef.refId,
        evidence: [
          reportRef.refId,
          `draft:${draftRec.refId}@v${draftRec.version}`,
          ...(questRec ? [`quest:${questRec.refId}@v${questRec.version}`] : []),
        ],
      };
    },
  });

  registry.register({
    name: 'battle.synthesizeGuard',
    label: tai('ai.tools.battle.synthesizeGuardLabel', '自动综合最小条件补救分支（草稿）'),
    description:
      'Synthesize up to 3 minimal incremental guard-branch draft patches for failure clusters in a StressReport, gated by live runtime capability manifest. Read-only / draft-only: NEVER mutates saved plans or the original BattleDraft.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        draftRef: { type: 'string', description: 'ArtifactRef for BattleDraft' },
        stressReportRef: { type: 'string', description: 'ArtifactRef for StressReport' },
        constraints: {
          type: 'object',
          description:
            'Optional GuardSynthesisConstraints ({ allowUnusedSkills?, allowMasterShuffle?, maxFollowupTurns?, p0Only?, forbidNewOrderChange?, maxDepth?, maxAddedSteps? })',
        },
        skillHints: {
          type: 'array',
          description: 'Optional SlackSkillHint[] annotating unused master/servant skill roles',
          items: { type: 'object' },
        },
      },
      required: ['draftRef', 'stressReportRef'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const reportRec = ctx.artifacts.get<StressReport>(String(params.stressReportRef), ctx.scope);
      const latestSnapshot = ctx.artifacts.latestByType<AccountSnapshotData>(
        ctx.scope,
        'AccountSnapshot',
      );

      const constraints: GuardSynthesisConstraints = normalizeGuardConstraints(
        params.constraints && typeof params.constraints === 'object'
          ? (params.constraints as Partial<GuardSynthesisConstraints>)
          : DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      );

      const input = await buildStressInputFromDraft({
        draft: draftRec.data,
        snapshotVersion: latestSnapshot?.data.snapshotVersion,
      });

      const synthResult = await synthesizeGuardPatches({
        input,
        baselineReport: reportRec.data,
        constraints,
        stressConfig: {
          profile: reportRec.data.profile,
          rngMode: 'min_0.9',
          critPolicy: 'guaranteed_only',
          p0Only: constraints.p0Only,
          seed: `tool-synth:${draftRec.refId}`,
        },
        client: kernelOptions?.client,
        skillHints: Array.isArray(params.skillHints)
          ? (params.skillHints as SlackSkillHint[])
          : undefined,
        signal: ctx.signal,
      });

      // Store each candidate (up to 3) as an immutable draft GuardPatch artifact; never mutate draftRec
      const patchArtifactRefs: string[] = [];
      for (const candidate of synthResult.candidates) {
        const ref = ctx.artifacts.put({
          type: 'GuardPatch',
          scope: ctx.scope,
          summary: `${candidate.title} (${(candidate.beforeSimPassRate * 100).toFixed(1)}% -> ${(candidate.afterSimPassRate * 100).toFixed(1)}%, ${candidate.capabilityTier})`,
          data: {
            draftRef: draftRec.refId,
            stressReportRef: reportRec.refId,
            readOnlyDraft: true,
            candidate,
          },
          source: 'battle.synthesizeGuard',
          dependencies: [
            { refId: draftRec.refId, version: draftRec.version },
            { refId: reportRec.refId, version: reportRec.version },
          ],
        });
        patchArtifactRefs.push(ref.refId);
      }

      const top = synthResult.candidates[0];
      return {
        status: 'ok',
        summary: top
          ? tai(
              'ai.tools.battle.synthGuardSummary',
              '已生成 {{count}} 份只读补救草稿（最优: {{title}}，通过率 {{before}}% → {{after}}%，等级 {{tier}}，过滤不可执行候选 {{filtered}} 份）',
              {
                count: synthResult.candidates.length,
                title: top.title,
                before: (top.beforeSimPassRate * 100).toFixed(1),
                after: (top.afterSimPassRate * 100).toFixed(1),
                tier: top.capabilityTier,
                filtered: synthResult.filteredSimOnlyCount,
              },
            )
          : tai(
              'ai.tools.battle.synthGuardEmpty',
              '在当前约束下未找到可提升稳定率的补救分支（已探索 {{explored}} 份，过滤不可执行候选 {{filtered}} 份）',
              {
                explored: synthResult.exploredCount,
                filtered: synthResult.filteredSimOnlyCount,
              },
            ),
        data: {
          ...synthResult,
          patchArtifactRefs,
        },
        ...(patchArtifactRefs[0] ? { artifactRef: patchArtifactRefs[0] } : {}),
        evidence: [
          ...patchArtifactRefs,
          `draft:${draftRec.refId}@v${draftRec.version}`,
          `stress:${reportRec.refId}@v${reportRec.version}`,
        ],
      };
    },
  });
}
