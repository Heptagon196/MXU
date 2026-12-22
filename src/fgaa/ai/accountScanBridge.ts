import type { RuntimeRun } from '../runtimeEvents';
import type {
  AccountSnapshotStore,
  InventoryItemRecord,
  PartialScanPatch,
  ServantInstanceRecord,
} from './accountSnapshot';
import { ensureAccountSnapshotArtifact } from './accountTools';
import type { ArtifactStore } from './artifactStore';
import type { AiRegion, ProfileScope } from './types';

export type AccountScanScope = 'materials' | 'servants' | 'class_boards' | 'grand_class_boards';

export interface AccountScanRowObservation {
  rowKey: string;
  entityId: number | null;
  displayName: string;
  confidence: number;
  fields: Record<string, string | number | boolean | null>;
}

export interface AccountScanDraft {
  draftId: string;
  runId: string;
  profileId: string;
  region: AiRegion;
  scope: AccountScanScope;
  category: string;
  server: string;
  stopReason: string;
  scannedScreens: number;
  readOnlyEnforced: boolean;
  tapsEmitted: number;
  swipesEmitted: number;
  hasContinuityGap: boolean;
  verifiedRows: AccountScanRowObservation[];
  pendingReviewRows: AccountScanRowObservation[];
  capturedAt: string;
  status: 'pending_review' | 'applied' | 'discarded';
  appliedSnapshotVersion?: number;
  appliedArtifactRef?: string;
}

export interface AccountScanTaskParamPayload {
  mode: 'AccountScan';
  accountScan: {
    scope: AccountScanScope;
    region: string;
    server: string;
    maxScreens: number;
    readOnly: true;
  };
}

export interface AccountScanWritebackResult {
  ok: boolean;
  reason?: string;
  appliedVerifiedCount: number;
  appliedPendingCount: number;
  snapshotVersion?: number;
  artifactRef?: string;
}

const REGION_TO_SERVER: Record<AiRegion, string> = {
  CN: 'Cn',
  JP: 'Jp',
  NA: 'En',
  TW: 'Tw',
  KR: 'Kr',
};

/**
 * Builds the strictly read-only `FGAA_RUN` parameter payload for `mode: "AccountScan"`.
 */
export function buildAccountScanTaskParams(params: {
  scope: AccountScanScope;
  region: AiRegion;
  maxScreens?: number;
}): AccountScanTaskParamPayload {
  return {
    mode: 'AccountScan',
    accountScan: {
      scope: params.scope,
      region: params.region.toLowerCase(),
      server: REGION_TO_SERVER[params.region] ?? 'Cn',
      maxScreens: Math.max(1, Math.min(40, Math.floor(params.maxScreens ?? 8))),
      readOnly: true,
    },
  };
}

function normalizeScope(raw: unknown): AccountScanScope {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'servants' || s === 'servant') return 'servants';
  if (s === 'class_boards' || s === 'class_board') return 'class_boards';
  if (s === 'grand_class_boards' || s === 'grand_class_board') return 'grand_class_boards';
  return 'materials';
}

function normalizeRegion(raw: unknown, fallback: AiRegion): AiRegion {
  const up = String(raw ?? '').trim().toUpperCase();
  if (up === 'CN' || up === 'JP' || up === 'NA' || up === 'TW' || up === 'KR') return up;
  if (up === 'EN') return 'NA';
  return fallback;
}

function parseRow(raw: unknown, fallbackIndex: number): AccountScanRowObservation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rowKey =
    typeof obj.rowKey === 'string' && obj.rowKey.trim()
      ? obj.rowKey.trim()
      : `row_${fallbackIndex}`;
  const displayName =
    typeof obj.displayName === 'string' && obj.displayName.trim()
      ? obj.displayName.trim()
      : rowKey;
  const entityId =
    typeof obj.entityId === 'number' && Number.isFinite(obj.entityId) ? obj.entityId : null;
  const confidence =
    typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
      ? Math.max(0, Math.min(1, obj.confidence))
      : 0;
  const fields: Record<string, string | number | boolean | null> = {};
  if (obj.fields && typeof obj.fields === 'object' && !Array.isArray(obj.fields)) {
    for (const [k, v] of Object.entries(obj.fields as Record<string, unknown>)) {
      if (
        v === null ||
        typeof v === 'string' ||
        typeof v === 'number' ||
        typeof v === 'boolean'
      ) {
        fields[k] = v;
      }
    }
  }
  return { rowKey, entityId, displayName, confidence, fields };
}

