import { validateFga, type FgaConfig } from '../battleLibrary';
import { readChaldeaConfig } from '../chaldeaConfig';
import {
  readConditionalBattlePlan,
  type ConditionalBattlePlan,
  type ConditionalInstruction,
} from '../conditionalBattle';
import { emptyFormation, validFormation, type Formation, type FormationSlot } from '../formation';
import { readPartyEditorConfig, type PartyEditorConfig } from '../partyEditorConfig';
import type { BattleInputBundle } from '../laplace/types';
import type {
  ClassBoardSnapshot,
  ProfileAccountSnapshot,
  ServantInstanceRecord,
} from '../ai/accountSnapshot';
import { RUNTIME_CAPABILITY_MANIFEST_VERSION } from '../stress/capabilities';
import { sha256HexSync, stableJsonStringify } from '../stress/reportStore';
import { BatchStressRunner, type StressRunOptions } from '../stress/runner';
import type {
  StressPlanInput,
  StressReport,
  StressTestConfig,
  StressTestProfile,
} from '../stress/types';
import type { RunTelemetrySummary, TelemetryServer } from '../telemetry/types';
import {
  buildSanitizedUgcTelemetrySummary,
  sanitizePartyForSharing,
  sanitizeTelemetrySummary,
  sanitizeVerificationMeta,
} from './partySanitizer';
import type {
  LocalVerificationStatus,
  LocalVerificationVerdict,
  PublishVerificationGateResult,
  UgcAssumedRequirements,
  UgcSimulationProof,
  UgcTelemetrySummary,
  UgcVerificationMeta,
  UgcVerificationProfile,
} from './types';

// ============================================================================
// Profile & Formatting Helpers
// ============================================================================

export function stressProfileToUgcProfile(profile: StressTestProfile): UgcVerificationProfile {
  if (profile === 'exhaustive') return 'exhaustive_0.9';
  if (profile === 'standard') return 'standard_0.9';
  return 'fast_0.9';
}

export function ugcProfileToStressProfile(profile: UgcVerificationProfile): StressTestProfile {
  if (profile === 'exhaustive_0.9') return 'exhaustive';
  if (profile === 'standard_0.9') return 'standard';
  return 'fast';
}

function roundRate4(val: number): number {
  return Math.round(Math.min(1, Math.max(0, val)) * 10000) / 10000;
}

function isRunTelemetrySummary(
  val: RunTelemetrySummary | UgcTelemetrySummary | null | undefined,
): val is RunTelemetrySummary {
  return Boolean(val && typeof val === 'object' && 'completedCount' in val && 'medianDurationMs' in val);
}

function resolveSanitizedTelemetry(
  telemetry: RunTelemetrySummary | UgcTelemetrySummary | null | undefined,
  fallbackServer?: TelemetryServer,
): UgcTelemetrySummary | null {
  if (!telemetry) return null;
  if (isRunTelemetrySummary(telemetry)) {
    return buildSanitizedUgcTelemetrySummary(telemetry, fallbackServer);
  }
  return sanitizeTelemetrySummary(telemetry);
}

function inferServerFromConfig(config: FgaConfig): TelemetryServer | undefined {
  const chaldea = readChaldeaConfig(config);
  const reg = chaldea.kind === 'ready' ? chaldea.value.region : null;
  if (reg === 'cn') return 'CN';
  if (reg === 'jp') return 'JP';
  if (reg === 'na') return 'NA';
  if (reg === 'tw') return 'TW';
  if (reg === 'kr') return 'KR';
  const raw = String(config.battle_config_server ?? '').toLowerCase();
  if (raw.startsWith('cn')) return 'CN';
  if (raw.startsWith('jp')) return 'JP';
  if (raw.startsWith('en') || raw.startsWith('na')) return 'NA';
  if (raw.startsWith('tw')) return 'TW';
  if (raw.startsWith('kr')) return 'KR';
  return undefined;
}

// ============================================================================
// Assumed Requirements & Canonical Fingerprints / Proof Digest
// ============================================================================

function conditionalPlanHasInstruction(
  instructions: readonly ConditionalInstruction[],
  targetType: ConditionalInstruction['type'],
): boolean {
  for (const inst of instructions) {
    if (inst.type === targetType) return true;
    if (inst.type === 'branch') {
      for (const b of inst.branches) {
        if (conditionalPlanHasInstruction(b.actions, targetType)) return true;
      }
      if (inst.onUnknown?.actions && conditionalPlanHasInstruction(inst.onUnknown.actions, targetType)) {
        return true;
      }
    }
  }
  return false;
}

