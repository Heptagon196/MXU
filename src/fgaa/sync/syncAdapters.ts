import i18n from 'i18next';
import { validateFga, type BattleEntry, type BattleLibrary, type FgaConfig } from '../battleLibrary';

function tsync(key: string, defaultValue: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) {
    if (!options) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
  }
  return i18n.t(key, { ns: 'fgaa', defaultValue, ...options });
}
import { validateChaldeaSettings, type ChaldeaSettings } from '../chaldeaSettings';
import { defaultEditorPreferences, type EditorPreferences } from '../editorPreferences';
import { validateGlobals, type GlobalSettings } from '../globalSettings';
import type { MemoryEntry } from '../ai/accountMemory';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import type { ChatAttachmentItem, ChatBranchNode, ChatSessionRecord } from '../ai/chatSessionStore';
import type { LongTermPlanRecord } from '../ai/longTermPlanner';
import type { AiHostConfig, AiProviderConfig, ArtifactRecord, PendingUserInteraction } from '../ai/types';
import type { SchedulePolicy } from '../../types/interface';
import type {
  VoiceManualRevision,
  VoiceModelTranscript,
  VoiceSyncPayload,
  VoiceTranscriptRecord,
} from '../chaldea/voice/types';
import {
  SUPPORTED_MANIFEST_SCHEMA_VERSION,
  type ConflictResolutionChoice,
  type CustomSupportImageRef,
  type FirstSyncCategorySummary,
  type FirstSyncPreview,
  type GuardedAiProviderConfig,
  type LocalBaselineEntry,
  type LocalSyncBaselineState,
  type MissingAssetsSummary,
  type PendingBaseUrlChange,
  type SyncConflictItem,
  type SyncObjectCategory,
  type SyncedAccountMemoryPayload,
  type SyncedAccountSnapshotPayload,
  type SyncedAiProviderPortable,
  type SyncedAiSettingsPortable,
  type SyncedArtifactPayload,
  type SyncedBattlePayload,
  type SyncedChatSessionPayload,
  type SyncedGlobalSettingsPayload,
  type SyncedLongTermPlanPayload,
  type SyncedMxuPortableSettings,
  type SyncedSchedulePayload,
  type WebDavManifestObjectEntry,
  type WebDavRemoteManifest,
  type WebDavSyncScopes,
} from './types';

// ============================================================================
// Hashing, ID hygiene & untrusted input guards
// ============================================================================

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const FORBIDDEN_SECRET_KEYS = new Set([
  'password',
  'apiKey',
  'api_key',
  'secret',
  'token',
  'passphrase',
  'cdk',
  'cdkEncrypted',
  'githubPat',
  'mirrorChyan',
  'proxy',
  'savedDevice',
  'controllerId',
  'resourceId',
  'preActions',
  'windowSize',
  'windowPosition',
  'backgroundImage',
  'webServerEnabled',
  'webServerPort',
  'allowLanAccess',
  'agentConsoleEnabled',
  'agentConsolePort',
  'agentConsoleScope',
  'agentConsoleSettings',
  'agentConsoleSessions',
  'agentConsoleMcpClients',
  'agentConsoleAudit',
  'agentConsole',
  'agent-console',
  'trustedPeers',
  'trusted-peers',
  'remotePeers',
  'remote-peers',
  'agentDrafts',
  'agent-drafts',
  'agentStaged',
  'agent-staged',
  'peerToken',
  'csrfToken',
  'tcpCompatMode',
  'minimizeToTray',
  'singleInstance',
  'autoStartInstanceId',
  'autoRunOnLaunch',
  'devMode',
  'onboardingCompleted',
  'welcomeShownHash',
  'recentlyClosed',
  'lastActiveInstanceId',
]);

const FORBIDDEN_LONG_TASK_KEYS = new Set([
  'jobId',
  'progressCard',
  'runId',
  'longTaskCenter',
  'executionQueue',
  'checkpoints',
  'intermediateResults',
  'runLogs',
  'grantToken',
  'leaseId',
  'generation',
]);

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/** Deterministic non-cryptographic 64-bit FNV-1a hex digest for stable opaque IDs & change checks. */
export function stableHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (ch + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function contentDigest(value: unknown): string {
  // Exclude volatile export-time top-level `updatedAt` so re-exporting unchanged local objects
  // preserves exact baseline digest equality (crucial for clean tombstone anti-resurrection).
  if (isPlainObject(value) && 'updatedAt' in value) {
    const { updatedAt: _ignored, ...semantic } = value;
    return stableHashHex(canonicalJson(semantic));
  }
  return stableHashHex(canonicalJson(value));
}

export function makeOpaqueObjectId(category: SyncObjectCategory, stableKey: string): string {
  // Never place raw account names, nicknames, or chat titles into object IDs or filenames.
  return `${category}_${stableHashHex(`${category}:${stableKey}`)}`;
}

export function makeSupportBlobId(kind: 'servant' | 'ce' | 'friend', name: string): string {
  return `blob_sup_${kind}_${stableHashHex(`${kind}:${name}`)}`;
}

export function makeAttachmentBlobId(sessionId: string, attachmentId: string): string {
  return `blob_att_${stableHashHex(`${sessionId}:${attachmentId}`)}`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates untrusted remote JSON recursively against prototype pollution and excessive depth. */
export function assertSafeUntrustedInput(value: unknown, maxDepth = 24): void {
  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth) {
      throw new Error('UNTRUSTED_INPUT_TOO_DEEP');
    }
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const key of Object.keys(node as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`UNTRUSTED_INPUT_FORBIDDEN_KEY:${key}`);
      }
      walk((node as Record<string, unknown>)[key], depth + 1);
    }
  };
  walk(value, 0);
}

export function validateSafeRelativeImagePath(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 240) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    return false;
  }
  if (trimmed.includes('\0') || trimmed.includes(':')) return false;
  const parts = trimmed.split(/[\\/]+/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
    if (WINDOWS_RESERVED_NAME.test(part)) return false;
  }
  return true;
}

export function isCategorySensitive(category: SyncObjectCategory | string): boolean {
  return (
    category === 'account_snapshot' ||
    category === 'account_memory' ||
    category === 'ai_session' ||
    category === 'ai_artifact'
  );
}

export function isCategoryEnabled(
  category: SyncObjectCategory,
  scopes: WebDavSyncScopes,
): boolean {
  switch (category) {
    case 'battle':
      return scopes.battles;
    case 'global_settings':
      return scopes.globalSettings;
    case 'account_snapshot':
    case 'account_memory':
      return scopes.accountProfile;
    case 'ai_session':
      return scopes.aiChats;
    case 'ai_artifact':
      return scopes.attachments || scopes.personalReports;
    case 'schedule':
      return scopes.schedules;
    case 'long_term_plan':
      return scopes.longTermPlans;
  }
}

// ============================================================================
// 1. Battle & Custom Support Images Adapter
// ============================================================================

export interface SupportImageReference {
  kind: 'servant' | 'ce' | 'friend';
  name: string;
}

