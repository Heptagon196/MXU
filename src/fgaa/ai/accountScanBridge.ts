import type { TaskConfig } from '@/types/maa';
import type { RuntimeRun } from '../runtimeEvents';
import { startGameDefaultPackage, startGameLoginNext } from '../taskInterface';
import type {
  AccountSnapshotStore,
  ClassBoardSnapshot,
  CraftEssenceInstanceRecord,
  InventoryItemRecord,
  PartialScanPatch,
  ServantInstanceRecord,
} from './accountSnapshot';
import {
  resolveScannedCraftEssence,
  resolveScannedMaterial,
  resolveScannedServant,
  type AccountScanCatalogIndex,
} from './accountScanResolver';
import type { ClassBoardNodeState } from './verifyBattleTools';
import { ensureAccountSnapshotArtifact } from './accountTools';
import type { ArtifactStore } from './artifactStore';
import type { UserInteractionAnswer } from './interactionTools';
import type { AiRegion, PendingUserInteraction, ProfileScope } from './types';

export type AccountScanScope =
  | 'materials'
  | 'servants'
  | 'craft_essences'
  | 'servant_skills'
  | 'servant_append_skills'
  | 'servant_np'
  | 'servant_bond'
  | 'class_boards'
  | 'grand_class_boards';

export type KotlinAccountScanScope =
  | 'materials'
  | 'servants'
  | 'craft_essences'
  | 'servant_skills'
  | 'servant_append_skills'
  | 'servant_np'
  | 'servant_bond'
  | 'class_board'
  | 'grand_class_board';

export const DEFAULT_ACCOUNT_SCAN_MAX_SCREENS = 80;
export const MAX_ACCOUNT_SCAN_SCREENS = 160;

export const PRIMARY_ACCOUNT_SCAN_SCOPES: readonly AccountScanScope[] = [
  'materials',
  'servants',
  'craft_essences',
  'class_boards',
  'grand_class_boards',
];

export const SERVANT_DEEP_SCAN_SCOPES: readonly AccountScanScope[] = [
  'servant_skills',
  'servant_append_skills',
  'servant_np',
  'servant_bond',
];

const ALL_ACCOUNT_SCAN_SCOPES: readonly AccountScanScope[] = [
  'materials',
  'servants',
  'servant_skills',
  'servant_append_skills',
  'servant_np',
  'servant_bond',
  'craft_essences',
  'class_boards',
  'grand_class_boards',
];

export function isServantAccountScanScope(scope: AccountScanScope): boolean {
  return (
    scope === 'servants' ||
    scope === 'servant_skills' ||
    scope === 'servant_append_skills' ||
    scope === 'servant_np' ||
    scope === 'servant_bond'
  );
}

/**
 * Maps internal AccountScan scope codes (both plural TS and singular Kotlin forms)
 * to localized player-friendly i18n keys under `ai.accountScan.*`.
 */
export function getAccountScanScopeLabelKey(scope: AccountScanScope | string): string {
  switch (String(scope).trim().toLowerCase()) {
    case 'materials':
    case 'inventory_materials':
    case 'items':
      return 'ai.accountScan.scopeMaterials';
    case 'servants':
    case 'servant':
    case 'servant_roster':
      return 'ai.accountScan.scopeServants';
    case 'craft_essences':
    case 'craft_essence':
    case 'craft_essence_list':
    case 'ce':
      return 'ai.accountScan.scopeCraftEssences';
    case 'servant_skills':
    case 'skill_enhance_servants':
    case 'skill_enhance_servant_list':
      return 'ai.accountScan.scopeServantSkills';
    case 'servant_append_skills':
    case 'append_skill_enhance_servants':
    case 'append_skill_enhance_servant_list':
      return 'ai.accountScan.scopeServantAppendSkills';
    case 'servant_np':
    case 'np_enhance_servants':
    case 'np_enhance_servant_list':
      return 'ai.accountScan.scopeServantNp';
    case 'servant_bond':
    case 'servants_bond':
    case 'bond_servants':
    case 'servant_bond_list':
      return 'ai.accountScan.scopeServantBond';
    case 'class_boards':
    case 'class_board':
      return 'ai.accountScan.scopeClassBoards';
    case 'grand_class_boards':
    case 'grand_class_board':
      return 'ai.accountScan.scopeGrandBoards';
    default:
      return 'ai.accountScan.scopeMaterials';
  }
}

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
  restoredFilterState?: boolean;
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

export interface EnrichedAccountScanRowDisplay {
  row: AccountScanRowObservation;
  displayName: string;
  correctedFrom?: string;
  resolvedEntityId: string | number | null;
  boardKey?: string;
  boardKind?: 'class' | 'grand';
  grandServantName?: string;
  isUnidentifiedTile: boolean;
  badges: {
    quantity?: number | null;
    level?: number | null;
    maxLevel?: number | null;
    npLevel?: number | null;
    bondLevel?: number | null;
    skills?: string | null;
    appendSkills?: string | null;
    mlb?: boolean | null;
    locked?: boolean;
    acquiredDate?: string | null;
    ratio?: string | null;
    effectValue?: string | null;
  };
}

const REGION_TO_SERVER: Record<AiRegion, string> = {
  CN: 'Cn',
  JP: 'Jp',
  NA: 'En',
  TW: 'Tw',
  KR: 'Kr',
};

/**
 * Maps frontend scan scopes to Kotlin `MaaAccountScanController` scope strings.
 */
