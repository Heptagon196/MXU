import { ensureChaldeaWarmup, getChaldeaWindow } from './chaldeaSettings';
import type { FgaConfig } from './battleLibrary';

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

/** No download deadline or automatic mutating retries. Cancellation is explicit. */
export function simulationRequest(operation: 'prepare' | 'start' | 'step' | 'cancel' | 'questVariants' | 'questEnvironment' | 'questBattlePreview', parameters: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  if (operation === 'cancel' && !getChaldeaWindow()) {
    return Promise.resolve({ cancelled: true });
  }
  ensureChaldeaWarmup();
  return new Promise((resolve, reject) => {
    const target = getChaldeaWindow();
    if (!target) { reject(Error('module_unavailable')); return; }
    if (signal?.aborted) { reject(new DOMException('Cancelled','AbortError')); return; }
    const id = crypto.randomUUID(), origin = location.origin;
    const message = JSON.stringify({ ...parameters,type:'fgaa.chaldea.simulation',version:1,id,operation });
    const cleanup = () => { clearInterval(monitor); window.removeEventListener('message', receive); signal?.removeEventListener('abort', abort); };
    const abort = () => {
      cleanup();
      target.postMessage(JSON.stringify({ type:'fgaa.chaldea.simulation',version:1,id:crypto.randomUUID(),operation:'cancel' }),origin);
      reject(new DOMException('Cancelled','AbortError'));
    };
    const receive = (event: MessageEvent) => {
      if (event.source !== target || event.origin !== origin || typeof event.data !== 'string' || event.data.length > 8 * 1024 * 1024) return;
      let response: unknown; try { response = JSON.parse(event.data); } catch { return; }
      if (!record(response) || response.type !== 'fgaa.chaldea.simulation.result' || response.version !== 1 || response.id !== id) return;
      cleanup();
      if (typeof response.error === 'string') reject(Error(response.error));
      else if (!record(response.result)) reject(Error('invalid_simulation_result'));
      else resolve(structuredClone(response.result));
    };
    const monitor = setInterval(() => {
      if (getChaldeaWindow() !== target) { cleanup(); reject(Error('module_reloaded')); }
    },1000);
    signal?.addEventListener('abort',abort,{once:true});
    window.addEventListener('message',receive);
    try { target.postMessage(message,origin); }
    catch (error) { cleanup(); reject(error); }
  });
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
