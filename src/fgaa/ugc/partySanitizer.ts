import i18n from 'i18next';
import { validateFga, type BattleEntry, type FgaConfig, type JsonValue } from '../battleLibrary';
import { chaldeaRegionForFga, readChaldeaConfig } from '../chaldeaConfig';
import type {
  BattleCollectionRecord,
  OnlineAiSkillMeta,
  OnlinePartyCollectionMeta,
  OnlinePartyMeta,
  PartyCollectionArchive,
  UgcAssumedRequirements,
  UgcDiscussionSummary,
  UgcRegion,
  UgcSimulationProof,
  UgcTelemetrySummary,
  UgcVerificationMeta,
  UgcVerificationProfile,
  UgcVerificationWaiver,
} from './types';
import type {
  RunTelemetrySummary,
  TelemetryDeviceClass,
  TelemetryServer,
} from '../telemetry/types';

function tugc(key: string, fallback: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) return fallback;
  const res = i18n.t(key, { ns: 'fgaa', defaultValue: fallback, ...options });
  return typeof res === 'string' && res.length > 0 ? res : fallback;
}

export interface SanitizationWarning {
  field: string;
  kind: 'friend_names' | 'local_path' | 'secret_token' | 'privacy_note';
  message: string;
  sample: string;
}

export interface PartySanitizationResult {
  sanitized: FgaConfig;
  warnings: SanitizationWarning[];
  removedFriendNames: string[];
  strippedPathFields: string[];
}

export interface SanitizePartyOptions {
  /** Default true: always clear support_friend_names_list before sharing. */
  clearFriendNames?: boolean;
  /** Default false on preview, true when user clicks one-click clear or exports repo bundle. */
  stripLocalPaths?: boolean;
  /** Optional: clear autoskill_notes completely if user wants zero personal notes. */
  clearNotes?: boolean;
}

const LOCAL_PATH_PATTERNS: RegExp[] = [
  /[A-Za-z]:\\(?:Users|Documents and Settings|Program Files|Windows|Desktop|Downloads)[^\s"'`<>|]*/gi,
  /[A-Za-z]:\/(?:Users|Desktop|Downloads)[^\s"'`<>|]*/gi,
  /\/Users\/[^\s"'`<>|]+/g,
  /\/home\/[^\s"'`<>|]+/g,
  /\/storage\/emulated\/\d+\/[^\s"'`<>|]+/g,
  /\/data\/(?:data|user\/\d+)\/[^\s"'`<>|]+/g,
  /file:\/\/\/[^\s"'`<>|]+/gi,
];

const SECRET_PATTERNS: RegExp[] = [
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
];

const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  'apiKey',
  'api_key',
  'secret',
  'token',
  'githubToken',
  'accountSnapshot',
  'inventory',
  'deviceId',
  'controllerId',
  'adbSerial',
]);

function detectLocalPaths(text: string): string[] {
  const hits: string[] = [];
  for (const rx of LOCAL_PATH_PATTERNS) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      hits.push(m[0]);
    }
  }
  return hits;
}

function detectSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const rx of SECRET_PATTERNS) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      hits.push(m[0]);
    }
  }
  return hits;
}

function redactLocalPaths(text: string): string {
  const placeholder = tugc('ugc.sanitizer.redactedPath', '[REDACTED_PATH]');
  let out = text;
  for (const rx of LOCAL_PATH_PATTERNS) {
    rx.lastIndex = 0;
    out = out.replace(rx, placeholder);
  }
  return out;
}

function redactSecrets(text: string): string {
  let out = text;
  for (const rx of SECRET_PATTERNS) {
    rx.lastIndex = 0;
    out = out.replace(rx, '[REDACTED]');
  }
  return out;
}

