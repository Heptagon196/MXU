/**
 * Bounded Least-Recently-Used (LRU) cache backed by JavaScript Map insertion order.
 * Accesses (`get`) and updates (`set`) promote keys to most-recently-used;
 * insertions beyond `maxEntries` evict the oldest entries first.
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined && !this.map.has(key)) {
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, value as V);
    return value;
  }

  set(key: K, value: V): this {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    this.evictOverflow();
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  /**
   * Evicts oldest entries until at most `maxKeep` entries remain.
   * Returns the number of evicted entries.
   */
  trim(maxKeep = 0): number {
    const keep = Math.max(0, Math.floor(maxKeep));
    if (keep === 0) {
      const removed = this.map.size;
      this.map.clear();
      return removed;
    }
    let removed = 0;
    while (this.map.size > keep) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined && !this.map.has(oldestKey as K)) break;
      this.map.delete(oldestKey as K);
      removed += 1;
    }
    return removed;
  }

  keys(): IterableIterator<K> {
    return this.map.keys();
  }

  values(): IterableIterator<V> {
    return this.map.values();
  }

  entries(): IterableIterator<[K, V]> {
    return this.map.entries();
  }

  private evictOverflow(): void {
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined && !this.map.has(oldestKey as K)) break;
      this.map.delete(oldestKey as K);
    }
  }
}
