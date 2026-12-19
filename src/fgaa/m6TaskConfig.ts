import type { JsonValue } from './battleLibrary';
import { chaldeaRegions, type ChaldeaRegion } from './chaldeaConfig';

type JsonObject = { [key: string]: JsonValue };

export const M6_CONFIG_VERSION = 1;

export const m6RefillResources = ['none', 'Copper', 'Bronze', 'Silver', 'Gold', 'SQ'] as const;
export type M6RefillResource = (typeof m6RefillResources)[number];

export type M6ConfigState<T> =
  | { kind: 'absent' }
  | { kind: 'ready'; value: T }
  | { kind: 'unsupported'; raw: JsonValue }
  | { kind: 'invalid'; field: string; raw: JsonValue };

export interface M6ValidationIssue {
  severity: 'error' | 'warning';
  field: string;
  code: string;
}

// ============================================================================
// 1. Free Quest Clear Config
// ============================================================================

export type FreeQuestResumeCursor = JsonObject & {
  chapterId: string;
  questId: number;
  phase: number;
  lastVerifiedAtMs?: number | null;
};

export type FreeQuestClearConfig = JsonObject & {
  version: 1;
  region: ChaldeaRegion;
  chapterScope: string[];
  maxRuns: number | null;
  refillResource: M6RefillResource;
  maxRefills: number;
  stopOnDayRollover: boolean;
  requireClearRowReverification: boolean;
  resumeCursor: FreeQuestResumeCursor | null;
};

// ============================================================================
// 2. In-Game Formation Config (Opt-In ONLY, default enabled = false)
// ============================================================================

export type InGameFormationConfig = JsonObject & {
  version: 1;
  /** Strictly defaults to false; simulation drafts NEVER mutate in-game parties automatically. */
  enabled: boolean;
  /** Target FGO game party slot (1..15). */
  targetPartySlot: number;
  requireDiffPreviewConfirmation: boolean;
  diffConfirmedFingerprint: string | null;
  protectSupportSlot: boolean;
  blockBattleOnPartialFailure: boolean;
  abortOnSameNameAmbiguity: boolean;
};

// ============================================================================
// 3. Bond Management Config
// ============================================================================

export type BondTargetEntry = JsonObject & {
  svtId: number;
  /** Target bond level (1..15). */
  targetBondLv: number;
};

export type BondAutoBackfillConfig = JsonObject & {
  enabled: boolean;
  allowedServantIds: number[];
  /** Protected core tactic slots (0..5) that auto-backfill must never overwrite. */
  protectedCoreSlots: number[];
  protectSupportSlot: boolean;
};

export type BondManagementConfig = JsonObject & {
  version: 1;
  targets: BondTargetEntry[];
  stopOnTargetReached: boolean;
  stopOnMaxBond: boolean;
  confirmFromSettlementScreen: boolean;
  stopOnRecognitionFailure: boolean;
  autoBackfill: BondAutoBackfillConfig;
};

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isIntIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isPositiveId = (value: unknown): value is number =>
  isIntIn(value, 1, Number.MAX_SAFE_INTEGER);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

// ============================================================================
// Defaults
// ============================================================================

export function defaultFreeQuestClearConfig(
  region: ChaldeaRegion = 'cn',
  overrides?: Partial<FreeQuestClearConfig>,
): FreeQuestClearConfig {
  return {
    version: 1,
    region,
    chapterScope: [],
    maxRuns: null,
    refillResource: 'none',
    maxRefills: 0,
    stopOnDayRollover: true,
    requireClearRowReverification: true,
    resumeCursor: null,
    ...overrides,
  };
}

export function defaultInGameFormationConfig(
  overrides?: Partial<InGameFormationConfig>,
): InGameFormationConfig {
  return {
    version: 1,
    enabled: false,
    targetPartySlot: 1,
    requireDiffPreviewConfirmation: true,
    diffConfirmedFingerprint: null,
    protectSupportSlot: true,
    blockBattleOnPartialFailure: true,
    abortOnSameNameAmbiguity: true,
    ...overrides,
  };
}

