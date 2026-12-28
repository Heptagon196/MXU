import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import { RUNTIME_CAPABILITY_MANIFEST_VERSION } from './capabilities';
import type {
  StressInputFingerprint,
  StressPlanInput,
  StressReport,
  StressReportListItem,
  StressTestProfile,
} from './types';

// ============================================================================
// Pure-TS Synchronous SHA-256 (works identically in Node, Browser, WebWorker)
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export function stableJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(obj[k])}`).join(',')}}`;
}

// ============================================================================
// Input Fingerprint & Staleness Detection
// ============================================================================

export interface ComputeFingerprintParams {
  planId: string;
  planStructure: {
    formation?: unknown;
    skillCommand?: string;
    conditionalPlan?: unknown;
    partyEditor?: unknown;
  };
  chaldeaDataVersion: string | number;
  accountSnapshotVersion: string | number;
  profile: StressTestProfile;
  capabilityVersion?: string;
}

export function computeStressInputFingerprint(
  params: ComputeFingerprintParams,
): StressInputFingerprint {
  const capabilityVersion = params.capabilityVersion ?? RUNTIME_CAPABILITY_MANIFEST_VERSION;
  const chaldeaDataVersion = String(params.chaldeaDataVersion ?? '0');
  const accountSnapshotVersion = String(params.accountSnapshotVersion ?? '0');
  const planHash = sha256HexSync(stableJsonStringify(params.planStructure));
  const combined = stableJsonStringify({
    planId: params.planId,
    planHash,
    chaldeaDataVersion,
    accountSnapshotVersion,
    profile: params.profile,
    capabilityVersion,
  });
  return {
    planId: params.planId,
    planHash,
    chaldeaDataVersion,
    accountSnapshotVersion,
    profile: params.profile,
    capabilityVersion,
    fingerprint: sha256HexSync(combined),
  };
}

export function computeFingerprintFromPlanInput(
  input: StressPlanInput,
  profile: StressTestProfile,
  capabilityVersion: string = RUNTIME_CAPABILITY_MANIFEST_VERSION,
): StressInputFingerprint {
  return computeStressInputFingerprint({
    planId: input.planId,
    planStructure: {
      formation: input.formation,
      skillCommand: input.skillCommand ?? '',
      conditionalPlan: input.conditionalPlan ?? null,
      partyEditor: input.partyEditor ?? null,
    },
    chaldeaDataVersion: input.chaldeaDataVersion ?? input.bundle?.dataVersion ?? '0',
    accountSnapshotVersion: input.accountSnapshotVersion ?? '0',
    profile,
    capabilityVersion,
  });
}

export function isStressReportStale(
  report: StressReport | null | undefined,
  currentFingerprint: StressInputFingerprint,
): boolean {
  if (!report) return true;
  if (report.fingerprint?.fingerprint !== currentFingerprint.fingerprint) return true;
  if (report.chaldeaDataVersion !== currentFingerprint.chaldeaDataVersion) return true;
  if (report.capabilityVersion !== currentFingerprint.capabilityVersion) return true;
  return false;
}

// ============================================================================
// Persistence Adapter (<storage_root>/data/fgaa/stress-reports/<planId>/<fp>.json)
// ============================================================================

export interface StressReportPersistenceAdapter {
  save(planId: string, fingerprint: string, report: StressReport): Promise<void>;
  load(planId: string, fingerprint: string): Promise<StressReport | null>;
  list(planId: string): Promise<StressReportListItem[]>;
  delete(planId: string, fingerprint: string): Promise<boolean>;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`INVALID_STRESS_STORE_SEGMENT:${raw}`);
  }
  return cleaned;
}

export function createTauriStressReportAdapter(): StressReportPersistenceAdapter {
  return {
    async save(planId, fingerprint, report) {
      await invoke('fgaa_stress_report_save', {
        planId: sanitizeSegment(planId),
        inputFingerprint: sanitizeSegment(fingerprint),
        payload: JSON.stringify(report),
      });
    },
    async load(planId, fingerprint) {
      const raw = await invoke<string | null>('fgaa_stress_report_load', {
        planId: sanitizeSegment(planId),
        inputFingerprint: sanitizeSegment(fingerprint),
      });
      if (!raw) return null;
      return JSON.parse(raw) as StressReport;
    },
    async list(planId) {
      return invoke<StressReportListItem[]>('fgaa_stress_report_list', {
        planId: sanitizeSegment(planId),
      });
    },
    async delete(planId, fingerprint) {
      return invoke<boolean>('fgaa_stress_report_delete', {
        planId: sanitizeSegment(planId),
        inputFingerprint: sanitizeSegment(fingerprint),
      });
    },
  };
}

const LS_STRESS_PREFIX = 'fgaa_stress_reports_v1:';
const LS_STRESS_INDEX_PREFIX = 'fgaa_stress_reports_idx_v1:';

