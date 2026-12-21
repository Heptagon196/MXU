import type { AiPersistenceAdapter } from './aiPersistence';
import type { ProfileScope } from './types';
import { tai } from './aiLocaleText';

export type MemoryCategory =
  | 'hard_limit'
  | 'long_term_preference'
  | 'session_exception'
  | 'pending_suggestion';

export interface MemoryRevision {
  changedAt: string;
  action: 'created' | 'confirmed' | 'edited' | 'paused' | 'resumed';
  previousValue?: string;
  newValue: string;
  actor: 'user' | 'model';
}

export interface MemoryEntry {
  id: string;
  profileId: string;
  region: string;
  category: MemoryCategory;
  key: string;
  value: string;
  source: 'user_setting' | 'user_chat' | 'model_inference';
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  paused: boolean;
  confirmed: boolean;
  history: MemoryRevision[];
}

export interface ResolvedConstraints {
  profileId: string;
  region: string;
  goal: string;
  hardLimits: Array<{ key: string; value: string; source: string }>;
  preferences: Array<{ key: string; value: string; source: string }>;
  sessionExceptions: Array<{ key: string; value: string; source: string }>;
  conflicts: Array<{ key: string; hardLimit: string; requested: string; reason: string }>;
}

/**
 * Profile-isolated long-term memory store.
 * - Strictly separates hard_limit, long_term_preference, session_exception, and pending_suggestion.
 * - Model inferences can only enter as unconfirmed pending_suggestion.
 * - Deleting an entry purges its search index and derived summaries synchronously.
 */
