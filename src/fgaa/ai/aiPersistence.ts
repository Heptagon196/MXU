import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import type { LongTaskRecord, ProfileScope } from './types';

export type AiStoreNamespace =
  | 'jobs'
  | 'sessions'
  | 'plans'
  | 'snapshot'
  | 'memory'
  | 'interactions';

export interface JobCommitOutcome {
  ok: boolean;
  generation: number;
  reason?: string;
}

export interface AiPersistenceAdapter {
  loadNamespace(scope: ProfileScope, namespace: AiStoreNamespace): Promise<string | null>;
  saveNamespace(scope: ProfileScope, namespace: AiStoreNamespace, payload: string): Promise<void>;
  commitJob(
    scope: ProfileScope,
    job: LongTaskRecord,
    expectedGeneration?: number,
  ): Promise<JobCommitOutcome>;
  deleteNamespace(scope: ProfileScope, namespace: AiStoreNamespace): Promise<boolean>;
}

interface JobsEnvelope {
  version: 1;
  jobs: Record<string, LongTaskRecord>;
}

const LS_PREFIX = 'fgaa_ai_store_v1:';

function lsKey(scope: ProfileScope, namespace: AiStoreNamespace): string {
  return `${LS_PREFIX}${scope.profileId}:${scope.region}:${namespace}`;
}

export function createTauriAiPersistenceAdapter(): AiPersistenceAdapter {
  return {
    async loadNamespace(scope, namespace) {
      const res = await invoke<string | null>('fgaa_ai_store_load', {
        profileId: scope.profileId,
        region: scope.region,
        namespace,
      });
      return res ?? null;
    },
    async saveNamespace(scope, namespace, payload) {
      await invoke('fgaa_ai_store_save', {
        profileId: scope.profileId,
        region: scope.region,
        namespace,
        payload,
      });
    },
    async commitJob(scope, job, expectedGeneration) {
      const res = await invoke<{ ok: boolean; generation: number; reason?: string | null }>(
        'fgaa_ai_store_commit_job',
        {
          profileId: scope.profileId,
          region: scope.region,
          jobId: job.taskId,
          jobJson: JSON.stringify(job),
          expectedGeneration: expectedGeneration ?? null,
        },
      );
      return {
        ok: res.ok,
        generation: res.generation,
        reason: res.reason ?? undefined,
      };
    },
    async deleteNamespace(scope, namespace) {
      return invoke<boolean>('fgaa_ai_store_delete_namespace', {
        profileId: scope.profileId,
        region: scope.region,
        namespace,
      });
    },
  };
}

export function createLocalStorageAiPersistenceAdapter(): AiPersistenceAdapter {
  const hasLs = typeof localStorage !== 'undefined';
  const memFallback = new Map<string, string>();
  const getRaw = (k: string): string | null =>
    hasLs ? localStorage.getItem(k) : (memFallback.get(k) ?? null);
  const setRaw = (k: string, v: string): void => {
    if (hasLs) localStorage.setItem(k, v);
    else memFallback.set(k, v);
  };
  const delRaw = (k: string): boolean => {
    if (hasLs) {
      const existed = localStorage.getItem(k) !== null;
      localStorage.removeItem(k);
      return existed;
    }
    return memFallback.delete(k);
  };

  return {
    async loadNamespace(scope, namespace) {
      return getRaw(lsKey(scope, namespace));
    },
    async saveNamespace(scope, namespace, payload) {
      setRaw(lsKey(scope, namespace), payload);
    },
    async commitJob(scope, job, expectedGeneration) {
      const key = lsKey(scope, 'jobs');
      const raw = getRaw(key);
      let env: JobsEnvelope = { version: 1, jobs: {} };
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as JobsEnvelope;
          if (parsed && parsed.version === 1 && parsed.jobs) {
            env = parsed;
          }
        } catch {
          env = { version: 1, jobs: {} };
        }
      }
      const existing = env.jobs[job.taskId];
      const existingGen = existing?.generation ?? 0;
      const incomingGen = job.generation ?? 0;
      if (existing) {
        if (expectedGeneration !== undefined && existingGen !== expectedGeneration) {
          return {
            ok: false,
            generation: existingGen,
            reason: `STALE_GENERATION: expected ${expectedGeneration}, stored ${existingGen}`,
          };
        }
        if (incomingGen < existingGen) {
          return {
            ok: false,
            generation: existingGen,
            reason: `STALE_GENERATION: incoming ${incomingGen} < stored ${existingGen}`,
          };
        }
      }
      env.jobs[job.taskId] = structuredClone(job);
      setRaw(key, JSON.stringify(env));
      return { ok: true, generation: incomingGen };
    },
    async deleteNamespace(scope, namespace) {
      return delRaw(lsKey(scope, namespace));
    },
  };
}

/**
 * In-memory transactional adapter for deterministic crash/restart/concurrency tests.
 * Supports inspecting write counts and cloning persisted state across simulated restarts.
 */
export class InMemoryTransactionalPersistence implements AiPersistenceAdapter {
  private readonly store = new Map<string, string>();
  writeCount = 0;
  commitCount = 0;
  rejectedStaleCommits = 0;

  private key(scope: ProfileScope, namespace: AiStoreNamespace): string {
    return `${scope.profileId}:${scope.region}:${namespace}`;
  }

  async loadNamespace(scope: ProfileScope, namespace: AiStoreNamespace): Promise<string | null> {
    return this.store.get(this.key(scope, namespace)) ?? null;
  }

  async saveNamespace(scope: ProfileScope, namespace: AiStoreNamespace, payload: string): Promise<void> {
    this.store.set(this.key(scope, namespace), payload);
    this.writeCount += 1;
  }

  async commitJob(
    scope: ProfileScope,
    job: LongTaskRecord,
    expectedGeneration?: number,
  ): Promise<JobCommitOutcome> {
    const k = this.key(scope, 'jobs');
    const raw = this.store.get(k);
    const env: JobsEnvelope = raw ? (JSON.parse(raw) as JobsEnvelope) : { version: 1, jobs: {} };
    const existing = env.jobs[job.taskId];
    const existingGen = existing?.generation ?? 0;
    const incomingGen = job.generation ?? 0;
    if (existing) {
      if (expectedGeneration !== undefined && existingGen !== expectedGeneration) {
        this.rejectedStaleCommits += 1;
        return {
          ok: false,
          generation: existingGen,
          reason: `STALE_GENERATION: expected ${expectedGeneration}, stored ${existingGen}`,
        };
      }
      if (incomingGen < existingGen) {
        this.rejectedStaleCommits += 1;
        return {
          ok: false,
          generation: existingGen,
          reason: `STALE_GENERATION: incoming ${incomingGen} < stored ${existingGen}`,
        };
      }
    }
    env.jobs[job.taskId] = structuredClone(job);
    this.store.set(k, JSON.stringify(env));
    this.commitCount += 1;
    return { ok: true, generation: incomingGen };
  }

  async deleteNamespace(scope: ProfileScope, namespace: AiStoreNamespace): Promise<boolean> {
    return this.store.delete(this.key(scope, namespace));
  }
}

export function createDefaultAiPersistenceAdapter(): AiPersistenceAdapter {
  return isTauri() ? createTauriAiPersistenceAdapter() : createLocalStorageAiPersistenceAdapter();
}