export function extractReferencedSupportImages(config: FgaConfig): SupportImageReference[] {
  const refs: SupportImageReference[] = [];
  const seen = new Set<string>();
  const mapping: Array<[string, 'servant' | 'ce' | 'friend']> = [
    ['support_pref_servant_list', 'servant'],
    ['support_pref_ce_list', 'ce'],
    ['support_friend_names_list', 'friend'],
  ];
  for (const [field, kind] of mapping) {
    const raw = config[field];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || !validateSafeRelativeImagePath(trimmed)) continue;
      const key = `${kind}:${trimmed}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ kind, name: trimmed });
    }
  }
  return refs;
}

export function exportBattleEntryForSync(
  entry: BattleEntry,
  options?: {
    customSupportImages?: Array<{
      kind: 'servant' | 'ce' | 'friend';
      name: string;
      sha256?: string;
    }>;
    updatedAt?: string;
  },
): { objectId: string; payload: SyncedBattlePayload; blobRefs: string[] } {
  const cleanData = validateFga(entry.data);
  // Strip any accidental host/session keys
  for (const forbidden of FORBIDDEN_SECRET_KEYS) {
    if (forbidden in cleanData) {
      delete cleanData[forbidden];
    }
  }
  const referenced = extractReferencedSupportImages(cleanData);
  const customMap = new Map(
    (options?.customSupportImages ?? []).map((img) => [`${img.kind}:${img.name}`, img]),
  );
  const referencedSupportImages: CustomSupportImageRef[] = [];
  for (const ref of referenced) {
    const custom = customMap.get(`${ref.kind}:${ref.name}`);
    if (custom) {
      referencedSupportImages.push({
        kind: ref.kind,
        name: ref.name,
        blobId: makeSupportBlobId(ref.kind, ref.name),
        mimeType: 'image/png',
        ...(custom.sha256 ? { sha256: custom.sha256 } : {}),
      });
    }
  }
  const objectId = makeOpaqueObjectId('battle', entry.id);
  const payload: SyncedBattlePayload = {
    schemaVersion: 1,
    entryId: entry.id,
    data: cleanData,
    referencedSupportImages,
    updatedAt: options?.updatedAt ?? new Date().toISOString(),
  };
  return {
    objectId,
    payload,
    blobRefs: referencedSupportImages.map((img) => img.blobId),
  };
}

export function validateRemoteBattlePayload(raw: unknown): SyncedBattlePayload {
  assertSafeUntrustedInput(raw);
  if (!isPlainObject(raw)) throw new Error('INVALID_BATTLE_PAYLOAD');
  if (raw.schemaVersion !== 1) throw new Error('UNSUPPORTED_BATTLE_SCHEMA');
  if (typeof raw.entryId !== 'string' || !raw.entryId.trim()) {
    throw new Error('INVALID_BATTLE_ENTRY_ID');
  }
  const data = validateFga(raw.data);
  const refsRaw = Array.isArray(raw.referencedSupportImages) ? raw.referencedSupportImages : [];
  const referencedSupportImages: CustomSupportImageRef[] = [];
  for (const item of refsRaw) {
    if (!isPlainObject(item)) throw new Error('INVALID_SUPPORT_REF');
    const kind = item.kind;
    if (kind !== 'servant' && kind !== 'ce' && kind !== 'friend') {
      throw new Error('INVALID_SUPPORT_KIND');
    }
    if (typeof item.name !== 'string' || !validateSafeRelativeImagePath(item.name)) {
      throw new Error('INVALID_SUPPORT_IMAGE_PATH');
    }
    if (typeof item.blobId !== 'string' || !item.blobId.startsWith('blob_')) {
      throw new Error('INVALID_SUPPORT_BLOB_ID');
    }
    referencedSupportImages.push({
      kind,
      name: item.name,
      blobId: item.blobId,
      mimeType: 'image/png',
      ...(typeof item.sha256 === 'string' ? { sha256: item.sha256 } : {}),
    });
  }
  return {
    schemaVersion: 1,
    entryId: raw.entryId,
    data,
    referencedSupportImages,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

/** Fields whose concurrent divergent edits MUST preserve both versions for player comparison. */
const BATTLE_DUAL_VERSION_FIELDS = new Set([
  'autoskill_cmd',
  'autoskill_party',
  'chaldea',
  'card_priority',
  'servant_priority',
]);

export function threeWayMergeBattle(params: {
  objectId: string;
  base: SyncedBattlePayload | null;
  local: SyncedBattlePayload;
  remote: SyncedBattlePayload;
}): {
  merged: SyncedBattlePayload;
  conflict: SyncConflictItem | null;
} {
  const { objectId, base, local, remote } = params;
  const baseData = base?.data ?? {};
  const allKeys = new Set([
    ...Object.keys(baseData),
    ...Object.keys(local.data),
    ...Object.keys(remote.data),
  ]);
  const mergedData: FgaConfig = {};
  const conflictingFields: string[] = [];
  let hasDualVersionConflict = false;

  for (const key of allKeys) {
    const baseJson = key in baseData ? canonicalJson(baseData[key]) : undefined;
    const localJson = key in local.data ? canonicalJson(local.data[key]) : undefined;
    const remoteJson = key in remote.data ? canonicalJson(remote.data[key]) : undefined;

    if (localJson === remoteJson) {
      if (localJson !== undefined) mergedData[key] = structuredClone(local.data[key]);
      continue;
    }
    if (localJson === baseJson) {
      if (remoteJson !== undefined) mergedData[key] = structuredClone(remote.data[key]);
      continue;
    }
    if (remoteJson === baseJson) {
      if (localJson !== undefined) mergedData[key] = structuredClone(local.data[key]);
      continue;
    }
    // Both sides changed the same field to different values.
    conflictingFields.push(key);
    if (BATTLE_DUAL_VERSION_FIELDS.has(key)) {
      hasDualVersionConflict = true;
    }
    // Keep local in primary merged slot until user picks or saves both.
    if (localJson !== undefined) mergedData[key] = structuredClone(local.data[key]);
  }

  // Merge support image references union
  const imgMap = new Map<string, CustomSupportImageRef>();
  for (const ref of [...remote.referencedSupportImages, ...local.referencedSupportImages]) {
    imgMap.set(`${ref.kind}:${ref.name}`, ref);
  }

  const merged: SyncedBattlePayload = {
    schemaVersion: 1,
    entryId: local.entryId,
    data: validateFga(mergedData),
    referencedSupportImages: [...imgMap.values()],
    updatedAt:
      local.updatedAt >= remote.updatedAt ? local.updatedAt : remote.updatedAt,
  };

  if (conflictingFields.length === 0) {
    return { merged, conflict: null };
  }

  const battleName =
    String(local.data.autoskill_name ?? remote.data.autoskill_name ?? local.entryId);
  const conflict: SyncConflictItem = {
    conflictId: `conflict_${objectId}_${stableHashHex(conflictingFields.join(','))}`,
    objectId,
    category: 'battle',
    kind: hasDualVersionConflict ? 'battle_dual_version' : 'field_conflict',
    title: battleName,
    description: hasDualVersionConflict
      ? tsync(
          'sync.conflicts.battleDualVersionDesc',
          '双端离线同时修改了技能顺序/编队（{{fields}}），默认保留两版供比较。',
          { fields: conflictingFields.join(', ') },
        )
      : tsync('sync.conflicts.fieldsChangedDesc', '双端同时修改了字段：{{fields}}', {
          fields: conflictingFields.join(', '),
        }),
    localSummary: String(local.data.autoskill_cmd ?? local.data.autoskill_notes ?? battleName),
    remoteSummary: String(remote.data.autoskill_cmd ?? remote.data.autoskill_notes ?? battleName),
    localPayload: structuredClone(local),
    remotePayload: structuredClone(remote),
    basePayload: base ? structuredClone(base) : undefined,
    defaultStrategy: hasDualVersionConflict ? 'save_both' : 'keep_local',
  };

  return { merged, conflict };
}

export function createBattleConflictCopy(
  remote: SyncedBattlePayload,
  suffix = tsync('sync.conflicts.copySuffix', '冲突副本'),
): BattleEntry {
  const cloned = validateFga(remote.data);
  const origName = typeof cloned.autoskill_name === 'string' ? cloned.autoskill_name : 'Battle';
  cloned.autoskill_name = `${origName} (${suffix})`;
  const copyId = `${remote.entryId}_conflict_${stableHashHex(canonicalJson(cloned)).slice(0, 8)}`;
  return {
    id: copyId,
    data: cloned,
  };
}

export function evaluateMissingBattleAssets(params: {
  library: BattleLibrary;
  customRefsByEntryId: Record<string, CustomSupportImageRef[]>;
  localAvailableKeys: Set<string>;
  missingBlobIds?: Set<string>;
}): MissingAssetsSummary {
  const missingRequiredBattleBlobs: MissingAssetsSummary['missingRequiredBattleBlobs'] = [];
  const blockedSet = new Set<string>();

  for (const entry of params.library.entries) {
    const battleName = String(entry.data.autoskill_name ?? entry.id);
    const refs = params.customRefsByEntryId[entry.id] ?? [];
    for (const ref of refs) {
      const key = `${ref.kind}:${ref.name}`;
      const missingLocal = !params.localAvailableKeys.has(key);
      const missingRemoteBlob = params.missingBlobIds?.has(ref.blobId) ?? false;
      if (missingLocal || missingRemoteBlob) {
        blockedSet.add(entry.id);
        missingRequiredBattleBlobs.push({
          battleId: entry.id,
          battleName,
          blobId: ref.blobId,
          imageKind: ref.kind,
          imageName: ref.name,
        });
      }
    }
  }

  return {
    pendingOptionalBlobIds: [],
    missingRequiredBattleBlobs,
    blockedBattleIds: [...blockedSet],
    repairEntry: 'fgaa-sync',
  };
}

// ============================================================================
// 2. Global Settings Adapter (Strict Allowlist + AI BaseUrl Security Guard)
// ============================================================================

const PORTABLE_MXU_KEYS: Array<keyof SyncedMxuPortableSettings> = [
  'theme',
  'accentColor',
  'skinId',
  'skinReducedMotion',
  'language',
  'backgroundOpacity',
  'confirmBeforeDelete',
  'maxLogsPerInstance',
  'autoClearLogsOnLaunch',
  'scheduledUpdateCheckEnabled',
  'scheduledUpdateCheckTime',
  'showOptionPreview',
  'screenshotFrameRate',
  'hotkeys',
  'helpImproveSoftware',
  'customAccents',
  'globalOptionValues',
  'githubAcceleratorMirror',
];

export function exportPortableMxuSettings(rawSettings: Record<string, unknown>): SyncedMxuPortableSettings {
  const out: Record<string, unknown> = {};
  for (const key of PORTABLE_MXU_KEYS) {
    if (key in rawSettings && rawSettings[key] !== undefined) {
      if (key === 'globalOptionValues' && isPlainObject(rawSettings[key])) {
        // Strip any password-like option keys just in case
        const safeOpts: Record<string, unknown> = {};
        for (const [optKey, optVal] of Object.entries(rawSettings[key] as Record<string, unknown>)) {
          if (/password|secret|token|cdk|apikey|api_key/i.test(optKey)) continue;
          safeOpts[optKey] = structuredClone(optVal);
        }
        out[key] = safeOpts;
      } else {
        out[key] = structuredClone(rawSettings[key]);
      }
    }
  }
  return out as SyncedMxuPortableSettings;
}

export function exportPortableAiSettings(
  config: AiHostConfig,
  extras?: { customSystemPrompt?: string; searchOrder?: string[] },
): SyncedAiSettingsPortable {
  return {
    enabled: Boolean(config.enabled),
    providers: config.providers.map((p): SyncedAiProviderPortable => ({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      model: p.model,
      models: [...p.models],
      allowAccountSummary: p.allowAccountSummary ?? true,
      supportsTools: p.supportsTools,
      supportsVision: p.supportsVision,
      ...(p.contextWindowTokens !== undefined ? { contextWindowTokens: p.contextWindowTokens } : {}),
    })),
    plannerModel: config.plannerModel ? { ...config.plannerModel } : null,
    executorModel: config.executorModel ? { ...config.executorModel } : null,
    maxToolRounds: config.maxToolRounds,
    maxSimulationsPerRequest: config.maxSimulationsPerRequest,
    ...(config.autoCompactionEnabled !== undefined
      ? { autoCompactionEnabled: config.autoCompactionEnabled }
      : {}),
    ...(config.defaultContextWindowTokens !== undefined
      ? { defaultContextWindowTokens: config.defaultContextWindowTokens }
      : {}),
    enableExternalMcp: Boolean(config.enableExternalMcp),
    ...(extras?.customSystemPrompt !== undefined
      ? { customSystemPrompt: extras.customSystemPrompt }
      : {}),
    ...(extras?.searchOrder ? { searchOrder: [...extras.searchOrder] } : {}),
  };
}

export function exportGlobalSettingsForSync(input: {
  mxuRaw?: Record<string, unknown>;
  fga?: GlobalSettings;
  editorPreferences?: EditorPreferences;
  chaldea?: ChaldeaSettings;
  ai?: AiHostConfig;
  aiExtras?: { customSystemPrompt?: string; searchOrder?: string[] };
  updatedAt?: string;
}): SyncedGlobalSettingsPayload {
  return {
    schemaVersion: 1,
    ...(input.mxuRaw ? { mxu: exportPortableMxuSettings(input.mxuRaw) } : {}),
    ...(input.fga ? { fga: validateGlobals(input.fga) } : {}),
    ...(input.editorPreferences
      ? {
          editorPreferences: {
            stageTheme:
              input.editorPreferences.stageTheme === 'classic' ? 'classic' : 'default',
            battleEditorView:
              input.editorPreferences.battleEditorView === 'laplace' ? 'laplace' : 'stage',
            skillConfirm: Boolean(input.editorPreferences.skillConfirm),
          },
        }
      : {}),
    ...(input.chaldea ? { chaldea: validateChaldeaSettings(input.chaldea) } : {}),
    ...(input.ai ? { ai: exportPortableAiSettings(input.ai, input.aiExtras) } : {}),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  };
}

export function validateRemoteGlobalSettingsPayload(raw: unknown): SyncedGlobalSettingsPayload {
  assertSafeUntrustedInput(raw);
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    throw new Error('INVALID_GLOBAL_SETTINGS_PAYLOAD');
  }
  const result: SyncedGlobalSettingsPayload = {
    schemaVersion: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
  if (raw.mxu !== undefined) {
    if (!isPlainObject(raw.mxu)) throw new Error('INVALID_MXU_SETTINGS');
    result.mxu = exportPortableMxuSettings(raw.mxu);
  }
  if (raw.fga !== undefined) {
    result.fga = validateGlobals(raw.fga);
  }
  if (raw.editorPreferences !== undefined) {
    if (!isPlainObject(raw.editorPreferences)) throw new Error('INVALID_EDITOR_PREFS');
    const rawTheme = raw.editorPreferences.stageTheme;
    const legacyClassic = raw.editorPreferences.classicSkillEditor === true;
    result.editorPreferences = {
      stageTheme:
        rawTheme === 'classic' || rawTheme === 'default'
          ? rawTheme
          : legacyClassic
            ? 'classic'
            : defaultEditorPreferences.stageTheme,
      battleEditorView:
        raw.editorPreferences.battleEditorView === 'laplace'
          ? 'laplace'
          : defaultEditorPreferences.battleEditorView,
      skillConfirm:
        typeof raw.editorPreferences.skillConfirm === 'boolean'
          ? raw.editorPreferences.skillConfirm
          : defaultEditorPreferences.skillConfirm,
    };
  }
  if (raw.chaldea !== undefined) {
    result.chaldea = validateChaldeaSettings(raw.chaldea);
  }
  if (raw.ai !== undefined) {
    if (!isPlainObject(raw.ai) || !Array.isArray(raw.ai.providers)) {
      throw new Error('INVALID_AI_SETTINGS');
    }
    // Strip any credentials if a rogue remote ever injected them
    const providers: SyncedAiProviderPortable[] = raw.ai.providers
      .filter((p): p is Record<string, unknown> => isPlainObject(p) && typeof p.id === 'string')
      .map((p) => ({
        id: String(p.id),
        name: typeof p.name === 'string' ? p.name : String(p.id),
        baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : '',
        model: typeof p.model === 'string' ? p.model : '',
        models: Array.isArray(p.models)
          ? p.models.filter((m): m is string => typeof m === 'string')
          : [],
        allowAccountSummary:
          typeof p.allowAccountSummary === 'boolean' ? p.allowAccountSummary : true,
        supportsTools: typeof p.supportsTools === 'boolean' ? p.supportsTools : null,
        supportsVision: typeof p.supportsVision === 'boolean' ? p.supportsVision : null,
        ...(typeof p.contextWindowTokens === 'number' || p.contextWindowTokens === null
          ? { contextWindowTokens: p.contextWindowTokens }
          : {}),
      }));
    result.ai = {
      enabled: Boolean(raw.ai.enabled),
      providers,
      plannerModel: isPlainObject(raw.ai.plannerModel)
        ? {
            providerId: String(raw.ai.plannerModel.providerId ?? ''),
            model: String(raw.ai.plannerModel.model ?? ''),
          }
        : null,
      executorModel: isPlainObject(raw.ai.executorModel)
        ? {
            providerId: String(raw.ai.executorModel.providerId ?? ''),
            model: String(raw.ai.executorModel.model ?? ''),
          }
        : null,
      maxToolRounds:
        typeof raw.ai.maxToolRounds === 'number' && Number.isFinite(raw.ai.maxToolRounds)
          ? raw.ai.maxToolRounds
          : 8,
      maxSimulationsPerRequest:
        typeof raw.ai.maxSimulationsPerRequest === 'number' &&
        Number.isFinite(raw.ai.maxSimulationsPerRequest)
          ? raw.ai.maxSimulationsPerRequest
          : 120,
      ...(typeof raw.ai.autoCompactionEnabled === 'boolean'
        ? { autoCompactionEnabled: raw.ai.autoCompactionEnabled }
        : {}),
      ...(typeof raw.ai.defaultContextWindowTokens === 'number'
        ? { defaultContextWindowTokens: raw.ai.defaultContextWindowTokens }
        : {}),
      enableExternalMcp: Boolean(raw.ai.enableExternalMcp),
      ...(typeof raw.ai.customSystemPrompt === 'string'
        ? { customSystemPrompt: raw.ai.customSystemPrompt }
        : {}),
      ...(Array.isArray(raw.ai.searchOrder)
        ? { searchOrder: raw.ai.searchOrder.filter((s): s is string => typeof s === 'string') }
        : {}),
    };
  }
  return result;
}

function normalizeEndpointUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function mergeRecordThreeWay<T extends Record<string, unknown>>(
  base: T | undefined,
  local: T | undefined,
  remote: T | undefined,
): T | undefined {
  if (!local && !remote) return undefined;
  if (!local) return structuredClone(remote);
  if (!remote) return structuredClone(local);
  const baseObj = base ?? ({} as T);
  const out: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(baseObj), ...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    const b = canonicalJson(baseObj[key]);
    const l = canonicalJson(local[key]);
    const r = canonicalJson(remote[key]);
    if (l === r) {
      if (local[key] !== undefined) out[key] = structuredClone(local[key]);
    } else if (l === b) {
      if (remote[key] !== undefined) out[key] = structuredClone(remote[key]);
    } else if (r === b) {
      if (local[key] !== undefined) out[key] = structuredClone(local[key]);
    } else {
      // Field-level tie-breaker: prefer newer remote for portable settings unless guarded elsewhere.
      out[key] = structuredClone(remote[key] !== undefined ? remote[key] : local[key]);
    }
  }
  return out as T;
}

/**
 * Merges synced AI providers onto local AiHostConfig while preserving local API keys (`hasApiKey`,
 * `apiKeyHint`) and ENFORCING local confirmation whenever a remote update changes an existing
 * provider's `baseUrl` that has a saved local API key.
 */
export function applySyncedAiSettingsWithBaseUrlGuard(params: {
  localHostConfig: AiHostConfig;
  remotePortable: SyncedAiSettingsPortable;
  nowIso?: string;
}): {
  nextHostConfig: AiHostConfig & { providers: GuardedAiProviderConfig[] };
  pendingBaseUrlChanges: PendingBaseUrlChange[];
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const localById = new Map<string, AiProviderConfig>(
    params.localHostConfig.providers.map((p) => [p.id, p]),
  );
  const pendingBaseUrlChanges: PendingBaseUrlChange[] = [];
  const mergedProviders: GuardedAiProviderConfig[] = [];
  const seenIds = new Set<string>();

  for (const remoteProv of params.remotePortable.providers) {
    seenIds.add(remoteProv.id);
    const localProv = localById.get(remoteProv.id);
    if (!localProv) {
      mergedProviders.push({
        ...structuredClone(remoteProv),
        hasApiKey: false,
        apiKeyHint: null,
        pendingBaseUrlConfirmation: false,
        pendingIncomingBaseUrl: null,
      });
      continue;
    }

    const baseUrlChanged =
      normalizeEndpointUrl(localProv.baseUrl) !== normalizeEndpointUrl(remoteProv.baseUrl);
    if (baseUrlChanged && localProv.hasApiKey) {
      // SECURITY RULE: Never auto-reuse existing local API key against a changed remote baseUrl!
      pendingBaseUrlChanges.push({
        providerId: localProv.id,
        providerName: remoteProv.name || localProv.name,
        previousBaseUrl: localProv.baseUrl,
        incomingBaseUrl: remoteProv.baseUrl,
        hasLocalApiKey: true,
        detectedAt: nowIso,
      });
      mergedProviders.push({
        ...structuredClone(remoteProv),
        // Hold previous baseUrl active until explicitly confirmed locally
        baseUrl: localProv.baseUrl,
        hasApiKey: localProv.hasApiKey,
        apiKeyHint: localProv.apiKeyHint,
        pendingBaseUrlConfirmation: true,
        pendingIncomingBaseUrl: remoteProv.baseUrl,
      });
    } else {
      mergedProviders.push({
        ...structuredClone(remoteProv),
        hasApiKey: localProv.hasApiKey,
        apiKeyHint: localProv.apiKeyHint,
        pendingBaseUrlConfirmation: false,
        pendingIncomingBaseUrl: null,
      });
    }
  }

  // Keep local-only providers that were never present on remote if not deleted via baseline
  for (const localProv of params.localHostConfig.providers) {
    if (!seenIds.has(localProv.id)) {
      mergedProviders.push({ ...structuredClone(localProv) });
    }
  }

  const nextHostConfig: AiHostConfig & { providers: GuardedAiProviderConfig[] } = {
    ...structuredClone(params.localHostConfig),
    enabled: params.remotePortable.enabled,
    providers: mergedProviders,
    plannerModel: params.remotePortable.plannerModel
      ? { ...params.remotePortable.plannerModel }
      : null,
    executorModel: params.remotePortable.executorModel
      ? { ...params.remotePortable.executorModel }
      : null,
    maxToolRounds: params.remotePortable.maxToolRounds,
    maxSimulationsPerRequest: params.remotePortable.maxSimulationsPerRequest,
    ...(params.remotePortable.autoCompactionEnabled !== undefined
      ? { autoCompactionEnabled: params.remotePortable.autoCompactionEnabled }
      : {}),
    ...(params.remotePortable.defaultContextWindowTokens !== undefined
      ? { defaultContextWindowTokens: params.remotePortable.defaultContextWindowTokens }
      : {}),
    enableExternalMcp: params.remotePortable.enableExternalMcp,
  };

  return { nextHostConfig, pendingBaseUrlChanges };
}

export function threeWayMergeGlobalSettings(params: {
  base: SyncedGlobalSettingsPayload | null;
  local: SyncedGlobalSettingsPayload;
  remote: SyncedGlobalSettingsPayload;
  localAiHostConfig?: AiHostConfig;
}): {
  merged: SyncedGlobalSettingsPayload;
  guardedAiConfig?: AiHostConfig & { providers: GuardedAiProviderConfig[] };
  pendingBaseUrlChanges: PendingBaseUrlChange[];
} {
  const { base, local, remote, localAiHostConfig } = params;
  const mxu = mergeRecordThreeWay(
    base?.mxu as Record<string, unknown> | undefined,
    local.mxu as Record<string, unknown> | undefined,
    remote.mxu as Record<string, unknown> | undefined,
  ) as SyncedMxuPortableSettings | undefined;
  const fga = mergeRecordThreeWay(
    base?.fga as unknown as Record<string, unknown> | undefined,
    local.fga as unknown as Record<string, unknown> | undefined,
    remote.fga as unknown as Record<string, unknown> | undefined,
  ) as GlobalSettings | undefined;
  const editorPreferences = mergeRecordThreeWay(
    base?.editorPreferences as unknown as Record<string, unknown> | undefined,
    local.editorPreferences as unknown as Record<string, unknown> | undefined,
    remote.editorPreferences as unknown as Record<string, unknown> | undefined,
  ) as EditorPreferences | undefined;
  const chaldea = mergeRecordThreeWay(
    base?.chaldea as unknown as Record<string, unknown> | undefined,
    local.chaldea as unknown as Record<string, unknown> | undefined,
    remote.chaldea as unknown as Record<string, unknown> | undefined,
  ) as ChaldeaSettings | undefined;

  let ai = remote.ai ?? local.ai;
  let pendingBaseUrlChanges: PendingBaseUrlChange[] = [];
  let guardedAiConfig: (AiHostConfig & { providers: GuardedAiProviderConfig[] }) | undefined;

  if (remote.ai && localAiHostConfig) {
    const guarded = applySyncedAiSettingsWithBaseUrlGuard({
      localHostConfig: localAiHostConfig,
      remotePortable: remote.ai,
    });
    guardedAiConfig = guarded.nextHostConfig;
    pendingBaseUrlChanges = guarded.pendingBaseUrlChanges;
    ai = exportPortableAiSettings(guarded.nextHostConfig, {
      customSystemPrompt: remote.ai.customSystemPrompt ?? local.ai?.customSystemPrompt,
      searchOrder: remote.ai.searchOrder ?? local.ai?.searchOrder,
    });
  } else if (base?.ai || local.ai || remote.ai) {
    ai = mergeRecordThreeWay(
      base?.ai as unknown as Record<string, unknown> | undefined,
      local.ai as unknown as Record<string, unknown> | undefined,
      remote.ai as unknown as Record<string, unknown> | undefined,
    ) as SyncedAiSettingsPortable | undefined;
  }

  return {
    merged: {
      schemaVersion: 1,
      ...(mxu ? { mxu } : {}),
      ...(fga ? { fga: validateGlobals(fga) } : {}),
      ...(editorPreferences ? { editorPreferences } : {}),
      ...(chaldea ? { chaldea: validateChaldeaSettings(chaldea) } : {}),
      ...(ai ? { ai } : {}),
      updatedAt: local.updatedAt >= remote.updatedAt ? local.updatedAt : remote.updatedAt,
    },
    guardedAiConfig,
    pendingBaseUrlChanges,
  };
}

// ============================================================================
// 3. AI Chat Session Adapter (Strict Long-Task Stripping + Branch Merge)
// ============================================================================

function isScreenshotAttachment(att: ChatAttachmentItem): boolean {
  return (
    att.mimeType.startsWith('image/') &&
    (/screenshot|capture|screen|frame|截图/i.test(att.name) || att.mimeType === 'image/png')
  );
}

function freezeInteractionForHistory(
  interaction: PendingUserInteraction | undefined,
): PendingUserInteraction | undefined {
  if (!interaction) return undefined;
  // Frozen read-only historical card: never replays grants or links local jobs.
  return {
    requestId: interaction.requestId,
    kind: interaction.kind,
    title: interaction.title,
    description: interaction.description,
    options: interaction.options.map((o) => ({ id: o.id, label: o.label })),
    scopeSummary: interaction.scopeSummary,
    dataDestination: interaction.dataDestination,
    createdAt: interaction.createdAt,
    expiresAt: interaction.expiresAt,
    status: interaction.status === 'pending' ? 'expired' : interaction.status,
  };
}

/**
 * Sanitizes a ChatSessionRecord for WebDAV sync:
 * - Strictly strips `jobId`, `progressCard`, `runId`, and unfinished `streaming` turns.
 * - Freezes `interactionSnapshot` to read-only historical display.
 * - Respects `attachments` and `screenshots` scope switches.
 * - Never includes LongTaskCenter state.
 */
export function sanitizeChatSessionForSync(
  session: ChatSessionRecord,
  scopes: Pick<WebDavSyncScopes, 'attachments' | 'screenshots'>,
): { payload: SyncedChatSessionPayload; blobRefs: string[] } {
  const cleanNodes: Record<string, ChatBranchNode> = {};
  const removedNodeIds = new Set<string>();
  const blobRefs = new Set<string>();

  for (const [id, node] of Object.entries(session.nodes)) {
    // Exclude unfinished streaming messages and progress-only turns
    if (node.status === 'streaming') {
      removedNodeIds.add(id);
      continue;
    }
    const cleanAttachments: ChatAttachmentItem[] | undefined =
      scopes.attachments && Array.isArray(node.attachments)
        ? node.attachments
            .filter((att) => scopes.screenshots || !isScreenshotAttachment(att))
            .map((att) => {
              const bId = makeAttachmentBlobId(session.sessionId, att.id);
              blobRefs.add(bId);
              return {
                id: att.id,
                name: att.name,
                mimeType: att.mimeType,
                sizeBytes: att.sizeBytes,
                // Temporary preview URLs / raw local frames are excluded; blobId tracks synced binary
                ...(att.textContent ? { textContent: att.textContent } : {}),
                willSendToModel: att.willSendToModel,
                uploadStatus: att.uploadStatus,
              };
            })
        : undefined;

    const sanitizedNode: ChatBranchNode = {
      id: node.id,
      parentId: node.parentId,
      role: node.role,
      content: node.content,
      createdAt: node.createdAt,
      ...(node.turnTimestamp ? { turnTimestamp: node.turnTimestamp } : {}),
      ...(cleanAttachments && cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
      ...(node.interactionSnapshot
        ? { interactionSnapshot: freezeInteractionForHistory(node.interactionSnapshot) }
        : {}),
      ...(node.completedWriteOpIds && node.completedWriteOpIds.length > 0
        ? { completedWriteOpIds: [...node.completedWriteOpIds] }
        : {}),
      ...(node.modelLabel ? { modelLabel: node.modelLabel } : {}),
      ...(node.status ? { status: node.status } : {}),
      // STRICTLY OMITTED: jobId, progressCard, runId
    };
    cleanNodes[id] = sanitizedNode;
  }

  const cleanChildrenByParent: Record<string, string[]> = {};
  for (const [parentKey, children] of Object.entries(session.childrenByParent)) {
    if (parentKey !== '__root__' && removedNodeIds.has(parentKey)) continue;
    const kept = children.filter((cid) => cid in cleanNodes);
    if (kept.length > 0) {
      cleanChildrenByParent[parentKey] = kept;
    }
  }

  const cleanActiveChildByParent: Record<string, string> = {};
  for (const [parentKey, activeId] of Object.entries(session.activeChildByParent)) {
    const siblings = cleanChildrenByParent[parentKey];
    if (!siblings || siblings.length === 0) continue;
    cleanActiveChildByParent[parentKey] = siblings.includes(activeId)
      ? activeId
      : siblings[siblings.length - 1];
  }

  const cleanSession: ChatSessionRecord = {
    sessionId: session.sessionId,
    profileId: session.profileId,
    region: session.region,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: session.pinned,
    archived: session.archived,
    draftText: session.draftText,
    draftAttachments: scopes.attachments
      ? session.draftAttachments
          .filter((att) => scopes.screenshots || !isScreenshotAttachment(att))
          .map((att) => ({
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
            ...(att.textContent ? { textContent: att.textContent } : {}),
            willSendToModel: att.willSendToModel,
            uploadStatus: att.uploadStatus,
          }))
      : [],
    nodes: cleanNodes,
    childrenByParent: cleanChildrenByParent,
    activeChildByParent: cleanActiveChildByParent,
    compactionCheckpoint: session.compactionCheckpoint
      ? structuredClone(session.compactionCheckpoint)
      : null,
  };

  return {
    payload: {
      schemaVersion: 1,
      session: cleanSession,
      blobRefs: [...blobRefs],
      updatedAt: session.updatedAt,
    },
    blobRefs: [...blobRefs],
  };
}

export function validateRemoteChatSessionPayload(raw: unknown): SyncedChatSessionPayload {
  assertSafeUntrustedInput(raw);
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !isPlainObject(raw.session)) {
    throw new Error('INVALID_CHAT_SESSION_PAYLOAD');
  }
  const s = raw.session as unknown as ChatSessionRecord;
  if (typeof s.sessionId !== 'string' || !s.sessionId.trim()) {
    throw new Error('INVALID_SESSION_ID');
  }
  // Re-run sanitization on untrusted remote input to guarantee no jobId/progressCard sneaks in
  const { payload } = sanitizeChatSessionForSync(s, { attachments: true, screenshots: true });
  return {
    ...payload,
    blobRefs: Array.isArray(raw.blobRefs)
      ? raw.blobRefs.filter((b): b is string => typeof b === 'string')
      : payload.blobRefs,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : payload.updatedAt,
  };
}

/**
 * Merges two offline-diverged versions of the same chat session by preserving ALL branches
 * in the message tree (`nodes` + `childrenByParent` union). NEVER triggers any AI model call.
 */
export function threeWayMergeChatSession(params: {
  base: SyncedChatSessionPayload | null;
  local: SyncedChatSessionPayload;
  remote: SyncedChatSessionPayload;
}): SyncedChatSessionPayload {
  const { base, local, remote } = params;
  const ls = local.session;
  const rs = remote.session;
  const bs = base?.session;

  const mergedNodes: Record<string, ChatBranchNode> = {};
  for (const [id, node] of Object.entries(rs.nodes)) {
    mergedNodes[id] = structuredClone(node);
  }
  for (const [id, node] of Object.entries(ls.nodes)) {
    if (!mergedNodes[id]) {
      mergedNodes[id] = structuredClone(node);
    } else if (node.createdAt >= mergedNodes[id].createdAt) {
      mergedNodes[id] = structuredClone(node);
    }
  }

  // Union childrenByParent preserving chronological order so concurrent offline continuations
  // become sibling branches under the shared parent node.
  const mergedChildrenByParent: Record<string, string[]> = {};
  const parentKeys = new Set([
    ...Object.keys(ls.childrenByParent),
    ...Object.keys(rs.childrenByParent),
  ]);
  for (const pk of parentKeys) {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const combined = [...(ls.childrenByParent[pk] ?? []), ...(rs.childrenByParent[pk] ?? [])];
    for (const cid of combined) {
      if (seen.has(cid) || !(cid in mergedNodes)) continue;
      seen.add(cid);
      ordered.push(cid);
    }
    ordered.sort((a, b) => {
      const ta = mergedNodes[a]?.createdAt ?? '';
      const tb = mergedNodes[b]?.createdAt ?? '';
      return ta.localeCompare(tb) || a.localeCompare(b);
    });
    if (ordered.length > 0) {
      mergedChildrenByParent[pk] = ordered;
    }
  }

  const mergedActiveChild: Record<string, string> = {
    ...rs.activeChildByParent,
    ...ls.activeChildByParent,
  };
  for (const [pk, children] of Object.entries(mergedChildrenByParent)) {
    if (!mergedActiveChild[pk] || !children.includes(mergedActiveChild[pk])) {
      mergedActiveChild[pk] = children[children.length - 1];
    }
  }

  const pickField = <K extends 'title' | 'pinned' | 'archived' | 'draftText'>(k: K) => {
    if (bs && ls[k] === bs[k] && rs[k] !== bs[k]) return rs[k];
    if (bs && rs[k] === bs[k] && ls[k] !== bs[k]) return ls[k];
    return ls.updatedAt >= rs.updatedAt ? ls[k] : rs[k];
  };

  const mergedCheckpoint =
    ls.compactionCheckpoint && rs.compactionCheckpoint
      ? ls.compactionCheckpoint.updatedAt >= rs.compactionCheckpoint.updatedAt
        ? structuredClone(ls.compactionCheckpoint)
        : structuredClone(rs.compactionCheckpoint)
      : structuredClone(ls.compactionCheckpoint ?? rs.compactionCheckpoint ?? null);

  const updatedAt = ls.updatedAt >= rs.updatedAt ? ls.updatedAt : rs.updatedAt;
  const blobRefs = [...new Set([...local.blobRefs, ...remote.blobRefs])];

  return {
    schemaVersion: 1,
    session: {
      sessionId: ls.sessionId,
      profileId: ls.profileId,
      region: ls.region,
      title: pickField('title'),
      createdAt: ls.createdAt <= rs.createdAt ? ls.createdAt : rs.createdAt,
      updatedAt,
      pinned: pickField('pinned'),
      archived: pickField('archived'),
      draftText: pickField('draftText'),
      draftAttachments:
        ls.updatedAt >= rs.updatedAt
          ? structuredClone(ls.draftAttachments)
          : structuredClone(rs.draftAttachments),
      nodes: mergedNodes,
      childrenByParent: mergedChildrenByParent,
      activeChildByParent: mergedActiveChild,
      compactionCheckpoint: mergedCheckpoint,
    },
    blobRefs,
    updatedAt,
  };
}

// ============================================================================
// 4. Account Snapshot, Account Memory & Artifact Adapters
// ============================================================================

export function threeWayMergeAccountSnapshot(params: {
  base: SyncedAccountSnapshotPayload | null;
  local: SyncedAccountSnapshotPayload;
  remote: SyncedAccountSnapshotPayload;
}): SyncedAccountSnapshotPayload {
  const { local, remote } = params;
  const ls = local.snapshot;
  const rs = remote.snapshot;

  const mergeByObservedAt = <T extends { meta?: { observedAt?: string } }>(
    lMap: Record<string, T>,
    rMap: Record<string, T>,
  ): Record<string, T> => {
    const out: Record<string, T> = {};
    const keys = new Set([...Object.keys(lMap), ...Object.keys(rMap)]);
    for (const key of keys) {
      const l = lMap[key];
      const r = rMap[key];
      if (!l) out[key] = structuredClone(r);
      else if (!r) out[key] = structuredClone(l);
      else {
        const lt = l.meta?.observedAt ?? '';
        const rt = r.meta?.observedAt ?? '';
        out[key] = structuredClone(lt >= rt ? l : r);
      }
    }
    return out;
  };

  const mergedMysticCodes: ProfileAccountSnapshot['mysticCodes'] = {};
  const mcKeys = new Set([
    ...Object.keys(ls.mysticCodes).map(Number),
    ...Object.keys(rs.mysticCodes).map(Number),
  ]);
  for (const mcId of mcKeys) {
    const l = ls.mysticCodes[mcId];
    const r = rs.mysticCodes[mcId];
    if (!l) mergedMysticCodes[mcId] = structuredClone(r);
    else if (!r) mergedMysticCodes[mcId] = structuredClone(l);
    else {
      mergedMysticCodes[mcId] = structuredClone(
        l.meta.observedAt >= r.meta.observedAt ? l : r,
      );
    }
  }

  const updatedAt = ls.updatedAt >= rs.updatedAt ? ls.updatedAt : rs.updatedAt;
  return {
    schemaVersion: 1,
    profileId: local.profileId,
    region: local.region,
    snapshot: {
      profileId: ls.profileId,
      region: ls.region,
      version: Math.max(ls.version, rs.version) + 1,
      updatedAt,
      inventory: mergeByObservedAt(ls.inventory, rs.inventory),
      servants: mergeByObservedAt(ls.servants, rs.servants),
      craftEssences: mergeByObservedAt(ls.craftEssences, rs.craftEssences),
      mysticCodes: mergedMysticCodes,
      classBoards: mergeByObservedAt(ls.classBoards, rs.classBoards),
      grandClassBoards: mergeByObservedAt(ls.grandClassBoards, rs.grandClassBoards),
      questUnlocks: mergeByObservedAt(ls.questUnlocks, rs.questUnlocks),
      coverageByDomain:
        ls.updatedAt >= rs.updatedAt
          ? structuredClone(ls.coverageByDomain)
          : structuredClone(rs.coverageByDomain),
      reviewQueue: structuredClone(ls.reviewQueue),
    },
    updatedAt,
  };
}

export function threeWayMergeAccountMemory(params: {
  base: SyncedAccountMemoryPayload | null;
  local: SyncedAccountMemoryPayload;
  remote: SyncedAccountMemoryPayload;
}): SyncedAccountMemoryPayload {
  const { base, local, remote } = params;
  const baseById = new Map((base?.entries ?? []).map((e) => [e.id, e]));
  const localById = new Map(local.entries.map((e) => [e.id, e]));
  const remoteById = new Map(remote.entries.map((e) => [e.id, e]));
  const allIds = new Set([...localById.keys(), ...remoteById.keys()]);
  const merged: MemoryEntry[] = [];

  for (const id of allIds) {
    const b = baseById.get(id);
    const l = localById.get(id);
    const r = remoteById.get(id);
    if (l && r) {
      merged.push(structuredClone(l.updatedAt >= r.updatedAt ? l : r));
    } else if (l && !r) {
      // If existed in base and absent in remote -> deleted remotely; only keep if edited locally
      if (!b || l.updatedAt > b.updatedAt) merged.push(structuredClone(l));
    } else if (!l && r) {
      if (!b || r.updatedAt > b.updatedAt) merged.push(structuredClone(r));
    }
  }

  return {
    schemaVersion: 1,
    profileId: local.profileId,
    region: local.region,
    entries: merged,
    updatedAt: local.updatedAt >= remote.updatedAt ? local.updatedAt : remote.updatedAt,
  };
}

export function isPiiArtifact(artifact: ArtifactRecord): boolean {
  if (artifact.type === 'RunEvidence') return true;
  if (isPlainObject(artifact.data) && artifact.data.containsPii === true) return true;
  return false;
}

export function shouldSyncArtifact(
  artifact: ArtifactRecord,
  scopes: Pick<WebDavSyncScopes, 'attachments' | 'personalReports'>,
): boolean {
  if (isPiiArtifact(artifact)) {
    return scopes.personalReports;
  }
  return scopes.attachments;
}

// ============================================================================
// 5. Schedule Policies & Long-Term Plans Adapters
// ============================================================================

export function exportSchedulePolicyForSync(policy: SchedulePolicy): SyncedSchedulePayload {
  const clean: SchedulePolicy = {
    id: policy.id,
    name: policy.name,
    enabled: Boolean(policy.enabled),
    weekdays: [...new Set(policy.weekdays)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b),
    times: [...new Set(policy.times)].filter((t) => /^\d{2}:\d{2}$/.test(t)).sort(),
    ...(policy.actionType ? { actionType: policy.actionType } : {}),
    ...(policy.notificationTitle ? { notificationTitle: policy.notificationTitle } : {}),
    ...(policy.notificationBody ? { notificationBody: policy.notificationBody } : {}),
    ...(policy.oneShotDate ? { oneShotDate: policy.oneShotDate } : {}),
    ...(policy.timezone ? { timezone: policy.timezone } : {}),
    ...(policy.executorDeviceId ? { executorDeviceId: policy.executorDeviceId } : {}),
    ...(policy.executorDeviceName ? { executorDeviceName: policy.executorDeviceName } : {}),
    ...(policy.pendingExecutorAck !== undefined ? { pendingExecutorAck: Boolean(policy.pendingExecutorAck) } : {}),
    ...(policy.pendingEditByDeviceId ? { pendingEditByDeviceId: policy.pendingEditByDeviceId } : {}),
    ...(policy.deactivationConfirmedBy ? { deactivationConfirmedBy: policy.deactivationConfirmedBy } : {}),
    ...(policy.deactivationConfirmedAt ? { deactivationConfirmedAt: policy.deactivationConfirmedAt } : {}),
    ...(policy.lastTriggerResult ? { lastTriggerResult: structuredClone(policy.lastTriggerResult) } : {}),
    ...(policy.stableBatchId ? { stableBatchId: policy.stableBatchId } : {}),
    updatedAt: policy.updatedAt ?? new Date().toISOString(),
  };
  return {
    schemaVersion: 1,
    policy: clean,
    updatedAt: clean.updatedAt!,
  };
}

export function validateRemoteSchedulePayload(raw: unknown): SyncedSchedulePayload {
  assertSafeUntrustedInput(raw);
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !isPlainObject(raw.policy)) {
    throw new Error('INVALID_SCHEDULE_PAYLOAD');
  }
  const p = raw.policy as unknown as SchedulePolicy;
  if (typeof p.id !== 'string' || !p.id.trim() || typeof p.name !== 'string') {
    throw new Error('INVALID_SCHEDULE_POLICY');
  }
  return exportSchedulePolicyForSync(p);
}

/**
 * Merges schedule policy enforcing single-executor semantics:
 * - Executor handoff is BLOCKED unless `deactivationConfirmedBy === previousExecutorDeviceId`.
 * - Non-executor edits keep `pendingExecutorAck = true` until the executor device receives and confirms.
 * - When `localDeviceId === merged.executorDeviceId`, receipt clears `pendingExecutorAck = false`.
 */
export function threeWayMergeSchedule(params: {
  base: SyncedSchedulePayload | null;
  local: SyncedSchedulePayload;
  remote: SyncedSchedulePayload;
  localDeviceId: string;
}): SyncedSchedulePayload {
  const { base, local, remote, localDeviceId } = params;
  const bp = base?.policy;
  const lp = local.policy;
  const rp = remote.policy;

  const pick = <K extends keyof SchedulePolicy>(k: K): SchedulePolicy[K] => {
    const bVal = bp ? canonicalJson(bp[k]) : undefined;
    const lVal = canonicalJson(lp[k]);
    const rVal = canonicalJson(rp[k]);
    if (lVal === rVal) return structuredClone(lp[k]);
    if (lVal === bVal) return structuredClone(rp[k]);
    if (rVal === bVal) return structuredClone(lp[k]);
    return structuredClone((lp.updatedAt ?? '') >= (rp.updatedAt ?? '') ? lp[k] : rp[k]);
  };

  // Determine authoritative executorDeviceId with strict deactivation guard
  const prevExecutor = bp?.executorDeviceId ?? lp.executorDeviceId ?? rp.executorDeviceId;
  let executorDeviceId = prevExecutor;
  let executorDeviceName = lp.executorDeviceName ?? rp.executorDeviceName;
  let deactivationConfirmedBy =
    rp.deactivationConfirmedBy ?? lp.deactivationConfirmedBy ?? bp?.deactivationConfirmedBy;
  let deactivationConfirmedAt =
    rp.deactivationConfirmedAt ?? lp.deactivationConfirmedAt ?? bp?.deactivationConfirmedAt;

  // Allow transfer ONLY when previous executor explicitly confirmed deactivation
  if (
    rp.executorDeviceId &&
    prevExecutor &&
    rp.executorDeviceId !== prevExecutor &&
    (rp.deactivationConfirmedBy === prevExecutor || lp.deactivationConfirmedBy === prevExecutor)
  ) {
    executorDeviceId = rp.executorDeviceId;
    executorDeviceName = rp.executorDeviceName;
    deactivationConfirmedBy = undefined;
    deactivationConfirmedAt = undefined;
  } else if (
    lp.executorDeviceId &&
    prevExecutor &&
    lp.executorDeviceId !== prevExecutor &&
    (lp.deactivationConfirmedBy === prevExecutor || rp.deactivationConfirmedBy === prevExecutor)
  ) {
    executorDeviceId = lp.executorDeviceId;
    executorDeviceName = lp.executorDeviceName;
    deactivationConfirmedBy = undefined;
    deactivationConfirmedAt = undefined;
  }

  let pendingExecutorAck = Boolean(pick('pendingExecutorAck'));
  let pendingEditByDeviceId = pick('pendingEditByDeviceId') as string | undefined;

  // When the executor device itself receives a pending edit, it acknowledges and clears the pending flag.
  if (executorDeviceId && localDeviceId === executorDeviceId && pendingExecutorAck) {
    pendingExecutorAck = false;
    pendingEditByDeviceId = undefined;
  }

  // Keep latest lastTriggerResult for cross-device deduplication visibility
  const lastTriggerResult =
    lp.lastTriggerResult && rp.lastTriggerResult
      ? lp.lastTriggerResult.triggeredAt >= rp.lastTriggerResult.triggeredAt
        ? structuredClone(lp.lastTriggerResult)
        : structuredClone(rp.lastTriggerResult)
      : structuredClone(lp.lastTriggerResult ?? rp.lastTriggerResult);

  const mergedPolicy: SchedulePolicy = {
    id: lp.id,
    name: pick('name') ?? lp.name,
    enabled: Boolean(pick('enabled')),
    weekdays: (pick('weekdays') as number[] | undefined) ?? lp.weekdays,
    times: (pick('times') as string[] | undefined) ?? lp.times,
    ...(pick('actionType') ? { actionType: pick('actionType') } : {}),
    ...(pick('notificationTitle') ? { notificationTitle: pick('notificationTitle') } : {}),
    ...(pick('notificationBody') ? { notificationBody: pick('notificationBody') } : {}),
    ...(pick('oneShotDate') ? { oneShotDate: pick('oneShotDate') } : {}),
    ...(pick('timezone') ? { timezone: pick('timezone') } : {}),
    ...(executorDeviceId ? { executorDeviceId } : {}),
    ...(executorDeviceName ? { executorDeviceName } : {}),
    pendingExecutorAck,
    ...(pendingEditByDeviceId ? { pendingEditByDeviceId } : {}),
    ...(deactivationConfirmedBy ? { deactivationConfirmedBy } : {}),
    ...(deactivationConfirmedAt ? { deactivationConfirmedAt } : {}),
    ...(lastTriggerResult ? { lastTriggerResult } : {}),
    ...(lastTriggerResult?.batchId
      ? { stableBatchId: lastTriggerResult.batchId }
      : pick('stableBatchId')
        ? { stableBatchId: pick('stableBatchId') }
        : {}),
    updatedAt:
      (lp.updatedAt ?? '') >= (rp.updatedAt ?? '')
        ? (lp.updatedAt ?? new Date().toISOString())
        : (rp.updatedAt ?? new Date().toISOString()),
  };

  return exportSchedulePolicyForSync(mergedPolicy);
}

export function threeWayMergeLongTermPlan(params: {
  base: SyncedLongTermPlanPayload | null;
  local: SyncedLongTermPlanPayload;
  remote: SyncedLongTermPlanPayload;
}): SyncedLongTermPlanPayload {
  const { base, local, remote } = params;
  const bp = base?.plan;
  const lp = local.plan;
  const rp = remote.plan;

  const pick = <K extends keyof LongTermPlanRecord>(k: K): LongTermPlanRecord[K] => {
    const bVal = bp ? canonicalJson(bp[k]) : undefined;
    const lVal = canonicalJson(lp[k]);
    const rVal = canonicalJson(rp[k]);
    if (lVal === rVal) return structuredClone(lp[k]);
    if (lVal === bVal) return structuredClone(rp[k]);
    if (rVal === bVal) return structuredClone(lp[k]);
    return structuredClone(lp.updatedAt >= rp.updatedAt ? lp[k] : rp[k]);
  };

  // Merge steps by stepId (collaborative editing across devices)
  const stepMap = new Map(rp.steps.map((s) => [s.stepId, structuredClone(s)]));
  for (const step of lp.steps) {
    const existing = stepMap.get(step.stepId);
    if (!existing) {
      stepMap.set(step.stepId, structuredClone(step));
    } else if (step.completedEvidence && !existing.completedEvidence) {
      stepMap.set(step.stepId, { ...existing, completedEvidence: step.completedEvidence });
    } else if (lp.updatedAt >= rp.updatedAt) {
      stepMap.set(step.stepId, structuredClone(step));
    }
  }

  // Merge reminders by reminderId (preserve notified/cancelled status)
  const remMap = new Map(rp.reminders.map((r) => [r.reminderId, structuredClone(r)]));
  for (const rem of lp.reminders) {
    const existing = remMap.get(rem.reminderId);
    if (!existing) {
      remMap.set(rem.reminderId, structuredClone(rem));
    } else if (existing.status === 'notified' || existing.status === 'cancelled') {
      continue;
    } else if (rem.status === 'notified' || rem.status === 'cancelled') {
      remMap.set(rem.reminderId, structuredClone(rem));
    }
  }

  const updatedAt = lp.updatedAt >= rp.updatedAt ? lp.updatedAt : rp.updatedAt;
  return {
    schemaVersion: 1,
    plan: {
      ...structuredClone(lp),
      revision: Math.max(lp.revision, rp.revision) + 1,
      title: pick('title'),
      goals: [...new Set([...(pick('goals') as string[])])],
      deadline: pick('deadline'),
      dailyApBudget: pick('dailyApBudget'),
      allowApples: pick('allowApples'),
      markdownBody: pick('markdownBody'),
      status: pick('status'),
      priority: pick('priority'),
      reservedAllocations: {
        ...rp.reservedAllocations,
        ...lp.reservedAllocations,
      },
      steps: [...stepMap.values()],
      reminders: [...remMap.values()],
      updatedAt,
    },
    updatedAt,
  };
}

// ============================================================================
// 6. Long-Task Leakage Assertion Helper (for runtime guard & tests)
// ============================================================================

export function isForbiddenSyncPath(relativePath: string): boolean {
  const normalized = relativePath
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .toLowerCase();
  const trimmed = normalized.startsWith('data/fgaa/')
    ? normalized.slice('data/fgaa/'.length)
    : normalized;
  return (
    trimmed === 'agent-console' ||
    trimmed.startsWith('agent-console/') ||
    trimmed === 'agent-staged' ||
    trimmed.startsWith('agent-staged/') ||
    trimmed === 'agent-drafts' ||
    trimmed.startsWith('agent-drafts/') ||
    trimmed === 'trusted-peers' ||
    trimmed.startsWith('trusted-peers')
  );
}

function isForbiddenAgentConsoleKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.startsWith('agentconsole') ||
    lower === 'agent-console' ||
    lower === 'trusted-peers' ||
    lower === 'trustedpeers' ||
    lower === 'agent-drafts' ||
    lower === 'agentdrafts' ||
    lower === 'agent-staged' ||
    lower === 'agentstaged'
  );
}

export function findForbiddenSyncKeys(payload: unknown): string[] {
  const hits: string[] = [];
  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${path}[${idx}]`));
      return;
    }
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (
        FORBIDDEN_LONG_TASK_KEYS.has(key) ||
        FORBIDDEN_SECRET_KEYS.has(key) ||
        isForbiddenAgentConsoleKey(key)
      ) {
        hits.push(nextPath);
      }
      walk(val, nextPath);
    }
  };
  walk(payload, '');
  return hits;
}

