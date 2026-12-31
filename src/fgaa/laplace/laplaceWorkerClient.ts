import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import type {
  AtlasResourceKind,
  BatchScenario,
  BattleEnvironmentConfig,
  BattleInputBundle,
  BattleSnapshot,
  BattleStepAction,
  BuildBattleBundleArgs,
  ChaldeaAccountStatus,
  ChaldeaBackupMeta,
  ChaldeaExportLocalResult,
  ChaldeaPatchPreview,
  ChaldeaPulledUserDataSummary,
  ChaldeaPushBackupResult,
  DecodedTeamSummary,
  ExportShareDataResult,
  HostFetchResourcePayload,
  HostFetchResourceRequest,
  HostFetchResourceResponse,
  ReplayShareDataResult,
  RunBatchResult,
  TeamSearchQuery,
  TeamSearchResponse,
  TeamUploadPayload,
  TeamUploadResult,
  WorkerV2Op,
  WorkerV2Request,
  WorkerV2Response,
} from './types';

export const LAPLACE_WORKER_URL = '/laplace/laplace-worker.js';

export type TauriInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: 'message' | 'error', listener: (event: MessageEvent | ErrorEvent) => void): void;
  removeEventListener(type: 'message' | 'error', listener: (event: MessageEvent | ErrorEvent) => void): void;
}

export type WorkerFactory = (url: string) => WorkerLike;

let activeInvoke: TauriInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) =>
  tauriInvoke<T>(cmd, args);

export function setLaplaceInvokeAdapter(fn: TauriInvokeFn): void {
  activeInvoke = fn;
}

export function resetLaplaceInvokeAdapter(): void {
  activeInvoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
    tauriInvoke<T>(cmd, args);
}

// ============================================================
// Locked Rust Tauri Commands (16 commands, camelCase args)
// ============================================================

export function chaldeaFetchQuestPhase(args: {
  region: string;
  questId: number;
  phase: number;
  enemyHash?: string | null;
}): Promise<Record<string, unknown>> {
  return activeInvoke('chaldea_fetch_quest_phase', {
    region: args.region,
    questId: args.questId,
    phase: args.phase,
    ...(args.enemyHash ? { enemyHash: args.enemyHash } : {}),
  });
}

export function chaldeaFetchAtlasResource(args: {
  region: string;
  kind: AtlasResourceKind;
  id: number | string;
}): Promise<unknown> {
  return activeInvoke('chaldea_fetch_atlas_resource', {
    region: args.region,
    kind: args.kind,
    id: args.id,
  });
}

export function chaldeaBuildBattleBundle(args: BuildBattleBundleArgs): Promise<BattleInputBundle> {
  return activeInvoke('chaldea_build_battle_bundle', {
    region: args.region,
    formation: args.formation,
    questRef: args.questRef,
    ...(args.customQuestPhase ? { customQuestPhase: args.customQuestPhase } : {}),
  });
}

export function chaldeaSearchTeams(query: TeamSearchQuery): Promise<TeamSearchResponse> {
  return activeInvoke('chaldea_search_teams', { query });
}

export function chaldeaDecodeTeamShare(args: {
  input: string;
  accountSnapshot?: ProfileAccountSnapshot | null;
}): Promise<DecodedTeamSummary> {
  return activeInvoke('chaldea_decode_team_share', {
    input: args.input,
    ...(args.accountSnapshot ? { accountSnapshot: args.accountSnapshot } : {}),
  });
}

export function chaldeaUploadTeam(payload: TeamUploadPayload): Promise<TeamUploadResult> {
  return activeInvoke('chaldea_upload_team', { payload });
}

export function chaldeaDeleteOwnTeam(teamId: number | string): Promise<{ deleted: boolean }> {
  return activeInvoke('chaldea_delete_own_team', { teamId });
}

export function chaldeaAccountStatus(verifyRemote?: boolean): Promise<ChaldeaAccountStatus> {
  return activeInvoke('chaldea_account_status', verifyRemote !== undefined ? { verifyRemote } : {});
}