function scanAndSanitizeValue(
  value: JsonValue,
  path: string,
  options: { stripLocalPaths: boolean },
  warnings: SanitizationWarning[],
  strippedPathFields: string[],
): JsonValue {
  if (typeof value === 'string') {
    let next = value;
    const secrets = detectSecrets(next);
    if (secrets.length > 0) {
      warnings.push({
        field: path,
        kind: 'secret_token',
        message: tugc(
          'ugc.sanitizer.warnSecretToken',
          `Field ${path} appears to contain a token/credential and was redacted automatically`,
          { field: path },
        ),
        sample: `${secrets[0].slice(0, 8)}…`,
      });
      next = redactSecrets(next);
    }
    const paths = detectLocalPaths(next);
    if (paths.length > 0) {
      warnings.push({
        field: path,
        kind: 'local_path',
        message: tugc(
          'ugc.sanitizer.warnLocalPath',
          `Field ${path} appears to contain a local absolute path`,
          { field: path },
        ),
        sample: paths[0].slice(0, 64),
      });
      if (options.stripLocalPaths) {
        next = redactLocalPaths(next);
        if (!strippedPathFields.includes(path)) strippedPathFields.push(path);
      }
    }
    return next;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      scanAndSanitizeValue(item, `${path}[${idx}]`, options, warnings, strippedPathFields),
    );
  }
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_TOP_LEVEL_KEYS.has(k)) {
        warnings.push({
          field: path ? `${path}.${k}` : k,
          kind: 'secret_token',
          message: tugc(
            'ugc.sanitizer.warnForbiddenKey',
            `Removed forbidden sensitive field ${k}`,
            { field: k },
          ),
          sample: k,
        });
        continue;
      }
      out[k] = scanAndSanitizeValue(
        v,
        path ? `${path}.${k}` : k,
        options,
        warnings,
        strippedPathFields,
      );
    }
    return out;
  }
  return value;
}

/**
 * Sanitizes an FgaConfig before community sharing or repository export.
 * - Clears `support_friend_names_list` by default.
 * - Always redacts tokens/secrets and strips forbidden sensitive keys.
 * - Detects local absolute paths across all string fields and strips them when requested.
 */
export function sanitizePartyForSharing(
  rawData: FgaConfig,
  options?: SanitizePartyOptions,
): PartySanitizationResult {
  const clearFriendNames = options?.clearFriendNames !== false;
  const stripLocalPaths = options?.stripLocalPaths === true;
  const clearNotes = options?.clearNotes === true;

  const validated = validateFga(rawData);
  const warnings: SanitizationWarning[] = [];
  const removedFriendNames: string[] = [];
  const strippedPathFields: string[] = [];

  if (clearFriendNames && Array.isArray(validated.support_friend_names_list)) {
    const existing = validated.support_friend_names_list.filter(
      (x): x is string => typeof x === 'string' && x.trim().length > 0,
    );
    if (existing.length > 0) {
      removedFriendNames.push(...existing);
      warnings.push({
        field: 'support_friend_names_list',
        kind: 'friend_names',
        message: tugc(
          'ugc.sanitizer.warnFriendNames',
          `Cleared ${existing.length} friend support name(s) for privacy`,
          { count: existing.length },
        ),
        sample: existing.slice(0, 3).join(', '),
      });
    }
    validated.support_friend_names_list = [];
  }

  if (clearNotes && typeof validated.autoskill_notes === 'string' && validated.autoskill_notes) {
    warnings.push({
      field: 'autoskill_notes',
      kind: 'privacy_note',
      message: tugc('ugc.sanitizer.warnClearedNotes', 'Cleared personal notes as requested'),
      sample: validated.autoskill_notes.slice(0, 40),
    });
    validated.autoskill_notes = '';
  }

  if (
    validated.fgaa_chaldea &&
    typeof validated.fgaa_chaldea === 'object' &&
    !Array.isArray(validated.fgaa_chaldea)
  ) {
    const chaldeaObj = validated.fgaa_chaldea as Record<string, JsonValue>;
    if (
      chaldeaObj.recommendedNavPack &&
      typeof chaldeaObj.recommendedNavPack === 'object' &&
      !Array.isArray(chaldeaObj.recommendedNavPack)
    ) {
      const rec = chaldeaObj.recommendedNavPack as Record<string, JsonValue>;
      if (typeof rec.sourceHint === 'string' && detectLocalPaths(rec.sourceHint).length > 0) {
        warnings.push({
          field: 'fgaa_chaldea.recommendedNavPack.sourceHint',
          kind: 'local_path',
          message: tugc(
            'ugc.sanitizer.warnLocalPath',
            'Field fgaa_chaldea.recommendedNavPack.sourceHint appears to contain a local absolute path',
            { field: 'fgaa_chaldea.recommendedNavPack.sourceHint' },
          ),
          sample: rec.sourceHint.slice(0, 64),
        });
        rec.sourceHint = null;
        strippedPathFields.push('fgaa_chaldea.recommendedNavPack.sourceHint');
      }
    }
  }

  const sanitized = scanAndSanitizeValue(
    validated,
    '',
    { stripLocalPaths },
    warnings,
    strippedPathFields,
  ) as FgaConfig;

  return {
    sanitized: validateFga(sanitized),
    warnings,
    removedFriendNames,
    strippedPathFields,
  };
}

