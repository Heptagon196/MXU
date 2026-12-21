import { invoke } from '@tauri-apps/api/core';

export interface FrontendStartupMark {
  source: 'host-web' | 'chaldea';
  bootId: string;
  phase: string;
  elapsedMs: number;
  durationMs?: number;
  detail?: Record<string, unknown>;
}

export interface NativeHostProbeStats {
  attempts: number;
  timeouts: number;
  errors: number;
  lateResponses: number;
  succeeded: boolean;
  elapsedMs: number;
}

export interface StartupMetricsSnapshot {
  bootId: string;
  timeOrigin: number;
  platform: 'android' | 'desktop-tauri' | 'web';
  marks: FrontendStartupMark[];
  nativeProbe: NativeHostProbeStats | null;
}

const MAX_MARKS = 256;

function createBootId(): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `boot-${Date.now().toString(36)}-${randomPart}`;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? Math.round(performance.now() * 100) / 100
    : Date.now();
}

function detectPlatform(): 'android' | 'desktop-tauri' | 'web' {
  if (typeof window === 'undefined') return 'web';
  if ('__FGAA_ANDROID__' in window) return 'android';
  if ('__TAURI_INTERNALS__' in window) return 'desktop-tauri';
  return 'web';
}

const bootId = createBootId();
const marks: FrontendStartupMark[] = [];
const oncePhases = new Set<string>();
let nativeProbeStats: NativeHostProbeStats | null = null;

export function getStartupBootId(): string {
  return bootId;
}

export function markStartup(
  phase: string,
  options?: {
    source?: 'host-web' | 'chaldea';
    durationMs?: number;
    detail?: Record<string, unknown>;
    once?: boolean;
  },
): FrontendStartupMark | null {
  const source = options?.source ?? 'host-web';
  const onceKey = `${source}:${phase}`;
  if (options?.once && oncePhases.has(onceKey)) {
    return null;
  }
  if (options?.once) {
    oncePhases.add(onceKey);
  }
  const entry: FrontendStartupMark = {
    source,
    bootId,
    phase,
    elapsedMs: nowMs(),
    ...(typeof options?.durationMs === 'number'
      ? { durationMs: Math.round(options.durationMs * 100) / 100 }
      : {}),
    ...(options?.detail ? { detail: options.detail } : {}),
  };
  if (marks.length < MAX_MARKS) {
    marks.push(entry);
  }
  console.info(
    `[startup][metric] boot=${bootId} src=${source} phase=${phase} elapsed_ms=${entry.elapsedMs}` +
      (entry.durationMs !== undefined ? ` duration_ms=${entry.durationMs}` : '') +
      (entry.detail ? ` detail=${JSON.stringify(entry.detail)}` : ''),
  );
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    void invoke('record_frontend_startup_mark', { mark: entry }).catch(() => {});
  }
  return entry;
}

export function recordNativeHostProbeStats(stats: NativeHostProbeStats): void {
  nativeProbeStats = { ...stats };
  markStartup('native_host_probe_done', {
    durationMs: stats.elapsedMs,
    detail: {
      attempts: stats.attempts,
      timeouts: stats.timeouts,
      errors: stats.errors,
      lateResponses: stats.lateResponses,
      succeeded: stats.succeeded,
    },
  });
}

export function incrementNativeHostLateResponse(): void {
  if (nativeProbeStats) {
    nativeProbeStats = {
      ...nativeProbeStats,
      lateResponses: nativeProbeStats.lateResponses + 1,
    };
  }
  markStartup('native_host_probe_late_response', {
    detail: { lateResponses: nativeProbeStats?.lateResponses ?? 1 },
  });
}

export function recordChaldeaMetric(payload: {
  phase: string;
  bootId?: string;
  chaldeaElapsedMs?: number;
  durationMs?: number;
  detail?: Record<string, unknown>;
}): void {
  if (payload.bootId && payload.bootId !== bootId) {
    return;
  }
  markStartup(payload.phase, {
    source: 'chaldea',
    durationMs: payload.durationMs,
    detail: {
      ...(typeof payload.chaldeaElapsedMs === 'number'
        ? { chaldeaElapsedMs: payload.chaldeaElapsedMs }
        : {}),
      ...(payload.detail ?? {}),
    },
  });
}

export function getStartupMetricsSnapshot(): StartupMetricsSnapshot {
  return {
    bootId,
    timeOrigin:
      typeof performance !== 'undefined' && typeof performance.timeOrigin === 'number'
        ? performance.timeOrigin
        : 0,
    platform: detectPlatform(),
    marks: marks.slice(),
    nativeProbe: nativeProbeStats ? { ...nativeProbeStats } : null,
  };
}

export async function fetchCombinedStartupMetrics(): Promise<
  StartupMetricsSnapshot & { hostNative: unknown | null }
> {
  const webSnapshot = getStartupMetricsSnapshot();
  let hostNative: unknown | null = null;
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    try {
      hostNative = await invoke('get_startup_metrics');
    } catch {
      hostNative = null;
    }
  }
  return { ...webSnapshot, hostNative };
}

export function resetStartupMetricsForTests(): void {
  marks.length = 0;
  oncePhases.clear();
  nativeProbeStats = null;
}

if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__FGAA_STARTUP_METRICS__ = {
    bootId,
    snapshot: getStartupMetricsSnapshot,
    fetchCombined: fetchCombinedStartupMetrics,
  };
}