export class AccountMemoryStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly searchIndex = new Map<string, Set<string>>();
  private derivedSummaryCache = new Map<string, string>();
  private persistence: AiPersistenceAdapter | null = null;
  private seq = 0;

  constructor(options?: { persistence?: AiPersistenceAdapter | null }) {
    this.persistence = options?.persistence ?? null;
  }

  attachPersistence(adapter: AiPersistenceAdapter | null): void {
    this.persistence = adapter;
  }

  async hydrateFromPersistence(scope: ProfileScope): Promise<number> {
    if (!this.persistence) return 0;
    const raw = await this.persistence.loadNamespace(scope, 'memory');
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw) as { version?: number; entries?: MemoryEntry[] };
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return 0;
      let count = 0;
      for (const entry of parsed.entries) {
        if (entry.profileId !== scope.profileId || entry.region !== scope.region) continue;
        if (!this.entries.has(entry.id)) {
          const cloned = structuredClone(entry);
          this.entries.set(cloned.id, cloned);
          this.indexEntry(cloned);
          count += 1;
        }
      }
      if (count > 0) this.derivedSummaryCache.delete(this.scopeKey(scope));
      return count;
    } catch {
      return 0;
    }
  }

  exportForSync(scope: ProfileScope): MemoryEntry[] {
    return this.list(scope, { includePaused: true, includePending: false });
  }

  applySyncedEntries(scope: ProfileScope, incoming: MemoryEntry[]): void {
    for (const [id, entry] of [...this.entries.entries()]) {
      if (entry.profileId === scope.profileId && entry.region === scope.region) {
        this.unindexEntry(entry);
        this.entries.delete(id);
      }
    }
    for (const entry of incoming) {
      if (entry.profileId !== scope.profileId || entry.region !== scope.region) continue;
      const cloned = structuredClone(entry);
      this.entries.set(cloned.id, cloned);
      this.indexEntry(cloned);
    }
    this.derivedSummaryCache.delete(this.scopeKey(scope));
    this.persistScope(scope);
  }

  private persistScope(scope: ProfileScope): void {
    if (!this.persistence) return;
    const list = [...this.entries.values()].filter(
      (e) => e.profileId === scope.profileId && e.region === scope.region,
    );
    void this.persistence
      .saveNamespace(scope, 'memory', JSON.stringify({ version: 1, entries: list }))
      .catch(() => {});
  }

  private scopeKey(scope: ProfileScope): string {
    return `${scope.profileId}:${scope.region}`;
  }

  setUserMemory(params: {
    scope: ProfileScope;
    category: 'hard_limit' | 'long_term_preference' | 'session_exception';
    key: string;
    value: string;
    source?: 'user_setting' | 'user_chat';
    expiresAt?: string;
  }): MemoryEntry {
    const now = new Date().toISOString();
    const id = `mem_${++this.seq}`;
    const entry: MemoryEntry = {
      id,
      profileId: params.scope.profileId,
      region: params.scope.region,
      category: params.category,
      key: params.key.trim(),
      value: params.value.trim(),
      source: params.source ?? 'user_setting',
      createdAt: now,
      updatedAt: now,
      expiresAt: params.expiresAt,
      paused: false,
      confirmed: true,
      history: [
        {
          changedAt: now,
          action: 'created',
          newValue: params.value.trim(),
          actor: 'user',
        },
      ],
    };
    this.entries.set(id, entry);
    this.indexEntry(entry);
    this.derivedSummaryCache.delete(this.scopeKey(params.scope));
    this.persistScope(params.scope);
    return structuredClone(entry);
  }

  /** Models may only propose suggestions; they never become active cross-session preferences until confirmed. */
  proposeSuggestion(params: {
    scope: ProfileScope;
    key: string;
    value: string;
    reason?: string;
  }): MemoryEntry {
    const now = new Date().toISOString();
    const id = `mem_${++this.seq}`;
    const entry: MemoryEntry = {
      id,
      profileId: params.scope.profileId,
      region: params.scope.region,
      category: 'pending_suggestion',
      key: params.key.trim(),
      value: params.value.trim(),
      source: 'model_inference',
      createdAt: now,
      updatedAt: now,
      paused: false,
      confirmed: false,
      history: [
        {
          changedAt: now,
          action: 'created',
          newValue: params.value.trim(),
          actor: 'model',
        },
      ],
    };
    this.entries.set(id, entry);
    this.indexEntry(entry);
    this.derivedSummaryCache.delete(this.scopeKey(params.scope));
    this.persistScope(params.scope);
    return structuredClone(entry);
  }

  confirmSuggestion(
    id: string,
    scope: ProfileScope,
    targetCategory: 'hard_limit' | 'long_term_preference' = 'long_term_preference',
  ): MemoryEntry {
    const entry = this.requireEntry(id, scope);
    const now = new Date().toISOString();
    entry.category = targetCategory;
    entry.confirmed = true;
    entry.updatedAt = now;
    entry.history.push({
      changedAt: now,
      action: 'confirmed',
      previousValue: entry.value,
      newValue: entry.value,
      actor: 'user',
    });
    this.derivedSummaryCache.delete(this.scopeKey(scope));
    this.persistScope(scope);
    return structuredClone(entry);
  }

  updateMemory(id: string, scope: ProfileScope, newValue: string): MemoryEntry {
    const entry = this.requireEntry(id, scope);
    this.unindexEntry(entry);
    const now = new Date().toISOString();
    const prev = entry.value;
    entry.value = newValue.trim();
    entry.updatedAt = now;
    entry.history.push({
      changedAt: now,
      action: 'edited',
      previousValue: prev,
      newValue: entry.value,
      actor: 'user',
    });
    this.indexEntry(entry);
    this.derivedSummaryCache.delete(this.scopeKey(scope));
    this.persistScope(scope);
    return structuredClone(entry);
  }

  setPaused(id: string, scope: ProfileScope, paused: boolean): MemoryEntry {
    const entry = this.requireEntry(id, scope);
    const now = new Date().toISOString();
    entry.paused = paused;
    entry.updatedAt = now;
    entry.history.push({
      changedAt: now,
      action: paused ? 'paused' : 'resumed',
      newValue: entry.value,
      actor: 'user',
    });
    this.derivedSummaryCache.delete(this.scopeKey(scope));
    return structuredClone(entry);
  }

  deleteMemory(id: string, scope: ProfileScope): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    if (entry.profileId !== scope.profileId || entry.region !== scope.region) {
      throw new Error(`MEMORY_SCOPE_DENIED: ${id}`);
    }
    this.unindexEntry(entry);
    this.entries.delete(id);
    this.derivedSummaryCache.delete(this.scopeKey(scope));
    this.persistScope(scope);
    return true;
  }

  list(
    scope: ProfileScope,
    options?: { includePaused?: boolean; includePending?: boolean; nowIso?: string },
  ): MemoryEntry[] {
    const nowMs = Date.parse(options?.nowIso ?? new Date().toISOString());
    const out: MemoryEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.profileId !== scope.profileId || entry.region !== scope.region) continue;
      if (!options?.includePaused && entry.paused) continue;
      if (!options?.includePending && entry.category === 'pending_suggestion') continue;
      if (entry.expiresAt && Date.parse(entry.expiresAt) < nowMs) continue;
      out.push(structuredClone(entry));
    }
    return out;
  }

  search(scope: ProfileScope, keyword: string): MemoryEntry[] {
    const token = keyword.trim().toLowerCase();
    if (!token) return [];
    const matchedIds = new Set<string>();
    for (const [indexedToken, ids] of this.searchIndex.entries()) {
      if (indexedToken.includes(token)) {
        for (const id of ids) matchedIds.add(id);
      }
    }
    const results: MemoryEntry[] = [];
    for (const id of matchedIds) {
      const entry = this.entries.get(id);
      if (entry && entry.profileId === scope.profileId && entry.region === scope.region) {
        results.push(structuredClone(entry));
      }
    }
    return results;
  }

  getDerivedSummary(scope: ProfileScope): string {
    const key = this.scopeKey(scope);
    const cached = this.derivedSummaryCache.get(key);
    if (cached !== undefined) return cached;
    const active = this.list(scope, { includePaused: false, includePending: false });
    const summary = active
      .map((e) => `[${e.category}] ${e.key}=${e.value}`)
      .join('; ');
    this.derivedSummaryCache.set(key, summary);
    return summary;
  }

  /**
   * Merge active hard limits, preferences, and one-off exceptions.
   * One-off exceptions cannot silently override hard_limit; conflicts are returned explicitly.
   */
  resolveConstraints(params: {
    scope: ProfileScope;
    goal: string;
    requestedOverrides?: Array<{ key: string; value: string }>;
    nowIso?: string;
  }): ResolvedConstraints {
    const active = this.list(params.scope, {
      includePaused: false,
      includePending: false,
      nowIso: params.nowIso,
    });
    const hardLimits = active
      .filter((e) => e.category === 'hard_limit')
      .map((e) => ({ key: e.key, value: e.value, source: e.source }));
    const preferences = active
      .filter((e) => e.category === 'long_term_preference')
      .map((e) => ({ key: e.key, value: e.value, source: e.source }));
    const sessionExceptions: Array<{ key: string; value: string; source: string }> = active
      .filter((e) => e.category === 'session_exception')
      .map((e) => ({ key: e.key, value: e.value, source: e.source }));

    const conflicts: ResolvedConstraints['conflicts'] = [];
    for (const req of params.requestedOverrides ?? []) {
      const hard = hardLimits.find((h) => h.key === req.key);
      if (hard && hard.value !== req.value) {
        conflicts.push({
          key: req.key,
          hardLimit: hard.value,
          requested: req.value,
          reason: tai(
            'ai.rt.mem.hardLimitConflict',
            '硬限制 "{{key}}={{value}}" 不能通过单次请求静默解除，请先明确修改设置',
            { key: hard.key, value: hard.value },
          ),
        });
      } else {
        sessionExceptions.push({
          key: req.key,
          value: req.value,
          source: 'request_exception',
        });
      }
    }

    return {
      profileId: params.scope.profileId,
      region: params.scope.region,
      goal: params.goal,
      hardLimits,
      preferences,
      sessionExceptions,
      conflicts,
    };
  }

  private requireEntry(id: string, scope: ProfileScope): MemoryEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`MEMORY_NOT_FOUND: ${id}`);
    if (entry.profileId !== scope.profileId || entry.region !== scope.region) {
      throw new Error(`MEMORY_SCOPE_DENIED: ${id}`);
    }
    return entry;
  }

  private tokenize(entry: MemoryEntry): string[] {
    return `${entry.key} ${entry.value}`
      .toLowerCase()
      .split(/[\s,，。;；:：=/]+/)
      .filter((t) => t.length > 0);
  }

  private indexEntry(entry: MemoryEntry): void {
    for (const token of this.tokenize(entry)) {
      let set = this.searchIndex.get(token);
      if (!set) {
        set = new Set<string>();
        this.searchIndex.set(token, set);
      }
      set.add(entry.id);
    }
  }

  private unindexEntry(entry: MemoryEntry): void {
    for (const token of this.tokenize(entry)) {
      const set = this.searchIndex.get(token);
      if (!set) continue;
      set.delete(entry.id);
      if (set.size === 0) {
        this.searchIndex.delete(token);
      }
    }
  }
}