export function defaultBondManagementConfig(
  overrides?: Partial<BondManagementConfig>,
): BondManagementConfig {
  return {
    version: 1,
    targets: [],
    stopOnTargetReached: true,
    stopOnMaxBond: true,
    confirmFromSettlementScreen: true,
    stopOnRecognitionFailure: true,
    autoBackfill: {
      enabled: false,
      allowedServantIds: [],
      protectedCoreSlots: [],
      protectSupportSlot: true,
    },
    ...overrides,
  };
}

// ============================================================================
// Readers (Versioned, Unknown-Field Preserving)
// ============================================================================

export function readFreeQuestClearConfig(
  raw: JsonValue | undefined,
): M6ConfigState<FreeQuestClearConfig> {
  if (raw === undefined) return { kind: 'absent' };
  const cloned = structuredClone(raw);
  const invalid = (field: string): M6ConfigState<FreeQuestClearConfig> => ({
    kind: 'invalid',
    field,
    raw: cloned,
  });
  if (!isObject(cloned)) return invalid('root');
  if (!isPositiveId(cloned.version)) return invalid('version');
  if (cloned.version !== M6_CONFIG_VERSION) return { kind: 'unsupported', raw: cloned };
  if (!chaldeaRegions.includes(cloned.region as ChaldeaRegion)) return invalid('region');
  if (
    !Array.isArray(cloned.chapterScope) ||
    !cloned.chapterScope.every(isNonEmptyString) ||
    new Set(cloned.chapterScope).size !== cloned.chapterScope.length
  ) {
    return invalid('chapterScope');
  }
  if (cloned.maxRuns !== null && !isIntIn(cloned.maxRuns, 1, 999)) return invalid('maxRuns');
  if (!m6RefillResources.includes(cloned.refillResource as M6RefillResource)) {
    return invalid('refillResource');
  }
  if (!isIntIn(cloned.maxRefills, 0, 999)) return invalid('maxRefills');
  if (typeof cloned.stopOnDayRollover !== 'boolean') return invalid('stopOnDayRollover');
  if (typeof cloned.requireClearRowReverification !== 'boolean') {
    return invalid('requireClearRowReverification');
  }
  if (cloned.resumeCursor !== null) {
    if (!isObject(cloned.resumeCursor)) return invalid('resumeCursor');
    if (!isNonEmptyString(cloned.resumeCursor.chapterId)) return invalid('resumeCursor.chapterId');
    if (!isPositiveId(cloned.resumeCursor.questId)) return invalid('resumeCursor.questId');
    if (!isPositiveId(cloned.resumeCursor.phase)) return invalid('resumeCursor.phase');
    if (
      'lastVerifiedAtMs' in cloned.resumeCursor &&
      cloned.resumeCursor.lastVerifiedAtMs !== null &&
      !isIntIn(cloned.resumeCursor.lastVerifiedAtMs, 0, Number.MAX_SAFE_INTEGER)
    ) {
      return invalid('resumeCursor.lastVerifiedAtMs');
    }
  }
  return { kind: 'ready', value: cloned as FreeQuestClearConfig };
}

export function readInGameFormationConfig(
  raw: JsonValue | undefined,
): M6ConfigState<InGameFormationConfig> {
  if (raw === undefined) return { kind: 'absent' };
  const cloned = structuredClone(raw);
  const invalid = (field: string): M6ConfigState<InGameFormationConfig> => ({
    kind: 'invalid',
    field,
    raw: cloned,
  });
  if (!isObject(cloned)) return invalid('root');
  if (!isPositiveId(cloned.version)) return invalid('version');
  if (cloned.version !== M6_CONFIG_VERSION) return { kind: 'unsupported', raw: cloned };
  if (typeof cloned.enabled !== 'boolean') return invalid('enabled');
  if (!isIntIn(cloned.targetPartySlot, 1, 15)) return invalid('targetPartySlot');
  if (typeof cloned.requireDiffPreviewConfirmation !== 'boolean') {
    return invalid('requireDiffPreviewConfirmation');
  }
  if (
    cloned.diffConfirmedFingerprint !== null &&
    !isNonEmptyString(cloned.diffConfirmedFingerprint)
  ) {
    return invalid('diffConfirmedFingerprint');
  }
  if (typeof cloned.protectSupportSlot !== 'boolean') return invalid('protectSupportSlot');
  if (typeof cloned.blockBattleOnPartialFailure !== 'boolean') {
    return invalid('blockBattleOnPartialFailure');
  }
  if (typeof cloned.abortOnSameNameAmbiguity !== 'boolean') {
    return invalid('abortOnSameNameAmbiguity');
  }
  return { kind: 'ready', value: cloned as InGameFormationConfig };
}