// ============================================================================
// 7. Unified Three-Way Merge Planner (Tombstones, Anti-Resurrection, Empty Guard)
// ============================================================================

export interface LocalSyncObject {
  objectId: string;
  category: SyncObjectCategory;
  payload: unknown;
  blobRefs?: string[];
  updatedAt: string;
}

export interface RemoteSyncObjectInput {
  objectId: string;
  category: SyncObjectCategory;
  revision: string;
  baseRevision?: string | null;
  deleted: boolean;
  payload: unknown;
  updatedAt: string;
}

export interface PlannedSyncAction {
  /** Objects to apply into local stores. */
  applyLocally: Array<{
    objectId: string;
    category: SyncObjectCategory;
    payload: unknown;
    revision: string;
  }>;
  /** Additional battle conflict copies to append (for 'save_both' strategy). */
  extraBattleCopies: BattleEntry[];
  /** Object IDs to delete locally (verified tombstones). */
  deleteLocally: Array<{ objectId: string; category: SyncObjectCategory }>;
  /** Objects (including tombstones) to upload to remote. */
  uploadToRemote: Array<{
    objectId: string;
    category: SyncObjectCategory;
    revision: string;
    baseRevision: string | null;
    deleted: boolean;
    encrypted: boolean;
    payload: unknown;
    blobRefs?: string[];
  }>;
  /** Unresolved or previewed conflicts requiring user choice. */
  conflicts: SyncConflictItem[];
  /** AI provider baseUrl changes requiring local user confirmation. */
  pendingBaseUrlChanges: PendingBaseUrlChange[];
  /** Guarded AI host config if global_settings were merged. */
  guardedAiConfig?: AiHostConfig & { providers: GuardedAiProviderConfig[] };
  /** Next baseline entries after applying this plan. */
  nextBaselineEntries: Record<string, LocalBaselineEntry>;
  /** Preview statistics (especially for first-sync dialog). */
  preview: FirstSyncPreview;
}