/**
 * Parses a structured `AccountScanReport` JSON payload emitted by Kotlin `MaaAccountScanController`.
 */
export function parseAccountScanReportPayload(
  payload: Record<string, unknown>,
  meta: { runId: string; scope: ProfileScope; capturedAt?: string },
): AccountScanDraft | null {
  if (!payload || typeof payload !== 'object') return null;
  const rawVerified = Array.isArray(payload.verifiedRows) ? payload.verifiedRows : [];
  const rawPending = Array.isArray(payload.pendingReviewRows) ? payload.pendingReviewRows : [];

  const verifiedRows = rawVerified
    .map((r, i) => parseRow(r, i))
    .filter((r): r is AccountScanRowObservation => r !== null);
  const pendingReviewRows = rawPending
    .map((r, i) => parseRow(r, i))
    .filter((r): r is AccountScanRowObservation => r !== null);

  if (
    verifiedRows.length === 0 &&
    pendingReviewRows.length === 0 &&
    typeof payload.scannedScreens !== 'number'
  ) {
    return null;
  }

  return {
    draftId: `scan_draft_${meta.runId}`,
    runId: meta.runId,
    profileId: meta.scope.profileId,
    region: normalizeRegion(payload.region, meta.scope.region),
    scope: normalizeScope(payload.scope ?? payload.category),
    category: String(payload.category ?? payload.scope ?? 'MATERIALS'),
    server: String(payload.server ?? REGION_TO_SERVER[meta.scope.region]),
    stopReason: String(payload.stopReason ?? 'completed'),
    scannedScreens:
      typeof payload.scannedScreens === 'number' && Number.isFinite(payload.scannedScreens)
        ? payload.scannedScreens
        : 0,
    readOnlyEnforced: payload.readOnlyEnforced !== false,
    tapsEmitted:
      typeof payload.tapsEmitted === 'number' && Number.isFinite(payload.tapsEmitted)
        ? payload.tapsEmitted
        : 0,
    swipesEmitted:
      typeof payload.swipesEmitted === 'number' && Number.isFinite(payload.swipesEmitted)
        ? payload.swipesEmitted
        : 0,
    hasContinuityGap: Boolean(payload.hasContinuityGap),
    verifiedRows,
    pendingReviewRows,
    capturedAt: meta.capturedAt ?? new Date().toISOString(),
    status: 'pending_review',
  };
}

/**
 * Extracts an `AccountScanDraft` from a finished/stopped `RuntimeRun` whose mode is `AccountScan`.
 */
export function parseAccountScanRunReport(
  run: RuntimeRun,
  scope: ProfileScope,
): AccountScanDraft | null {
  if (run.mode !== 'AccountScan') return null;
  if (!['completed', 'stopped', 'attention'].includes(run.status)) return null;

  const detailsObj = run.details ?? {};
  const fromDetails =
    detailsObj.accountScan && typeof detailsObj.accountScan === 'object' && !Array.isArray(detailsObj.accountScan)
      ? (detailsObj.accountScan as Record<string, unknown>)
      : 'verifiedRows' in detailsObj || 'pendingReviewRows' in detailsObj
        ? detailsObj
        : null;

  if (fromDetails) {
    return parseAccountScanReportPayload(fromDetails, { runId: run.runId, scope });
  }

  const reportMsg = [...run.messages]
    .reverse()
    .find(
      (m) =>
        m.payload?.code === 'AccountScanReport' ||
        'verifiedRows' in (m.payload ?? {}) ||
        (m.payload?.report && typeof m.payload.report === 'object'),
    );
  if (!reportMsg) return null;
  const candidate =
    reportMsg.payload.report &&
    typeof reportMsg.payload.report === 'object' &&
    !Array.isArray(reportMsg.payload.report)
      ? (reportMsg.payload.report as Record<string, unknown>)
      : reportMsg.payload;
  return parseAccountScanReportPayload(candidate, {
    runId: run.runId,
    scope,
    capturedAt: reportMsg.time,
  });
}

function parseOptionalInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string' && value.trim()) {
    const cleaned = value.replace(/,/g, '').trim();
    if (/^\d+$/.test(cleaned)) return Number(cleaned);
  }
  return null;
}

/**
 * Applies user-confirmed `AccountScanDraft` rows (`verifiedRows` + user-approved/edited
 * `pendingReviewRows`) into `AccountSnapshotStore` and refreshes the `AccountSnapshot` artifact.
 *
 * Hard safety invariants:
 * - Refuses writeback if `readOnlyEnforced === false` or `tapsEmitted > 0`.
 * - Unknown / unparsed numeric values remain `null` (`unknown`) and are NEVER coerced to `0`.
 */
export function applyAccountScanWriteback(params: {
  snapshotStore: AccountSnapshotStore;
  artifacts?: ArtifactStore;
  scope: ProfileScope;
  draft: AccountScanDraft;
  acceptedPendingRowKeys?: readonly string[];
  editedFieldsByRowKey?: Record<string, Record<string, string | number | boolean | null>>;
}): AccountScanWritebackResult {
  const { draft, scope } = params;
  if (!draft.readOnlyEnforced || draft.tapsEmitted > 0) {
    return {
      ok: false,
      reason: 'READ_ONLY_VIOLATION: AccountScan writeback refused because readOnlyEnforced=false or tapsEmitted>0',
      appliedVerifiedCount: 0,
      appliedPendingCount: 0,
    };
  }
  if (draft.profileId !== scope.profileId || draft.region !== scope.region) {
    return {
      ok: false,
      reason: 'SCOPE_MISMATCH: AccountScan draft does not belong to active profile/region',
      appliedVerifiedCount: 0,
      appliedPendingCount: 0,
    };
  }

  const acceptedPendingSet = new Set(params.acceptedPendingRowKeys ?? []);
  const pendingSelected = draft.pendingReviewRows.filter((row) =>
    acceptedPendingSet.has(row.rowKey),
  );
  const rowsToApply: Array<{ row: AccountScanRowObservation; manuallyCorrected: boolean }> = [
    ...draft.verifiedRows.map((row) => ({
      row,
      manuallyCorrected: Boolean(params.editedFieldsByRowKey?.[row.rowKey]),
    })),
    ...pendingSelected.map((row) => ({
      row,
      manuallyCorrected: true,
    })),
  ];

  const patch: PartialScanPatch = {
    scanBatchId: draft.runId,
    observedAt: draft.capturedAt,
    source: 'maa_scan',
  };

  if (draft.scope === 'materials') {
    const inventory: InventoryItemRecord[] = rowsToApply.map(({ row, manuallyCorrected }) => {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const qty = parseOptionalInt(
        mergedFields.quantity ?? mergedFields.count ?? mergedFields.owned ?? null,
      );
      const itemId =
        row.entityId !== null ? String(row.entityId) : row.rowKey;
      return {
        itemId,
        name: row.displayName,
        category: itemId === 'qp' ? 'qp' : 'material',
        quantity: qty,
        coverage:
          qty === null ? 'unknown' : qty === 0 ? 'confirmed_zero' : 'confirmed',
        meta: {
          source: 'maa_scan',
          scanBatchId: draft.runId,
          observedAt: draft.capturedAt,
          confidence: manuallyCorrected ? 1 : row.confidence,
          ...(manuallyCorrected ? { manuallyCorrected: true } : {}),
        },
      };
    });
    patch.inventory = inventory;
  } else if (draft.scope === 'servants') {
    const servants: ServantInstanceRecord[] = rowsToApply
      .filter(({ row }) => row.entityId !== null && row.entityId > 0)
      .map(({ row, manuallyCorrected }) => {
        const mergedFields = {
          ...row.fields,
          ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
        };
        const s1 = parseOptionalInt(mergedFields.skill1 ?? mergedFields.s1 ?? null);
        const s2 = parseOptionalInt(mergedFields.skill2 ?? mergedFields.s2 ?? null);
        const s3 = parseOptionalInt(mergedFields.skill3 ?? mergedFields.s3 ?? null);
        return {
          instanceId: `scan_${row.entityId}_${row.rowKey}`,
          servantId: row.entityId!,
          name: row.displayName,
          level: parseOptionalInt(mergedFields.level ?? mergedFields.lv ?? null),
          npLevel: parseOptionalInt(mergedFields.npLevel ?? mergedFields.np ?? null),
          skills: [s1, s2, s3],
          appendSkills: [
            parseOptionalInt(mergedFields.append1 ?? null),
            parseOptionalInt(mergedFields.append2 ?? null),
            parseOptionalInt(mergedFields.append3 ?? null),
            parseOptionalInt(mergedFields.append4 ?? null),
            parseOptionalInt(mergedFields.append5 ?? null),
          ],
          meta: {
            source: 'maa_scan',
            scanBatchId: draft.runId,
            observedAt: draft.capturedAt,
            confidence: manuallyCorrected ? 1 : row.confidence,
            ...(manuallyCorrected ? { manuallyCorrected: true } : {}),
          },
        };
      });
    patch.servants = servants;
  }

  const snap = params.snapshotStore.mergePartialScan(scope, patch);
  const artifactRef = params.artifacts
    ? ensureAccountSnapshotArtifact(params.snapshotStore, params.artifacts, scope, 'account_scan_writeback').refId
    : undefined;

  return {
    ok: true,
    appliedVerifiedCount: draft.verifiedRows.length,
    appliedPendingCount: pendingSelected.length,
    snapshotVersion: snap.version,
    artifactRef,
  };
}