export function createLocalStorageStressReportAdapter(): StressReportPersistenceAdapter {
  const hasLs = typeof localStorage !== 'undefined';
  const mem = new Map<string, string>();
  const getRaw = (k: string): string | null =>
    hasLs ? localStorage.getItem(k) : (mem.get(k) ?? null);
  const setRaw = (k: string, v: string): void => {
    if (hasLs) localStorage.setItem(k, v);
    else mem.set(k, v);
  };
  const delRaw = (k: string): boolean => {
    if (hasLs) {
      const existed = localStorage.getItem(k) !== null;
      localStorage.removeItem(k);
      return existed;
    }
    return mem.delete(k);
  };

  const entryKey = (planId: string, fp: string) =>
    `${LS_STRESS_PREFIX}${sanitizeSegment(planId)}:${sanitizeSegment(fp)}`;
  const idxKey = (planId: string) => `${LS_STRESS_INDEX_PREFIX}${sanitizeSegment(planId)}`;

  const readIndex = (planId: string): string[] => {
    const raw = getRaw(idxKey(planId));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };

  return {
    async save(planId, fingerprint, report) {
      const safePlan = sanitizeSegment(planId);
      const safeFp = sanitizeSegment(fingerprint);
      setRaw(entryKey(safePlan, safeFp), JSON.stringify(report));
      const idx = readIndex(safePlan);
      if (!idx.includes(safeFp)) {
        idx.push(safeFp);
        setRaw(idxKey(safePlan), JSON.stringify(idx));
      }
    },
    async load(planId, fingerprint) {
      const raw = getRaw(entryKey(planId, fingerprint));
      if (!raw) return null;
      try {
        return JSON.parse(raw) as StressReport;
      } catch {
        return null;
      }
    },
    async list(planId) {
      const safePlan = sanitizeSegment(planId);
      const fps = readIndex(safePlan);
      const items: StressReportListItem[] = [];
      for (const fp of fps) {
        const raw = getRaw(entryKey(safePlan, fp));
        if (!raw) continue;
        try {
          const rep = JSON.parse(raw) as StressReport;
          items.push({
            planId: rep.planId,
            fingerprint: rep.fingerprint.fingerprint,
            createdAt: rep.createdAt,
            profile: rep.profile,
            simPassRate: rep.simPassRate,
            execSafePassRate: rep.execSafePassRate,
          });
        } catch {
          // ignore corrupted entry
        }
      }
      return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async delete(planId, fingerprint) {
      const safePlan = sanitizeSegment(planId);
      const safeFp = sanitizeSegment(fingerprint);
      const deleted = delRaw(entryKey(safePlan, safeFp));
      const idx = readIndex(safePlan).filter((x) => x !== safeFp);
      setRaw(idxKey(safePlan), JSON.stringify(idx));
      return deleted;
    },
  };
}

export class InMemoryStressReportAdapter implements StressReportPersistenceAdapter {
  private readonly store = new Map<string, StressReport>();

  private key(planId: string, fingerprint: string): string {
    return `${sanitizeSegment(planId)}::${sanitizeSegment(fingerprint)}`;
  }

  async save(planId: string, fingerprint: string, report: StressReport): Promise<void> {
    this.store.set(this.key(planId, fingerprint), structuredClone(report));
  }

  async load(planId: string, fingerprint: string): Promise<StressReport | null> {
    const found = this.store.get(this.key(planId, fingerprint));
    return found ? structuredClone(found) : null;
  }

  async list(planId: string): Promise<StressReportListItem[]> {
    const prefix = `${sanitizeSegment(planId)}::`;
    const out: StressReportListItem[] = [];
    for (const [k, rep] of this.store.entries()) {
      if (!k.startsWith(prefix)) continue;
      out.push({
        planId: rep.planId,
        fingerprint: rep.fingerprint.fingerprint,
        createdAt: rep.createdAt,
        profile: rep.profile,
        simPassRate: rep.simPassRate,
        execSafePassRate: rep.execSafePassRate,
      });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async delete(planId: string, fingerprint: string): Promise<boolean> {
    return this.store.delete(this.key(planId, fingerprint));
  }
}

export function createDefaultStressReportAdapter(): StressReportPersistenceAdapter {
  return isTauri() ? createTauriStressReportAdapter() : createLocalStorageStressReportAdapter();
}

export class StressReportStore {
  private readonly adapter: StressReportPersistenceAdapter;

  constructor(adapter: StressReportPersistenceAdapter = createDefaultStressReportAdapter()) {
    this.adapter = adapter;
  }

  async saveReport(report: StressReport): Promise<void> {
    await this.adapter.save(report.planId, report.fingerprint.fingerprint, report);
  }

  async loadReport(planId: string, fingerprint: string): Promise<StressReport | null> {
    return this.adapter.load(planId, fingerprint);
  }

  async loadFreshReport(
    planId: string,
    currentFingerprint: StressInputFingerprint,
  ): Promise<{ report: StressReport | null; stale: boolean }> {
    const exact = await this.adapter.load(planId, currentFingerprint.fingerprint);
    if (exact && !isStressReportStale(exact, currentFingerprint)) {
      return { report: exact, stale: false };
    }
    const items = await this.adapter.list(planId);
    if (items.length > 0) {
      const latest = await this.adapter.load(planId, items[0].fingerprint);
      if (latest) {
        return {
          report: latest,
          stale: isStressReportStale(latest, currentFingerprint),
        };
      }
    }
    return { report: null, stale: true };
  }

  async listReports(planId: string): Promise<StressReportListItem[]> {
    return this.adapter.list(planId);
  }

  async deleteReport(planId: string, fingerprint: string): Promise<boolean> {
    return this.adapter.delete(planId, fingerprint);
  }
}

export const sharedStressReportStore = new StressReportStore();