export function normalizeKotlinScanScope(scope: AccountScanScope): KotlinAccountScanScope {
  switch (scope) {
    case 'servants':
      return 'servants';
    case 'craft_essences':
      return 'craft_essences';
    case 'servant_skills':
      return 'servant_skills';
    case 'servant_append_skills':
      return 'servant_append_skills';
    case 'servant_np':
      return 'servant_np';
    case 'servant_bond':
      return 'servant_bond';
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
      maxScreens: Math.max(
        1,
        Math.min(
          MAX_ACCOUNT_SCAN_SCREENS,
          Math.floor(params.maxScreens ?? DEFAULT_ACCOUNT_SCAN_MAX_SCREENS),
        ),
      ),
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
    /(craft_essence|craft_essences|craft\s*essence|概念礼装|概念禮裝|礼装|禮裝|概念礼装一览|概念禮裝一覽|概念礼装一覧|개념예장)/i.test(
      normalized,
    )
  ) {
    out.add('craft_essences');
  }
  if (
    /(servant_append_skills|append_skill|追加技能|附加技能|被动技能|被動技能|アペンドスキル|어펜드)/i.test(
      normalized,
    )
  ) {
    out.add('servant_append_skills');
  }
  if (
    /(servant_skills|skill_enhance|技能强化|技能強化|スキル強化|스킬\s*강화)/i.test(normalized)
  ) {
    out.add('servant_skills');
  }
  if (
    /(servant_np|np_enhance|宝具强化|寶具強化|宝具等级|寶具等級|宝具レベル|보구\s*레벨)/i.test(
      normalized,
    )
  ) {
    out.add('servant_np');
  }
  if (
    /(servant_bond|bond_level|牵绊|牽絆|羁绊|羈絆|絆レベル|인연\s*레벨)/i.test(normalized)
  ) {
    out.add('servant_bond');
  }
  const strippedDeepServant = normalized.replace(
    /servant_append_skills|append_skill|追加技能|附加技能|被动技能|被動技能|servant_skills|skill_enhance|技能强化|技能強化|servant_np|np_enhance|宝具强化|寶具強化|宝具等级|寶具等級|servant_bond|bond_level|牵绊|牽絆|羁绊|羈絆/gi,
    '',
  );
  if (
    /(servant|servants|roster|skill|练度|練度|从者|從者|灵基|靈基|技能|英灵|英靈|サーヴァント|서번트)/i.test(
      strippedDeepServant,
    )
  ) {
    out.add('servants');
  }
  const hasGrandBoard =
    /(grand_class_board|grand_board|grand\s*score|冠位星图|冠位星圖|冠位编制|冠位編制|冠位编队|冠位編隊|冠位|グランドスコア|グランド編成|그랜드\s*스코어)/i.test(
      normalized,
    );
  if (hasGrandBoard) {
    out.add('grand_class_boards');
  }
  const strippedGrand = normalized.replace(
    /冠位星图|冠位星圖|冠位编制|冠位編制|冠位编队|冠位編隊|grand_class_board|grand_board|grand\s*score/gi,
    '',
  );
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
    selected.add('craft_essences');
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
 * - Whitelisted menu navigation & sort-modal taps (`navigationTapsEmitted > 0`) are safe when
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

export function normalizeAccountScanScope(raw: unknown): AccountScanScope {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'servants' || s === 'servant' || s === 'servant_roster') return 'servants';
  if (
    s === 'craft_essences' ||
    s === 'craft_essence' ||
    s === 'craft_essence_list' ||
    s === 'ce'
  ) {
    return 'craft_essences';
  }
  if (
    s === 'servant_skills' ||
    s === 'skill_enhance_servants' ||
    s === 'skill_enhance_servant_list'
  ) {
    return 'servant_skills';
  }
  if (
    s === 'servant_append_skills' ||
    s === 'append_skill_enhance_servants' ||
    s === 'append_skill_enhance_servant_list'
  ) {
    return 'servant_append_skills';
  }
  if (s === 'servant_np' || s === 'np_enhance_servants' || s === 'np_enhance_servant_list') {
    return 'servant_np';
  }
  if (
    s === 'servant_bond' ||
    s === 'servants_bond' ||
    s === 'bond_servants' ||
    s === 'servant_bond_list'
  ) {
    return 'servant_bond';
  }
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
  const restoredFilterState =
    typeof payload.restoredFilterState === 'boolean' ? payload.restoredFilterState : true;

  return {
    draftId: `scan_draft_${meta.runId}`,
    runId: meta.runId,
    profileId: meta.scope.profileId,
    region: normalizeRegion(payload.region, meta.scope.region),
    scope: normalizeAccountScanScope(payload.scope ?? payload.category),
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
    restoredFilterState,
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
    detailsObj.accountScan &&
    typeof detailsObj.accountScan === 'object' &&
    !Array.isArray(detailsObj.accountScan)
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

function parseOptionalBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
  }
  return undefined;
}

function parseRatioPair(value: unknown): [number | null, number | null] {
  if (typeof value !== 'string') return [null, null];
  const m = value.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return [null, null];
  return [Number(m[1]), Number(m[2])];
}

function parseSkillSlotToken(token: string | undefined): number | null {
  const t = (token ?? '').trim();
  if (!t || t === '?') return null;
  // Literal '-' on FGO skill/append lists means confirmed locked/unopened (level 0), distinct from null (unobserved).
  if (t === '-' || t === '—' || t === '－') return 0;
  return parseOptionalInt(t);
}