export function extractOnlinePartyMeta(
  data: FgaConfig,
  overrides?: Partial<OnlinePartyMeta>,
): OnlinePartyMeta {
  const now = new Date().toISOString();
  const chaldeaState = readChaldeaConfig(data);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;

  const servantIds: number[] = [];
  const craftEssenceIds: number[] = [];
  if (chaldea?.formation) {
    for (const slot of chaldea.formation.slots) {
      if (typeof slot.svtId === 'number' && !servantIds.includes(slot.svtId)) {
        servantIds.push(slot.svtId);
      }
      if (typeof slot.ceId === 'number' && !craftEssenceIds.includes(slot.ceId)) {
        craftEssenceIds.push(slot.ceId);
      }
    }
  }

  const inferredRegion: UgcRegion | null =
    chaldea?.region ??
    (typeof data.battle_config_server === 'string'
      ? chaldeaRegionForFga(data.battle_config_server)
      : null);

  const cmd = String(data.autoskill_cmd ?? '');
  const hasConditionalBattle =
    cmd.includes('?') ||
    cmd.includes('if') ||
    Boolean(chaldea && 'conditionalBranches' in chaldea);

  return {
    schemaVersion: 1,
    kind: 'fgaa.onlineParty',
    id: overrides?.id ?? `party_${Date.now().toString(36)}`,
    displayName:
      overrides?.displayName?.trim() ||
      String(data.autoskill_name ?? '').trim() ||
      tugc('ugc.sanitizer.unnamedParty', 'Untitled Party'),
    description:
      overrides?.description ?? String(data.autoskill_notes ?? '').trim(),
    region: overrides?.region !== undefined ? overrides.region : inferredRegion,
    questId: overrides?.questId !== undefined ? overrides.questId : (chaldea?.quest?.id ?? null),
    questName: overrides?.questName,
    tags: overrides?.tags ?? [],
    servantIds: overrides?.servantIds ?? servantIds,
    craftEssenceIds: overrides?.craftEssenceIds ?? craftEssenceIds,
    hasConditionalBattle: overrides?.hasConditionalBattle ?? hasConditionalBattle,
    ...(overrides?.telemetrySummary !== undefined
      ? { telemetrySummary: sanitizeTelemetrySummary(overrides.telemetrySummary) }
      : {}),
    ...(overrides?.verification !== undefined
      ? { verification: sanitizeVerificationMeta(overrides.verification) }
      : {}),
    createdAt: overrides?.createdAt ?? now,
    updatedAt: overrides?.updatedAt ?? now,
  };
}

export function buildPartyDiscussionTitle(meta: OnlinePartyMeta): string {
  const tag = tugc('ugc.sanitizer.partyTitleTag', '配队');
  const regionPart = (meta.region ?? 'ALL').toUpperCase();
  const tagsPart = meta.tags.length > 0 ? `[${meta.tags.slice(0, 3).join('/')}]` : '';
  return `[${tag}][${regionPart}]${tagsPart} ${meta.displayName}`.trim();
}