export function chaldeaAccountLogin(args: {
  username: string;
  password: string;
  server?: 'cn' | 'global';
}): Promise<ChaldeaAccountStatus> {
  return activeInvoke('chaldea_account_login', {
    username: args.username,
    password: args.password,
    ...(args.server ? { server: args.server } : {}),
  });
}

export function chaldeaAccountLogout(allDevices?: boolean): Promise<{ loggedOut: boolean; remoteNotified?: boolean }> {
  return activeInvoke('chaldea_account_logout', allDevices !== undefined ? { allDevices } : {});
}

export function chaldeaAccountListBackups(): Promise<ChaldeaBackupMeta[]> {
  return activeInvoke('chaldea_account_list_backups', {});
}

export function chaldeaAccountPullBackup(args: {
  backupId?: number;
  profileId: string;
  region?: string;
  chaldeaUserIndex?: number;
}): Promise<ChaldeaPulledUserDataSummary> {
  return activeInvoke('chaldea_account_pull_backup', {
    ...(args.backupId !== undefined ? { backupId: args.backupId } : {}),
    profileId: args.profileId,
    ...(args.region ? { region: args.region } : {}),
    ...(args.chaldeaUserIndex !== undefined ? { chaldeaUserIndex: args.chaldeaUserIndex } : {}),
  });
}

export function chaldeaAccountImportLocalUserdata(args: {
  rawJson?: string;
  filePath?: string;
  profileId: string;
  region?: string;
  chaldeaUserIndex?: number;
}): Promise<ChaldeaPulledUserDataSummary> {
  return activeInvoke('chaldea_account_import_local_userdata', {
    ...(args.filePath ? { filePath: args.filePath } : {}),
    ...(args.rawJson ? { rawJson: args.rawJson } : {}),
    profileId: args.profileId,
    ...(args.region ? { region: args.region } : {}),
    ...(args.chaldeaUserIndex !== undefined ? { chaldeaUserIndex: args.chaldeaUserIndex } : {}),
  });
}

export function chaldeaAccountPreviewPatch(args: {
  profileId: string;
  accountSnapshot: ProfileAccountSnapshot;
  chaldeaUserIndex?: number;
  baselineJson?: string;
  allowBlankBaseline?: boolean;
}): Promise<ChaldeaPatchPreview> {
  return activeInvoke('chaldea_account_preview_patch', {
    profileId: args.profileId,
    accountSnapshot: args.accountSnapshot,
    ...(args.chaldeaUserIndex !== undefined ? { chaldeaUserIndex: args.chaldeaUserIndex } : {}),
    ...(args.baselineJson ? { baselineJson: args.baselineJson } : {}),
    ...(args.allowBlankBaseline !== undefined ? { allowBlankBaseline: args.allowBlankBaseline } : {}),
  });
}

export function chaldeaAccountPushBackup(args: {
  profileId: string;
  accountSnapshot: ProfileAccountSnapshot;
  chaldeaUserIndex?: number;
  confirmDiff: boolean;
}): Promise<ChaldeaPushBackupResult> {
  return activeInvoke('chaldea_account_push_backup', {
    profileId: args.profileId,
    accountSnapshot: args.accountSnapshot,
    ...(args.chaldeaUserIndex !== undefined ? { chaldeaUserIndex: args.chaldeaUserIndex } : {}),
    confirmDiff: args.confirmDiff,
  });
}

export function chaldeaAccountExportLocalUserdata(args: {
  profileId: string;
  accountSnapshot: ProfileAccountSnapshot;
  chaldeaUserIndex?: number;
  baselineJson?: string;
  outputPath?: string;
  allowBlankBaseline?: boolean;
}): Promise<ChaldeaExportLocalResult> {
  return activeInvoke('chaldea_account_export_local_userdata', {
    profileId: args.profileId,
    accountSnapshot: args.accountSnapshot,
    ...(args.chaldeaUserIndex !== undefined ? { chaldeaUserIndex: args.chaldeaUserIndex } : {}),
    ...(args.baselineJson ? { baselineJson: args.baselineJson } : {}),
    ...(args.outputPath ? { outputPath: args.outputPath } : {}),
    ...(args.allowBlankBaseline !== undefined ? { allowBlankBaseline: args.allowBlankBaseline } : {}),
  });
}

