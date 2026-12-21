import type { FgaConfig } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import {
  chaldeaBuildBattleBundle,
  chaldeaFetchQuestPhase,
  getLaplaceWorkerClient,
} from './laplace/laplaceWorkerClient';
import { snapshotToLegacySimulationState } from './laplace/useBattleSessionStore';
import type { BattleInputBundle, BattleStepAction } from './laplace/types';

export interface SimulationEnvironment {
  random: number;
  threshold: number;
  simulateAi: boolean;
  simulateEnemy: boolean;
  disableEvent: boolean;
  enemyRateUpIds?: number[];
  pointBuffIds?: number[];
  commandSpells?: number;
}
export interface SimulationIssue { path: string; code: string }
export interface SimulationAllyState {
  id: number;
  hp: number;
  np: number;
  maxHp?: number;
  skillCooldowns?: number[];
  buffIcons?: string[];
}
export interface SimulationEnemyState {
  id: number;
  hp: number;
  maxHp?: number;
  charge?: number;
  maxCharge?: number;
  classId?: number;
  hpBars?: number;
  buffIcons?: string[];
}
export interface SimulationState {
  snapshotId: string; dataVersion: number; wave: number; turn: number; failed: boolean; finished: boolean; won: boolean;
  stars: number;
  enemyCounts?: number[];
  commandSpells?: number;
  masterSkillCooldowns?: number[];
  cards: { actor: number; card: number | 'np'; cardType: number; available: boolean }[];
  allies: (SimulationAllyState | null)[];
  enemies: (SimulationEnemyState | null)[];
  trace: unknown[];
  logs: {type:string;message:string}[];
}
export interface QuestEnemyPreview {
  deckId: number;
  npcId: number;
  svtId: number;
  name: string;
  icon: string | null;
  classId: number;
  classIcon: string | null;
  lv: number;
  hp: number;
  chargeTurn: number;
  hpBars: number;
  isRare: boolean;
}
export interface QuestStagePreview {
  wave: number;
  enemies: QuestEnemyPreview[];
}
export interface QuestBattlePreview {
  questId: number;
  phase: number;
  region: string;
  questName: string;
  enemyHash: string | null;
  battleBgUrl: string | null;
  stages: QuestStagePreview[];
}
export interface SimulationAssumption { code: string; [key: string]: unknown }
export interface SimulationPreparation {
  ready: boolean;
  issues: SimulationIssue[];
  snapshotId?: string;
  dataVersion?: number;
  assumptions?: SimulationAssumption[];
  enemyHashes?: string[];
  region?: string;
  quest?: { id: number; phase: number; enemyHash: string | null };
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateSimulationState(value: unknown, snapshotId: string): SimulationState {
  const integer=(v:unknown,min=0):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min;
  if(!record(value)||value.snapshotId!==snapshotId||!integer(value.dataVersion,1)||!integer(value.wave,1)||!integer(value.turn,1)||
    !['failed','finished','won'].every(k=>typeof value[k]==='boolean')||typeof value.stars!=='number'||!Number.isFinite(value.stars)||
    !Array.isArray(value.cards)||!value.cards.every(c=>record(c)&&integer(c.actor)&&c.actor<3&&(c.card==='np'||integer(c.card)&&c.card<5)&&integer(c.cardType)&&typeof c.available==='boolean')||
    !Array.isArray(value.allies)||!value.allies.every(a=>a===null||record(a)&&integer(a.id)&&integer(a.hp)&&integer(a.np))||
    !Array.isArray(value.enemies)||!value.enemies.every(a=>a===null||record(a)&&integer(a.id)&&integer(a.hp))||
    (value.enemyCounts !== undefined && (!Array.isArray(value.enemyCounts) || !value.enemyCounts.every(n=>integer(n)))) ||
    (value.commandSpells !== undefined && (!integer(value.commandSpells) || value.commandSpells > 3)) ||
    !Array.isArray(value.trace)||!Array.isArray(value.logs)||!value.logs.every(l=>record(l)&&typeof l.type==='string'&&typeof l.message==='string'))
    throw Error('invalid_simulation_state');
  return structuredClone(value) as unknown as SimulationState;
}

export function validateSimulationPreparation(value: unknown): SimulationPreparation {
  if (!record(value) || typeof value.ready !== 'boolean' || !Array.isArray(value.issues) ||
      !value.issues.every(i => record(i) && typeof i.path === 'string' && typeof i.code === 'string') ||
      (value.enemyHashes !== undefined && (!Array.isArray(value.enemyHashes) || !value.enemyHashes.every(h => typeof h === 'string'))))
    throw Error('invalid_simulation_preparation');
  if (value.ready && (value.issues.length > 0 || typeof value.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(value.snapshotId) ||
      !Number.isSafeInteger(value.dataVersion) || Number(value.dataVersion) <= 0 ||
      !Array.isArray(value.assumptions) || !value.assumptions.every(a => record(a) && typeof a.code === 'string') ||
      new Set(value.assumptions.map(a => a.code)).size !== value.assumptions.length ||
      !['jp','cn','na','tw','kr'].includes(String(value.region)) || !record(value.quest) ||
      !Number.isSafeInteger(value.quest.id) || Number(value.quest.id) <= 0 ||
      !Number.isSafeInteger(value.quest.phase) || Number(value.quest.phase) <= 0 ||
      !(value.quest.enemyHash === null || typeof value.quest.enemyHash === 'string')))
    throw Error('invalid_simulation_snapshot');
  return structuredClone(value) as unknown as SimulationPreparation;
}

// Headless Worker v2 prepared-bundle & session registry (zero Flutter iframe dependency!)
interface PreparedEntry {
  snapshotId: string;
  bundle: BattleInputBundle;
  formation: unknown;
  environment: SimulationEnvironment;
  sessionId?: string;
}

const preparedSnapshots = new Map<string, PreparedEntry>();

function normalizeLegacyStepToV2(rawAction: Record<string, unknown>): BattleStepAction {
  const type = String(rawAction.type ?? '');
  if (type === 'target') {
    return {
      kind: 'target',
      ...(typeof rawAction.enemy === 'number' ? { enemy: rawAction.enemy } : {}),
      ...(typeof rawAction.ally === 'number' ? { ally: rawAction.ally } : {}),
    };
  }
  if (type === 'orderChange') {
    return {
      kind: 'orderChange',
      starting: Number(rawAction.starting ?? 0),
      backup: Number(rawAction.backup ?? 0),
    };
  }
  if (type === 'commandSpell') {
    return {
      kind: 'commandSpell',
      effect: (rawAction.effect as 'np' | 'hp' | 'revive') ?? 'np',
      ally: Number(rawAction.ally ?? 0),
    };
  }
  if (type === 'skill') {
    if (rawAction.actor === null || rawAction.actor === undefined) {
      return {
        kind: 'masterSkill',
        skill: Number(rawAction.skill ?? 0),
        ...(typeof rawAction.ally === 'number' ? { ally: rawAction.ally } : {}),
      };
    }
    return {
      kind: 'skill',
      actor: Number(rawAction.actor),
      skill: Number(rawAction.skill ?? 0),
      ...(typeof rawAction.ally === 'number' ? { ally: rawAction.ally } : {}),
      ...(Array.isArray(rawAction.targets) ? { targets: rawAction.targets as number[] } : {}),
    };
  }
  if (type === 'attack') {
    return {
      kind: 'attack',
      cards: Array.isArray(rawAction.cards)
        ? (rawAction.cards as Array<{ actor: number; card: number | 'np'; critical: boolean }>)
        : [],
    };
  }
  return { kind: 'setEnv' };
}

/**
 * Re-wired to the headless Pure Dart Laplace Worker v2 + Rust `chaldea_build_battle_bundle`
 * / `chaldea_fetch_quest_phase`. Eliminates the legacy Flutter iframe `module_unavailable` bug.
 */
export async function simulationRequest(
  operation:
    | 'prepare'
    | 'start'
    | 'step'
    | 'cancel'
    | 'questVariants'
    | 'questEnvironment'
    | 'questBattlePreview',
  parameters: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }
  const client = getLaplaceWorkerClient();