export function buildCollectionDiscussionTitle(meta: OnlinePartyCollectionMeta): string {
  const tag = tugc('ugc.sanitizer.collectionTitleTag', '合集');
  const regionPart = (meta.region ?? 'ALL').toUpperCase();
  const countPart = tugc('ugc.sanitizer.collectionCountTag', `${meta.itemCount}队`, {
    count: meta.itemCount,
  });
  return `[${tag}][${regionPart}][${countPart}] ${meta.displayName}`.trim();
}

export function buildSkillDiscussionTitle(meta: OnlineAiSkillMeta): string {
  const fallbackTag = tugc('ugc.sanitizer.generalTag', 'General');
  const tagsPart = meta.tags.length > 0 ? `[${meta.tags.slice(0, 3).join('/')}]` : `[${fallbackTag}]`;
  return `[Skill]${tagsPart} ${meta.title}`.trim();
}

const VALID_UGC_REGIONS = new Set<UgcRegion>(['cn', 'jp', 'tw', 'na', 'kr']);

export function normalizeUgcRegion(raw: string | null | undefined): UgcRegion | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'en' || lower === 'us') return 'na';
  return VALID_UGC_REGIONS.has(lower as UgcRegion) ? (lower as UgcRegion) : null;
}

/**
 * Parses leading `[Tag][Region]` prefixes from discussion titles across both legacy CN tags
 * (`[配队]`, `[合集]`) and localized/neutral tags (`[Party]`, `[Collection]`, `[編成]`, `[파티]`, `[Skill]`).
 */
export function parseDiscussionTitleMeta(title: string): {
  kind: 'party' | 'collection' | 'skill' | null;
  region: UgcRegion | null;
} {
  let kind: 'party' | 'collection' | 'skill' | null = null;
  let region: UgcRegion | null = null;
  const brackets = title.match(/\[[^\]]+\]/g) ?? [];
  for (const token of brackets.slice(0, 4)) {
    const inner = token.slice(1, -1).trim();
    const lower = inner.toLowerCase();
    if (!kind) {
      if (
        inner === '配队' ||
        inner === '配隊' ||
        lower === 'party' ||
        inner === '編成' ||
        inner === '파티'
      ) {
        kind = 'party';
        continue;
      }
      if (
        inner === '合集' ||
        lower === 'collection' ||
        inner === 'コレクション' ||
        inner === '컬렉션'
      ) {
        kind = 'collection';
        continue;
      }
      if (lower === 'skill') {
        kind = 'skill';
        continue;
      }
    }
    if (!region) {
      const parsedRegion = normalizeUgcRegion(inner);
      if (parsedRegion) {
        region = parsedRegion;
      }
    }
  }
  return { kind, region };
}

export function resolveDiscussionRegion(
  item: Pick<UgcDiscussionSummary, 'region' | 'title'>,
): UgcRegion | null {
  return normalizeUgcRegion(item.region) ?? parseDiscussionTitleMeta(item.title).region;
}

export function matchesUgcRegionFilter(
  item: Pick<UgcDiscussionSummary, 'region' | 'title'>,
  regionFilter: 'ALL' | UgcRegion,
): boolean {
  if (regionFilter === 'ALL') return true;
  return resolveDiscussionRegion(item) === regionFilter;
}

export function buildPartyCollectionArchive(
  collection: BattleCollectionRecord,
  entries: BattleEntry[],
  options?: SanitizePartyOptions,
): { archive: PartyCollectionArchive; warnings: SanitizationWarning[] } {
  const warnings: SanitizationWarning[] = [];
  const sanitizedEntries = entries.map((entry) => {
    const res = sanitizePartyForSharing(entry.data, {
      clearFriendNames: options?.clearFriendNames !== false,
      stripLocalPaths: options?.stripLocalPaths ?? true,
      clearNotes: options?.clearNotes ?? false,
    });
    for (const w of res.warnings) {
      warnings.push({
        ...w,
        field: `${String(entry.data.autoskill_name ?? entry.id)}.${w.field}`,
      });
    }
    return {
      id: entry.id,
      title: String(res.sanitized.autoskill_name ?? ''),
      data: res.sanitized,
    };
  });

  const archive: PartyCollectionArchive = {
    schemaVersion: 1,
    kind: 'fgaa.partyCollectionArchive',
    meta: {
      id: collection.id,
      name: collection.name,
      description: collection.description,
      region: collection.region ?? null,
      tags: [...collection.tags],
      exportedAt: new Date().toISOString(),
    },
    entries: sanitizedEntries,
  };

  return { archive, warnings };
}