export function makeNextRevision(deviceId: string, prevRevision?: string | null): string {
  const prevNum = prevRevision ? Number.parseInt(prevRevision.split('_')[0] ?? '0', 10) : 0;
  const nextNum = Number.isFinite(prevNum) ? prevNum + 1 : 1;
  return `${nextNum}_${stableHashHex(`${deviceId}:${Date.now()}:${Math.random()}`).slice(0, 8)}`;
}

export function planThreeWaySync(params: {
  spaceId: string;
  localDeviceId: string;
  scopes: WebDavSyncScopes;
  baseline: LocalSyncBaselineState;
  localObjects: Record<string, LocalSyncObject>;
  remoteManifest: WebDavRemoteManifest | null;
  remoteObjects: Record<string, RemoteSyncObjectInput>;
  localAiHostConfig?: AiHostConfig;
  resolutions?: Record<string, ConflictResolutionChoice>;
  isFirstSync: boolean;
}): PlannedSyncAction {
  const {
    spaceId,
    localDeviceId,
    scopes,
    baseline,
    localObjects,
    remoteManifest,
    remoteObjects,
    localAiHostConfig,
    resolutions = {},
    isFirstSync,
  } = params;

  if (
    remoteManifest &&
    remoteManifest.schemaVersion > SUPPORTED_MANIFEST_SCHEMA_VERSION
  ) {
    throw new Error(
      `WEBDAV_UNSUPPORTED_SCHEMA_VERSION: remote schema v${remoteManifest.schemaVersion} > supported v${SUPPORTED_MANIFEST_SCHEMA_VERSION}`,
    );
  }

  const enabledLocalIds = Object.keys(localObjects).filter((id) =>
    isCategoryEnabled(localObjects[id].category, scopes),
  );
  const remoteEntries: Record<string, WebDavManifestObjectEntry> = {};
  if (remoteManifest) {
    for (const [id, entry] of Object.entries(remoteManifest.objects)) {
      if (isCategoryEnabled(entry.category as SyncObjectCategory, scopes)) {
        remoteEntries[id] = entry;
      }
    }
  }

  const hasBaseline = Object.keys(baseline.entries).length > 0;
  const isEmptyLocalDevice = !hasBaseline && enabledLocalIds.length === 0;

  const allIds = new Set([
    ...enabledLocalIds,
    ...Object.keys(remoteEntries),
    ...Object.keys(baseline.entries).filter((id) =>
      isCategoryEnabled(baseline.entries[id].category, scopes),
    ),
  ]);

  const applyLocally: PlannedSyncAction['applyLocally'] = [];
  const extraBattleCopies: BattleEntry[] = [];
  const deleteLocally: PlannedSyncAction['deleteLocally'] = [];
  const uploadToRemote: PlannedSyncAction['uploadToRemote'] = [];
  const conflicts: SyncConflictItem[] = [];
  const pendingBaseUrlChanges: PendingBaseUrlChange[] = [];
  let guardedAiConfig: PlannedSyncAction['guardedAiConfig'];
  const nextBaselineEntries: Record<string, LocalBaselineEntry> = { ...baseline.entries };

  const catStats = new Map<SyncObjectCategory, FirstSyncCategorySummary>();
  const ensureCat = (cat: SyncObjectCategory): FirstSyncCategorySummary => {
    let s = catStats.get(cat);
    if (!s) {
      s = {
        category: cat,
        localCount: 0,
        remoteCount: 0,
        incomingAdditions: 0,
        outgoingAdditions: 0,
        conflicts: 0,
      };
      catStats.set(cat, s);
    }
    return s;
  };

  for (const id of allIds) {
    const baseEntry = baseline.entries[id] ?? null;
    const localObj = localObjects[id] ?? null;
    const remoteMeta = remoteEntries[id] ?? null;
    const remoteObj = remoteObjects[id] ?? null;
    const category = (localObj?.category ??
      remoteMeta?.category ??
      baseEntry?.category) as SyncObjectCategory;
    if (!category || !isCategoryEnabled(category, scopes)) continue;

    const stat = ensureCat(category);
    if (localObj) stat.localCount += 1;
    if (remoteMeta && !remoteMeta.deleted) stat.remoteCount += 1;

    const localHash = localObj ? contentDigest(localObj.payload) : null;
    const localDeleted = !localObj && Boolean(baseEntry && !baseEntry.deleted);
    const localChanged = localObj
      ? !baseEntry || baseEntry.deleted || localHash !== baseEntry.sha256
      : localDeleted;

    const remoteExists = Boolean(remoteMeta);
    const remoteDeleted = Boolean(remoteMeta?.deleted);
    const remoteChanged = remoteMeta
      ? !baseEntry || remoteMeta.revision !== baseEntry.revision
      : false;

    // ------------------------------------------------------------------
    // Case A: Empty new device joining an existing cloud space
    // MUST NEVER delete or overwrite cloud objects!
    // ------------------------------------------------------------------
    if (isEmptyLocalDevice && remoteMeta) {
      if (!remoteDeleted && remoteObj) {
        const validated = validateRemotePayloadByCategory(category, remoteObj.payload);
        applyLocally.push({
          objectId: id,
          category,
          payload: validated,
          revision: remoteMeta.revision,
        });
        stat.incomingAdditions += 1;
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: contentDigest(validated),
          deleted: false,
          payload: structuredClone(validated),
          updatedAt: remoteMeta.updatedAt,
        };
      } else if (remoteDeleted) {
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: '',
          deleted: true,
          payload: null,
          updatedAt: remoteMeta.updatedAt,
        };
      }
      continue;
    }

    // ------------------------------------------------------------------
    // Case B: Remote has a tombstone (deleted: true)
    // Anti-resurrection & delete-vs-edit conflict handling
    // ------------------------------------------------------------------
    if (remoteDeleted && remoteMeta) {
      if (!localObj) {
        // Both deleted -> sync tombstone into baseline
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: '',
          deleted: true,
          payload: null,
          updatedAt: remoteMeta.updatedAt,
        };
        continue;
      }

      // Old device rejoining with stale baseline: local did NOT edit since baseline (or had older baseline before delete)
      const localUnmodifiedSinceBase =
        Boolean(baseEntry && !baseEntry.deleted && localHash === baseEntry.sha256);
      // Also check if remote tombstone explicitly supersedes local baseline revision
      const remoteTombstoneSupersedesLocal =
        localUnmodifiedSinceBase ||
        Boolean(
          baseEntry &&
            remoteMeta.baseRevision &&
            remoteMeta.baseRevision === baseEntry.revision &&
            localHash === baseEntry.sha256,
        );

      if (remoteTombstoneSupersedesLocal) {
        // Anti-resurrection: remote delete wins cleanly, never re-upload deleted item
        deleteLocally.push({ objectId: id, category });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: '',
          deleted: true,
          payload: null,
          updatedAt: remoteMeta.updatedAt,
        };
        continue;
      }

      // Delete vs Edit conflict: remote deleted, local modified (or has unbaselined local copy)
      const conflictId = `conflict_del_${id}`;
      const choice = resolutions[conflictId];
      const conflictItem: SyncConflictItem = {
        conflictId,
        objectId: id,
        category,
        kind: 'delete_vs_edit',
        title: extractHumanTitle(category, localObj.payload, id),
        description: tsync(
          'sync.conflicts.remoteDeletedDesc',
          '云端已删除此项，但本机仍有修改或本地版本，请选择保留本地或接受删除。',
        ),
        localSummary: tsync('sync.conflicts.localRetainedSummary', '本地保留版本 ({{time}})', {
          time: localObj.updatedAt,
        }),
        remoteSummary: tsync('sync.conflicts.remoteDeletedSummary', '云端已于 {{time}} 删除', {
          time: remoteMeta.updatedAt,
        }),
        localPayload: structuredClone(localObj.payload),
        remotePayload: null,
        basePayload: baseEntry?.payload ? structuredClone(baseEntry.payload) : undefined,
        remoteRevision: remoteMeta.revision,
        remoteDeleted: true,
        localDeleted: false,
        defaultStrategy: 'keep_local',
        ...(choice ? { chosenStrategy: choice } : {}),
      };

      if (!choice) {
        conflicts.push(conflictItem);
        stat.conflicts += 1;
        continue;
      }

      if (choice === 'use_remote') {
        deleteLocally.push({ objectId: id, category });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: '',
          deleted: true,
          payload: null,
          updatedAt: remoteMeta.updatedAt,
        };
      } else {
        // keep_local or save_both -> resurrect explicitly per player choice
        const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
        uploadToRemote.push({
          objectId: id,
          category,
          revision: nextRev,
          baseRevision: remoteMeta.revision,
          deleted: false,
          encrypted: isCategorySensitive(category),
          payload: structuredClone(localObj.payload),
          blobRefs: localObj.blobRefs,
        });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: nextRev,
          sha256: localHash!,
          deleted: false,
          payload: structuredClone(localObj.payload),
          updatedAt: localObj.updatedAt,
        };
      }
      continue;
    }

    // ------------------------------------------------------------------
    // Case C: Local deleted (existed in baseline, now absent locally)
    // ------------------------------------------------------------------
    if (localDeleted && baseEntry) {
      if (!remoteExists) {
        delete nextBaselineEntries[id];
        continue;
      }
      if (!remoteChanged && remoteMeta) {
        // Remote untouched -> propagate versioned tombstone
        const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
        uploadToRemote.push({
          objectId: id,
          category,
          revision: nextRev,
          baseRevision: remoteMeta.revision,
          deleted: true,
          encrypted: false,
          payload: {
            deleted: true,
            baseRevision: remoteMeta.revision,
            deletedAt: new Date().toISOString(),
            deletedByDeviceId: localDeviceId,
          },
        });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: nextRev,
          sha256: '',
          deleted: true,
          payload: null,
          updatedAt: new Date().toISOString(),
        };
        continue;
      }

      // Local deleted AND remote modified -> Delete vs Edit conflict
      if (remoteMeta && remoteObj) {
        const validatedRemote = validateRemotePayloadByCategory(category, remoteObj.payload);
        const conflictId = `conflict_del_${id}`;
        const choice = resolutions[conflictId];
        const conflictItem: SyncConflictItem = {
          conflictId,
          objectId: id,
          category,
          kind: 'delete_vs_edit',
          title: extractHumanTitle(category, validatedRemote, id),
          description: tsync(
            'sync.conflicts.localDeletedDesc',
            '本机已删除此项，但云端有更新版本，请决定是否恢复云端版本或确认删除。',
          ),
          localSummary: tsync('sync.conflicts.localDeletedSummary', '本机已删除'),
          remoteSummary: tsync('sync.conflicts.remoteUpdatedSummary', '云端已更新 ({{time}})', {
            time: remoteMeta.updatedAt,
          }),
          localPayload: null,
          remotePayload: structuredClone(validatedRemote),
          basePayload: baseEntry.payload ? structuredClone(baseEntry.payload) : undefined,
          remoteRevision: remoteMeta.revision,
          remoteDeleted: false,
          localDeleted: true,
          defaultStrategy: 'use_remote',
          ...(choice ? { chosenStrategy: choice } : {}),
        };

        if (!choice) {
          conflicts.push(conflictItem);
          stat.conflicts += 1;
          continue;
        }
        if (choice === 'use_remote' || choice === 'save_both') {
          applyLocally.push({
            objectId: id,
            category,
            payload: validatedRemote,
            revision: remoteMeta.revision,
          });
          nextBaselineEntries[id] = {
            objectId: id,
            category,
            revision: remoteMeta.revision,
            sha256: contentDigest(validatedRemote),
            deleted: false,
            payload: structuredClone(validatedRemote),
            updatedAt: remoteMeta.updatedAt,
          };
        } else {
          // keep_local (confirm delete)
          const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
          uploadToRemote.push({
            objectId: id,
            category,
            revision: nextRev,
            baseRevision: remoteMeta.revision,
            deleted: true,
            encrypted: false,
            payload: {
              deleted: true,
              baseRevision: remoteMeta.revision,
              deletedAt: new Date().toISOString(),
              deletedByDeviceId: localDeviceId,
            },
          });
          nextBaselineEntries[id] = {
            objectId: id,
            category,
            revision: nextRev,
            sha256: '',
            deleted: true,
            payload: null,
            updatedAt: new Date().toISOString(),
          };
        }
      }
      continue;
    }

    // ------------------------------------------------------------------
    // Case D: Local-only new item (not on remote yet)
    // ------------------------------------------------------------------
    if (localObj && !remoteExists) {
      const nextRev = makeNextRevision(localDeviceId, baseEntry?.revision);
      stat.outgoingAdditions += 1;
      uploadToRemote.push({
        objectId: id,
        category,
        revision: nextRev,
        baseRevision: baseEntry?.revision ?? null,
        deleted: false,
        encrypted: isCategorySensitive(category),
        payload: structuredClone(localObj.payload),
        blobRefs: localObj.blobRefs,
      });
      nextBaselineEntries[id] = {
        objectId: id,
        category,
        revision: nextRev,
        sha256: localHash!,
        deleted: false,
        payload: structuredClone(localObj.payload),
        updatedAt: localObj.updatedAt,
      };
      continue;
    }

    // ------------------------------------------------------------------
    // Case E: Remote-only new item (not on local yet)
    // ------------------------------------------------------------------
    if (!localObj && remoteMeta && remoteObj && !remoteDeleted) {
      const validated = validateRemotePayloadByCategory(category, remoteObj.payload);
      // Special check: schedule received by executor device clears pendingExecutorAck
      let finalPayload = validated;
      let needsAckPush = false;
      if (category === 'schedule') {
        const sp = validated as SyncedSchedulePayload;
        if (sp.policy.executorDeviceId === localDeviceId && sp.policy.pendingExecutorAck) {
          finalPayload = {
            ...sp,
            policy: {
              ...sp.policy,
              pendingExecutorAck: false,
              pendingEditByDeviceId: undefined,
            },
          };
          needsAckPush = true;
        }
      }
      if (category === 'global_settings' && localAiHostConfig) {
        const gs = validated as SyncedGlobalSettingsPayload;
        if (gs.ai) {
          const guarded = applySyncedAiSettingsWithBaseUrlGuard({
            localHostConfig: localAiHostConfig,
            remotePortable: gs.ai,
          });
          guardedAiConfig = guarded.nextHostConfig;
          pendingBaseUrlChanges.push(...guarded.pendingBaseUrlChanges);
        }
      }

      stat.incomingAdditions += 1;
      applyLocally.push({
        objectId: id,
        category,
        payload: finalPayload,
        revision: remoteMeta.revision,
      });

      if (needsAckPush) {
        const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
        uploadToRemote.push({
          objectId: id,
          category,
          revision: nextRev,
          baseRevision: remoteMeta.revision,
          deleted: false,
          encrypted: false,
          payload: finalPayload,
        });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: nextRev,
          sha256: contentDigest(finalPayload),
          deleted: false,
          payload: structuredClone(finalPayload),
          updatedAt: remoteMeta.updatedAt,
        };
      } else {
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: contentDigest(finalPayload),
          deleted: false,
          payload: structuredClone(finalPayload),
          updatedAt: remoteMeta.updatedAt,
        };
      }
      continue;
    }

    // ------------------------------------------------------------------
    // Case F: Both local and remote exist
    // ------------------------------------------------------------------
    if (localObj && remoteMeta) {
      if (!localChanged && !remoteChanged) {
        continue;
      }

      if (localChanged && !remoteChanged) {
        const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
        uploadToRemote.push({
          objectId: id,
          category,
          revision: nextRev,
          baseRevision: remoteMeta.revision,
          deleted: false,
          encrypted: isCategorySensitive(category),
          payload: structuredClone(localObj.payload),
          blobRefs: localObj.blobRefs,
        });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: nextRev,
          sha256: localHash!,
          deleted: false,
          payload: structuredClone(localObj.payload),
          updatedAt: localObj.updatedAt,
        };
        continue;
      }

      if (!remoteObj) continue;
      const validatedRemote = validateRemotePayloadByCategory(category, remoteObj.payload);
      const remoteHash = contentDigest(validatedRemote);

      if (localHash === remoteHash) {
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: remoteHash,
          deleted: false,
          payload: structuredClone(validatedRemote),
          updatedAt: remoteMeta.updatedAt,
        };
        continue;
      }

      if (!localChanged && remoteChanged) {
        let finalPayload = validatedRemote;
        let needsPush = false;
        if (category === 'global_settings' && localAiHostConfig) {
          const gs = validatedRemote as SyncedGlobalSettingsPayload;
          if (gs.ai) {
            const guarded = applySyncedAiSettingsWithBaseUrlGuard({
              localHostConfig: localAiHostConfig,
              remotePortable: gs.ai,
            });
            guardedAiConfig = guarded.nextHostConfig;
            pendingBaseUrlChanges.push(...guarded.pendingBaseUrlChanges);
          }
        } else if (category === 'schedule') {
          const mergedSched = threeWayMergeSchedule({
            base: (baseEntry?.payload as SyncedSchedulePayload | null) ?? null,
            local: localObj.payload as SyncedSchedulePayload,
            remote: validatedRemote as SyncedSchedulePayload,
            localDeviceId,
          });
          finalPayload = mergedSched;
          if (contentDigest(mergedSched) !== remoteHash) {
            needsPush = true;
          }
        }

        applyLocally.push({
          objectId: id,
          category,
          payload: finalPayload,
          revision: remoteMeta.revision,
        });
        if (needsPush) {
          const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
          uploadToRemote.push({
            objectId: id,
            category,
            revision: nextRev,
            baseRevision: remoteMeta.revision,
            deleted: false,
            encrypted: isCategorySensitive(category),
            payload: finalPayload,
          });
          nextBaselineEntries[id] = {
            objectId: id,
            category,
            revision: nextRev,
            sha256: contentDigest(finalPayload),
            deleted: false,
            payload: structuredClone(finalPayload),
            updatedAt: new Date().toISOString(),
          };
        } else {
          nextBaselineEntries[id] = {
            objectId: id,
            category,
            revision: remoteMeta.revision,
            sha256: contentDigest(finalPayload),
            deleted: false,
            payload: structuredClone(finalPayload),
            updatedAt: remoteMeta.updatedAt,
          };
        }
        continue;
      }

      // Both changed (or first sync with same objectId on both sides): run domain-aware three-way merge!
      const mergeOutcome = mergeCategoryObject({
        objectId: id,
        category,
        base: baseEntry?.payload ?? null,
        local: localObj.payload,
        remote: validatedRemote,
        localDeviceId,
        localAiHostConfig,
      });

      if (mergeOutcome.pendingBaseUrlChanges) {
        pendingBaseUrlChanges.push(...mergeOutcome.pendingBaseUrlChanges);
      }
      if (mergeOutcome.guardedAiConfig) {
        guardedAiConfig = mergeOutcome.guardedAiConfig;
      }

      if (mergeOutcome.conflict) {
        const choice = resolutions[mergeOutcome.conflict.conflictId];
        if (!choice) {
          conflicts.push(mergeOutcome.conflict);
          stat.conflicts += 1;
          continue;
        }
        if (choice === 'keep_local') {
          const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
          uploadToRemote.push({
            objectId: id,
            category,
            revision: nextRev,
            baseRevision: remoteMeta.revision,
            deleted: false,
            encrypted: isCategorySensitive(category),
            payload: structuredClone(localObj.payload),
            blobRefs: localObj.blobRefs,
          });
          nextBaselineEntries[id] = {
            objectId: id,
            category,
            revision: nextRev,
            sha256: localHash!,
            deleted: false,
            payload: structuredClone(localObj.payload),
            updatedAt: localObj.updatedAt,
          };
        } else if (choice === 'use_remote') {
          applyLocally.push({
            objectId: id,
            category,
            payload: validatedRemote,
            revision: remoteMeta.revision,
          });
          nextBaselineEntries[id] = {
            objectId: id,
            category,
            revision: remoteMeta.revision,
            sha256: remoteHash,
            deleted: false,
            payload: structuredClone(validatedRemote),
            updatedAt: remoteMeta.updatedAt,
          };
        } else if (choice === 'save_both' && category === 'battle') {
          // Keep local under original ID AND save remote as a separate conflict copy for side-by-side comparison!
          const copyEntry = createBattleConflictCopy(validatedRemote as SyncedBattlePayload);
          extraBattleCopies.push(copyEntry);
          const copyExported = exportBattleEntryForSync(copyEntry);
          const nextRevOrig = makeNextRevision(localDeviceId, remoteMeta.revision);
          const nextRevCopy = makeNextRevision(localDeviceId, null);
          uploadToRemote.push({
            objectId: id,
            category: 'battle',
            revision: nextRevOrig,
            baseRevision: remoteMeta.revision,
            deleted: false,
            encrypted: false,
            payload: structuredClone(localObj.payload),
            blobRefs: localObj.blobRefs,
          });
          uploadToRemote.push({
            objectId: copyExported.objectId,
            category: 'battle',
            revision: nextRevCopy,
            baseRevision: null,
            deleted: false,
            encrypted: false,
            payload: copyExported.payload,
            blobRefs: copyExported.blobRefs,
          });
          nextBaselineEntries[id] = {
            objectId: id,
            category: 'battle',
            revision: nextRevOrig,
            sha256: localHash!,
            deleted: false,
            payload: structuredClone(localObj.payload),
            updatedAt: localObj.updatedAt,
          };
          nextBaselineEntries[copyExported.objectId] = {
            objectId: copyExported.objectId,
            category: 'battle',
            revision: nextRevCopy,
            sha256: contentDigest(copyExported.payload),
            deleted: false,
            payload: structuredClone(copyExported.payload),
            updatedAt: copyExported.payload.updatedAt,
          };
        }
        continue;
      }

      // Clean three-way merge!
      const mergedHash = contentDigest(mergeOutcome.merged);
      applyLocally.push({
        objectId: id,
        category,
        payload: mergeOutcome.merged,
        revision: remoteMeta.revision,
      });
      if (mergedHash !== remoteHash) {
        const nextRev = makeNextRevision(localDeviceId, remoteMeta.revision);
        uploadToRemote.push({
          objectId: id,
          category,
          revision: nextRev,
          baseRevision: remoteMeta.revision,
          deleted: false,
          encrypted: isCategorySensitive(category),
          payload: mergeOutcome.merged,
          blobRefs: localObj.blobRefs,
        });
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: nextRev,
          sha256: mergedHash,
          deleted: false,
          payload: structuredClone(mergeOutcome.merged),
          updatedAt: new Date().toISOString(),
        };
      } else {
        nextBaselineEntries[id] = {
          objectId: id,
          category,
          revision: remoteMeta.revision,
          sha256: mergedHash,
          deleted: false,
          payload: structuredClone(mergeOutcome.merged),
          updatedAt: remoteMeta.updatedAt,
        };
      }
    }
  }

  const categories = [...catStats.values()];
  const estimatedAttachmentBytes = remoteManifest
    ? Object.values(remoteManifest.blobs).reduce((sum, b) => sum + (b.sizeBytes || 0), 0)
    : 0;
  const warnings: string[] = [];
  if (isFirstSync && isEmptyLocalDevice) {
    warnings.push(
      tsync(
        'sync.preview.emptyDeviceJoinWarning',
        '空白新设备加入已有空间：将合并云端数据，不会清空云端内容。',
      ),
    );
  }
  if (pendingBaseUrlChanges.length > 0) {
    warnings.push(
      tsync(
        'sync.preview.baseUrlChangesWarning',
        '检测到 {{count}} 个 AI 服务商地址变更，需本机确认后才允许复用已有密钥。',
        { count: pendingBaseUrlChanges.length },
      ),
    );
  }

  const preview: FirstSyncPreview = {
    spaceId,
    remoteEtag: null,
    isEmptyLocalDevice,
    localTotalItems: categories.reduce((s, c) => s + c.localCount, 0),
    remoteTotalItems: categories.reduce((s, c) => s + c.remoteCount, 0),
    incomingAdditions: categories.reduce((s, c) => s + c.incomingAdditions, 0),
    outgoingAdditions: categories.reduce((s, c) => s + c.outgoingAdditions, 0),
    conflictCount: conflicts.length,
    estimatedAttachmentBytes,
    categories,
    conflicts,
    warnings,
  };

  return {
    applyLocally,
    extraBattleCopies,
    deleteLocally,
    uploadToRemote,
    conflicts,
    pendingBaseUrlChanges,
    guardedAiConfig,
    nextBaselineEntries,
    preview,
  };
}

