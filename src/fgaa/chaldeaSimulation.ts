import { getChaldeaWindow } from './chaldeaSettings';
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
export interface SimulationState {
  snapshotId: string; dataVersion: number; wave: number; turn: number; failed: boolean; finished: boolean; won: boolean;
  stars: number;
  enemyCounts?: number[];
  commandSpells?: number;
  cards: { actor: number; card: number | 'np'; cardType: number; available: boolean }[];
  allies: ({id:number;hp:number;np:number}|null)[];
  enemies: ({id:number;hp:number}|null)[];
  trace: unknown[];
  logs: {type:string;message:string}[];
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
export function simulationRequest(operation: 'prepare' | 'start' | 'step' | 'cancel' | 'questVariants' | 'questEnvironment', parameters: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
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