  if (operation === 'cancel') {
    for (const entry of preparedSnapshots.values()) {
      if (entry.sessionId) {
        void client.disposeSession(entry.sessionId).catch(() => {});
        entry.sessionId = undefined;
      }
    }
    return { cancelled: true };
  }

  if (operation === 'prepare') {
    const configuration = parameters.configuration as FgaConfig | undefined;
    const environment = (parameters.environment ?? {}) as SimulationEnvironment;
    if (!configuration) {
      return { ready: false, issues: [{ path: 'fgaa_chaldea', code: 'missing_configuration' }] };
    }
    const parsed = readChaldeaConfig(configuration);
    if (parsed.kind !== 'ready') {
      return { ready: false, issues: [{ path: 'fgaa_chaldea', code: parsed.kind }] };
    }
    const c = parsed.value;
    const issues: SimulationIssue[] = [];
    if (!c.region) issues.push({ path: 'region', code: 'missing' });
    if (!c.quest?.id) issues.push({ path: 'quest.id', code: 'missing' });
    if (!c.quest?.phase) issues.push({ path: 'quest.phase', code: 'missing' });
    if (!c.formation || !c.formation.slots.some((s) => s.svtId !== null)) {
      issues.push({ path: 'formation', code: 'missing' });
    }
    if (issues.length > 0) {
      return { ready: false, issues };
    }

    const bundle = await chaldeaBuildBattleBundle({
      region: c.region!,
      formation: c.formation!,
      questRef: {
        questId: c.quest!.id,
        phase: c.quest!.phase!,
        enemyHash: c.quest!.enemyHash ?? null,
      },
    });
    const snapshotId = /^[a-f0-9]{64}$/.test(bundle.inputFingerprint)
      ? bundle.inputFingerprint
      : bundle.inputFingerprint.padEnd(64, '0').slice(0, 64);

    preparedSnapshots.set(snapshotId, {
      snapshotId,
      bundle,
      formation: c.formation!,
      environment,
    });

    const dataVersion =
      typeof bundle.dataVersion === 'number' && bundle.dataVersion > 0
        ? bundle.dataVersion
        : Math.max(1, Number(bundle.dataVersion) || 1);

    return {
      ready: true,
      issues: [],
      snapshotId,
      dataVersion,
      assumptions: [{ code: 'headless_laplace_kernel_v2' }],
      region: c.region!,
      quest: {
        id: c.quest!.id,
        phase: c.quest!.phase!,
        enemyHash: c.quest!.enemyHash ?? null,
      },
    };
  }