function validateRemotePayloadByCategory(category: SyncObjectCategory, raw: unknown): unknown {
  assertSafeUntrustedInput(raw);
  switch (category) {
    case 'battle':
      return validateRemoteBattlePayload(raw);
    case 'global_settings':
      return validateRemoteGlobalSettingsPayload(raw);
    case 'ai_session':
      return validateRemoteChatSessionPayload(raw);
    case 'schedule':
      return validateRemoteSchedulePayload(raw);
    case 'account_snapshot':
    case 'account_memory':
    case 'ai_artifact':
    case 'long_term_plan':
      if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
        throw new Error(`INVALID_REMOTE_PAYLOAD:${category}`);
      }
      return structuredClone(raw);
  }
}

function mergeCategoryObject(params: {
  objectId: string;
  category: SyncObjectCategory;
  base: unknown;
  local: unknown;
  remote: unknown;
  localDeviceId: string;
  localAiHostConfig?: AiHostConfig;
}): {
  merged: unknown;
  conflict: SyncConflictItem | null;
  pendingBaseUrlChanges?: PendingBaseUrlChange[];
  guardedAiConfig?: AiHostConfig & { providers: GuardedAiProviderConfig[] };
} {
  switch (params.category) {
    case 'battle': {
      const res = threeWayMergeBattle({
        objectId: params.objectId,
        base: (params.base as SyncedBattlePayload | null) ?? null,
        local: params.local as SyncedBattlePayload,
        remote: params.remote as SyncedBattlePayload,
      });
      return { merged: res.merged, conflict: res.conflict };
    }
    case 'global_settings': {
      const res = threeWayMergeGlobalSettings({
        base: (params.base as SyncedGlobalSettingsPayload | null) ?? null,
        local: params.local as SyncedGlobalSettingsPayload,
        remote: params.remote as SyncedGlobalSettingsPayload,
        localAiHostConfig: params.localAiHostConfig,
      });
      return {
        merged: res.merged,
        conflict: null,
        pendingBaseUrlChanges: res.pendingBaseUrlChanges,
        guardedAiConfig: res.guardedAiConfig,
      };
    }
    case 'ai_session': {
      const merged = threeWayMergeChatSession({
        base: (params.base as SyncedChatSessionPayload | null) ?? null,
        local: params.local as SyncedChatSessionPayload,
        remote: params.remote as SyncedChatSessionPayload,
      });
      return { merged, conflict: null };
    }
    case 'account_snapshot': {
      const merged = threeWayMergeAccountSnapshot({
        base: (params.base as SyncedAccountSnapshotPayload | null) ?? null,
        local: params.local as SyncedAccountSnapshotPayload,
        remote: params.remote as SyncedAccountSnapshotPayload,
      });
      return { merged, conflict: null };
    }
    case 'account_memory': {
      const merged = threeWayMergeAccountMemory({
        base: (params.base as SyncedAccountMemoryPayload | null) ?? null,
        local: params.local as SyncedAccountMemoryPayload,
        remote: params.remote as SyncedAccountMemoryPayload,
      });
      return { merged, conflict: null };
    }
    case 'schedule': {
      const merged = threeWayMergeSchedule({
        base: (params.base as SyncedSchedulePayload | null) ?? null,
        local: params.local as SyncedSchedulePayload,
        remote: params.remote as SyncedSchedulePayload,
        localDeviceId: params.localDeviceId,
      });
      return { merged, conflict: null };
    }
    case 'long_term_plan': {
      const merged = threeWayMergeLongTermPlan({
        base: (params.base as SyncedLongTermPlanPayload | null) ?? null,
        local: params.local as SyncedLongTermPlanPayload,
        remote: params.remote as SyncedLongTermPlanPayload,
      });
      return { merged, conflict: null };
    }
    case 'ai_artifact': {
      const la = params.local as SyncedArtifactPayload;
      const ra = params.remote as SyncedArtifactPayload;
      return {
        merged: structuredClone(la.updatedAt >= ra.updatedAt ? la : ra),
        conflict: null,
      };
    }
  }
}