export function parsePartyCollectionArchive(source: string): PartyCollectionArchive {
  if (source.length > 10 * 1024 * 1024) {
    throw new Error('ARCHIVE_TOO_LARGE');
  }
  const parsed: unknown = JSON.parse(source);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('INVALID_COLLECTION_ARCHIVE');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || obj.kind !== 'fgaa.partyCollectionArchive') {
    throw new Error('INVALID_COLLECTION_ARCHIVE');
  }
  if (!obj.meta || typeof obj.meta !== 'object' || !Array.isArray(obj.entries)) {
    throw new Error('INVALID_COLLECTION_ARCHIVE');
  }
  const metaObj = obj.meta as Record<string, unknown>;
  const name =
    typeof metaObj.name === 'string' && metaObj.name.trim()
      ? metaObj.name.trim()
      : tugc('ugc.sanitizer.importedCollection', 'Imported Collection');
  const validEntries: PartyCollectionArchive['entries'] = [];
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawData = 'data' in rec ? rec.data : rec;
    const validated = validateFga(rawData);
    validEntries.push({
      id: typeof rec.id === 'string' ? rec.id : undefined,
      title: typeof rec.title === 'string' ? rec.title : String(validated.autoskill_name ?? ''),
      data: validated,
    });
  }
  return {
    schemaVersion: 1,
    kind: 'fgaa.partyCollectionArchive',
    meta: {
      id: typeof metaObj.id === 'string' && metaObj.id ? metaObj.id : crypto.randomUUID(),
      name,
      description: typeof metaObj.description === 'string' ? metaObj.description : '',
      region:
        typeof metaObj.region === 'string' &&
        ['cn', 'jp', 'tw', 'na', 'kr'].includes(metaObj.region)
          ? (metaObj.region as UgcRegion)
          : null,
      tags: Array.isArray(metaObj.tags)
        ? metaObj.tags.filter((x): x is string => typeof x === 'string')
        : [],
      exportedAt:
        typeof metaObj.exportedAt === 'string' ? metaObj.exportedAt : new Date().toISOString(),
    },
    entries: validEntries,
  };
}

