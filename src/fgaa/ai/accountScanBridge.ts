import type { TaskConfig } from '@/types/maa';
import type { RuntimeRun } from '../runtimeEvents';
import { startGameDefaultPackage, startGameLoginNext } from '../taskInterface';
import type {
  AccountSnapshotStore,
  ClassBoardSnapshot,
  InventoryItemRecord,
  PartialScanPatch,
  ServantInstanceRecord,
} from './accountSnapshot';
import type { ClassBoardNodeState } from './verifyBattleTools';
import { ensureAccountSnapshotArtifact } from './accountTools';
import type { ArtifactStore } from './artifactStore';
import type { UserInteractionAnswer } from './interactionTools';
import type { AiRegion, PendingUserInteraction, ProfileScope } from './types';

export type AccountScanScope = 'materials' | 'servants' | 'class_boards' | 'grand_class_boards';
export type KotlinAccountScanScope = 'materials' | 'servants' | 'class_board' | 'grand_class_board';

const ALL_ACCOUNT_SCAN_SCOPES: readonly AccountScanScope[] = [
  'materials',
  'servants',
  'class_boards',
  'grand_class_boards',
];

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
  navigationTapsEmitted?: number;
  mutatingTapsEmitted?: number;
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
  protocol: 1;
  taskId: string;
  mode: 'AccountScan';
  server: string;
  launcher: {
    scope: KotlinAccountScanScope;
    maxScreens: number;
    autoNavigate: boolean;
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
 * Maps frontend plural scan scopes to Kotlin `MaaAccountScanController` singular scope strings.
 */
export function normalizeKotlinScanScope(scope: AccountScanScope): KotlinAccountScanScope {
  switch (scope) {
    case 'servants':
      return 'servants';
    case 'class_boards':
      return 'class_board';
    case 'grand_class_boards':
      return 'grand_class_board';
    case 'materials':
    default:
      return 'materials';
  }
}

/**
 * Builds the protocol-v1 `FGAA_RUN` `custom_action_param` payload for `mode: "AccountScan"`,
 * matching Kotlin `MaaAccountScanController.parseRequest`.
 */
export function buildAccountScanTaskParams(params: {
  scope: AccountScanScope;
  region: AiRegion;
  maxScreens?: number;
  autoNavigate?: boolean;
  taskId?: string;
}): AccountScanTaskParamPayload {
  const kotlinScope = normalizeKotlinScanScope(params.scope);
  const rawTaskId =
    params.taskId?.trim() ||
    `account_scan_${kotlinScope}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  return {
    protocol: 1,
    taskId: rawTaskId.slice(0, 80),
    mode: 'AccountScan',
    server: REGION_TO_SERVER[params.region] ?? 'Cn',
    launcher: {
      scope: kotlinScope,
      maxScreens: Math.max(1, Math.min(80, Math.floor(params.maxScreens ?? 8))),
      autoNavigate: Boolean(params.autoNavigate ?? true),
    },
  };
}

/**
 * Builds MaaFramework `TaskConfig[]` for `maaService.startTasks(...)`:
 * - Optional `FGAA_StartGame` task when `launchGame` is enabled.
 * - One `FGAA_AccountScan` custom-action task per requested scan scope.
 */
export function buildAccountScanPipelineTasks(params: {
  scopes: readonly AccountScanScope[];
  region: AiRegion;
  maxScreens?: number;
  autoNavigate?: boolean;
  launchGame?: boolean;
  gamePackage?: string;
  batchId?: string;
}): { tasks: TaskConfig[]; taskParams: AccountScanTaskParamPayload[] } {
  const server = REGION_TO_SERVER[params.region] ?? 'Cn';
  const uniqueScopes: AccountScanScope[] = [];
  for (const s of params.scopes) {
    if (!uniqueScopes.includes(s)) uniqueScopes.push(s);
  }
  const effectiveScopes: AccountScanScope[] =
    uniqueScopes.length > 0 ? uniqueScopes : ['materials'];

  const batchSuffix =
    params.batchId?.trim() || `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tasks: TaskConfig[] = [];
  const taskParams: AccountScanTaskParamPayload[] = [];

  if (params.launchGame) {
    const pkg = params.gamePackage?.trim() || startGameDefaultPackage(server);
    const next = startGameLoginNext(server);
    tasks.push({
      entry: 'FGAA_StartGame',
      pipeline_override: JSON.stringify([
        {
          FGAA_StartGame: next ? { package: pkg, next } : { package: pkg },
        },
      ]),
      selected_task_id: `account_scan_start_${batchSuffix}`.slice(0, 80),
      task_name: 'FGAA.StartGame',
    });
  }

  effectiveScopes.forEach((scope, idx) => {
    const kotlinScope = normalizeKotlinScanScope(scope);
    const taskId = `account_scan_${kotlinScope}_${batchSuffix}_${idx}`.slice(0, 80);
    const taskParam = buildAccountScanTaskParams({
      scope,
      region: params.region,
      maxScreens: params.maxScreens,
      autoNavigate: params.autoNavigate ?? true,
      taskId,
    });
    taskParams.push(taskParam);
    tasks.push({
      entry: 'FGAA_AccountScan',
      pipeline_override: JSON.stringify([
        {
          FGAA_AccountScan: {
            recognition: 'DirectHit',
            action: 'Custom',
            custom_action: 'FGAA_RUN',
            custom_action_param: taskParam,
          },
        },
      ]),
      selected_task_id: taskParam.taskId,
      task_name: `FGAA.AccountScan.${kotlinScope}`,
    });
  });

  return { tasks, taskParams };
}

function collectScopesFromText(text: string, out: Set<AccountScanScope>): void {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return;

  if (
    /(material|materials|inventory|item|items|素材|道具|库存|庫存|材料|持有道具|所持|アイテム|재료)/i.test(
      normalized,
    )
  ) {
    out.add('materials');
  }
  if (
    /(servant|servants|roster|skill|练度|練度|从者|從者|灵基|靈基|技能|英灵|英靈|サーヴァント|서번트)/i.test(
      normalized,
    )
  ) {
    out.add('servants');
  }
  const hasGrandBoard =
    /(grand_class_board|grand_board|grand\s*score|冠位星图|冠位星圖|冠位|グランドスコア|그랜드\s*스코어)/i.test(
      normalized,
    );
  if (hasGrandBoard) {
    out.add('grand_class_boards');
  }
  const strippedGrand = normalized.replace(/冠位星图|冠位星圖|grand_class_board|grand_board/gi, '');
  if (
    /(class_board|class_boards|class\s*score|职阶星图|職階星圖|星图|星圖|クラススコア|클래스\s*스코어)/i.test(
      strippedGrand,
    )
  ) {
    out.add('class_boards');
  }
}

/**
 * Derives concrete `AccountScanScope[]` to execute from a confirmed `scan_account` permission
 * card (`groupSelections.scan_scope`, `estimatedPages`, `missingFields`, prompt, and freeText).
 */
export function deriveAccountScanScopesFromInteraction(
  interaction: Pick<
    PendingUserInteraction,
    'estimatedPages' | 'missingFields' | 'title' | 'description' | 'resumeContext'
  >,
  answer: Pick<UserInteractionAnswer, 'groupSelections' | 'freeText'>,
): AccountScanScope[] {
  const selected = new Set<AccountScanScope>();
  const scanScopeOption = answer.groupSelections?.scan_scope?.[0];

  if (scanScopeOption === 'all_servants_items') {
    selected.add('materials');
    selected.add('servants');
  } else if (scanScopeOption === 'custom_ce_boards') {
    selected.add('class_boards');
    selected.add('grand_class_boards');
  }

  for (const page of interaction.estimatedPages ?? []) {
    collectScopesFromText(page, selected);
  }
  for (const field of interaction.missingFields ?? []) {
    collectScopesFromText(field, selected);
  }
  for (const field of interaction.resumeContext?.missingFields ?? []) {
    collectScopesFromText(field, selected);
  }
  if (interaction.resumeContext?.originalPrompt) {
    collectScopesFromText(interaction.resumeContext.originalPrompt, selected);
  }
  if (answer.freeText) {
    collectScopesFromText(answer.freeText, selected);
  }
  if (selected.size === 0) {
    collectScopesFromText(`${interaction.title} ${interaction.description}`, selected);
  }
  if (selected.size === 0) {
    return ['materials', 'servants'];
  }
  return ALL_ACCOUNT_SCAN_SCOPES.filter((s) => selected.has(s));
}

/**
 * Verifies read-only safety invariant on a staged `AccountScanDraft`:
 * - Whitelisted menu navigation taps (`navigationTapsEmitted > 0`) are safe when
 *   `readOnlyEnforced === true`, `mutatingTapsEmitted === 0`, and `tapsEmitted === 0`.
 * - Any `readOnlyEnforced === false`, `mutatingTapsEmitted > 0`, or unwhitelisted `tapsEmitted > 0`
 *   is strictly rejected.
 */
export function isAccountScanReadOnlySafe(
  draft: Pick<
    AccountScanDraft,
    'readOnlyEnforced' | 'tapsEmitted' | 'navigationTapsEmitted' | 'mutatingTapsEmitted'
  >,
): boolean {
  if (!draft.readOnlyEnforced) return false;
  if ((draft.mutatingTapsEmitted ?? 0) > 0) return false;
  if (draft.tapsEmitted > 0) return false;
  return true;
}

function normalizeScope(raw: unknown): AccountScanScope {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'servants' || s === 'servant' || s === 'servant_roster') return 'servants';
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
    typeof obj.entityId === 'number' && Number.isFinite(obj.entityId)
      ? obj.entityId
      : typeof obj.entityId === 'string' && /^\d+$/.test(obj.entityId.trim())
        ? Number(obj.entityId.trim())
        : null;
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

  const readOnlyEnforced = payload.readOnlyEnforced !== false;
  const tapsEmitted =
    typeof payload.tapsEmitted === 'number' && Number.isFinite(payload.tapsEmitted)
      ? Math.max(0, Math.floor(payload.tapsEmitted))
      : 0;
  const navigationTapsEmitted =
    typeof payload.navigationTapsEmitted === 'number' &&
    Number.isFinite(payload.navigationTapsEmitted)
      ? Math.max(0, Math.floor(payload.navigationTapsEmitted))
      : 0;
  const mutatingTapsEmitted =
    typeof payload.mutatingTapsEmitted === 'number' &&
    Number.isFinite(payload.mutatingTapsEmitted)
      ? Math.max(0, Math.floor(payload.mutatingTapsEmitted))
      : readOnlyEnforced && tapsEmitted === 0
        ? 0
        : tapsEmitted;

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
    readOnlyEnforced,
    tapsEmitted,
    navigationTapsEmitted,
    mutatingTapsEmitted,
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
    const ratioHead = cleaned.match(/^(\d+)\s*\/\s*\d+$/);
    if (ratioHead) return Number(ratioHead[1]);
  }
  return null;
}

