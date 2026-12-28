import type {
  ArtifactDependency,
  ArtifactRecord,
  ArtifactRef,
  ArtifactType,
  ProfileScope,
} from './types';

function hashShort(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export interface PutArtifactInput<T = unknown> {
  refId?: string;
  type: ArtifactType;
  scope: ProfileScope;
  summary: string;
  data: T;
  source: string;
  dependencies?: ArtifactDependency[];
}

export const DEFAULT_MAX_ARTIFACTS = 128;

/**
 * Host-owned store for large structured artifacts.
 * Models receive opaque refs, short summaries, and version numbers only;
 * cross-profile or guessed-ID reads are strictly denied.
 */
export class ArtifactStore {
  private readonly records = new Map<string, ArtifactRecord>();
  private readonly maxEntries: number;
  private sequence = 0;

  constructor(options?: { maxEntries?: number }) {
    this.maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_ARTIFACTS));
  }

  get size(): number {
    return this.records.size;
  }

  put<T>(input: PutArtifactInput<T>): ArtifactRef {
    const now = new Date().toISOString();
    const existing = input.refId ? this.records.get(input.refId) : undefined;
    if (existing) {
      if (existing.profileId !== input.scope.profileId || existing.region !== input.scope.region) {
        throw new Error(`ARTIFACT_SCOPE_DENIED: Cannot overwrite artifact ${existing.refId} from another profile/region`);
      }
      if (existing.type !== input.type) {
        throw new Error(`ARTIFACT_TYPE_MISMATCH: Cannot change type of ${existing.refId} from ${existing.type} to ${input.type}`);
      }
    }

    const refId =
      existing?.refId ??
      input.refId ??
      `art_${input.type.toLowerCase()}_${++this.sequence}_${hashShort(`${input.scope.profileId}:${input.scope.region}:${this.sequence}:${now}`)}`;

    const nextVersion = existing ? existing.version + 1 : 1;
    const record: ArtifactRecord<T> = {
      refId,
      type: input.type,
      version: nextVersion,
      profileId: input.scope.profileId,
      region: input.scope.region,
      summary: input.summary,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      stale: false,
      dependencies: (input.dependencies ?? []).map((dep) => ({ ...dep })),
      data: structuredClone(input.data),
      source: input.source,
    };
    // Re-insert at tail to mark MRU.
    this.records.delete(refId);
    this.records.set(refId, record);

    if (existing) {
      this.invalidateDependents(refId, nextVersion, `Dependency ${refId} updated to v${nextVersion}`);
    }

    this.evictToLimit(this.maxEntries, refId);
    return this.toRef(record);
  }

  get<T = unknown>(refId: string, scope: ProfileScope): ArtifactRecord<T> {
    const record = this.records.get(refId);
    if (!record) {
      throw new Error(`ARTIFACT_NOT_FOUND: ${refId}`);
    }
    if (record.profileId !== scope.profileId || record.region !== scope.region) {
      throw new Error(`ARTIFACT_SCOPE_DENIED: Artifact ${refId} is not bound to current profile/region`);
    }
    // Touch LRU position on valid read.
    this.records.delete(refId);
    this.records.set(refId, record);
    return {
      ...this.toRef(record),
      data: structuredClone(record.data) as T,
      source: record.source,
    };
  }

  getRef(refId: string, scope: ProfileScope): ArtifactRef {
    const record = this.get(refId, scope);
    return this.toRef(record);
  }

  listByScope(scope: ProfileScope, type?: ArtifactType): ArtifactRef[] {
    const results: ArtifactRef[] = [];
    for (const record of this.records.values()) {
      if (record.profileId !== scope.profileId || record.region !== scope.region) continue;
      if (type && record.type !== type) continue;
      results.push(this.toRef(record));
    }
    return results;
  }

  latestByType<T = unknown>(scope: ProfileScope, type: ArtifactType): ArtifactRecord<T> | null {
    let latest: ArtifactRecord | null = null;
    for (const record of this.records.values()) {
      if (record.profileId !== scope.profileId || record.region !== scope.region) continue;
      if (record.type !== type) continue;
      if (!latest || record.updatedAt >= latest.updatedAt) {
        latest = record;
      }
    }
    return latest
      ? {
          ...this.toRef(latest),
          data: structuredClone(latest.data) as T,
          source: latest.source,
        }
      : null;
  }

  /** Delete an artifact within the caller's scope and mark dependents stale. */
  remove(refId: string, scope: ProfileScope): boolean {
    const record = this.records.get(refId);
    if (!record) return false;
    if (record.profileId !== scope.profileId || record.region !== scope.region) {
      throw new Error(`ARTIFACT_SCOPE_DENIED: Cannot delete artifact ${refId} from another profile/region`);
    }
    this.records.delete(refId);
    this.invalidateDependents(refId, -1, `Dependency ${refId} was removed`);
    return true;
  }

  exportForSync(scope: ProfileScope): ArtifactRecord[] {
    const results: ArtifactRecord[] = [];
    for (const record of this.records.values()) {
      if (record.profileId !== scope.profileId || record.region !== scope.region) continue;
      results.push({
        ...this.toRef(record),
        data: structuredClone(record.data),
        source: record.source,
      });
    }
    return results;
  }

  applySyncedArtifacts(scope: ProfileScope, incoming: ArtifactRecord[]): void {
    for (const [id, record] of [...this.records.entries()]) {
      if (record.profileId === scope.profileId && record.region === scope.region) {
        this.records.delete(id);
      }
    }
    for (const rec of incoming) {
      if (rec.profileId !== scope.profileId || rec.region !== scope.region) continue;
      this.records.delete(rec.refId);
      this.records.set(rec.refId, structuredClone(rec));
    }
    this.evictToLimit(this.maxEntries);
  }

  /**
   * Trims cached artifacts down to at most `maxEntries` (preferring stale entries first, then LRU).
   * Returns the number of evicted artifacts.
   */
  trim(maxEntries = Math.max(0, Math.floor(this.maxEntries / 2))): number {
    return this.evictToLimit(Math.max(0, Math.floor(maxEntries)));
  }

  private evictToLimit(limit: number, protectedRefId?: string): number {
    if (this.records.size <= limit) return 0;
    let evicted = 0;

    // Pass 1: Evict oldest stale artifacts first.
    for (const [id, rec] of [...this.records.entries()]) {
      if (this.records.size <= limit) break;
      if (id === protectedRefId || !rec.stale) continue;
      this.records.delete(id);
      evicted += 1;
    }

    // Pass 2: Evict least-recently-used artifacts.
    for (const id of [...this.records.keys()]) {
      if (this.records.size <= limit) break;
      if (id === protectedRefId) continue;
      this.records.delete(id);
      evicted += 1;
    }

    return evicted;
  }

  private invalidateDependents(changedRefId: string, newVersion: number, reason: string): void {
    const queue: Array<{ refId: string; version: number; reason: string }> = [
      { refId: changedRefId, version: newVersion, reason },
    ];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const record of this.records.values()) {
        if (visited.has(record.refId)) continue;
        const depends = record.dependencies.some(
          (dep) => dep.refId === current.refId && dep.version !== current.version,
        );
        if (depends) {
          record.stale = true;
          record.staleReason = current.reason;
          visited.add(record.refId);
          queue.push({
            refId: record.refId,
            version: -1,
            reason: `Upstream ${record.refId} became stale (${current.reason})`,
          });
        }
      }
    }
  }

  private toRef(record: ArtifactRecord): ArtifactRef {
    return {
      refId: record.refId,
      type: record.type,
      version: record.version,
      profileId: record.profileId,
      region: record.region,
      summary: record.summary,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      stale: record.stale,
      staleReason: record.staleReason,
      dependencies: record.dependencies.map((d) => ({ ...d })),
    };
  }
}
