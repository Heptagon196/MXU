import type { RuntimeEvent } from '../runtimeEvents';
import { sharedTelemetryStore, type TelemetryStore } from './telemetryStore';
import type {
  AnonymousSupportRow,
  RunBreakdownOutcome,
  RunBreakdownRecord,
  RunPhaseDurationsMs,
  SupportLiquiditySnapshotEvent,
  SupportLiquidityTabSnapshot,
  TelemetryDeviceClass,
  TelemetryServer,
  TelemetrySupportClassTab,
} from './types';

const VALID_SERVERS = new Set<TelemetryServer>(['CN', 'JP', 'NA', 'TW', 'KR']);
const VALID_DEVICE_CLASSES = new Set<TelemetryDeviceClass>([
  'windows_emu',
  'android_local',
  'android_vdisplay',
]);
const VALID_OUTCOMES = new Set<RunBreakdownOutcome>([
  'completed',
  'fallback_followup',
  'manual_takeover',
  'failed',
  'stopped',
]);
const VALID_CLASS_TABS = new Set<TelemetrySupportClassTab>([
  'ALL',
  'SABER',
  'ARCHER',
  'LANCER',
  'RIDER',
  'CASTER',
  'ASSASSIN',
  'BERSERKER',
  'EXTRA',
  'EXTRA1',
  'EXTRA2',
  'MIX',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegInt(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.round(value);
}

function nullableInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  return null;
}

function nullableBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function normalizeServer(raw: unknown): TelemetryServer | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'EN' || upper === 'US') return 'NA';
  return VALID_SERVERS.has(upper as TelemetryServer) ? (upper as TelemetryServer) : null;
}

function inferDefaultDeviceClass(): TelemetryDeviceClass {
  if (typeof window !== 'undefined' && '__FGAA_ANDROID__' in window) {
    return 'android_local';
  }
  return 'windows_emu';
}

function normalizeDeviceClass(raw: unknown): TelemetryDeviceClass {
  if (typeof raw === 'string' && VALID_DEVICE_CLASSES.has(raw as TelemetryDeviceClass)) {
    return raw as TelemetryDeviceClass;
  }
  return inferDefaultDeviceClass();
}

function normalizeClassTab(raw: unknown): TelemetrySupportClassTab | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return VALID_CLASS_TABS.has(upper as TelemetrySupportClassTab)
    ? (upper as TelemetrySupportClassTab)
    : null;
}

function parsePhasesMs(raw: unknown): RunPhaseDurationsMs | null {
  if (!isRecord(raw)) return null;
  return {
    navigation: nonNegInt(raw.navigation),
    supportSearch: nonNegInt(raw.supportSearch),
    skillPhase: nonNegInt(raw.skillPhase),
    attackAndNp: nonNegInt(raw.attackAndNp),
    followupExtra: nonNegInt(raw.followupExtra),
    settlement: nonNegInt(raw.settlement),
  };
}

