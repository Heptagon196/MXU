import { validateFga, type BattleEntry, type FgaConfig, type JsonValue } from '../battleLibrary';
import { chaldeaRegionForFga, readChaldeaConfig } from '../chaldeaConfig';
import type {
  BattleCollectionRecord,
  OnlineAiSkillMeta,
  OnlinePartyCollectionMeta,
  OnlinePartyMeta,
  PartyCollectionArchive,
  UgcRegion,
} from './types';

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
  let out = text;
  for (const rx of LOCAL_PATH_PATTERNS) {
    rx.lastIndex = 0;
    out = out.replace(rx, '[已脱敏路径]');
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
        message: `字段 ${path} 疑似包含凭据/令牌，已自动脱敏`,
        sample: `${secrets[0].slice(0, 8)}…`,
      });
      next = redactSecrets(next);
    }
    const paths = detectLocalPaths(next);
    if (paths.length > 0) {
      warnings.push({
        field: path,
        kind: 'local_path',
        message: `字段 ${path} 包含疑似本机绝对路径`,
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
          message: `已移除禁止分享的敏感字段 ${k}`,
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
        message: `已自动清空 ${existing.length} 个好友助战名称以保护隐私`,
        sample: existing.slice(0, 3).join(', '),
      });
    }
    validated.support_friend_names_list = [];
  }

  if (clearNotes && typeof validated.autoskill_notes === 'string' && validated.autoskill_notes) {
    warnings.push({
      field: 'autoskill_notes',
      kind: 'privacy_note',
      message: '已按选择清空个人备注',
      sample: validated.autoskill_notes.slice(0, 40),
    });
    validated.autoskill_notes = '';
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
      '未命名配队',
    description:
      overrides?.description ?? String(data.autoskill_notes ?? '').trim(),
    region: overrides?.region !== undefined ? overrides.region : inferredRegion,
    questId: overrides?.questId !== undefined ? overrides.questId : (chaldea?.quest?.id ?? null),
    questName: overrides?.questName,
    tags: overrides?.tags ?? [],
    servantIds: overrides?.servantIds ?? servantIds,
    craftEssenceIds: overrides?.craftEssenceIds ?? craftEssenceIds,
    hasConditionalBattle: overrides?.hasConditionalBattle ?? hasConditionalBattle,
    createdAt: overrides?.createdAt ?? now,
    updatedAt: overrides?.updatedAt ?? now,
  };
}

export function buildPartyDiscussionTitle(meta: OnlinePartyMeta): string {
  const regionPart = (meta.region ?? 'ALL').toUpperCase();
  const tagsPart = meta.tags.length > 0 ? `[${meta.tags.slice(0, 3).join('/')}]` : '';
  return `[配队][${regionPart}]${tagsPart} ${meta.displayName}`.trim();
}

export function buildCollectionDiscussionTitle(meta: OnlinePartyCollectionMeta): string {
  const regionPart = (meta.region ?? 'ALL').toUpperCase();
  return `[合集][${regionPart}][${meta.itemCount}队] ${meta.displayName}`.trim();
}

export function buildSkillDiscussionTitle(meta: OnlineAiSkillMeta): string {
  const tagsPart = meta.tags.length > 0 ? `[${meta.tags.slice(0, 3).join('/')}]` : '[通用]';
  return `[Skill]${tagsPart} ${meta.title}`.trim();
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
  const name = typeof metaObj.name === 'string' && metaObj.name.trim() ? metaObj.name.trim() : '导入合集';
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