function detectOrderChangeInConfig(
  config: FgaConfig,
  conditionalPlan: ConditionalBattlePlan | null,
): boolean {
  if (conditionalPlan) {
    for (const t of conditionalPlan.turns) {
      if (conditionalPlanHasInstruction(t.actions, 'orderChange')) return true;
      for (const merge of t.merges ?? []) {
        if (conditionalPlanHasInstruction(merge.actions, 'orderChange')) return true;
      }
    }
    for (const grp of Object.values(conditionalPlan.groups ?? {})) {
      if (conditionalPlanHasInstruction(grp.actions, 'orderChange')) return true;
    }
  }
  const cmd = String(config.autoskill_cmd ?? '');
  // Standard FGA order change command token: x11..x33 (case-insensitive)
  return /(?:^|,|#)x[1-3][1-3](?:$|,|#)/i.test(cmd);
}

function detectCritConditionInPlan(plan: ConditionalBattlePlan | null): boolean {
  if (!plan) return false;
  const serialized = JSON.stringify(plan);
  return (
    serialized.includes('"command_cards.critCards"') ||
    serialized.includes('"status_crit.cardCritRate"')
  );
}

export function inferAssumedRequirements(
  config: FgaConfig,
  overrides?: Partial<UgcAssumedRequirements>,
): UgcAssumedRequirements {
  const chaldeaState = readChaldeaConfig(config);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const partyState = readPartyEditorConfig(config);
  const partyEditor = partyState.kind === 'ready' ? partyState.value : null;
  const condState = readConditionalBattlePlan(partyEditor?.conditionalBattle);
  const conditionalPlan = condState.kind === 'ready' ? condState.value : null;

  let maxClassBoardNodes = 0;
  let maxGrandBoardNodes = 0;

  if (chaldea?.formation) {
    const supportIdx = chaldea.formation.supportSlot;
    chaldea.formation.slots.forEach((slot, idx) => {
      if (idx === supportIdx || slot.svtId === null) return;
      const cbLen = Array.isArray(slot.classBoardSquares) ? slot.classBoardSquares.length : 0;
      const gbLen = Array.isArray(slot.grandClassBoardSquares)
        ? slot.grandClassBoardSquares.length
        : 0;
      if (cbLen > maxClassBoardNodes) maxClassBoardNodes = cbLen;
      if (gbLen > maxGrandBoardNodes) maxGrandBoardNodes = gbLen;
    });
  }

  const inferredClassBoardMin: Record<string, number> =
    maxClassBoardNodes > 0 ? { own_nodes: maxClassBoardNodes } : {};

  return {
    classBoardMin: overrides?.classBoardMin
      ? { ...overrides.classBoardMin }
      : inferredClassBoardMin,
    grandBoardMin:
      overrides?.grandBoardMin !== undefined ? overrides.grandBoardMin : maxGrandBoardNodes,
    usesCritLuck:
      overrides?.usesCritLuck !== undefined
        ? overrides.usesCritLuck
        : detectCritConditionInPlan(conditionalPlan),
    requiresOrderChange:
      overrides?.requiresOrderChange !== undefined
        ? overrides.requiresOrderChange
        : detectOrderChangeInConfig(config, conditionalPlan),
  };
}

/**
 * Computes a deterministic `sha256:<hex>` fingerprint of the battle-relevant fields of an
 * `FgaConfig` (stripping personal notes, friend names, and local paths).
 */
export function computeUgcPlanFingerprint(config: FgaConfig): string {
  const { sanitized } = sanitizePartyForSharing(config, {
    clearFriendNames: true,
    stripLocalPaths: true,
    clearNotes: true,
  });
  const chaldeaState = readChaldeaConfig(sanitized);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const partyState = readPartyEditorConfig(sanitized);
  const partyEditor = partyState.kind === 'ready' ? partyState.value : null;

  const canonicalPlan = {
    autoskill_cmd: String(sanitized.autoskill_cmd ?? '').trim(),
    card_priority: String(sanitized.card_priority ?? ''),
    auto_skill_rearrange_cards: String(sanitized.auto_skill_rearrange_cards ?? ''),
    auto_skill_brave_chains: String(sanitized.auto_skill_brave_chains ?? ''),
    shuffle_cards: String(sanitized.shuffle_cards ?? ''),
    shuffle_cards_wave: sanitized.shuffle_cards_wave ?? null,
    spam_x: String(sanitized.spam_x ?? ''),
    formation: chaldea?.formation ?? null,
    quest: chaldea?.quest
      ? {
          id: chaldea.quest.id,
          phase: chaldea.quest.phase ?? null,
          enemyHash: chaldea.quest.enemyHash ?? null,
        }
      : null,
    conditionalBattle: partyEditor?.conditionalBattle ?? null,
  };

  return `sha256:${sha256HexSync(stableJsonStringify(canonicalPlan))}`;
}

export interface ProofDigestInput {
  schemaVersion: 1;
  chaldeaDataVersion: string;
  capabilityVersion: string;
  profile: UgcVerificationProfile;
  sampleCount: number;
  passRate: number;
  execSafePassRate: number;
  assumedRequirements: UgcAssumedRequirements;
  planFingerprint: string;
}

/**
 * Computes a deterministic `sha256:<hex>` integrity digest binding the claimed pass rates,
 * assumptions, data/capability versions, and canonical plan fingerprint together.
 */
export function computeVerificationProofDigest(input: ProofDigestInput): string {
  const payload = {
    schemaVersion: 1,
    chaldeaDataVersion: String(input.chaldeaDataVersion || '0'),
    capabilityVersion: String(input.capabilityVersion || RUNTIME_CAPABILITY_MANIFEST_VERSION),
    profile: input.profile,
    sampleCount: Math.max(1, Math.round(input.sampleCount)),
    passRate: roundRate4(input.passRate),
    execSafePassRate: roundRate4(input.execSafePassRate),
    assumedRequirements: {
      classBoardMin: input.assumedRequirements.classBoardMin,
      grandBoardMin: Math.max(0, Math.round(input.assumedRequirements.grandBoardMin)),
      usesCritLuck: Boolean(input.assumedRequirements.usesCritLuck),
      requiresOrderChange: Boolean(input.assumedRequirements.requiresOrderChange),
    },
    planFingerprint: input.planFingerprint.trim().toLowerCase(),
  };
  return `sha256:${sha256HexSync(stableJsonStringify(payload))}`;
}

// ============================================================================
// Verification Meta Builders & Option A Publish Gate
// ============================================================================

export interface BuildVerificationMetaFromStressParams {
  stressReport: StressReport;
  config: FgaConfig;
  chaldeaDataVersion?: string | number;
  telemetrySummary?: RunTelemetrySummary | UgcTelemetrySummary | null;
  fallbackServer?: TelemetryServer;
  assumedRequirements?: Partial<UgcAssumedRequirements>;
}

export function buildVerificationMetaFromStress(
  params: BuildVerificationMetaFromStressParams,
): UgcVerificationMeta {
  const { stressReport, config } = params;
  const chaldeaDataVersion = String(
    params.chaldeaDataVersion ?? stressReport.chaldeaDataVersion ?? '0',
  );
  const capabilityVersion =
    stressReport.capabilityVersion || RUNTIME_CAPABILITY_MANIFEST_VERSION;
  const profile = stressProfileToUgcProfile(stressReport.profile);
  const sampleCount = Math.max(1, Math.round(stressReport.totalScenarios));
  const passRate = roundRate4(stressReport.simPassRate);
  const execSafePassRate = roundRate4(stressReport.execSafePassRate);
  const assumedRequirements = inferAssumedRequirements(config, params.assumedRequirements);
  const planFingerprint = computeUgcPlanFingerprint(config);
  const proofDigest = computeVerificationProofDigest({
    schemaVersion: 1,
    chaldeaDataVersion,
    capabilityVersion,
    profile,
    sampleCount,
    passRate,
    execSafePassRate,
    assumedRequirements,
    planFingerprint,
  });

  const simulationProof: UgcSimulationProof = {
    profile,
    sampleCount,
    passRate,
    execSafePassRate,
    assumedRequirements,
    planFingerprint,
    proofDigest,
  };

  const telemetrySummary = resolveSanitizedTelemetry(
    params.telemetrySummary,
    params.fallbackServer ?? inferServerFromConfig(config),
  );

  const built: UgcVerificationMeta = {
    schemaVersion: 1,
    chaldeaDataVersion,
    capabilityVersion,
    simulationProof,
    ...(telemetrySummary ? { telemetrySummary } : {}),
  };

  return sanitizeVerificationMeta(built) ?? built;
}

export interface BuildWaivedVerificationMetaParams {
  chaldeaDataVersion?: string | number;
  capabilityVersion?: string;
  note?: string;
  telemetrySummary?: RunTelemetrySummary | UgcTelemetrySummary | null;
  fallbackServer?: TelemetryServer;
}

export function buildWaivedVerificationMeta(
  params: BuildWaivedVerificationMetaParams = {},
): UgcVerificationMeta {
  const telemetrySummary = resolveSanitizedTelemetry(
    params.telemetrySummary,
    params.fallbackServer,
  );
  const raw: UgcVerificationMeta = {
    schemaVersion: 1,
    chaldeaDataVersion: String(params.chaldeaDataVersion ?? '0'),
    capabilityVersion: params.capabilityVersion ?? RUNTIME_CAPABILITY_MANIFEST_VERSION,
    simulationProof: null,
    waiver: {
      reason: 'unsupported_mechanic',
      ...(params.note?.trim() ? { note: params.note.trim() } : {}),
    },
    ...(telemetrySummary ? { telemetrySummary } : {}),
  };
  return sanitizeVerificationMeta(raw) ?? raw;
}

export interface EvaluatePublishVerificationGateParams {
  config: FgaConfig | null | undefined;
  stressReport?: StressReport | null;
  /** Defaults to true when a stressReport is supplied; set false when stale relative to current edits. */
  stressReportFresh?: boolean;
  chaldeaDataVersion?: string | number;
  telemetrySummary?: RunTelemetrySummary | UgcTelemetrySummary | null;
  fallbackServer?: TelemetryServer;
  assumedRequirements?: Partial<UgcAssumedRequirements>;
  unsupportedMechanicWaiver?: boolean;
  waiverNote?: string;
}

/**
 * Option A ("Mario-Maker") Publish Verification Gate:
 * - Fresh local stress test with `simPassRate > 0` => `canPublish: true, mode: 'verified'`
 * - Otherwise if user explicitly sets `unsupportedMechanicWaiver: true` => `canPublish: true, mode: 'waived'`
 * - Otherwise => `canPublish: false, mode: 'blocked'`
 */
export function evaluatePublishVerificationGate(
  params: EvaluatePublishVerificationGateParams,
): PublishVerificationGateResult {
  if (!params.config || typeof params.config !== 'object') {
    return {
      canPublish: false,
      mode: 'blocked',
      blockReason: 'invalid_config',
      verificationMeta: null,
    };
  }

  let validated: FgaConfig;
  try {
    validated = validateFga(params.config);
  } catch {
    return {
      canPublish: false,
      mode: 'blocked',
      blockReason: 'invalid_config',
      verificationMeta: null,
    };
  }

  const isFresh = params.stressReportFresh !== false;
  if (params.stressReport && isFresh && params.stressReport.simPassRate > 0) {
    const verificationMeta = buildVerificationMetaFromStress({
      stressReport: params.stressReport,
      config: validated,
      chaldeaDataVersion: params.chaldeaDataVersion,
      telemetrySummary: params.telemetrySummary,
      fallbackServer: params.fallbackServer,
      assumedRequirements: params.assumedRequirements,
    });
    return {
      canPublish: true,
      mode: 'verified',
      verificationMeta,
    };
  }

  if (params.unsupportedMechanicWaiver === true) {
    const verificationMeta = buildWaivedVerificationMeta({
      chaldeaDataVersion: params.chaldeaDataVersion,
      note: params.waiverNote,
      telemetrySummary: params.telemetrySummary,
      fallbackServer: params.fallbackServer ?? inferServerFromConfig(validated),
    });
    return {
      canPublish: true,
      mode: 'waived',
      verificationMeta,
    };
  }

  const blockReason =
    params.stressReport && isFresh && params.stressReport.simPassRate <= 0
      ? 'pass_rate_zero'
      : 'not_verified';

  return {
    canPublish: false,
    mode: 'blocked',
    blockReason,
    verificationMeta: null,
  };
}

// ============================================================================
// Box Snapshot Substitution for Local `fits_my_box` Verification
// ============================================================================

export interface BoxFormationSubstitutionResult {
  formation: Formation;
  canSubstituteAll: boolean;
  missingServantIds: number[];
  substitutedSlots: number[];
}

function servantInvestmentScore(record: ServantInstanceRecord): number {
  const np = record.npLevel ?? 1;
  const lv = record.level ?? 1;
  const skillSum = record.skills.reduce<number>((sum, s) => sum + (s ?? 0), 0);
  const appendSum = record.appendSkills.reduce<number>((sum, a) => sum + (a ?? 0), 0);
  return np * 10000 + lv * 50 + skillSum * 10 + appendSum * 5 + (record.fouAtk ?? 0) * 0.01;
}

function extractNumericEnhancedNodes(boards: Record<string, ClassBoardSnapshot>): number[] {
  const ids = new Set<number>();
  for (const board of Object.values(boards)) {
    for (const node of board.nodes ?? []) {
      if (node.status !== 'enhanced') continue;
      const numeric = Number.parseInt(String(node.nodeId), 10);
      if (Number.isSafeInteger(numeric) && numeric > 0) {
        ids.add(numeric);
      }
    }
  }
  return [...ids];
}

export function applyBoxSnapshotToFormation(
  sourceFormation: Formation,
  snapshot: ProfileAccountSnapshot | null | undefined,
  partyEditor?: PartyEditorConfig | null,
): BoxFormationSubstitutionResult {
  const cloned = structuredClone(sourceFormation);
  if (!snapshot || Object.keys(snapshot.servants).length === 0) {
    return {
      formation: cloned,
      canSubstituteAll: false,
      missingServantIds: cloned.slots
        .filter((s, idx) => idx !== cloned.supportSlot && s.svtId !== null)
        .map((s) => s.svtId!),
      substitutedSlots: [],
    };
  }

  const supportIndices = new Set<number>([cloned.supportSlot]);
  if (partyEditor?.slots) {
    partyEditor.slots.forEach((meta, idx) => {
      if (meta.memberType !== 'own') supportIndices.add(idx);
    });
  }

  // Group owned copies by servantId sorted strongest-first so duplicate slots pick distinct copies
  const poolBySvt = new Map<number, ServantInstanceRecord[]>();
  for (const inst of Object.values(snapshot.servants)) {
    const list = poolBySvt.get(inst.servantId) ?? [];
    list.push(inst);
    poolBySvt.set(inst.servantId, list);
  }
  for (const list of poolBySvt.values()) {
    list.sort((a, b) => servantInvestmentScore(b) - servantInvestmentScore(a));
  }

  const classBoardIds = extractNumericEnhancedNodes(snapshot.classBoards ?? {});
  const grandBoardIds = extractNumericEnhancedNodes(snapshot.grandClassBoards ?? {});
  const missingServantIds: number[] = [];
  const substitutedSlots: number[] = [];

  cloned.slots.forEach((slot: FormationSlot, idx: number) => {
    if (supportIndices.has(idx) || slot.svtId === null) return;
    const candidates = poolBySvt.get(slot.svtId);
    const owned = candidates?.shift();
    if (!owned) {
      missingServantIds.push(slot.svtId);
      return;
    }

    if (owned.level !== null) slot.lv = owned.level;
    if (owned.ascension !== undefined && owned.ascension !== null) {
      slot.limitCount = owned.ascension;
    }
    if (owned.npLevel !== null) slot.tdLv = owned.npLevel;
    if (typeof owned.fouAtk === 'number') slot.atkFou = owned.fouAtk;
    if (typeof owned.fouHp === 'number') slot.hpFou = owned.fouHp;
    slot.skillLvs = [
      owned.skills[0] ?? slot.skillLvs[0] ?? null,
      owned.skills[1] ?? slot.skillLvs[1] ?? null,
      owned.skills[2] ?? slot.skillLvs[2] ?? null,
    ];
    slot.appendLvs = [
      owned.appendSkills[0] ?? slot.appendLvs[0] ?? null,
      owned.appendSkills[1] ?? slot.appendLvs[1] ?? null,
      owned.appendSkills[2] ?? slot.appendLvs[2] ?? null,
      owned.appendSkills[3] ?? slot.appendLvs[3] ?? null,
      owned.appendSkills[4] ?? slot.appendLvs[4] ?? null,
    ];
    if (classBoardIds.length > 0) {
      slot.classBoardSquares = classBoardIds;
    }
    if (owned.isGrand && grandBoardIds.length > 0) {
      slot.grandSvt = true;
      slot.grandClassBoardSquares = grandBoardIds;
    }
    substitutedSlots.push(idx);
  });

  return {
    formation: cloned,
    canSubstituteAll: missingServantIds.length === 0,
    missingServantIds,
    substitutedSlots,
  };
}

// ============================================================================
// Local Verdict Cache
// ============================================================================

const LOCAL_VERDICT_STORAGE_KEY = 'fgaa.ugc.verification-verdicts.v1';
const MAX_CACHED_VERDICTS = 250;

export interface LocalVerdictCache {
  get(key: string): LocalVerificationVerdict | null;
  set(key: string, verdict: LocalVerificationVerdict): void;
  delete(key: string): void;
  clear(): void;
  listAll(): Record<string, LocalVerificationVerdict>;
}

export class MemoryLocalVerdictCache implements LocalVerdictCache {
  private readonly map = new Map<string, LocalVerificationVerdict>();

  get(key: string): LocalVerificationVerdict | null {
    const found = this.map.get(key);
    return found ? structuredClone(found) : null;
  }

  set(key: string, verdict: LocalVerificationVerdict): void {
    this.map.set(key, structuredClone(verdict));
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  listAll(): Record<string, LocalVerificationVerdict> {
    const out: Record<string, LocalVerificationVerdict> = {};
    for (const [k, v] of this.map.entries()) {
      out[k] = structuredClone(v);
    }
    return out;
  }
}

export function createBrowserLocalVerdictCache(): LocalVerdictCache {
  const fallback = new MemoryLocalVerdictCache();
  const hasLs = (): boolean => {
    try {
      return typeof localStorage !== 'undefined';
    } catch {
      return false;
    }
  };

  const readAll = (): Record<string, LocalVerificationVerdict> => {
    if (!hasLs()) return fallback.listAll();
    try {
      const raw = localStorage.getItem(LOCAL_VERDICT_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, LocalVerificationVerdict>)
        : {};
    } catch {
      return {};
    }
  };

  const writeAll = (data: Record<string, LocalVerificationVerdict>): void => {
    const entries = Object.entries(data);
    if (entries.length > MAX_CACHED_VERDICTS) {
      entries.sort((a, b) => (b[1].verifiedAt || '').localeCompare(a[1].verifiedAt || ''));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_CACHED_VERDICTS));
      data = trimmed;
    }
    if (!hasLs()) {
      fallback.clear();
      for (const [k, v] of Object.entries(data)) fallback.set(k, v);
      return;
    }
    try {
      localStorage.setItem(LOCAL_VERDICT_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Ignore quota errors
    }
  };

  return {
    get(key) {
      const all = readAll();
      return all[key] ? structuredClone(all[key]) : null;
    },
    set(key, verdict) {
      const all = readAll();
      all[key] = structuredClone(verdict);
      writeAll(all);
    },
    delete(key) {
      const all = readAll();
      delete all[key];
      writeAll(all);
    },
    clear() {
      if (!hasLs()) {
        fallback.clear();
        return;
      }
      try {
        localStorage.removeItem(LOCAL_VERDICT_STORAGE_KEY);
      } catch {
        // Ignore
      }
    },
    listAll() {
      return readAll();
    },
  };
}

export const sharedLocalVerdictCache: LocalVerdictCache = createBrowserLocalVerdictCache();

export function computeVerdictCacheKey(params: {
  itemId: string;
  payloadFingerprint: string;
  chaldeaDataVersion?: string | number | null;
  boxVersion?: number | null;
  claimedDigest?: string | null;
}): string {
  return [
    params.itemId,
    params.payloadFingerprint,
    String(params.chaldeaDataVersion ?? '0'),
    String(params.boxVersion ?? 0),
    String(params.claimedDigest ?? 'none'),
  ].join('::');
}

// ============================================================================
// Initial Status & Anti-Tamper Local Verification State Machine
// ============================================================================

/**
 * Computes the initial untrusted local status of a remote verification badge before
 * the client has recomputed anything locally.
 * - NEVER auto-trusts remote `simulationProof` (always starts as `'unverified_claim'`).
 */
export function getInitialVerificationStatus(
  verification: UgcVerificationMeta | null | undefined,
): LocalVerificationStatus {
  const sanitized = sanitizeVerificationMeta(verification);
  if (!sanitized) return 'none';
  if (sanitized.simulationProof) return 'unverified_claim';
  if (sanitized.waiver?.reason === 'unsupported_mechanic') return 'waived_unverified';
  return 'none';
}

export function computeVerificationTolerance(
  profile: UgcVerificationProfile,
  claimedPassRate: number,
  sampleCount: number,
): number {
  if (profile === 'exhaustive_0.9') {
    return 1e-6;
  }
  const p = Math.min(1, Math.max(0, claimedPassRate));
  const n = Math.max(1, sampleCount);
  return Math.max(0.02, 2.58 * Math.sqrt((p * (1 - p)) / n));
}

export interface VerifyRemotePartyOptions {
  itemId: string;
  config: FgaConfig;
  verification?: UgcVerificationMeta | null;
  currentChaldeaDataVersion?: string | number | null;
  accountSnapshot?: ProfileAccountSnapshot | null;
  bundle?: BattleInputBundle | null;
  /** Optional injectable stress runner (defaults to `BatchStressRunner`). */
  runStress?: (options: StressRunOptions) => Promise<StressReport>;
  /** When true, proceed with re-computation even if `chaldeaDataVersion` differs. */
  forceOnCurrentData?: boolean;
  /** Pass rate threshold in [0, 1] required to upgrade `'verified'` to `'fits_my_box'` (default 0.95). */
  boxPassThreshold?: number;
  signal?: AbortSignal;
  cache?: LocalVerdictCache;
  bypassCache?: boolean;
}

function buildStressInputFromConfig(params: {
  planId: string;
  config: FgaConfig;
  formationOverride?: Formation;
  chaldeaDataVersion: string;
  accountSnapshotVersion: number;
  bundle?: BattleInputBundle | null;
}): StressPlanInput {
  const { planId, config, formationOverride, chaldeaDataVersion, accountSnapshotVersion, bundle } =
    params;
  const chaldeaState = readChaldeaConfig(config);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const partyState = readPartyEditorConfig(config);
  const partyEditor = partyState.kind === 'ready' ? partyState.value : null;
  const condState = readConditionalBattlePlan(partyEditor?.conditionalBattle);
  const conditionalPlan = condState.kind === 'ready' ? condState.value : null;
  const formation =
    formationOverride ??
    (chaldea?.formation && validFormation(chaldea.formation)
      ? chaldea.formation
      : emptyFormation());

  return {
    planId,
    formation,
    skillCommand: String(config.autoskill_cmd ?? ''),
    conditionalPlan,
    partyEditor,
    bundle: bundle ?? null,
    chaldeaDataVersion,
    accountSnapshotVersion,
  };
}

function maxClassBoardRequirementValue(map: Record<string, number>): number {
  let max = 0;
  for (const v of Object.values(map)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > max) max = v;
  }
  return max;
}