function parseRatioPair(value: unknown): [number | null, number | null] {
  if (typeof value !== 'string') return [null, null];
  const m = value.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return [null, null];
  return [Number(m[1]), Number(m[2])];
}

function parseSkillTriplet(value: unknown): [number | null, number | null, number | null] {
  if (typeof value !== 'string') return [null, null, null];
  const parts = value.split('/').map((part) => parseOptionalInt(part.trim()));
  return [parts[0] ?? null, parts[1] ?? null, parts[2] ?? null];
}

function parsePercentValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const m = value.trim().match(/([+-]?\d+(?:\.\d+)?)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function inferClassBoardEffectType(text: string): ClassBoardNodeState['effectType'] {
  const s = text.toLowerCase();
  if (/宝具|寶具|np\s*damage|np威力|noble\s*phantasm/.test(s)) return 'np_damage';
  if (/红|紅|buster|猛指令/.test(s)) return 'card_buster';
  if (/蓝|藍|arts|技指令/.test(s)) return 'card_arts';
  if (/绿|綠|quick|迅指令/.test(s)) return 'card_quick';
  if (/暴击星|暴擊星|掉星|出星|star/.test(s)) return 'star_gen';
  if (/np获得|np獲得|np率|np\s*gain/.test(s)) return 'np_gain';
  return 'crit';
}

function normalizeClassBoardKey(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s) return 'unknown';
  if (/saber|剑阶|劍階|剑士|劍士|セイバー|세이버/.test(s)) return 'saber';
  if (/archer|弓阶|弓階|弓兵|アーチャー|아처/.test(s)) return 'archer';
  if (/lancer|枪阶|槍階|枪兵|槍兵|ランサー|랜서/.test(s)) return 'lancer';
  if (/rider|骑阶|騎階|骑兵|騎兵|ライダー|라이더/.test(s)) return 'rider';
  if (/caster|术阶|術階|魔术师|魔術師|キャスター|캐스터/.test(s)) return 'caster';
  if (/assassin|杀阶|殺階|暗匿者|アサシン|어쌔신/.test(s)) return 'assassin';
  if (/berserker|狂阶|狂階|狂战士|狂戰士|バーサーカー|버서커/.test(s)) return 'berserker';
  if (/extra\s*ii|extra_?2|特殊职阶\s*2|特殊職階\s*2|特殊\s*2|エクストラ\s*2/.test(s)) {
    return 'extra2';
  }
  if (/extra\s*i\b|extra_?1|特殊职阶\s*1|特殊職階\s*1|特殊\s*1|エクストラ\s*1/.test(s)) {
    return 'extra1';
  }
  return s
    .replace(/^(?:grand_board|class_board):/, '')
    .replace(/\s+/g, '_');
}