  if (operation === 'start') {
    const snapshotId = String(parameters.snapshotId ?? '');
    const entry = preparedSnapshots.get(snapshotId);
    if (!entry) throw new Error('simulation_snapshot_not_prepared');
    await client.initKernel(
      {
        constData: entry.bundle.constData,
        mappingData: entry.bundle.mappingData,
        classBoards: entry.bundle.classBoards,
        grandGraphs: entry.bundle.grandGraphs,
      },
      signal,
    );
    const created = await client.createSession(
      {
        bundle: entry.bundle,
        formation: entry.formation,
        environment: entry.environment,
      },
      signal,
    );
    entry.sessionId = created.sessionId;
    const legacy = snapshotToLegacySimulationState(created.snapshot, snapshotId);
    if (!legacy) throw new Error('invalid_simulation_state');
    return { ...legacy, snapshotId };
  }

  if (operation === 'step') {
    const snapshotId = String(parameters.snapshotId ?? '');
    const entry = preparedSnapshots.get(snapshotId);
    if (!entry?.sessionId) throw new Error('simulation_session_not_started');
    const action = normalizeLegacyStepToV2((parameters.action ?? {}) as Record<string, unknown>);
    const res = await client.step(entry.sessionId, action, signal);
    const legacy = snapshotToLegacySimulationState(res.snapshot, snapshotId);
    if (!legacy) throw new Error('invalid_simulation_state');
    return { ...legacy, snapshotId };
  }

