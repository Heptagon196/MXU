import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';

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
}

export interface ValidationReportData {
  outcome: 'verified_for_scenarios' | 'failed' | 'incomplete' | 'unsupported';
  questRef: string;
  draftRef: string;
  snapshotRef: string;
  missingFields: string[];
  hardErrors: string[];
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

/**
 * Registers the AI-1 `verify_battle` tool cluster:
 * - boards.compare
 * - battle.validate
 * - battle.simulate
 * - battle.explain
 */
export function registerVerifyBattleTools(registry: HostToolRegistry): void {
  registry.register({
    name: 'boards.compare',
    label: '核对职阶与冠位星图节点',
    description:
      'Compare required classBoardSquares and grandClassBoardSquares against the bound AccountSnapshot. Never infers nodes from total score.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        snapshotRef: { type: 'string', description: 'ArtifactRef for AccountSnapshot' },
        draftRef: { type: 'string', description: 'ArtifactRef for BattleDraft' },
      },
      required: ['snapshotRef', 'draftRef'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snapshotRec = ctx.artifacts.get<AccountSnapshotData>(String(params.snapshotRef), ctx.scope);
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
        summary: `星图核对完成：已强化 ${matchedNodes.length}，缺失 ${missingNodes.length}，未知 ${unknownNodes.length}，有效伤害加成 +${effectiveDamageBonusPercent}%`,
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
    label: '校验编队与执行能力',
    description:
      'Validate BattleDraft structure, servant/CE ownership against AccountSnapshot, and separate simulation vs FGA vs live vs navigation capabilities.',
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
    execute: (params, ctx): StructuredToolOutput => {
      const questRec = ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope);
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const snapshotRec = ctx.artifacts.get<AccountSnapshotData>(String(params.snapshotRef), ctx.scope);

      const missingFields: string[] = [...(snapshotRec.data.missingFields ?? [])];
      const errors: string[] = [];
      const unsupportedReasons: string[] = [];

      const supportSlots = draftRec.data.slots.filter((s) => s.role === 'support');
      if (supportSlots.length > 1) {
        errors.push('编队包含多个玩家助战位，违反唯一助战约束');
      }
      if (questRec.data.supportDisabled && supportSlots.length > 0) {
        errors.push('目标关卡禁用玩家助战');
      }

      for (const slot of draftRec.data.slots) {
        if (slot.role === 'own' && slot.servantId) {
          const owned = snapshotRec.data.servants.find(
            (s) =>
              (slot.instanceId && s.instanceId === slot.instanceId) ||
              s.servantId === slot.servantId,
          );
          if (!owned) {
            errors.push(`槽位 ${slot.position} 缺少自有从者 ${slot.name ?? slot.servantId}`);
          } else {
            owned.skills.forEach((lvl, idx) => {
              if (lvl === null) {
                missingFields.push(`servant:${owned.servantId}:skill${idx + 1}`);
              } else if (slot.requireSkills?.[idx] && lvl < slot.requireSkills[idx]!) {
                errors.push(
                  `${owned.name} 技能 ${idx + 1} 为 ${lvl}，低于方案要求 ${slot.requireSkills[idx]}`,
                );
              }
            });
            if (slot.requireNpLevel && owned.npLevel < slot.requireNpLevel) {
              errors.push(`${owned.name} 宝具等级 ${owned.npLevel} 低于要求 ${slot.requireNpLevel}`);
            }
          }
        }
        if (slot.role === 'own' && slot.ceId) {
          const ce = snapshotRec.data.craftEssences.find(
            (c) => c.ceId === slot.ceId && (!slot.ceMlb || c.mlb),
          );
          if (!ce || ce.count < 1) {
            errors.push(
              `槽位 ${slot.position} 缺少礼装 ${slot.ceId}${slot.ceMlb ? '（满破）' : ''}`,
            );
          }
        }
        if (slot.role === 'support' && slot.unknownSupportNodes) {
          missingFields.push(`support_slot_${slot.position}:class_board_nodes`);
        }
      }

      for (const wp of draftRec.data.wavesPlan) {
        if (wp.usesUnsupportedMechanic) {
          unsupportedReasons.push(`第 ${wp.wave} 波机制暂不支持模拟: ${wp.usesUnsupportedMechanic}`);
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
            ? '结构与账号硬条件校验通过'
            : status === 'incomplete'
              ? `存在 ${missingFields.length} 项待补全资料，暂不能宣称稳定通过`
              : status === 'unsupported'
                ? unsupportedReasons.join('；')
                : errors.join('；'),
        data: {
          errors,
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
    label: '本地复算战斗伤害与 NP',
    description:
      'Run deterministic wave-by-wave NP and minimum damage verification using actual AccountSnapshot growth and class/grand board nodes, and store ValidationReport artifact.',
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
      const questRec = ctx.artifacts.get<QuestRefData>(String(params.questRef), ctx.scope);
      const draftRec = ctx.artifacts.get<BattleDraftData>(String(params.draftRef), ctx.scope);
      const snapshotRec = ctx.artifacts.get<AccountSnapshotData>(String(params.snapshotRef), ctx.scope);

      const subCtx = { ...ctx, idempotencyKey: undefined };
      const boardRes = await registry.invoke(
        'boards.compare',
        { snapshotRef: params.snapshotRef, draftRef: params.draftRef },
        subCtx,
      );
      const validateRes = await registry.invoke(
        'battle.validate',
        { questRef: params.questRef, draftRef: params.draftRef, snapshotRef: params.snapshotRef },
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
        unsupportedReasons: [],
        capabilityMatrix: {
          simulationSupported: true,
          fgaExpressible: true,
          liveRecognizable: true,
          navigationReachable: false,
        },
      }) as {
        errors: string[];
        unsupportedReasons: string[];
        capabilityMatrix: ValidationReportData['capabilityMatrix'];
      };

      const missingFields = [
        ...new Set([...(validateRes.missingFields ?? []), ...(boardRes.missingFields ?? [])]),
      ];
      const unverifiedAssumptions: string[] = [];
      if (boardData.unknownNodes.length > 0) {
        unverifiedAssumptions.push('部分星图节点未知，未计入确认伤害加成');
      }
      if (!validateData.capabilityMatrix.fgaExpressible) {
        unverifiedAssumptions.push('包含条件分支，无法等价转为纯原版 FGA 字符串，需使用 FGAA 扩展执行器');
      }

      const waveResults: ValidationReportData['waveResults'] = [];
      let firstFailure: ValidationReportData['firstFailure'];

      for (const wp of draftRec.data.wavesPlan) {
        const questWave = questRec.data.waves.find((w) => w.wave === wp.wave);
        const targetHp = questWave
          ? Math.max(...questWave.enemies.map((e) => e.hp), 0)
          : 0;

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
        // Standard FGO NP scaling approximation: NP1=1.0, NP2=1.33, NP3=1.5, NP4=1.58, NP5=1.67
        const npScaleTable = [1.0, 1.0, 1.333, 1.5, 1.583, 1.667];
        const npScale = npScaleTable[Math.min(5, Math.max(1, npLevel))] ?? 1.0;

        const skillValues = ownedAttacker?.skills.filter((v): v is number => v !== null) ?? [10, 10, 10];
        const avgSkill =
          skillValues.length > 0
            ? skillValues.reduce((a, b) => a + b, 0) / skillValues.length
            : 1;
        const skillFactor = 0.75 + 0.025 * avgSkill; // Lv1=0.775, Lv10=1.0
        const boardFactor = 1 + boardData.effectiveDamageBonusPercent / 100;
        const minRollFactor = 0.9; // FGO minimum damage roll (0.9x)

        const minDamage = Math.round(
          wp.baseNpDamageAtNp1 * npScale * skillFactor * boardFactor * minRollFactor,
        );
        const damageDeficit = Math.max(0, targetHp - minDamage);
        const npAfterBuffs = wp.npGainPercent;
        const npDeficit = Math.max(0, 100 - npAfterBuffs);
        const passed = damageDeficit === 0 && npDeficit === 0 && !wp.usesUnsupportedMechanic;

        if (!passed && !firstFailure) {
          firstFailure = {
            wave: wp.wave,
            reason: wp.usesUnsupportedMechanic
              ? `机制不支持模拟: ${wp.usesUnsupportedMechanic}`
              : npDeficit > 0
                ? `第 ${wp.wave} 波充能不足（差 ${npDeficit}% NP）`
                : `第 ${wp.wave} 波最低伤害不足（差 ${damageDeficit.toLocaleString()} HP）`,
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
            ? `已验证通过：全部 ${waveResults.length} 波最低伤害与 NP 达标（报告 ${reportRef.refId}）`
            : firstFailure
              ? `${firstFailure.reason}（报告 ${reportRef.refId}）`
              : `验证结果为 ${outcome}（报告 ${reportRef.refId}）`,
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
    label: '解释验证报告与首次失败原因',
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
        `报告引用: ${reportRec.refId} (v${reportRec.version}${reportRec.stale ? ', 已过期' : ''})`,
        `结论: ${r.outcome}`,
        `能力边界: 模拟=${r.capabilityMatrix.simulationSupported ? '支持' : '不支持'} / FGA=${r.capabilityMatrix.fgaExpressible ? '可表达' : '需扩展'} / 实战识别=${r.capabilityMatrix.liveRecognizable ? '支持' : '受限'} / 自动导航=${r.capabilityMatrix.navigationReachable ? '已覆盖' : '需手动进入'}`,
      ];
      if (r.firstFailure) {
        lines.push(`首次失败: 第 ${r.firstFailure.wave} 波 — ${r.firstFailure.reason}`);
      }
      if (r.missingFields.length > 0) {
        lines.push(`缺项: ${r.missingFields.join(', ')}`);
      }
      if (r.unverifiedAssumptions.length > 0) {
        lines.push(`未验证假设: ${r.unverifiedAssumptions.join('；')}`);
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
