import type { HostToolRegistry, StructuredToolOutput, ToolExecutionContext } from './toolRegistry';
import type { AccountSnapshotStore } from './accountSnapshot';
import { ensureAccountSnapshotArtifact } from './accountTools';
import type { ArtifactRecord } from './types';
import { tai } from './aiLocaleText';
import type { Formation } from '../formation';
import { runLinearPlanOnKernel } from '../laplace/battleIrDriver';
import {
  chaldeaBuildBattleBundle,
  getLaplaceWorkerClient,
  type LaplaceWorkerClient,
} from '../laplace/laplaceWorkerClient';
import { useBattleSessionStore } from '../laplace/useBattleSessionStore';
import type { BattleInputBundle } from '../laplace/types';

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
        | Array<{ wave: number; lowDamage: number; npGain: number }>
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
            npGain: w.npGain,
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
        let npAfterBuffs: number;
        if (kernelWave) {
          minDamage = kernelWave.lowDamage;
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

          minDamage = Math.round(
            wp.baseNpDamageAtNp1 * npScale * skillFactor * boardFactor * minRollFactor,
          );
          npAfterBuffs = wp.npGainPercent;
        }
        const damageDeficit = Math.max(0, targetHp - minDamage);
        const npDeficit = Math.max(0, 100 - npAfterBuffs);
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
          damageDeficit,
          npAfterBuffs,
          npDeficit,
          passed,
          note: wp.usesUnsupportedMechanic,
        });
      }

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
}