function parseDropsObserved(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && k.trim().length > 0 && k.length <= 64) {
      out[k.trim()] = Math.round(v);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

/**
 * Strictly extracts a sanitized `RunBreakdownRecord` from a `TaskEvents` `log` event
 * (`payload.code === 'RunBreakdown'`). Drops all unknown/PII fields.
 */
export function parseRunBreakdownEvent(event: RuntimeEvent): RunBreakdownRecord | null {
  if (event.event !== 'log') return null;
  const payload = event.payload;
  if (payload.code !== 'RunBreakdown') return null;

  const src = isRecord(payload.record)
    ? payload.record
    : isRecord(payload.report)
      ? payload.report
      : payload;

  const server = normalizeServer(src.server);
  const phasesMs = parsePhasesMs(src.phasesMs);
  const outcome =
    typeof src.outcome === 'string' && VALID_OUTCOMES.has(src.outcome as RunBreakdownOutcome)
      ? (src.outcome as RunBreakdownOutcome)
      : null;

  if (!server || !phasesMs || !outcome) return null;

  const runId =
    typeof src.runId === 'string' && src.runId.trim().length > 0
      ? src.runId.trim().slice(0, 128)
      : `${event.runId}#${event.sequence}`;
  const profileId =
    typeof src.profileId === 'string' && src.profileId.trim().length > 0
      ? src.profileId.trim().slice(0, 128)
      : 'default';
  const questId =
    typeof src.questId === 'string' && src.questId.trim().length > 0
      ? src.questId.trim().slice(0, 80)
      : 'unknown';
  const planId =
    typeof src.planId === 'string' && src.planId.trim().length > 0
      ? src.planId.trim().slice(0, 80)
      : 'unknown';
  const planFingerprint =
    typeof src.planFingerprint === 'string' && src.planFingerprint.trim().length > 0
      ? src.planFingerprint.trim().slice(0, 128)
      : 'unversioned';
  const startedAt =
    typeof src.startedAt === 'number' && Number.isFinite(src.startedAt) && src.startedAt > 0
      ? Math.round(src.startedAt)
      : Date.parse(event.time) || Date.now();

  const dropsObserved = parseDropsObserved(src.dropsObserved);

  return {
    schemaVersion: 1,
    runId,
    profileId,
    server,
    deviceClass: normalizeDeviceClass(src.deviceClass),
    questId,
    planId,
    planFingerprint,
    startedAt,
    outcome,
    ...(typeof src.contaminated === 'boolean' ? { contaminated: src.contaminated } : {}),
    turnsActual: nonNegInt(src.turnsActual),
    turnsPlanned: nonNegInt(src.turnsPlanned, 3),
    supportRefreshCount: nonNegInt(src.supportRefreshCount),
    supportScrollCount: nonNegInt(src.supportScrollCount),
    phasesMs,
    ...(dropsObserved ? { dropsObserved } : {}),
  };
}

function parseAnonymousRow(
  raw: unknown,
  fallbackTab: TelemetrySupportClassTab,
): AnonymousSupportRow | null {
  if (!isRecord(raw)) return null;
  const classTab = normalizeClassTab(raw.classTab) ?? fallbackTab;
  const formId =
    typeof raw.formId === 'string' && raw.formId.trim().length > 0 && raw.formId.length <= 32
      ? raw.formId.trim()
      : typeof raw.formId === 'number' && Number.isFinite(raw.formId)
        ? String(Math.trunc(raw.formId))
        : null;
  const rowDigest =
    typeof raw.rowDigest === 'string' && raw.rowDigest.trim().length > 0 && raw.rowDigest.length <= 128
      ? raw.rowDigest.trim()
      : undefined;

  // Strictly whitelist anonymous discrete fields; never copy friendName / uid / rawOcrTexts / paths.
  return {
    classTab,
    servantId: nullableInt(raw.servantId),
    formId,
    ceId: nullableInt(raw.ceId),
    ceMlb: nullableBool(raw.ceMlb),
    ...(raw.slot3CeId !== undefined ? { slot3CeId: nullableInt(raw.slot3CeId) } : {}),
    ...(raw.slot3CeMlb !== undefined ? { slot3CeMlb: nullableBool(raw.slot3CeMlb) } : {}),
    npBucket: nullableInt(raw.npBucket),
    skill10Mask: nullableInt(raw.skill10Mask),
    append2Ten: nullableBool(raw.append2Ten),
    classBoardBucket: nullableInt(raw.classBoardBucket),
    grandBoardBucket: nullableInt(raw.grandBoardBucket),
    ...(rowDigest ? { rowDigest } : {}),
  };
}

/**
 * Strictly extracts a sanitized `SupportLiquiditySnapshotEvent` from a `TaskEvents` `log` event
 * (`payload.code === 'SupportLiquiditySnapshot'`). Drops all unknown/PII fields.
 */
export function parseSupportLiquidityEvent(
  event: RuntimeEvent,
): SupportLiquiditySnapshotEvent | null {
  if (event.event !== 'log') return null;
  const payload = event.payload;
  if (payload.code !== 'SupportLiquiditySnapshot') return null;

  const src = isRecord(payload.snapshot)
    ? payload.snapshot
    : isRecord(payload.report)
      ? payload.report
      : payload;

  const server = normalizeServer(src.server);
  if (!server) return null;

  const rawTabs = Array.isArray(src.tabSnapshots) ? src.tabSnapshots : [];
  const tabSnapshots: SupportLiquidityTabSnapshot[] = [];

  for (const rawTab of rawTabs) {
    if (!isRecord(rawTab)) continue;
    const classTab = normalizeClassTab(rawTab.classTab);
    if (!classTab) continue;
    const listSnapshotDigest =
      typeof rawTab.listSnapshotDigest === 'string'
        ? rawTab.listSnapshotDigest.trim().slice(0, 128)
        : '';
    const topRowDigests = Array.isArray(rawTab.topRowDigests)
      ? rawTab.topRowDigests
          .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          .slice(0, 16)
          .map((d) => d.trim().slice(0, 128))
      : [];
    const rows: AnonymousSupportRow[] = [];
    if (Array.isArray(rawTab.rows)) {
      for (const rawRow of rawTab.rows) {
        const parsed = parseAnonymousRow(rawRow, classTab);
        if (parsed) rows.push(parsed);
      }
    }
    tabSnapshots.push({
      classTab,
      refreshAttempt: nonNegInt(rawTab.refreshAttempt),
      listSnapshotDigest,
      topRowDigests,
      rows,
    });
  }

  if (tabSnapshots.length === 0) return null;

  const profileId =
    typeof src.profileId === 'string' && src.profileId.trim().length > 0
      ? src.profileId.trim().slice(0, 128)
      : 'default';
  const observedAt =
    typeof src.observedAt === 'number' && Number.isFinite(src.observedAt) && src.observedAt > 0
      ? Math.round(src.observedAt)
      : Date.parse(event.time) || Date.now();

  return {
    schemaVersion: 1,
    profileId,
    server,
    observedAt,
    refreshesUsed: nonNegInt(src.refreshesUsed),
    scrollsPerformed: nonNegInt(src.scrollsPerformed),
    ...(typeof src.forcedResetPopup === 'boolean'
      ? { forcedResetPopup: src.forcedResetPopup }
      : {}),
    ...(typeof src.scanDurationMs === 'number' && Number.isFinite(src.scanDurationMs)
      ? { scanDurationMs: Math.max(0, Math.round(src.scanDurationMs)) }
      : {}),
    tabSnapshots,
  };
}

/**
 * Passively ingests a single `RuntimeEvent` into `TelemetryStore` before ring-buffer truncation.
 * Safe to invoke synchronously inside `useFgaaRuntimeStore.consume()` (fire-and-forget async save).
 */
export function ingestRuntimeTelemetryEvent(
  event: RuntimeEvent,
  store: TelemetryStore = sharedTelemetryStore,
): Promise<void> | null {
  const runRecord = parseRunBreakdownEvent(event);
  if (runRecord) {
    return store.recordRun(runRecord).catch(() => {
      // Never propagate persistence failures into live runtime event consumption.
    });
  }
  const liqEvent = parseSupportLiquidityEvent(event);
  if (liqEvent) {
    return store
      .ingestLiquiditySnapshot(liqEvent)
      .then(() => undefined)
      .catch(() => {
        // Never propagate persistence failures into live runtime event consumption.
      });
  }
  return null;
}