function parseSkillTriplet(value: unknown): [number | null, number | null, number | null] {
  if (typeof value !== 'string' || !value.trim()) return [null, null, null];
  const parts = value.split('/');
  if (parts.length < 3) return [null, null, null];
  return [
    parseSkillSlotToken(parts[0]),
    parseSkillSlotToken(parts[1]),
    parseSkillSlotToken(parts[2]),
  ];
}

function parseAppendQuintuplet(
  value: unknown,
): [number | null, number | null, number | null, number | null, number | null] {
  if (typeof value !== 'string' || !value.trim()) return [null, null, null, null, null];
  const parts = value.split('/');
  if (parts.length < 3) return [null, null, null, null, null];
  return [
    parseSkillSlotToken(parts[0]),
    parseSkillSlotToken(parts[1]),
    parseSkillSlotToken(parts[2]),
    parseSkillSlotToken(parts[3]),
    parseSkillSlotToken(parts[4]),
  ];
}

function parseSingleSkillField(value: unknown): number | null {
  if (typeof value === 'string') return parseSkillSlotToken(value);
  return parseOptionalInt(value);
}

function formatSlashLevels(levels: ReadonlyArray<number | null>): string | null {
  if (!levels.some((v) => v !== null)) return null;
  return levels.map((v) => (v === null ? '?' : v === 0 ? '-' : String(v))).join('/');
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

function extractNumericIdFromPrefixedText(raw: string, prefixPattern: RegExp): number | null {
  const m = raw.match(prefixPattern);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function isPlaceholderRowName(name: string): boolean {
  return /^(?:servant_tile_|svt_tile_|ce_tile_|material_cell_|servant_s\d+_r\d+|ce_s\d+_r\d+)/i.test(
    name.trim(),
  );
}

function inferClassBoardEffectType(text: string): ClassBoardNodeState['effectType'] {
  const s = text.toLowerCase();
  if (/宝具|寶具|np\s*damage|np威力|noble\s*phantasm/.test(s)) return 'np_damage';
  if (/红|紅|力指令|buster|猛指令/.test(s)) return 'card_buster';
  if (/蓝|藍|技指令|arts/.test(s)) return 'card_arts';
  if (/绿|綠|迅指令|quick/.test(s)) return 'card_quick';
  if (/暴击星|暴擊星|掉星|出星|star/.test(s)) return 'star_gen';
  if (/np获得|np獲得|np率|np\s*gain|获得宝具值|獲得寶具值/.test(s)) return 'np_gain';
  return 'crit';
}

export function normalizeClassBoardKey(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s) return 'unknown';
  if (/saber|剑阶|劍階|剑士|劍士|セイバー|세이버/.test(s)) return 'saber';
  if (/archer|弓阶|弓階|弓兵|アーチャー|아처/.test(s)) return 'archer';
  if (/lancer|枪阶|槍階|枪兵|槍兵|ランサー|랜서/.test(s)) return 'lancer';
  if (/rider|骑阶|騎階|骑兵|騎兵|ライダー|라이더/.test(s)) return 'rider';
  if (/caster|术阶|術階|魔术师|魔術師|キャスター|캐스터/.test(s)) return 'caster';
  if (/assassin|杀阶|殺階|暗匿者|アサシン|어쌔신/.test(s)) return 'assassin';
  if (/berserker|狂阶|狂階|狂战士|狂戰士|バーサーカー|버서커/.test(s)) return 'berserker';
  if (
    /extra\s*ii|extra_?2|特殊职阶\s*2|特殊職階\s*2|特殊\s*2|エクストラ\s*2|越兽|越獸|降临者|降臨者|他人格|伪装者|偽裝者|外星|beast|foreigner|alterego|pretender/.test(
      s,
    )
  ) {
    return 'extra2';
  }
  if (
    /extra\s*i\b|extra_?1|特殊职阶\s*1|特殊職階\s*1|特殊\s*1|エクストラ\s*1|身披角色者|裁定者|复仇者|復仇者|月之癌|盾兵|shielder|ruler|avenger|mooncancer/.test(
      s,
    )
  ) {
    return 'extra1';
  }
  return s
    .replace(/^(?:grand_board|class_board):/, '')
    .replace(/\s+/g, '_');
}

function extractServantId(
  row: AccountScanRowObservation,
  mergedFields: Record<string, string | number | boolean | null>,
): number | null {
  return (
    parseOptionalInt(mergedFields.servantId ?? mergedFields.svtId ?? null) ??
    row.entityId ??
    extractNumericIdFromPrefixedText(row.rowKey, /(?:^|:)svt_?(\d{4,8})(?::|#|$)/i)
  );
}

function extractCeId(
  row: AccountScanRowObservation,
  mergedFields: Record<string, string | number | boolean | null>,
): number | null {
  return (
    parseOptionalInt(mergedFields.ceId ?? mergedFields.craftEssenceId ?? null) ??
    row.entityId ??
    extractNumericIdFromPrefixedText(row.rowKey, /(?:^|:)ce_?(\d{4,8})(?::|#|$)/i)
  );
}

/**
 * Resolves a single scanned row into localized player-friendly display metadata
 * (localized Chaldea names, auto-corrected OCR material hints, and crisp field badges)
 * for preview in `AccountScanReviewCard`.
 */
export function resolveAccountScanRowForDisplay(params: {
  scope: AccountScanScope;
  row: AccountScanRowObservation;
  wikiIndex?: AccountScanCatalogIndex | null;
  language?: string | null;
}): EnrichedAccountScanRowDisplay {
  const { scope, row, wikiIndex, language } = params;
  const f = (row.fields && typeof row.fields === 'object' ? row.fields : {}) as Record<
    string,
    string | number | boolean | null
  >;
  const legacyRow = row as unknown as { name?: string; quantity?: number };
  const baseDisplayName = row.displayName || legacyRow.name || row.rowKey;

  if (scope === 'materials') {
    const qty = parseOptionalInt(
      f.quantity ?? f.count ?? f.owned ?? legacyRow.quantity ?? null,
    );
    const resolved = resolveScannedMaterial({
      rawName: (typeof f.name === 'string' && f.name.trim()) || baseDisplayName,
      rawEntityId: (f.itemId as string | number | null | undefined) ?? row.entityId,
      wikiIndex,
      language,
    });
    const isUnidentifiedTile = !resolved && row.entityId === null && isPlaceholderRowName(baseDisplayName);
    return {
      row,
      displayName: resolved?.displayName ?? baseDisplayName,
      correctedFrom:
        resolved?.correctedFrom && resolved.correctedFrom !== resolved.displayName
          ? resolved.correctedFrom
          : undefined,
      resolvedEntityId: resolved?.itemId ?? row.entityId ?? row.rowKey,
      isUnidentifiedTile,
      badges: { quantity: qty },
    };
  }

  if (isServantAccountScanScope(scope)) {
    const rawId = extractServantId(row, f);
    const rawName =
      (typeof f.name === 'string' && f.name.trim()) ||
      (typeof f.servantName === 'string' && f.servantName.trim()) ||
      baseDisplayName;
    const resolved = resolveScannedServant({
      servantId: rawId,
      rawName: isPlaceholderRowName(rawName) ? null : rawName,
      wikiIndex,
      language,
    });
    const servantId = resolved?.servantId ?? rawId;
    const level = parseOptionalInt(f.level ?? f.lv ?? null);
    const maxLevel = parseOptionalInt(f.maxLevel ?? f.maxLv ?? null);
    const npLevel = parseOptionalInt(f.npLevel ?? f.np ?? null);
    const bondLevel = parseOptionalInt(f.bondLevel ?? f.bond ?? null);
    const triplet = parseSkillTriplet(f.skills);
    const skills: [number | null, number | null, number | null] = [
      parseSingleSkillField(f.skill1 ?? f.s1 ?? null) ?? triplet[0],
      parseSingleSkillField(f.skill2 ?? f.s2 ?? null) ?? triplet[1],
      parseSingleSkillField(f.skill3 ?? f.s3 ?? null) ?? triplet[2],
    ];
    const appendTuple = parseAppendQuintuplet(f.appendSkills);
    const appendSkills: [number | null, number | null, number | null, number | null, number | null] = [
      parseSingleSkillField(f.append1 ?? f.a1 ?? null) ?? appendTuple[0],
      parseSingleSkillField(f.append2 ?? f.a2 ?? null) ?? appendTuple[1],
      parseSingleSkillField(f.append3 ?? f.a3 ?? null) ?? appendTuple[2],
      parseSingleSkillField(f.append4 ?? f.a4 ?? null) ?? appendTuple[3],
      parseSingleSkillField(f.append5 ?? f.a5 ?? null) ?? appendTuple[4],
    ];
    const locked = parseOptionalBool(f.locked);
    const isUnidentifiedTile =
      (servantId === null || servantId <= 0) && isPlaceholderRowName(rawName);
    return {
      row,
      displayName: resolved?.displayName ?? rawName,
      resolvedEntityId: servantId,
      isUnidentifiedTile,
      badges: {
        level,
        maxLevel,
        npLevel,
        bondLevel,
        skills: formatSlashLevels(skills),
        appendSkills: formatSlashLevels(appendSkills),
        locked,
      },
    };
  }

  if (scope === 'craft_essences') {
    const rawId = extractCeId(row, f);
    const rawName =
      (typeof f.name === 'string' && f.name.trim()) ||
      (typeof f.ceName === 'string' && f.ceName.trim()) ||
      baseDisplayName;
    const resolved = resolveScannedCraftEssence({
      ceId: rawId,
      rawName: isPlaceholderRowName(rawName) ? null : rawName,
      wikiIndex,
      language,
    });
    const ceId = resolved?.ceId ?? rawId;
    const level = parseOptionalInt(f.level ?? f.lv ?? null);
    const maxLevel = parseOptionalInt(f.maxLevel ?? f.maxLv ?? null);
    const mlb = parseOptionalBool(f.mlb) ?? null;
    const locked = parseOptionalBool(f.locked);
    const acquiredDate =
      typeof f.acquiredDate === 'string' && f.acquiredDate.trim() ? f.acquiredDate.trim() : null;
    const isUnidentifiedTile = (ceId === null || ceId <= 0) && isPlaceholderRowName(rawName);
    return {
      row,
      displayName: resolved?.displayName ?? rawName,
      resolvedEntityId: ceId,
      isUnidentifiedTile,
      badges: {
        level,
        maxLevel,
        mlb,
        locked,
        acquiredDate,
      },
    };
  }

  // Class boards & Grand class boards
  const rawBoardKey =
    (typeof f.boardKey === 'string' && f.boardKey.trim()) || baseDisplayName || row.rowKey;
  const boardKey = normalizeClassBoardKey(rawBoardKey);
  const boardKind: 'class' | 'grand' =
    f.boardKind === 'grand'
      ? 'grand'
      : f.boardKind === 'class'
        ? 'class'
        : scope === 'grand_class_boards'
          ? 'grand'
          : 'class';
  const grandServantId = parseOptionalInt(f.grandServantId ?? null);
  const resolvedGrandSvt = resolveScannedServant({
    servantId: grandServantId,
    rawName: typeof f.grandServantName === 'string' ? f.grandServantName : null,
    wikiIndex,
    language,
  });
  const grandServantName =
    resolvedGrandSvt?.displayName ??
    (typeof f.grandServantName === 'string' && f.grandServantName.trim()
      ? f.grandServantName.trim()
      : undefined);
  const ratio = typeof f.ratio === 'string' && f.ratio.trim() ? f.ratio.trim() : null;
  const effectValue =
    typeof f.value === 'string' && f.value.trim()
      ? f.value.trim()
      : f.unlocked !== undefined && f.total !== undefined
        ? `${f.unlocked}/${f.total}`
        : null;
  const level = parseOptionalInt(f.level ?? null);
  const appendTuple = parseAppendQuintuplet(f.appendSkills);
  return {
    row,
    displayName:
      typeof f.effect === 'string' && f.effect.trim()
        ? f.effect.trim()
        : grandServantName ?? baseDisplayName,
    resolvedEntityId: grandServantId ?? boardKey,
    boardKey,
    boardKind,
    grandServantName,
    isUnidentifiedTile: false,
    badges: {
      level,
      appendSkills: formatSlashLevels(appendTuple),
      ratio,
      effectValue,
    },
  };
}

interface IncomingServantCandidate {
  defaultInstanceId: string;
  record: Omit<ServantInstanceRecord, 'instanceId'>;
}

function scoreServantCopyPair(
  incoming: Omit<ServantInstanceRecord, 'instanceId'>,
  existing: ServantInstanceRecord,
): number {
  let score = 0;
  if (incoming.level !== null && existing.level !== null) {
    if (incoming.level === existing.level) score += 100;
    else score -= Math.min(50, Math.abs(incoming.level - existing.level));
  }
  if (
    incoming.maxLevel !== undefined &&
    incoming.maxLevel !== null &&
    existing.maxLevel !== undefined &&
    existing.maxLevel !== null
  ) {
    score += incoming.maxLevel === existing.maxLevel ? 30 : -10;
  }
  if (incoming.locked !== undefined && existing.locked !== undefined) {
    score += incoming.locked === existing.locked ? 20 : -15;
  }
  if (incoming.npLevel !== null && existing.npLevel !== null) {
    score += incoming.npLevel === existing.npLevel ? 40 : -25;
  }
  if (
    incoming.bondLevel !== undefined &&
    incoming.bondLevel !== null &&
    existing.bondLevel !== undefined &&
    existing.bondLevel !== null
  ) {
    score += incoming.bondLevel === existing.bondLevel ? 15 : -10;
  }
  if (
    incoming.ascension !== undefined &&
    incoming.ascension !== null &&
    existing.ascension !== undefined &&
    existing.ascension !== null
  ) {
    score += incoming.ascension === existing.ascension ? 15 : -5;
  }
  for (let i = 0; i < 3; i++) {
    if (incoming.skills[i] !== null && existing.skills[i] !== null) {
      score += incoming.skills[i] === existing.skills[i] ? 10 : -5;
    }
  }
  for (let i = 0; i < 5; i++) {
    if (incoming.appendSkills[i] !== null && existing.appendSkills[i] !== null) {
      score += incoming.appendSkills[i] === existing.appendSkills[i] ? 5 : -3;
    }
  }
  return score;
}

/**
 * Matches incoming servant scan rows in a single batch one-to-one against existing
 * copies of the same `servantId` in `existingServants`.
 * - Multi-pass scans (Roster + Skill Enhance + Append + NP + Bond) merge onto the same owned copy.
 * - Genuine duplicate copies in the same batch always receive distinct `instanceId`s.
 */
function assignServantInstanceIds(
  candidates: IncomingServantCandidate[],
  existingServants: Record<string, ServantInstanceRecord>,
): ServantInstanceRecord[] {
  const result = new Array<ServantInstanceRecord>(candidates.length);
  const claimedExistingIds = new Set<string>();
  const remainingByServantId = new Map<number, number[]>();

  // Pass 1: Exact `instanceId` match takes priority
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (existingServants[c.defaultInstanceId] && !claimedExistingIds.has(c.defaultInstanceId)) {
      claimedExistingIds.add(c.defaultInstanceId);
      result[i] = { ...c.record, instanceId: c.defaultInstanceId };
    } else {
      const list = remainingByServantId.get(c.record.servantId) ?? [];
      list.push(i);
      remainingByServantId.set(c.record.servantId, list);
    }
  }

  // Pass 2: One-to-one greedy best-score matching per servantId
  for (const [servantId, incIndices] of remainingByServantId.entries()) {
    const pool = Object.values(existingServants).filter(
      (ex) => ex.servantId === servantId && !claimedExistingIds.has(ex.instanceId),
    );
    if (pool.length > 0) {
      const pairs: Array<{ incIdx: number; exId: string; score: number }> = [];
      for (const incIdx of incIndices) {
        const inc = candidates[incIdx].record;
        for (const ex of pool) {
          pairs.push({
            incIdx,
            exId: ex.instanceId,
            score: scoreServantCopyPair(inc, ex),
          });
        }
      }
      pairs.sort((a, b) => b.score - a.score);
      const matchedInc = new Set<number>();
      for (const pair of pairs) {
        if (matchedInc.has(pair.incIdx) || claimedExistingIds.has(pair.exId)) continue;
        matchedInc.add(pair.incIdx);
        claimedExistingIds.add(pair.exId);
        result[pair.incIdx] = {
          ...candidates[pair.incIdx].record,
          instanceId: pair.exId,
        };
      }
    }

    // Any extra new copies beyond existing count receive fresh distinct instanceIds
    for (const incIdx of incIndices) {
      if (result[incIdx]) continue;
      const c = candidates[incIdx];
      let targetId = c.defaultInstanceId;
      let suffix = 1;
      while (claimedExistingIds.has(targetId)) {
        targetId = `${c.defaultInstanceId}_copy_${suffix++}`;
      }
      claimedExistingIds.add(targetId);
      result[incIdx] = { ...c.record, instanceId: targetId };
    }
  }

  return result;
}

interface IncomingCeCandidate {
  defaultInstanceId: string;
  record: Omit<CraftEssenceInstanceRecord, 'instanceId'>;
}

function scoreCeCopyPair(
  incoming: Omit<CraftEssenceInstanceRecord, 'instanceId'>,
  existing: CraftEssenceInstanceRecord,
): number {
  let score = 0;
  if (incoming.mlb !== null && existing.mlb !== null) {
    score += incoming.mlb === existing.mlb ? 60 : -40;
  }
  if (incoming.level !== null && existing.level !== null) {
    if (incoming.level === existing.level) score += 100;
    else score -= Math.min(50, Math.abs(incoming.level - existing.level));
  }
  if (incoming.locked !== undefined && existing.locked !== undefined) {
    score += incoming.locked === existing.locked ? 20 : -15;
  }
  return score;
}

function assignCeInstanceIds(
  candidates: IncomingCeCandidate[],
  existingCes: Record<string, CraftEssenceInstanceRecord>,
): CraftEssenceInstanceRecord[] {
  const result = new Array<CraftEssenceInstanceRecord>(candidates.length);
  const claimedExistingIds = new Set<string>();
  const remainingByCeId = new Map<number, number[]>();

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (existingCes[c.defaultInstanceId] && !claimedExistingIds.has(c.defaultInstanceId)) {
      claimedExistingIds.add(c.defaultInstanceId);
      result[i] = { ...c.record, instanceId: c.defaultInstanceId };
    } else {
      const list = remainingByCeId.get(c.record.ceId) ?? [];
      list.push(i);
      remainingByCeId.set(c.record.ceId, list);
    }
  }

  for (const [ceId, incIndices] of remainingByCeId.entries()) {
    const pool = Object.values(existingCes).filter(
      (ex) => ex.ceId === ceId && !claimedExistingIds.has(ex.instanceId),
    );
    if (pool.length > 0) {
      const pairs: Array<{ incIdx: number; exId: string; score: number }> = [];
      for (const incIdx of incIndices) {
        const inc = candidates[incIdx].record;
        for (const ex of pool) {
          pairs.push({
            incIdx,
            exId: ex.instanceId,
            score: scoreCeCopyPair(inc, ex),
          });
        }
      }
      pairs.sort((a, b) => b.score - a.score);
      const matchedInc = new Set<number>();
      for (const pair of pairs) {
        if (matchedInc.has(pair.incIdx) || claimedExistingIds.has(pair.exId)) continue;
        matchedInc.add(pair.incIdx);
        claimedExistingIds.add(pair.exId);
        result[pair.incIdx] = {
          ...candidates[pair.incIdx].record,
          instanceId: pair.exId,
        };
      }
    }

    for (const incIdx of incIndices) {
      if (result[incIdx]) continue;
      const c = candidates[incIdx];
      let targetId = c.defaultInstanceId;
      let suffix = 1;
      while (claimedExistingIds.has(targetId)) {
        targetId = `${c.defaultInstanceId}_copy_${suffix++}`;
      }
      claimedExistingIds.add(targetId);
      result[incIdx] = { ...c.record, instanceId: targetId };
    }
  }

  return result;
}

/**
 * Applies user-confirmed `AccountScanDraft` rows (`verifiedRows` + user-approved/edited
 * `pendingReviewRows`) into `AccountSnapshotStore` and refreshes the `AccountSnapshot` artifact.
 *
 * Hard safety invariants:
 * - Refuses writeback if `readOnlyEnforced === false`, `mutatingTapsEmitted > 0`, or unwhitelisted `tapsEmitted > 0`.
 * - Whitelisted menu navigation & sort-modal taps (`navigationTapsEmitted > 0` with `mutatingTapsEmitted === 0`) are permitted.
 * - Unknown / unparsed numeric values remain `null` (`unknown`) and are NEVER coerced to `0`.
 */
export function applyAccountScanWriteback(params: {
  snapshotStore: AccountSnapshotStore;
  artifacts?: ArtifactStore;
  scope: ProfileScope;
  draft: AccountScanDraft;
  acceptedPendingRowKeys?: readonly string[];
  editedFieldsByRowKey?: Record<string, Record<string, string | number | boolean | null>>;
  wikiIndex?: AccountScanCatalogIndex | null;
  language?: string | null;
}): AccountScanWritebackResult {
  const { draft, scope, wikiIndex, language } = params;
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

  const existingSnap = params.snapshotStore.getOrCreate(scope);
  const patch: PartialScanPatch = {
    scanBatchId: draft.runId,
    observedAt: draft.capturedAt,
    source: 'maa_scan',
  };

  if (draft.scope === 'materials') {
    const byItemId = new Map<string, InventoryItemRecord>();
    for (const { row, manuallyCorrected } of rowsToApply) {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const qty = parseOptionalInt(
        mergedFields.quantity ?? mergedFields.count ?? mergedFields.owned ?? null,
      );
      const rawName =
        (typeof mergedFields.name === 'string' && mergedFields.name.trim()) || row.displayName;
      const resolved = resolveScannedMaterial({
        rawName,
        rawEntityId: (mergedFields.itemId as string | number | null | undefined) ?? row.entityId,
        wikiIndex,
        language,
      });
      const itemId =
        resolved?.itemId ?? (row.entityId !== null ? String(row.entityId) : row.rowKey);
      const resolvedName = resolved?.displayName ?? rawName;
      const nextRec: InventoryItemRecord = {
        itemId,
        name: resolvedName,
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
      const prev = byItemId.get(itemId);
      if (
        !prev ||
        nextRec.meta.manuallyCorrected ||
        (!prev.meta.manuallyCorrected && nextRec.meta.confidence >= prev.meta.confidence)
      ) {
        byItemId.set(itemId, nextRec);
      }
    }
    patch.inventory = [...byItemId.values()];
  } else if (isServantAccountScanScope(draft.scope)) {
    const candidates: IncomingServantCandidate[] = [];
    for (const { row, manuallyCorrected } of rowsToApply) {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const rawName =
        (typeof mergedFields.name === 'string' && mergedFields.name.trim()) ||
        (typeof mergedFields.servantName === 'string' && mergedFields.servantName.trim()) ||
        row.displayName;
      const rawId = extractServantId(row, mergedFields);
      const resolved = resolveScannedServant({
        servantId: rawId,
        rawName: isPlaceholderRowName(rawName) ? null : rawName,
        wikiIndex,
        language,
      });
      const servantId = resolved?.servantId ?? rawId;
      if (servantId === null || servantId <= 0) continue;

      const resolvedName = resolved?.displayName ?? rawName;
      const triplet = parseSkillTriplet(mergedFields.skills);
      const s1 = parseSingleSkillField(mergedFields.skill1 ?? mergedFields.s1 ?? null) ?? triplet[0];
      const s2 = parseSingleSkillField(mergedFields.skill2 ?? mergedFields.s2 ?? null) ?? triplet[1];
      const s3 = parseSingleSkillField(mergedFields.skill3 ?? mergedFields.s3 ?? null) ?? triplet[2];
      const appendTuple = parseAppendQuintuplet(mergedFields.appendSkills);
      const a1 = parseSingleSkillField(mergedFields.append1 ?? mergedFields.a1 ?? null) ?? appendTuple[0];
      const a2 = parseSingleSkillField(mergedFields.append2 ?? mergedFields.a2 ?? null) ?? appendTuple[1];
      const a3 = parseSingleSkillField(mergedFields.append3 ?? mergedFields.a3 ?? null) ?? appendTuple[2];
      const a4 = parseSingleSkillField(mergedFields.append4 ?? mergedFields.a4 ?? null) ?? appendTuple[3];
      const a5 = parseSingleSkillField(mergedFields.append5 ?? mergedFields.a5 ?? null) ?? appendTuple[4];
      const maxLevel = parseOptionalInt(mergedFields.maxLevel ?? mergedFields.maxLv ?? null);
      const ascension = parseOptionalInt(mergedFields.ascension ?? null);
      const bondLevel = parseOptionalInt(mergedFields.bondLevel ?? mergedFields.bond ?? null);
      const locked = parseOptionalBool(mergedFields.locked);
      const isGrand = parseOptionalBool(mergedFields.isGrand);

      candidates.push({
        defaultInstanceId: `scan_${servantId}_${row.rowKey}`,
        record: {
          servantId,
          name: resolvedName,
          level: parseOptionalInt(mergedFields.level ?? mergedFields.lv ?? null),
          ...(maxLevel !== null ? { maxLevel } : {}),
          ...(ascension !== null ? { ascension } : {}),
          npLevel: parseOptionalInt(mergedFields.npLevel ?? mergedFields.np ?? null),
          ...(bondLevel !== null ? { bondLevel } : {}),
          skills: [s1, s2, s3],
          appendSkills: [a1, a2, a3, a4, a5],
          ...(locked !== undefined ? { locked } : {}),
          ...(isGrand !== undefined ? { isGrand } : {}),
          meta: {
            source: 'maa_scan',
            scanBatchId: draft.runId,
            observedAt: draft.capturedAt,
            confidence: manuallyCorrected ? 1 : row.confidence,
            ...(manuallyCorrected ? { manuallyCorrected: true } : {}),
          },
        },
      });
    }
    patch.servants = assignServantInstanceIds(candidates, existingSnap.servants);
    if (
      draft.scope === 'servant_skills' ||
      draft.scope === 'servant_append_skills' ||
      draft.scope === 'servant_np'
    ) {
      patch.fromSkillEnhanceListOnly = true;
    }
  } else if (draft.scope === 'craft_essences') {
    const candidates: IncomingCeCandidate[] = [];
    for (const { row, manuallyCorrected } of rowsToApply) {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const rawName =
        (typeof mergedFields.name === 'string' && mergedFields.name.trim()) ||
        (typeof mergedFields.ceName === 'string' && mergedFields.ceName.trim()) ||
        row.displayName;
      const rawId = extractCeId(row, mergedFields);
      const resolved = resolveScannedCraftEssence({
        ceId: rawId,
        rawName: isPlaceholderRowName(rawName) ? null : rawName,
        wikiIndex,
        language,
      });
      const ceId = resolved?.ceId ?? rawId;
      if (ceId === null || ceId <= 0) continue;

      const resolvedName = resolved?.displayName ?? rawName;
      const level = parseOptionalInt(mergedFields.level ?? mergedFields.lv ?? null);
      const maxLevel = parseOptionalInt(mergedFields.maxLevel ?? mergedFields.maxLv ?? null);
      const mlb = parseOptionalBool(mergedFields.mlb) ?? null;
      const locked = parseOptionalBool(mergedFields.locked);
      const count = Math.max(1, parseOptionalInt(mergedFields.count ?? null) ?? 1);

      candidates.push({
        defaultInstanceId: `scan_ce_${ceId}_${row.rowKey}`,
        record: {
          ceId,
          name: resolvedName,
          level,
          ...(maxLevel !== null ? { maxLevel } : {}),
          mlb,
          count,
          ...(locked !== undefined ? { locked } : {}),
          meta: {
            source: 'maa_scan',
            scanBatchId: draft.runId,
            observedAt: draft.capturedAt,
            confidence: manuallyCorrected ? 1 : row.confidence,
            ...(manuallyCorrected ? { manuallyCorrected: true } : {}),
          },
        },
      });
    }
    patch.craftEssences = assignCeInstanceIds(candidates, existingSnap.craftEssences);
  } else if (draft.scope === 'class_boards' || draft.scope === 'grand_class_boards') {
    const classBoardsByKey = new Map<string, ClassBoardSnapshot>();
    const grandBoardsByKey = new Map<string, ClassBoardSnapshot>();

    for (const { row, manuallyCorrected } of rowsToApply) {
      const mergedFields = {
        ...row.fields,
        ...(params.editedFieldsByRowKey?.[row.rowKey] ?? {}),
      };
      const rowBoardKind: 'class' | 'grand' =
        mergedFields.boardKind === 'grand'
          ? 'grand'
          : mergedFields.boardKind === 'class'
            ? 'class'
            : draft.scope === 'grand_class_boards'
              ? 'grand'
              : 'class';
      const isGrand = rowBoardKind === 'grand';
      const existingBoards = isGrand ? existingSnap.grandClassBoards : existingSnap.classBoards;
      const boardsByKey = isGrand ? grandBoardsByKey : classBoardsByKey;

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
      const grandServantLevel = parseOptionalInt(mergedFields.level ?? null);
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
          status: 'enhanced',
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
          visibleTotalScore =
            directScore ?? priorInBatch?.visibleTotalScore ?? existing?.visibleTotalScore ?? null;
        }
      }

      const mergedUnlockedCount = unlocked ?? priorInBatch?.unlockedCount ?? existing?.unlockedCount;
      const mergedTotalCount = total ?? priorInBatch?.totalCount ?? existing?.totalCount;
      const mergedGrandServantId =
        grandServantId && grandServantId > 0
          ? grandServantId
          : (priorInBatch?.grandServantId ?? existing?.grandServantId);
      const mergedGrandServantLevel =
        grandServantLevel !== null
          ? grandServantLevel
          : (priorInBatch?.grandServantLevel ?? existing?.grandServantLevel);

      const hasKnownValue =
        unlocked !== null ||
        total !== null ||
        visibleTotalScore !== null ||
        nodes.length > 0 ||
        Boolean(mergedGrandServantId);
      const mergedManuallyCorrected = Boolean(
        manuallyCorrected || priorInBatch?.meta.manuallyCorrected,
      );
      const mergedConfidence = mergedManuallyCorrected
        ? 1
        : priorInBatch
          ? Math.min(priorInBatch.meta.confidence, row.confidence)
          : row.confidence;

      boardsByKey.set(boardKey, {
        boardKind: rowBoardKind,
        boardKey,
        ...(mergedGrandServantId && mergedGrandServantId > 0
          ? { grandServantId: mergedGrandServantId }
          : {}),
        ...(mergedGrandServantLevel !== undefined && mergedGrandServantLevel !== null
          ? { grandServantLevel: mergedGrandServantLevel }
          : {}),
        visibleTotalScore,
        ...(mergedUnlockedCount !== undefined && mergedUnlockedCount !== null
          ? { unlockedCount: mergedUnlockedCount }
          : {}),
        ...(mergedTotalCount !== undefined && mergedTotalCount !== null
          ? { totalCount: mergedTotalCount }
          : {}),
        nodes,
        coverage: !hasKnownValue
          ? 'unknown'
          : (visibleTotalScore ?? unlocked) === 0 && nodes.length === 0 && !mergedGrandServantId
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

    if (classBoardsByKey.size > 0) {
      patch.classBoards = [...classBoardsByKey.values()];
    }
    if (grandBoardsByKey.size > 0) {
      patch.grandClassBoards = [...grandBoardsByKey.values()];
    }
  }

  const snap = params.snapshotStore.mergePartialScan(scope, patch);
  const artifactRef = params.artifacts
    ? ensureAccountSnapshotArtifact(
        params.snapshotStore,
        params.artifacts,
        scope,
        'account_scan_writeback',
      ).refId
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
    wikiIndex?: AccountScanCatalogIndex | null;
    language?: string | null;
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
      wikiIndex: params.wikiIndex,
      language: params.language,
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

export {
  resolveScannedMaterial,
  resolveScannedServant,
  resolveScannedCraftEssence,
  type AccountScanCatalogIndex,
  type ResolvedMaterialMatch,
  type ResolvedServantMatch,
  type ResolvedCraftEssenceMatch,
} from './accountScanResolver';