// ============================================================
// Worker v2 Client (with reverse host.fetchResource RPC)
// ============================================================

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function makeOfflineMissingError(kind: string, id: number | string, detail?: string): { code: string; message: string } {
  const code = `resource_offline_missing:${kind}:${id}`;
  return {
    code,
    message: detail ? `${code} (${detail})` : code,
  };
}

export interface InitKernelPayload {
  constData?: Record<string, unknown>;
  mappingData?: Record<string, unknown>;
  classBoards?: Record<string, unknown>;
  grandGraphs?: Record<string, unknown>;
  language?: string;
}

export interface InitKernelResult {
  ready: true;
  kernelVersion: string;
  dataVersion: string;
}

export interface CreateSessionPayload {
  bundle: BattleInputBundle;
  formation: unknown;
  environment?: Partial<BattleEnvironmentConfig>;
  seed?: unknown;
}

export interface CreateSessionResult {
  sessionId: string;
  snapshot: BattleSnapshot;
  issues: Array<{ path: string; code: string }>;
  assumptions: Array<{ code: string; [k: string]: unknown }>;
}

export interface StepResult {
  snapshot: BattleSnapshot;
  stepLog?: string;
  traceLength: number;
}

export class LaplaceWorkerClient {
  private worker: WorkerLike | null = null;
  private initialized = false;
  private initPromise: Promise<InitKernelResult> | null = null;
  private pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (reason: unknown) => void; cleanup?: () => void }
  >();
  private readonly workerUrl: string;
  private readonly workerFactory: WorkerFactory;
  private readonly resourceFetcher: (payload: HostFetchResourcePayload) => Promise<unknown>;

  constructor(options?: {
    workerUrl?: string;
    workerFactory?: WorkerFactory;
    resourceFetcher?: (payload: HostFetchResourcePayload) => Promise<unknown>;
  }) {
    this.workerUrl = options?.workerUrl ?? LAPLACE_WORKER_URL;
    this.workerFactory =
      options?.workerFactory ??
      ((url: string) => {
        if (typeof Worker === 'undefined') {
          throw new Error('laplace_worker_unavailable');
        }
        return new Worker(url);
      });
    this.resourceFetcher = options?.resourceFetcher ?? defaultHostResourceFetcher;
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const worker = this.workerFactory(this.workerUrl);
    worker.addEventListener('message', this.handleMessage);
    worker.addEventListener('error', this.handleError);
    this.worker = worker;
    return worker;
  }

  private handleMessage = (event: MessageEvent | ErrorEvent): void => {
    const data = 'data' in event ? event.data : undefined;
    const parsed = typeof data === 'string' ? safeJsonParse(data) : data;
    if (!isRecord(parsed) || typeof parsed.id !== 'string') return;

    // Reverse RPC: Worker -> Main `host.fetchResource`
    if (parsed.op === 'host.fetchResource' && isRecord(parsed.payload)) {
      void this.handleHostFetchResource(parsed as unknown as HostFetchResourceRequest);
      return;
    }

    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    entry.cleanup?.();

    const resp = parsed as unknown as WorkerV2Response;
    if (resp.ok) {
      entry.resolve(resp.result);
    } else {
      const err = new Error(resp.error?.message || resp.error?.code || 'laplace_worker_error');
      (err as Error & { code?: string; details?: unknown }).code = resp.error?.code;
      (err as Error & { code?: string; details?: unknown }).details = resp.error?.details;
      entry.reject(err);
    }
  };

  private handleError = (event: MessageEvent | ErrorEvent): void => {
    const message = 'message' in event && event.message ? event.message : 'laplace_worker_crashed';
    const err = new Error(message);
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanup?.();
      entry.reject(err);
    }
  };

  private async handleHostFetchResource(req: HostFetchResourceRequest): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    const { region, kind, id } = req.payload;
    try {
      const result = await this.resourceFetcher(req.payload);
      const reply: HostFetchResourceResponse = { id: req.id, ok: true, result };
      worker.postMessage(reply);
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      const alreadyCoded = msg.includes('resource_offline_missing:');
      const error = alreadyCoded
        ? {
            code: msg.match(/resource_offline_missing:[^\s)]+/)?.[0] ?? `resource_offline_missing:${kind}:${id}`,
            message: msg,
          }
        : makeOfflineMissingError(kind, id, `${region}:${msg}`);
      const reply: HostFetchResourceResponse = { id: req.id, ok: false, error };
      worker.postMessage(reply);
    }
  }

  request<TResult = Record<string, unknown>>(
    op: WorkerV2Op,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TResult> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Cancelled', 'AbortError'));
    }
    const worker = this.ensureWorker();
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `laplace-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    return new Promise<TResult>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      });
      const req: WorkerV2Request = { id, op, payload };
      try {
        worker.postMessage(req);
      } catch (err) {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      }
    });
  }

  async initKernel(payload: InitKernelPayload = {}, signal?: AbortSignal): Promise<InitKernelResult> {
    if (this.initialized && this.initPromise) {
      return this.initPromise;
    }
    const promise = this.request<InitKernelResult>('initKernel', payload as Record<string, unknown>, signal).then(
      (res) => {
        this.initialized = true;
        return res;
      },
      (err) => {
        this.initPromise = null;
        this.initialized = false;
        throw err;
      },
    );
    this.initPromise = promise;
    return promise;
  }

  createSession(payload: CreateSessionPayload, signal?: AbortSignal): Promise<CreateSessionResult> {
    return this.request<CreateSessionResult>('createSession', payload as unknown as Record<string, unknown>, signal);
  }

  step(sessionId: string, action: BattleStepAction, signal?: AbortSignal): Promise<StepResult> {
    return this.request<StepResult>('step', { sessionId, action }, signal);
  }

  undo(sessionId: string, signal?: AbortSignal): Promise<{ snapshot: BattleSnapshot; traceLength: number }> {
    return this.request('undo', { sessionId }, signal);
  }

  rewind(
    sessionId: string,
    toStepIndex: number,
    signal?: AbortSignal,
  ): Promise<{ snapshot: BattleSnapshot; traceLength: number }> {
    return this.request('rewind', { sessionId, toStepIndex }, signal);
  }

  replayShareData(
    payload: {
      bundle: BattleInputBundle;
      shareData: string | Record<string, unknown>;
      environmentOverride?: Partial<BattleEnvironmentConfig>;
    },
    signal?: AbortSignal,
  ): Promise<ReplayShareDataResult> {
    return this.request('replayShareData', payload as unknown as Record<string, unknown>, signal);
  }

  exportShareData(sessionId: string, signal?: AbortSignal): Promise<ExportShareDataResult> {
    return this.request('exportShareData', { sessionId }, signal);
  }

  runBatch(
    payload: {
      bundle: BattleInputBundle;
      irPlan: Record<string, unknown>;
      scenarios: BatchScenario[];
    },
    signal?: AbortSignal,
  ): Promise<RunBatchResult> {
    return this.request('runBatch', payload as unknown as Record<string, unknown>, signal);
  }

  disposeSession(sessionId: string): Promise<{ disposed: true }> {
    return this.request('disposeSession', { sessionId });
  }

  terminate(): void {
    const worker = this.worker;
    this.worker = null;
    this.initialized = false;
    this.initPromise = null;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanup?.();
      entry.reject(new DOMException('Worker terminated', 'AbortError'));
    }
    if (worker) {
      worker.removeEventListener('message', this.handleMessage);
      worker.removeEventListener('error', this.handleError);
      worker.terminate();
    }
  }
}

export async function defaultHostResourceFetcher(payload: HostFetchResourcePayload): Promise<unknown> {
  if (payload.kind === 'questPhase') {
    const numericId = Number(payload.id);
    if (Number.isSafeInteger(numericId) && payload.phase) {
      return chaldeaFetchQuestPhase({
        region: payload.region,
        questId: numericId,
        phase: payload.phase,
        enemyHash: payload.enemyHash,
      });
    }
  }
  return chaldeaFetchAtlasResource({
    region: payload.region,
    kind: payload.kind,
    id: payload.id,
  });
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Worker Pool helper for parallel `runBatch` stress testing (P4-1 / multi-scenario verification). */
export class LaplaceWorkerPool {
  private readonly clients: LaplaceWorkerClient[];

  constructor(
    size: number,
    options?: {
      workerUrl?: string;
      workerFactory?: WorkerFactory;
      resourceFetcher?: (payload: HostFetchResourcePayload) => Promise<unknown>;
    },
  ) {
    const count = Math.max(1, Math.min(8, size));
    this.clients = Array.from({ length: count }, () => new LaplaceWorkerClient(options));
  }

  async initAll(payload: InitKernelPayload = {}, signal?: AbortSignal): Promise<void> {
    await Promise.all(this.clients.map((c) => c.initKernel(payload, signal)));
  }

  async runBatch(
    payload: {
      bundle: BattleInputBundle;
      irPlan: Record<string, unknown>;
      scenarios: BatchScenario[];
    },
    signal?: AbortSignal,
  ): Promise<RunBatchResult> {
    const { scenarios } = payload;
    if (scenarios.length === 0) {
      return { passCount: 0, totalCount: 0, failClusters: [], minimalSeeds: [] };
    }
    const shards: BatchScenario[][] = Array.from({ length: this.clients.length }, () => []);
    scenarios.forEach((sc, idx) => {
      shards[idx % this.clients.length].push(sc);
    });
    const activeRuns = shards
      .map((shard, idx) =>
        shard.length > 0
          ? this.clients[idx].runBatch({ ...payload, scenarios: shard }, signal)
          : null,
      )
      .filter((p): p is Promise<RunBatchResult> => p !== null);

    const results = await Promise.all(activeRuns);
    let passCount = 0;
    let totalCount = 0;
    const clusterMap = new Map<string, { reason: string; count: number; sampleScenarioIds: string[] }>();
    const minimalSeeds: string[] = [];

    for (const res of results) {
      passCount += res.passCount;
      totalCount += res.totalCount;
      for (const seed of res.minimalSeeds ?? []) {
        if (!minimalSeeds.includes(seed)) minimalSeeds.push(seed);
      }
      for (const cl of res.failClusters ?? []) {
        const existing = clusterMap.get(cl.reason);
        if (existing) {
          existing.count += cl.count;
          for (const sid of cl.sampleScenarioIds) {
            if (existing.sampleScenarioIds.length < 10 && !existing.sampleScenarioIds.includes(sid)) {
              existing.sampleScenarioIds.push(sid);
            }
          }
        } else {
          clusterMap.set(cl.reason, {
            reason: cl.reason,
            count: cl.count,
            sampleScenarioIds: [...cl.sampleScenarioIds],
          });
        }
      }
    }

    return {
      passCount,
      totalCount,
      failClusters: [...clusterMap.values()].sort((a, b) => b.count - a.count),
      minimalSeeds,
    };
  }

  terminateAll(): void {
    for (const client of this.clients) {
      client.terminate();
    }
  }
}

let sharedWorkerClient: LaplaceWorkerClient | null = null;

export function getLaplaceWorkerClient(): LaplaceWorkerClient {
  if (!sharedWorkerClient) {
    sharedWorkerClient = new LaplaceWorkerClient();
  }
  return sharedWorkerClient;
}

export function setLaplaceWorkerClientForTest(client: LaplaceWorkerClient | null): void {
  sharedWorkerClient = client;
}