/**
 * Reactive store holding staged `AccountScanDraft` records (deduped by `runId`)
 * awaiting explicit user review and writeback confirmation.
 */
export class AccountScanReviewStore {
  private readonly drafts = new Map<string, AccountScanDraft>();
  private readonly seenRunIds = new Set<string>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  stageDraft(draft: AccountScanDraft): boolean {
    if (this.seenRunIds.has(draft.runId)) return false;
    this.seenRunIds.add(draft.runId);
    this.drafts.set(draft.draftId, structuredClone(draft));
    this.emit();
    return true;
  }

  ingestRuntimeRun(run: RuntimeRun, scope: ProfileScope): AccountScanDraft | null {
    if (this.seenRunIds.has(run.runId)) return null;
    const parsed = parseAccountScanRunReport(run, scope);
    if (!parsed) return null;
    this.stageDraft(parsed);
    return structuredClone(parsed);
  }

  listDrafts(scope: ProfileScope): AccountScanDraft[] {
    const out: AccountScanDraft[] = [];
    for (const d of this.drafts.values()) {
      if (d.profileId === scope.profileId && d.region === scope.region) {
        out.push(structuredClone(d));
      }
    }
    return out.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  }

  confirmApply(params: {
    draftId: string;
    snapshotStore: AccountSnapshotStore;
    artifacts?: ArtifactStore;
    scope: ProfileScope;
    acceptedPendingRowKeys?: readonly string[];
    editedFieldsByRowKey?: Record<string, Record<string, string | number | boolean | null>>;
  }): AccountScanWritebackResult {
    const draft = this.drafts.get(params.draftId);
    if (!draft) {
      return {
        ok: false,
        reason: `SCAN_DRAFT_NOT_FOUND: ${params.draftId}`,
        appliedVerifiedCount: 0,
        appliedPendingCount: 0,
      };
    }
    if (draft.status !== 'pending_review') {
      return {
        ok: false,
        reason: `SCAN_DRAFT_ALREADY_${draft.status.toUpperCase()}`,
        appliedVerifiedCount: 0,
        appliedPendingCount: 0,
      };
    }
    const res = applyAccountScanWriteback({
      snapshotStore: params.snapshotStore,
      artifacts: params.artifacts,
      scope: params.scope,
      draft,
      acceptedPendingRowKeys: params.acceptedPendingRowKeys,
      editedFieldsByRowKey: params.editedFieldsByRowKey,
    });
    if (res.ok) {
      draft.status = 'applied';
      draft.appliedSnapshotVersion = res.snapshotVersion;
      draft.appliedArtifactRef = res.artifactRef;
      this.emit();
    }
    return res;
  }

  discardDraft(draftId: string): boolean {
    const draft = this.drafts.get(draftId);
    if (!draft) return false;
    draft.status = 'discarded';
    this.emit();
    return true;
  }
}