  if (operation === 'questBattlePreview' || operation === 'questVariants' || operation === 'questEnvironment') {
    const region = String(parameters.region ?? 'cn');
    const questId = Number(parameters.questId ?? 0);
    const phase = Number(parameters.phase ?? 1);
    const enemyHash = typeof parameters.enemyHash === 'string' ? parameters.enemyHash : null;
    const rawPhase = await chaldeaFetchQuestPhase({ region, questId, phase, enemyHash });

    if (operation === 'questVariants') {
      const hashes = Array.isArray(rawPhase.enemyHashes)
        ? (rawPhase.enemyHashes as string[])
        : typeof rawPhase.enemyHash === 'string' && rawPhase.enemyHash
          ? [rawPhase.enemyHash]
          : [];
      return { region, questId, phase, enemyHashes: hashes };
    }

    if (operation === 'questEnvironment') {
      return {
        region,
        questId,
        phase,
        pointBuffs: Array.isArray(rawPhase.pointBuffs) ? rawPhase.pointBuffs : [],
        enemyCopyTraits: Array.isArray(rawPhase.enemyCopyTraits) ? rawPhase.enemyCopyTraits : [],
      };
    }

    // questBattlePreview
    const rawStages = Array.isArray(rawPhase.stages) ? (rawPhase.stages as Array<Record<string, unknown>>) : [];
    const stages: QuestStagePreview[] = rawStages.map((st, idx) => {
      const rawEnemies = Array.isArray(st.enemies) ? (st.enemies as Array<Record<string, unknown>>) : [];
      return {
        wave: Number(st.wave ?? idx + 1),
        enemies: rawEnemies.map((e, eIdx) => ({
          deckId: Number(e.deckId ?? e.deck ?? eIdx),
          npcId: Number(e.npcId ?? e.id ?? -1),
          svtId: Number(e.svtId ?? (record(e.svt) ? e.svt.id : 0) ?? 0),
          name: String(e.name ?? (record(e.svt) ? e.svt.name : '') ?? `Enemy ${eIdx + 1}`),
          icon: typeof e.icon === 'string' ? e.icon : null,
          classId: Number(e.classId ?? (record(e.svt) ? e.svt.classId : 0) ?? 0),
          classIcon: typeof e.classIcon === 'string' ? e.classIcon : null,
          lv: Number(e.lv ?? 1),
          hp: Number(e.hp ?? 0),
          chargeTurn: Number(e.chargeTurn ?? e.maxCharge ?? 3),
          hpBars: Math.max(1, Number(e.hpBars ?? (Array.isArray(e.hps) ? e.hps.length : 1))),
          isRare: Boolean(e.isRare),
        })),
      };
    });

    return {
      questId,
      phase,
      region,
      questName: String(rawPhase.name ?? rawPhase.questName ?? `Quest ${questId}`),
      enemyHash: typeof rawPhase.enemyHash === 'string' ? rawPhase.enemyHash : enemyHash,
      battleBgUrl: typeof rawPhase.battleBgUrl === 'string' ? rawPhase.battleBgUrl : null,
      stages,
    } satisfies QuestBattlePreview;
  }

  throw new Error(`unsupported_simulation_operation:${operation}`);
}

export async function prepareSimulation(configuration: FgaConfig, environment: SimulationEnvironment, signal?: AbortSignal) {
  return validateSimulationPreparation(await simulationRequest('prepare', { configuration: structuredClone(configuration), environment }, signal));
}

export function validateQuestBattlePreview(value: unknown): QuestBattlePreview {
  const integer = (v: unknown, min = 0): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
  const nullableString = (v: unknown): v is string | null => v === null || typeof v === 'string';
  if (
    !record(value) ||
    !integer(value.questId, 1) ||
    !integer(value.phase, 1) ||
    typeof value.region !== 'string' ||
    typeof value.questName !== 'string' ||
    !(value.enemyHash === null || value.enemyHash === undefined || typeof value.enemyHash === 'string') ||
    !nullableString(value.battleBgUrl ?? null) ||
    !Array.isArray(value.stages) ||
    !value.stages.every(
      (stage) =>
        record(stage) &&
        integer(stage.wave, 1) &&
        Array.isArray(stage.enemies) &&
        stage.enemies.every(
          (enemy) =>
            record(enemy) &&
            integer(enemy.deckId, 0) &&
            integer(enemy.npcId, -1) &&
            integer(enemy.svtId, 0) &&
            typeof enemy.name === 'string' &&
            nullableString(enemy.icon ?? null) &&
            integer(enemy.classId, 0) &&
            nullableString(enemy.classIcon ?? null) &&
            integer(enemy.lv, 0) &&
            integer(enemy.hp, 0) &&
            integer(enemy.chargeTurn, 0) &&
            integer(enemy.hpBars, 1) &&
            typeof enemy.isRare === 'boolean',
        ),
    )
  ) {
    throw Error('invalid_quest_battle_preview');
  }
  return structuredClone({
    ...value,
    enemyHash: value.enemyHash ?? null,
    battleBgUrl: value.battleBgUrl ?? null,
  }) as unknown as QuestBattlePreview;
}

const questPreviewCache = new Map<string, QuestBattlePreview>();

export async function fetchQuestBattlePreview(
  params: { region: string; questId: number; phase: number; enemyHash?: string | null },
  signal?: AbortSignal,
): Promise<QuestBattlePreview> {
  const key = `${params.region}:${params.questId}:${params.phase}:${params.enemyHash ?? ''}`;
  const cached = questPreviewCache.get(key);
  if (cached) return structuredClone(cached);
  const raw = await simulationRequest(
    'questBattlePreview',
    {
      region: params.region,
      questId: params.questId,
      phase: params.phase,
      ...(params.enemyHash ? { enemyHash: params.enemyHash } : {}),
    },
    signal,
  );
  const validated = validateQuestBattlePreview(raw);
  questPreviewCache.set(key, validated);
  return structuredClone(validated);
}

export function clearQuestBattlePreviewCache(): void {
  questPreviewCache.clear();
}