/** Deterministic canonical JSON stringification with sorted object keys (matches Rust canonical hash). */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${parts.join(',')}}`;
}

export async function computeCanonicalJsonSha256(value: unknown): Promise<string> {
  const text = canonicalJsonStringify(value);
  const bytes = new TextEncoder().encode(text);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback deterministic FNV-1a 64-bit hex if subtle crypto unavailable in constrained env
  let h1 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0');
}

const VALID_TELEMETRY_SERVERS = new Set<TelemetryServer>(['CN', 'JP', 'NA', 'TW', 'KR']);
const VALID_TELEMETRY_DEVICE_CLASSES = new Set<TelemetryDeviceClass>([
  'windows_emu',
  'android_local',
  'android_vdisplay',
]);

/**
 * Strictly sanitizes a telemetry summary for Phase 4 P4-6 UGC verification badges.
 * Whitelists ONLY the 6 aggregate fields (`runsCompleted`, `actual3TRate`, `medianDurationSec`,
 * `avgSupportRefreshes`, `deviceClass`, `server`) and strips all `runId`, `profileId`,
 * timestamps, friend PII, and local filesystem paths.
 */
export function sanitizeTelemetrySummary(raw: unknown): UgcTelemetrySummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const runsCompletedRaw = obj.runsCompleted;
  if (
    typeof runsCompletedRaw !== 'number' ||
    !Number.isFinite(runsCompletedRaw) ||
    runsCompletedRaw <= 0
  ) {
    return null;
  }

  const actual3TRateRaw = obj.actual3TRate;
  const medianDurationSecRaw = obj.medianDurationSec;
  const avgSupportRefreshesRaw = obj.avgSupportRefreshes;
  const deviceClassRaw = obj.deviceClass;
  const serverRaw = typeof obj.server === 'string' ? obj.server.trim().toUpperCase() : '';
  const normalizedServer = serverRaw === 'EN' || serverRaw === 'US' ? 'NA' : serverRaw;

  if (
    typeof actual3TRateRaw !== 'number' ||
    !Number.isFinite(actual3TRateRaw) ||
    typeof medianDurationSecRaw !== 'number' ||
    !Number.isFinite(medianDurationSecRaw) ||
    medianDurationSecRaw < 0 ||
    typeof avgSupportRefreshesRaw !== 'number' ||
    !Number.isFinite(avgSupportRefreshesRaw) ||
    avgSupportRefreshesRaw < 0 ||
    typeof deviceClassRaw !== 'string' ||
    !VALID_TELEMETRY_DEVICE_CLASSES.has(deviceClassRaw as TelemetryDeviceClass) ||
    !VALID_TELEMETRY_SERVERS.has(normalizedServer as TelemetryServer)
  ) {
    return null;
  }

  return {
    runsCompleted: Math.round(runsCompletedRaw),
    actual3TRate: Math.round(Math.min(1, Math.max(0, actual3TRateRaw)) * 10000) / 10000,
    medianDurationSec: Math.round(medianDurationSecRaw * 10) / 10,
    avgSupportRefreshes: Math.round(avgSupportRefreshesRaw * 100) / 100,
    deviceClass: deviceClassRaw as TelemetryDeviceClass,
    server: normalizedServer as TelemetryServer,
  };
}

/**
 * Converts an aggregated `RunTelemetrySummary` into a strictly sanitized `UgcTelemetrySummary`.
 */
export function buildSanitizedUgcTelemetrySummary(
  summary: RunTelemetrySummary | null | undefined,
  fallbackServer?: TelemetryServer,
): UgcTelemetrySummary | null {
  if (!summary || summary.completedCount <= 0) return null;
  const server = summary.server ?? fallbackServer;
  if (!server) return null;
  return sanitizeTelemetrySummary({
    runsCompleted: summary.completedCount,
    actual3TRate: summary.actual3TRate,
    medianDurationSec: summary.medianDurationMs / 1000,
    avgSupportRefreshes: summary.avgSupportRefreshes,
    deviceClass: summary.deviceClass,
    server,
  });
}

const VALID_VERIFICATION_PROFILES = new Set<UgcVerificationProfile>([
  'fast_0.9',
  'standard_0.9',
  'exhaustive_0.9',
]);
const SAFE_CLASS_KEY_RE = /^[a-z0-9_]{1,32}$/;
const SAFE_SHA256_DIGEST_RE = /^sha256:[a-f0-9]{16,64}$/i;

function clampRate4(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

function sanitizeAssumedRequirements(raw: unknown): UgcAssumedRequirements | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const classBoardMin: Record<string, number> = {};
  if (obj.classBoardMin && typeof obj.classBoardMin === 'object' && !Array.isArray(obj.classBoardMin)) {
    for (const [k, v] of Object.entries(obj.classBoardMin as Record<string, unknown>)) {
      const normalizedKey = k.trim().toLowerCase();
      if (!SAFE_CLASS_KEY_RE.test(normalizedKey)) continue;
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        classBoardMin[normalizedKey] = Math.min(10000, Math.round(v));
      }
    }
  }
  const grandBoardMin =
    typeof obj.grandBoardMin === 'number' && Number.isFinite(obj.grandBoardMin) && obj.grandBoardMin >= 0
      ? Math.min(10000, Math.round(obj.grandBoardMin))
      : 0;
  return {
    classBoardMin,
    grandBoardMin,
    usesCritLuck: Boolean(obj.usesCritLuck),
    requiresOrderChange: Boolean(obj.requiresOrderChange),
  };
}

function sanitizeSimulationProof(raw: unknown): UgcSimulationProof | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const profile = typeof obj.profile === 'string' ? obj.profile.trim() : '';
  if (!VALID_VERIFICATION_PROFILES.has(profile as UgcVerificationProfile)) return null;

  const sampleCount = obj.sampleCount;
  const passRate = obj.passRate;
  const execSafePassRate = obj.execSafePassRate;
  if (
    typeof sampleCount !== 'number' ||
    !Number.isFinite(sampleCount) ||
    sampleCount <= 0 ||
    typeof passRate !== 'number' ||
    !Number.isFinite(passRate) ||
    typeof execSafePassRate !== 'number' ||
    !Number.isFinite(execSafePassRate)
  ) {
    return null;
  }

  const planFingerprint = typeof obj.planFingerprint === 'string' ? obj.planFingerprint.trim().toLowerCase() : '';
  const proofDigest = typeof obj.proofDigest === 'string' ? obj.proofDigest.trim().toLowerCase() : '';
  if (!SAFE_SHA256_DIGEST_RE.test(planFingerprint) || !SAFE_SHA256_DIGEST_RE.test(proofDigest)) {
    return null;
  }

  const assumedRequirements = sanitizeAssumedRequirements(obj.assumedRequirements);
  if (!assumedRequirements) return null;

  return {
    profile: profile as UgcVerificationProfile,
    sampleCount: Math.max(1, Math.min(100000, Math.round(sampleCount))),
    passRate: clampRate4(passRate),
    execSafePassRate: clampRate4(execSafePassRate),
    assumedRequirements,
    planFingerprint,
    proofDigest,
  };
}

function sanitizeVerificationWaiver(raw: unknown): UgcVerificationWaiver | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.reason !== 'unsupported_mechanic') return null;
  const rawNote = typeof obj.note === 'string' ? obj.note.trim() : '';
  const cleanNote = rawNote ? redactLocalPaths(redactSecrets(rawNote)).slice(0, 240) : '';
  return cleanNote
    ? { reason: 'unsupported_mechanic', note: cleanNote }
    : { reason: 'unsupported_mechanic' };
}

/**
 * Strictly sanitizes a `UgcVerificationMeta` payload for Phase 4 P4-6a.
 * Whitelists exact verification fields, clamps pass rates to [0, 1], redacts paths/secrets
 * from waiver notes, and delegates `telemetrySummary` to `sanitizeTelemetrySummary`.
 */
export function sanitizeVerificationMeta(raw: unknown): UgcVerificationMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;

  const rawDataVer = typeof obj.chaldeaDataVersion === 'string' ? obj.chaldeaDataVersion.trim() : '';
  const chaldeaDataVersion = rawDataVer
    ? redactLocalPaths(redactSecrets(rawDataVer)).slice(0, 64)
    : '0';

  const rawCapVer = typeof obj.capabilityVersion === 'string' ? obj.capabilityVersion.trim() : '';
  const capabilityVersion = rawCapVer
    ? redactLocalPaths(redactSecrets(rawCapVer)).slice(0, 64)
    : 'fgaa-cond-v1';

  const simulationProof = sanitizeSimulationProof(obj.simulationProof);
  const waiver = sanitizeVerificationWaiver(obj.waiver);
  const telemetrySummary = sanitizeTelemetrySummary(obj.telemetrySummary);

  if (!simulationProof && !waiver && !telemetrySummary) {
    return null;
  }

  return {
    schemaVersion: 1,
    chaldeaDataVersion,
    capabilityVersion,
    ...(simulationProof ? { simulationProof } : {}),
    ...(waiver ? { waiver } : {}),
    ...(telemetrySummary ? { telemetrySummary } : {}),
  };
}