function extractHumanTitle(category: SyncObjectCategory, payload: unknown, fallback: string): string {
  if (!isPlainObject(payload)) return fallback;
  if (category === 'battle' && isPlainObject(payload.data)) {
    return String(payload.data.autoskill_name ?? fallback);
  }
  if (category === 'ai_session' && isPlainObject(payload.session)) {
    return String(payload.session.title ?? fallback);
  }
  if (category === 'schedule' && isPlainObject(payload.policy)) {
    return String(payload.policy.name ?? fallback);
  }
  if (category === 'long_term_plan' && isPlainObject(payload.plan)) {
    return String(payload.plan.title ?? fallback);
  }
  return fallback;
}

// ============================================================================
// 8. Pure Single-Executor Schedule Policy Rules (shared with ScheduleService)
// ============================================================================

const STORAGE_KEY_LOCAL_DEVICE_ID = 'fgaa_schedule_local_device_id';
const GLOBAL_DEVICE_ID_SLOT = '__FGAA_LOCAL_DEVICE_ID__';

function readSharedGlobalDeviceId(): string | null {
  const g = globalThis as Record<string, unknown>;
  return typeof g[GLOBAL_DEVICE_ID_SLOT] === 'string' && (g[GLOBAL_DEVICE_ID_SLOT] as string).trim()
    ? (g[GLOBAL_DEVICE_ID_SLOT] as string)
    : null;
}