export function readBondManagementConfig(
  raw: JsonValue | undefined,
): M6ConfigState<BondManagementConfig> {
  if (raw === undefined) return { kind: 'absent' };
  const cloned = structuredClone(raw);
  const invalid = (field: string): M6ConfigState<BondManagementConfig> => ({
    kind: 'invalid',
    field,
    raw: cloned,
  });
  if (!isObject(cloned)) return invalid('root');
  if (!isPositiveId(cloned.version)) return invalid('version');
  if (cloned.version !== M6_CONFIG_VERSION) return { kind: 'unsupported', raw: cloned };
  if (!Array.isArray(cloned.targets)) return invalid('targets');
  const seenTargets = new Set<number>();
  for (let i = 0; i < cloned.targets.length; i++) {
    const entry = cloned.targets[i];
    if (!isObject(entry) || !isPositiveId(entry.svtId) || seenTargets.has(entry.svtId)) {
      return invalid(`targets.${i}.svtId`);
    }
    seenTargets.add(entry.svtId);
    if (!isIntIn(entry.targetBondLv, 1, 15)) return invalid(`targets.${i}.targetBondLv`);
  }
  if (typeof cloned.stopOnTargetReached !== 'boolean') return invalid('stopOnTargetReached');
  if (typeof cloned.stopOnMaxBond !== 'boolean') return invalid('stopOnMaxBond');
  if (typeof cloned.confirmFromSettlementScreen !== 'boolean') {
    return invalid('confirmFromSettlementScreen');
  }
  if (typeof cloned.stopOnRecognitionFailure !== 'boolean') {
    return invalid('stopOnRecognitionFailure');
  }
  if (!isObject(cloned.autoBackfill)) return invalid('autoBackfill');
  const bf = cloned.autoBackfill;
  if (typeof bf.enabled !== 'boolean') return invalid('autoBackfill.enabled');
  if (
    !Array.isArray(bf.allowedServantIds) ||
    !bf.allowedServantIds.every(isPositiveId) ||
    new Set(bf.allowedServantIds).size !== bf.allowedServantIds.length
  ) {
    return invalid('autoBackfill.allowedServantIds');
  }
  if (
    !Array.isArray(bf.protectedCoreSlots) ||
    !bf.protectedCoreSlots.every((s) => isIntIn(s, 0, 5)) ||
    new Set(bf.protectedCoreSlots).size !== bf.protectedCoreSlots.length
  ) {
    return invalid('autoBackfill.protectedCoreSlots');
  }
  if (typeof bf.protectSupportSlot !== 'boolean') return invalid('autoBackfill.protectSupportSlot');
  return { kind: 'ready', value: cloned as BondManagementConfig };
}

// ============================================================================
// Semantic Validators & Execution Guards
// ============================================================================

export function validateFreeQuestClearConfig(config: FreeQuestClearConfig): M6ValidationIssue[] {
  const issues: M6ValidationIssue[] = [];
  if (config.chapterScope.length === 0) {
    issues.push({ severity: 'error', field: 'chapterScope', code: 'chapter_scope_required' });
  }
  if (config.refillResource === 'none' && config.maxRefills > 0) {
    issues.push({
      severity: 'warning',
      field: 'maxRefills',
      code: 'max_refills_ignored_when_refill_none',
    });
  }
  if (!config.requireClearRowReverification) {
    issues.push({
      severity: 'error',
      field: 'requireClearRowReverification',
      code: 'clear_reverification_required',
    });
  }
  if (config.resumeCursor && !config.chapterScope.includes(config.resumeCursor.chapterId)) {
    issues.push({
      severity: 'warning',
      field: 'resumeCursor',
      code: 'resume_cursor_outside_chapter_scope',
    });
  }
  return issues;
}