/**
 * Applies user-confirmed `AccountScanDraft` rows (`verifiedRows` + user-approved/edited
 * `pendingReviewRows`) into `AccountSnapshotStore` and refreshes the `AccountSnapshot` artifact.
 *
 * Hard safety invariants:
 * - Refuses writeback if `readOnlyEnforced === false`, `mutatingTapsEmitted > 0`, or unwhitelisted `tapsEmitted > 0`.
 * - Whitelisted menu navigation taps (`navigationTapsEmitted > 0` with `mutatingTapsEmitted === 0`) are permitted.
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
  if (!isAccountScanReadOnlySafe(draft)) {
    return {
      ok: false,
      reason:
        'READ_ONLY_VIOLATION: AccountScan writeback refused because readOnlyEnforced=false, mutatingTapsEmitted>0, or tapsEmitted>0',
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
    const servants: ServantInstanceRecord[] = [];
    for (const { row, manuallyCorrected } of rowsToApply) {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const servantId =
        parseOptionalInt(mergedFields.servantId ?? mergedFields.svtId ?? null) ??
        row.entityId;
      if (servantId === null || servantId <= 0) continue;

      const resolvedName =
        (typeof mergedFields.name === 'string' && mergedFields.name.trim()) ||
        (typeof mergedFields.servantName === 'string' && mergedFields.servantName.trim()) ||
        row.displayName;
      const triplet = parseSkillTriplet(mergedFields.skills);
      const s1 = parseOptionalInt(mergedFields.skill1 ?? mergedFields.s1 ?? null) ?? triplet[0];
      const s2 = parseOptionalInt(mergedFields.skill2 ?? mergedFields.s2 ?? null) ?? triplet[1];
      const s3 = parseOptionalInt(mergedFields.skill3 ?? mergedFields.s3 ?? null) ?? triplet[2];
      servants.push({
        instanceId: `scan_${servantId}_${row.rowKey}`,
        servantId,
        name: resolvedName,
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
      });
    }
    patch.servants = servants;
  } else if (draft.scope === 'class_boards' || draft.scope === 'grand_class_boards') {
    const isGrand = draft.scope === 'grand_class_boards';
    const existingSnap = params.snapshotStore.getOrCreate(scope);
    const existingBoards = isGrand ? existingSnap.grandClassBoards : existingSnap.classBoards;
    const boardsByKey = new Map<string, ClassBoardSnapshot>();

    for (const { row, manuallyCorrected } of rowsToApply) {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const rawBoardKey =
        (typeof mergedFields.boardKey === 'string' && mergedFields.boardKey.trim()) ||
        row.displayName ||
        row.rowKey;
      const boardKey = normalizeClassBoardKey(rawBoardKey);
      const [ratioUnlocked, ratioTotal] = parseRatioPair(mergedFields.ratio);
      const unlocked =
        parseOptionalInt(mergedFields.unlocked ?? null) ?? ratioUnlocked;
      const total = parseOptionalInt(mergedFields.total ?? null) ?? ratioTotal;
      const rowScore = parseOptionalInt(mergedFields.score ?? null);
      const explicitTotalScore =
        parseOptionalInt(mergedFields.visibleTotalScore ?? null) ?? unlocked;
      const grandServantId = parseOptionalInt(mergedFields.grandServantId ?? null);
      const isEffectRow = Boolean(
        (typeof mergedFields.effect === 'string' && mergedFields.effect.trim()) ||
          (typeof mergedFields.value === 'string' && mergedFields.value.trim()) ||
          (typeof mergedFields.detail === 'string' && mergedFields.detail.trim()),
      );

      const priorInBatch = boardsByKey.get(boardKey);
      const existing = priorInBatch ?? existingBoards[boardKey];
      const nodes: ClassBoardNodeState[] = existing?.nodes ? structuredClone(existing.nodes) : [];

      if (isEffectRow) {
        const effectText = `${String(mergedFields.effect ?? '')} ${String(mergedFields.detail ?? '')} ${row.displayName}`;
        const nextNode: ClassBoardNodeState = {
          nodeId: row.rowKey,
          effectType: inferClassBoardEffectType(effectText),
          bonusPercent: parsePercentValue(mergedFields.value ?? mergedFields.score ?? 0),
          status: 'unlocked',
        };
        const existingIdx = nodes.findIndex((n) => n.nodeId === nextNode.nodeId);
        if (existingIdx >= 0) {
          nodes[existingIdx] = nextNode;
        } else {
          nodes.push(nextNode);
        }
      }

      let visibleTotalScore: number | null;
      if (isEffectRow) {
        const candidates = [
          priorInBatch?.visibleTotalScore ?? existing?.visibleTotalScore ?? null,
          explicitTotalScore,
          rowScore,
          nodes.length > 0 ? nodes.length : null,
        ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        visibleTotalScore = candidates.length > 0 ? Math.max(...candidates) : null;
      } else {
        const directScore = explicitTotalScore ?? rowScore;
        if (typeof priorInBatch?.visibleTotalScore === 'number' && directScore !== null) {
          visibleTotalScore = Math.max(priorInBatch.visibleTotalScore, directScore);
        } else {
          visibleTotalScore = directScore ?? priorInBatch?.visibleTotalScore ?? null;
        }
      }

      const hasKnownValue =
        unlocked !== null ||
        total !== null ||
        visibleTotalScore !== null ||
        nodes.length > 0;
      const mergedManuallyCorrected = Boolean(
        manuallyCorrected || priorInBatch?.meta.manuallyCorrected,
      );
      const mergedConfidence = mergedManuallyCorrected
        ? 1
        : priorInBatch
          ? Math.min(priorInBatch.meta.confidence, row.confidence)
          : row.confidence;

      boardsByKey.set(boardKey, {
        boardKind: isGrand ? 'grand' : 'class',
        boardKey,
        ...(grandServantId && grandServantId > 0
          ? { grandServantId }
          : existing?.grandServantId
            ? { grandServantId: existing.grandServantId }
            : {}),
        visibleTotalScore,
        nodes,
        coverage: !hasKnownValue
          ? 'unknown'
          : (visibleTotalScore ?? unlocked) === 0 && nodes.length === 0
            ? 'confirmed_zero'
            : 'confirmed',
        meta: {
          source: 'maa_scan',
          scanBatchId: draft.runId,
          observedAt: draft.capturedAt,
          confidence: mergedConfidence,
          ...(mergedManuallyCorrected ? { manuallyCorrected: true } : {}),
        },
      });
    }

    const boards = [...boardsByKey.values()];
    if (isGrand) {
      patch.grandClassBoards = boards;
    } else {
      patch.classBoards = boards;
    }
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