function writeSharedGlobalDeviceId(deviceId: string): void {
  (globalThis as Record<string, unknown>)[GLOBAL_DEVICE_ID_SLOT] = deviceId;
}

export function getLocalScheduleDeviceId(): string {
  const shared = readSharedGlobalDeviceId();
  if (shared) return shared;
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(STORAGE_KEY_LOCAL_DEVICE_ID);
      if (existing) {
        writeSharedGlobalDeviceId(existing);
        return existing;
      }
      const generated =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? `dev_${crypto.randomUUID().slice(0, 12)}`
          : `dev_${Date.now().toString(36)}`;
      localStorage.setItem(STORAGE_KEY_LOCAL_DEVICE_ID, generated);
      writeSharedGlobalDeviceId(generated);
      return generated;
    }
  } catch {
    // Fallback below
  }
  writeSharedGlobalDeviceId('local-device');
  return 'local-device';
}

export function setLocalScheduleDeviceId(deviceId: string): void {
  writeSharedGlobalDeviceId(deviceId);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY_LOCAL_DEVICE_ID, deviceId);
    }
  } catch {
    // Ignore storage error
  }
}

export function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function formatScheduleSlotKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d}-${h}-${mi}`;
}

export function computeStableBatchId(
  policyId: string,
  slotStr: string,
  timezone?: string,
): string {
  return `batch:${policyId}:${slotStr}:${timezone || 'local'}`;
}

export function applyScheduleEditFromDevice(
  policy: SchedulePolicy,
  updates: Partial<SchedulePolicy>,
  editorDeviceId: string,
  nowIso = new Date().toISOString(),
): SchedulePolicy {
  const executor = policy.executorDeviceId;
  const isNonExecutorEdit = Boolean(executor && executor !== editorDeviceId);
  return {
    ...policy,
    ...updates,
    updatedAt: nowIso,
    ...(isNonExecutorEdit
      ? {
          pendingExecutorAck: true,
          pendingEditByDeviceId: editorDeviceId,
        }
      : {
          pendingExecutorAck: false,
          pendingEditByDeviceId: undefined,
        }),
  };
}

export function acknowledgeScheduleOnExecutor(
  policy: SchedulePolicy,
  currentDeviceId: string,
): SchedulePolicy {
  if (!policy.executorDeviceId || policy.executorDeviceId !== currentDeviceId) {
    return policy;
  }
  if (!policy.pendingExecutorAck) return policy;
  return {
    ...policy,
    pendingExecutorAck: false,
    pendingEditByDeviceId: undefined,
  };
}

export function confirmScheduleDeactivation(
  policy: SchedulePolicy,
  currentDeviceId: string,
  nowIso = new Date().toISOString(),
): { ok: boolean; policy: SchedulePolicy; reason?: string } {
  if (policy.executorDeviceId && policy.executorDeviceId !== currentDeviceId) {
    return {
      ok: false,
      policy,
      reason: 'ONLY_EXECUTOR_CAN_CONFIRM_DEACTIVATION',
    };
  }
  return {
    ok: true,
    policy: {
      ...policy,
      deactivationConfirmedBy: currentDeviceId,
      deactivationConfirmedAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

export function canTransferScheduleExecutor(
  policy: SchedulePolicy,
  nextExecutorDeviceId: string,
): { allowed: boolean; reason?: string } {
  if (!policy.executorDeviceId || policy.executorDeviceId === nextExecutorDeviceId) {
    return { allowed: true };
  }
  if (policy.deactivationConfirmedBy !== policy.executorDeviceId) {
    return {
      allowed: false,
      reason: 'DEACTIVATION_CONFIRMATION_REQUIRED_FROM_ORIGINAL_EXECUTOR',
    };
  }
  return { allowed: true };
}

export function transferScheduleExecutor(
  policy: SchedulePolicy,
  nextExecutorDeviceId: string,
  nextExecutorDeviceName?: string,
  nowIso = new Date().toISOString(),
): { ok: boolean; policy: SchedulePolicy; reason?: string } {
  const check = canTransferScheduleExecutor(policy, nextExecutorDeviceId);
  if (!check.allowed) {
    return { ok: false, policy, reason: check.reason };
  }
  return {
    ok: true,
    policy: {
      ...policy,
      executorDeviceId: nextExecutorDeviceId,
      executorDeviceName: nextExecutorDeviceName ?? nextExecutorDeviceId,
      deactivationConfirmedBy: undefined,
      deactivationConfirmedAt: undefined,
      pendingExecutorAck: false,
      pendingEditByDeviceId: undefined,
      updatedAt: nowIso,
    },
  };
}

export function evaluateSchedulePolicyExecution(params: {
  policy: SchedulePolicy;
  localDeviceId: string;
  now: Date;
  triggeredBatchIds: Set<string>;
}): {
  shouldExecute: boolean;
  batchId: string;
  slotStr: string;
  skipReason?:
    | 'disabled'
    | 'not_executor_device'
    | 'executor_deactivated'
    | 'slot_mismatch'
    | 'already_triggered_locally'
    | 'already_triggered_in_policy';
} {
  const currentSlot = new Date(
    params.now.getFullYear(),
    params.now.getMonth(),
    params.now.getDate(),
    params.now.getHours(),
    params.now.getMinutes(),
  );
  const slotStr = formatScheduleSlotKey(currentSlot);
  const batchId = computeStableBatchId(params.policy.id, slotStr, params.policy.timezone);

  if (!params.policy.enabled) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'disabled' };
  }
  if (
    params.policy.executorDeviceId &&
    params.policy.executorDeviceId !== params.localDeviceId
  ) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'not_executor_device' };
  }
  if (
    params.policy.executorDeviceId &&
    params.policy.deactivationConfirmedBy === params.policy.executorDeviceId
  ) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'executor_deactivated' };
  }

  const weekday = currentSlot.getDay();
  const dateStr = `${currentSlot.getFullYear()}-${String(currentSlot.getMonth() + 1).padStart(2, '0')}-${String(currentSlot.getDate()).padStart(2, '0')}`;
  const timeStr = `${String(currentSlot.getHours()).padStart(2, '0')}:${String(currentSlot.getMinutes()).padStart(2, '0')}`;

  if (!Array.isArray(params.policy.times) || !params.policy.times.includes(timeStr)) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'slot_mismatch' };
  }
  const hasOneShot =
    typeof params.policy.oneShotDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(params.policy.oneShotDate);
  if (hasOneShot) {
    if (params.policy.oneShotDate !== dateStr) {
      return { shouldExecute: false, batchId, slotStr, skipReason: 'slot_mismatch' };
    }
  } else {
    if (!Array.isArray(params.policy.weekdays) || !params.policy.weekdays.includes(weekday)) {
      return { shouldExecute: false, batchId, slotStr, skipReason: 'slot_mismatch' };
    }
  }

  if (params.triggeredBatchIds.has(batchId)) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'already_triggered_locally' };
  }
  if (
    params.policy.stableBatchId === batchId ||
    params.policy.lastTriggerResult?.batchId === batchId
  ) {
    return { shouldExecute: false, batchId, slotStr, skipReason: 'already_triggered_in_policy' };
  }

  return { shouldExecute: true, batchId, slotStr };
}

// ============================================================================
// 9. Optional Servant Voice Transcription Text & Revision Sync Adapter
//    (Strictly text & revisions ONLY — NEVER models, raw audio, or progress!)
// ============================================================================

const FORBIDDEN_VOICE_LOCAL_KEYS = new Set([
  'localPath',
  'modelPath',
  'modelBytes',
  'modelBinary',
  'weights',
  'partialBytes',
  'downloadState',
  'downloadProgress',
  'audioAssets',
  'audioUrl',
  'audioPath',
  'audioBase64',
  'audioBytes',
  'pcm',
  'pcmSamples',
  'deviceBenchmarks',
  'loadTimeMs',
  'taskId',
  'progressCard',
  'checkpoint',
  'checkpoints',
  'leaseOwner',
  'leaseExpiresAt',
  'generation',
]);

export interface SyncedVoiceModelTranscriptText {
  modelId: string;
  modelVersion: string;
  audioContentSha256: string;
  text: string;
  unreliable: boolean;
  unreliableReasons: string[];
  usedInitialPrompt: boolean;
  createdAt: string;
}

export interface SyncedVoiceTranscriptRecord {
  svtId: number;
  voiceKey: string;
  voiceIds: string[];
  audioContentSha256: string;
  resultsByModel: Record<string, SyncedVoiceModelTranscriptText>;
  preferredModelId?: string | null;
  manualRevision?: VoiceManualRevision | null;
  updatedAt: string;
}

export interface SyncedVoiceTranscriptsPayload {
  schemaVersion: 1;
  exportedAt: string;
  records: SyncedVoiceTranscriptRecord[];
}

export function findForbiddenVoiceSyncKeys(payload: unknown): string[] {
  const hits: string[] = [...findForbiddenSyncKeys(payload)];
  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${path}[${idx}]`));
      return;
    }
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (FORBIDDEN_VOICE_LOCAL_KEYS.has(key)) {
        hits.push(nextPath);
      }
      walk(val, nextPath);
    }
  };
  walk(payload, '');
  return [...new Set(hits)];
}