export function validateInGameFormationConfig(config: InGameFormationConfig): M6ValidationIssue[] {
  const issues: M6ValidationIssue[] = [];
  if (!config.protectSupportSlot) {
    issues.push({
      severity: 'error',
      field: 'protectSupportSlot',
      code: 'support_slot_protection_required',
    });
  }
  if (!config.blockBattleOnPartialFailure) {
    issues.push({
      severity: 'error',
      field: 'blockBattleOnPartialFailure',
      code: 'partial_failure_must_block_battle',
    });
  }
  if (config.enabled && config.requireDiffPreviewConfirmation && !config.diffConfirmedFingerprint) {
    issues.push({
      severity: 'error',
      field: 'diffConfirmedFingerprint',
      code: 'diff_preview_confirmation_required',
    });
  }
  return issues;
}

export function canExecuteInGameFormation(
  config: InGameFormationConfig,
  currentFormationFingerprint: string,
): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!config.enabled) reasons.push('in_game_formation_disabled');
  if (!isIntIn(config.targetPartySlot, 1, 15)) reasons.push('invalid_target_party_slot');
  if (!config.protectSupportSlot) reasons.push('support_slot_protection_required');
  if (!config.blockBattleOnPartialFailure) reasons.push('partial_failure_must_block_battle');
  if (
    config.requireDiffPreviewConfirmation &&
    (!config.diffConfirmedFingerprint ||
      config.diffConfirmedFingerprint !== currentFormationFingerprint)
  ) {
    reasons.push('diff_preview_not_confirmed_for_current_draft');
  }
  return { allowed: reasons.length === 0, reasons };
}

/** Returns slots 0..5 eligible for bond auto-backfill, strictly excluding supportSlot and protectedCoreSlots. */
export function computeBondBackfillEligibleSlots(
  config: BondManagementConfig,
  supportSlot: number,
): number[] {
  const protectedSet = new Set(config.autoBackfill.protectedCoreSlots);
  if (config.autoBackfill.protectSupportSlot) protectedSet.add(supportSlot);
  return [0, 1, 2, 3, 4, 5].filter((slot) => !protectedSet.has(slot));
}

export function validateBondManagementConfig(
  config: BondManagementConfig,
  inGameFormation: InGameFormationConfig | null | undefined,
  supportSlot = 2,
): M6ValidationIssue[] {
  const issues: M6ValidationIssue[] = [];
  if (!config.confirmFromSettlementScreen) {
    issues.push({
      severity: 'error',
      field: 'confirmFromSettlementScreen',
      code: 'settlement_confirmation_required',
    });
  }
  if (!config.stopOnRecognitionFailure) {
    issues.push({
      severity: 'error',
      field: 'stopOnRecognitionFailure',
      code: 'recognition_failure_must_stop',
    });
  }
  if (config.autoBackfill.enabled) {
    if (!inGameFormation?.enabled) {
      issues.push({
        severity: 'error',
        field: 'autoBackfill.enabled',
        code: 'auto_backfill_requires_in_game_formation',
      });
    }
    if (config.autoBackfill.allowedServantIds.length === 0) {
      issues.push({
        severity: 'error',
        field: 'autoBackfill.allowedServantIds',
        code: 'auto_backfill_requires_allowed_pool',
      });
    }
    if (!config.autoBackfill.protectSupportSlot) {
      issues.push({
        severity: 'error',
        field: 'autoBackfill.protectSupportSlot',
        code: 'auto_backfill_must_protect_support_slot',
      });
    }
    if (computeBondBackfillEligibleSlots(config, supportSlot).length === 0) {
      issues.push({
        severity: 'error',
        field: 'autoBackfill.protectedCoreSlots',
        code: 'auto_backfill_no_eligible_slots',
      });
    }
  }
  return issues;
}