/**
 * Runs the anti-tamper local verification state machine for a downloaded remote party:
 * 1. Detects `chaldeaDataVersion` drift -> `'stale'` (unless `forceOnCurrentData: true`).
 * 2. Recomputes `planFingerprint` & `proofDigest` to catch JSON tampering immediately.
 * 3. Re-runs deterministic 0.90 `BatchStressRunner` locally to produce real `actualPassRate`.
 * 4. Compares actual vs claimed rates (0 tolerance for exhaustive, statistical margin for sampled)
 *    and checks undeclared assumptions (`usesCritLuck`, `requiresOrderChange`, class/grand boards).
 * 5. If honest (`'verified'`) and a local `accountSnapshot` covers all own slots, substitutes
 *    user's Box stats & re-runs 0.90 stress test to upgrade to `'fits_my_box'` when `>= boxPassThreshold`.
 *    NEVER masks a `'mismatch'` fraud with `'fits_my_box'`.
 */
export async function verifyRemotePartyLocally(
  options: VerifyRemotePartyOptions,
): Promise<LocalVerificationVerdict> {
  const verifiedAt = new Date().toISOString();
  const validated = validateFga(options.config);
  const sanitizedVerification = sanitizeVerificationMeta(options.verification);
  const payloadFingerprint = computeUgcPlanFingerprint(validated);
  const currentDataVer =
    options.currentChaldeaDataVersion !== undefined && options.currentChaldeaDataVersion !== null
      ? String(options.currentChaldeaDataVersion).trim()
      : '';
  const boxVersion = options.accountSnapshot?.version ?? 0;
  const proof = sanitizedVerification?.simulationProof ?? null;

  const cachedKey = computeVerdictCacheKey({
    itemId: options.itemId,
    payloadFingerprint,
    chaldeaDataVersion: currentDataVer || sanitizedVerification?.chaldeaDataVersion || '0',
    boxVersion,
    claimedDigest: proof?.proofDigest ?? (sanitizedVerification?.waiver ? 'waived' : 'none'),
  });

  const cache = options.cache ?? sharedLocalVerdictCache;
  if (!options.bypassCache) {
    const cached = cache.get(cachedKey);
    if (cached) return cached;
  }

  // No simulation proof present (either waived or unverified legacy post)
  if (!proof || !sanitizedVerification) {
    const status = getInitialVerificationStatus(sanitizedVerification);
    const verdict: LocalVerificationVerdict = {
      status,
      verifiedAt,
      claimedPassRate: null,
      claimedExecSafePassRate: null,
      actualPassRate: null,
      actualExecSafePassRate: null,
      boxPassRate: null,
      mismatchReasons: [],
      chaldeaDataVersion: currentDataVer || null,
      claimedChaldeaDataVersion: sanitizedVerification?.chaldeaDataVersion ?? null,
      cachedKey,
    };
    cache.set(cachedKey, verdict);
    return verdict;
  }

  // 1. Check Chaldea data version staleness
  const claimedDataVer = sanitizedVerification.chaldeaDataVersion.trim();
  if (
    !options.forceOnCurrentData &&
    currentDataVer &&
    currentDataVer !== '0' &&
    claimedDataVer &&
    claimedDataVer !== '0' &&
    currentDataVer !== claimedDataVer
  ) {
    const staleVerdict: LocalVerificationVerdict = {
      status: 'stale',
      verifiedAt,
      claimedPassRate: proof.passRate,
      claimedExecSafePassRate: proof.execSafePassRate,
      actualPassRate: null,
      actualExecSafePassRate: null,
      boxPassRate: null,
      mismatchReasons: ['chaldea_data_version_changed'],
      chaldeaDataVersion: currentDataVer,
      claimedChaldeaDataVersion: claimedDataVer,
      cachedKey,
    };
    cache.set(cachedKey, staleVerdict);
    return staleVerdict;
  }

  // 2. Integrity / anti-tamper checks (recorded, but we STILL run stress test to show real passRate!)
  const mismatchReasons: string[] = [];

  if (proof.planFingerprint.toLowerCase() !== payloadFingerprint.toLowerCase()) {
    mismatchReasons.push('plan_fingerprint_mismatch');
  }

  const expectedDigest = computeVerificationProofDigest({
    schemaVersion: 1,
    chaldeaDataVersion: sanitizedVerification.chaldeaDataVersion,
    capabilityVersion: sanitizedVerification.capabilityVersion,
    profile: proof.profile,
    sampleCount: proof.sampleCount,
    passRate: proof.passRate,
    execSafePassRate: proof.execSafePassRate,
    assumedRequirements: proof.assumedRequirements,
    planFingerprint: proof.planFingerprint,
  });
  if (proof.proofDigest.toLowerCase() !== expectedDigest.toLowerCase()) {
    mismatchReasons.push('proof_digest_tampered');
  }

  const inferredReqs = inferAssumedRequirements(validated);
  if (inferredReqs.requiresOrderChange && !proof.assumedRequirements.requiresOrderChange) {
    mismatchReasons.push('undeclared_order_change');
  }
  if (inferredReqs.usesCritLuck && !proof.assumedRequirements.usesCritLuck) {
    mismatchReasons.push('undeclared_crit_luck');
  }
  const actualClassBoardMax = maxClassBoardRequirementValue(inferredReqs.classBoardMin);
  const claimedClassBoardMax = maxClassBoardRequirementValue(proof.assumedRequirements.classBoardMin);
  if (actualClassBoardMax > 0 && claimedClassBoardMax === 0) {
    mismatchReasons.push('undeclared_class_board');
  }
  if (inferredReqs.grandBoardMin > proof.assumedRequirements.grandBoardMin) {
    mismatchReasons.push('undeclared_grand_board');
  }

  // 3. Deterministic local 0.90 stress test re-run
  const executeStress =
    options.runStress ??
    (async (runOpts: StressRunOptions) => {
      const runner = new BatchStressRunner();
      return runner.run(runOpts);
    });

  const stressConfig: StressTestConfig = {
    profile: ugcProfileToStressProfile(proof.profile),
    rngMode: 'min_0.9',
    critPolicy: proof.assumedRequirements.usesCritLuck ? 'star_weighted' : 'guaranteed_only',
    sampleCount: proof.sampleCount,
    seed: payloadFingerprint,
    allowLongTask: false,
  };

  const baseInput = buildStressInputFromConfig({
    planId: options.itemId,
    config: validated,
    chaldeaDataVersion: currentDataVer || claimedDataVer || '0',
    accountSnapshotVersion: 0,
    bundle: options.bundle,
  });

  const report = await executeStress({
    input: baseInput,
    config: stressConfig,
    signal: options.signal,
  });

  const actualPassRate = roundRate4(report.simPassRate);
  const actualExecSafePassRate = roundRate4(report.execSafePassRate);

  // 4. Statistical / exact tolerance comparison
  const tolerance = computeVerificationTolerance(proof.profile, proof.passRate, proof.sampleCount);
  if (proof.profile === 'exhaustive_0.9') {
    if (Math.abs(actualPassRate - proof.passRate) > tolerance) {
      mismatchReasons.push('exact_pass_rate_mismatch');
    }
    if (Math.abs(actualExecSafePassRate - proof.execSafePassRate) > tolerance) {
      mismatchReasons.push('exact_exec_safe_pass_rate_mismatch');
    }
  } else {
    if (actualPassRate + tolerance < proof.passRate) {
      mismatchReasons.push('pass_rate_below_claim');
    }
    if (actualExecSafePassRate + tolerance < proof.execSafePassRate) {
      mismatchReasons.push('exec_safe_pass_rate_below_claim');
    }
  }

  // 5. Final status & optional Box-adapted re-verification
  let status: LocalVerificationStatus = mismatchReasons.length > 0 ? 'mismatch' : 'verified';
  let boxPassRate: number | null = null;

  // CRITICAL: NEVER mask a `'mismatch'` fraud with `'fits_my_box'`
  if (
    status === 'verified' &&
    options.accountSnapshot &&
    Object.keys(options.accountSnapshot.servants).length > 0
  ) {
    const partyState = readPartyEditorConfig(validated);
    const partyEditor = partyState.kind === 'ready' ? partyState.value : null;
    const sub = applyBoxSnapshotToFormation(baseInput.formation, options.accountSnapshot, partyEditor);
    if (sub.canSubstituteAll && sub.substitutedSlots.length > 0) {
      const boxInput = buildStressInputFromConfig({
        planId: `${options.itemId}:box`,
        config: validated,
        formationOverride: sub.formation,
        chaldeaDataVersion: currentDataVer || claimedDataVer || '0',
        accountSnapshotVersion: boxVersion,
        bundle: options.bundle,
      });
      const boxReport = await executeStress({
        input: boxInput,
        config: {
          ...stressConfig,
          seed: `${payloadFingerprint}:box:${boxVersion}`,
        },
        signal: options.signal,
      });
      boxPassRate = roundRate4(boxReport.simPassRate);
      const threshold = options.boxPassThreshold ?? 0.95;
      if (boxPassRate >= threshold) {
        status = 'fits_my_box';
      }
    }
  }

  const verdict: LocalVerificationVerdict = {
    status,
    verifiedAt,
    claimedPassRate: proof.passRate,
    claimedExecSafePassRate: proof.execSafePassRate,
    actualPassRate,
    actualExecSafePassRate,
    boxPassRate,
    mismatchReasons,
    chaldeaDataVersion: currentDataVer || claimedDataVer || null,
    claimedChaldeaDataVersion: claimedDataVer || null,
    cachedKey,
  };

  cache.set(cachedKey, verdict);
  return verdict;
}