/**
 * Exports ONLY saved servant voice transcription texts and manual revisions for WebDAV sync.
 * Explicitly excludes local model files, raw audio files/URLs, download states, benchmarks,
 * and LongTaskCenter execution progress.
 */
export function exportVoiceTranscriptsForSync(
  input: VoiceSyncPayload | VoiceTranscriptRecord[],
  exportedAt?: string,
): SyncedVoiceTranscriptsPayload {
  const rawRecords = Array.isArray(input) ? input : input.records;
  const sanitizedRecords: SyncedVoiceTranscriptRecord[] = [];

  for (const rec of rawRecords) {
    if (!rec || typeof rec.svtId !== 'number' || typeof rec.voiceKey !== 'string' || !rec.voiceKey.trim()) {
      continue;
    }
    const cleanModels: Record<string, SyncedVoiceModelTranscriptText> = {};
    for (const [modelKey, rawRes] of Object.entries(rec.resultsByModel ?? {})) {
      if (!rawRes || typeof rawRes.text !== 'string') continue;
      cleanModels[modelKey] = {
        modelId: String(rawRes.modelId || modelKey),
        modelVersion: String(rawRes.modelVersion ?? ''),
        audioContentSha256: String(rawRes.audioContentSha256 ?? rec.audioContentSha256 ?? ''),
        text: rawRes.text,
        unreliable: Boolean(rawRes.unreliable),
        unreliableReasons: Array.isArray(rawRes.unreliableReasons)
          ? rawRes.unreliableReasons.filter((r): r is string => typeof r === 'string')
          : [],
        usedInitialPrompt: Boolean(rawRes.usedInitialPrompt),
        createdAt: typeof rawRes.createdAt === 'string' ? rawRes.createdAt : rec.updatedAt,
      };
    }

    const manualRevision: VoiceManualRevision | null =
      rec.manualRevision && typeof rec.manualRevision.text === 'string'
        ? {
            text: rec.manualRevision.text,
            baseModelId: rec.manualRevision.baseModelId ?? null,
            updatedAt:
              typeof rec.manualRevision.updatedAt === 'string'
                ? rec.manualRevision.updatedAt
                : rec.updatedAt,
          }
        : null;

    if (Object.keys(cleanModels).length === 0 && !manualRevision) {
      continue;
    }

    sanitizedRecords.push({
      svtId: rec.svtId,
      voiceKey: rec.voiceKey,
      voiceIds: Array.isArray(rec.voiceIds)
        ? rec.voiceIds.filter((v): v is string => typeof v === 'string')
        : [],
      audioContentSha256: String(rec.audioContentSha256 ?? ''),
      resultsByModel: cleanModels,
      preferredModelId: rec.preferredModelId ?? null,
      manualRevision,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
    });
  }

  sanitizedRecords.sort(
    (a, b) => a.svtId - b.svtId || a.voiceKey.localeCompare(b.voiceKey),
  );

  return {
    schemaVersion: 1,
    exportedAt:
      exportedAt ?? (!Array.isArray(input) && input.exportedAt ? input.exportedAt : new Date().toISOString()),
    records: sanitizedRecords,
  };
}

export function validateRemoteVoiceTranscriptPayload(
  raw: unknown,
): SyncedVoiceTranscriptsPayload {
  assertSafeUntrustedInput(raw);
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.records)) {
    throw new Error('INVALID_VOICE_SYNC_PAYLOAD');
  }
  const forbidden = findForbiddenVoiceSyncKeys(raw);
  if (forbidden.length > 0) {
    throw new Error(`VOICE_SYNC_FORBIDDEN_KEYS:${forbidden.join(',')}`);
  }
  return exportVoiceTranscriptsForSync(
    raw.records as VoiceTranscriptRecord[],
    typeof raw.exportedAt === 'string' ? raw.exportedAt : new Date().toISOString(),
  );
}

export function toHostVoiceSyncPayload(
  synced: SyncedVoiceTranscriptsPayload,
): VoiceSyncPayload {
  return {
    schemaVersion: 1,
    exportedAt: synced.exportedAt,
    records: synced.records.map((rec): VoiceTranscriptRecord => {
      const resultsByModel: Record<string, VoiceModelTranscript> = {};
      for (const [k, v] of Object.entries(rec.resultsByModel)) {
        resultsByModel[k] = {
          modelId: v.modelId,
          modelVersion: v.modelVersion,
          audioContentSha256: v.audioContentSha256,
          text: v.text,
          unreliable: v.unreliable,
          unreliableReasons: [...v.unreliableReasons],
          usedInitialPrompt: v.usedInitialPrompt,
          audioDurationMs: 0,
          transcribeTimeMs: 0,
          createdAt: v.createdAt,
        };
      }
      return {
        svtId: rec.svtId,
        voiceKey: rec.voiceKey,
        voiceIds: [...rec.voiceIds],
        audioContentSha256: rec.audioContentSha256,
        resultsByModel,
        preferredModelId: rec.preferredModelId ?? null,
        manualRevision: rec.manualRevision ? { ...rec.manualRevision } : null,
        updatedAt: rec.updatedAt,
      };
    }),
  };
}
