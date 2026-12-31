import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Download,
  HardDrive,
  History,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Unlink,
  Upload,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsCollapsibleCard,
  SettingsControlRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsStickySaveBar,
  SettingsSwitchRow,
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
  settingsSelectClass,
} from '@/components/settings/SettingsPrimitives';
import { getSharedSyncCoordinator } from './syncCoordinator';
import { normalizeWebDavLinkedScopes } from './webdavBridge';
import {
  DEFAULT_WEBDAV_SYNC_SCOPES,
  type ConflictResolutionChoice,
  type SaveWebDavConfigInput,
  type WebDavProfileScope,
  type WebDavSyncScopes,
} from './types';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export type WebDavScopePresetId = 'core_only' | 'full_personal';
export type WebDavScopePresetMatch = WebDavScopePresetId | 'custom';

export const WEBDAV_SCOPE_PRESETS: Record<WebDavScopePresetId, WebDavSyncScopes> = {
  core_only: { ...DEFAULT_WEBDAV_SYNC_SCOPES },
  full_personal: {
    ...DEFAULT_WEBDAV_SYNC_SCOPES,
    accountProfile: true,
    aiChats: true,
    attachments: true,
  },
};

const ALL_SYNC_SCOPE_KEYS = Object.keys(DEFAULT_WEBDAV_SYNC_SCOPES) as Array<
  keyof WebDavSyncScopes
>;

export function detectWebDavScopePreset(scopes: WebDavSyncScopes): WebDavScopePresetMatch {
  for (const presetId of ['core_only', 'full_personal'] as const) {
    const preset = WEBDAV_SCOPE_PRESETS[presetId];
    if (ALL_SYNC_SCOPE_KEYS.every((key) => Boolean(scopes[key]) === Boolean(preset[key]))) {
      return presetId;
    }
  }
  return 'custom';
}

export function countEnabledSyncSwitches(
  scopes: WebDavSyncScopes,
  wifiOnlyAttachments: boolean,
): number {
  return (
    ALL_SYNC_SCOPE_KEYS.filter((key) => Boolean(scopes[key])).length +
    (wifiOnlyAttachments ? 1 : 0)
  );
}

type SyncCoordinatorSnapshot = ReturnType<
  ReturnType<typeof getSharedSyncCoordinator>['getSnapshot']
>;

type PendingSyncConfirm =
  | { kind: 'clearPassword' }
  | { kind: 'clearPassphrase' }
  | { kind: 'restorePoint'; pointId: string; label: string }
  | { kind: 'importBackup'; snapshotId: string; label: string }
  | { kind: 'unbind' };

export function WebDavSyncSettingsPage({
  embedded = false,
  onJumpRepairStorage,
  snapshotOverrideForTest,
  defaultLinkedScopesOpenForTest = false,
  defaultScopesCustomOpenForTest = false,
  defaultRecoveryOpenForTest = false,
  defaultDangerOpenForTest = false,
}: {
  embedded?: boolean;
  onJumpRepairStorage?: () => void;
  snapshotOverrideForTest?: Partial<SyncCoordinatorSnapshot>;
  defaultLinkedScopesOpenForTest?: boolean;
  defaultScopesCustomOpenForTest?: boolean;
  defaultRecoveryOpenForTest?: boolean;
  defaultDangerOpenForTest?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const coordinator = getSharedSyncCoordinator();
  const liveSnap = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getSnapshot,
    coordinator.getSnapshot,
  );
  const snap: SyncCoordinatorSnapshot = snapshotOverrideForTest
    ? {
        ...liveSnap,
        ...snapshotOverrideForTest,
        config: {
          ...liveSnap.config,
          ...(snapshotOverrideForTest.config ?? {}),
          scopes: {
            ...liveSnap.config.scopes,
            ...(snapshotOverrideForTest.config?.scopes ?? {}),
          },
        },
        missingAssets: snapshotOverrideForTest.missingAssets ?? liveSnap.missingAssets,
      }
    : liveSnap;

  // Local editable form state mirrored from coordinator config
  const [baseUrl, setBaseUrl] = useState(snap.config.baseUrl);
  const [username, setUsername] = useState(snap.config.username);
  const [passwordDraft, setPasswordDraft] = useState('');
  const [remoteDir, setRemoteDir] = useState(snap.config.remoteDir);
  const [passphraseDraft, setPassphraseDraft] = useState('');
  const [deviceName, setDeviceName] = useState(snap.config.deviceName);
  const [linkedScopes, setLinkedScopes] = useState<WebDavProfileScope[]>(() =>
    normalizeWebDavLinkedScopes(
      snap.config.linkedScopes,
      snap.config.linkedProfileId ?? 'default',
      snap.config.linkedRegion ?? 'CN',
    ),
  );
  const [newScopeProfileId, setNewScopeProfileId] = useState('default');
  const [newScopeRegion, setNewScopeRegion] = useState('JP');
  const [joinSpaceId, setJoinSpaceId] = useState('');
  const [clearConfirmInput, setClearConfirmInput] = useState('');
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, ConflictResolutionChoice>
  >({});

  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingSyncConfirm | null>(null);

  useEffect(() => {
    if (snapshotOverrideForTest) return;
    let alive = true;
    void coordinator
      .initialize()
      .then((cfg) => {
        if (!alive) return;
        setBaseUrl(cfg.baseUrl);
        setUsername(cfg.username);
        setRemoteDir(cfg.remoteDir);
        setDeviceName(cfg.deviceName);
        setLinkedScopes(
          normalizeWebDavLinkedScopes(
            cfg.linkedScopes,
            cfg.linkedProfileId ?? 'default',
            cfg.linkedRegion ?? 'CN',
          ),
        );
      })
      .catch((error) => {
        if (!alive) return;
        setStatusMessage(error instanceof Error ? error.message : String(error));
        setStatusError(true);
      });
    return () => {
      alive = false;
    };
  }, [coordinator, snapshotOverrideForTest]);

  useEffect(() => {
    // Initialize default strategies whenever conflicts arrive
    const conflicts = snap.firstSyncPreview?.conflicts ?? snap.activeConflicts;
    if (conflicts.length === 0) return;
    setConflictChoices((prev) => {
      const next = { ...prev };
      for (const c of conflicts) {
        if (!next[c.conflictId]) {
          next[c.conflictId] = c.defaultStrategy;
        }
      }
      return next;
    });
  }, [snap.firstSyncPreview, snap.activeConflicts]);

  const showNotice = (message: string, isError = false) => {
    setStatusMessage(message);
    setStatusError(isError);
  };

  const normalizedScopes = normalizeWebDavLinkedScopes(linkedScopes, 'default', 'CN');
  const primaryScope = normalizedScopes[0];
  const linkedScopesSummary = normalizedScopes
    .map((sc) => `${sc.profileId} (${sc.region})`)
    .join(' · ');

  const handleAddScope = () => {
    const pid = newScopeProfileId.trim() || 'default';
    const reg = newScopeRegion.trim().toUpperCase() || 'CN';
    const next = normalizeWebDavLinkedScopes(
      [...normalizedScopes, { profileId: pid, region: reg }],
      primaryScope.profileId,
      primaryScope.region,
    );
    setLinkedScopes(next);
    setDirty(true);
  };

  const handleRemoveScope = (index: number) => {
    if (normalizedScopes.length <= 1) return;
    const next = normalizedScopes.filter((_, i) => i !== index);
    setLinkedScopes(next);
    setDirty(true);
  };

  const handleDetectLocalScopes = async () => {
    setBusy(true);
    try {
      const detected = await coordinator.listAvailableLocalScopes();
      const merged = normalizeWebDavLinkedScopes(
        [...normalizedScopes, ...detected],
        primaryScope.profileId,
        primaryScope.region,
      );
      setLinkedScopes(merged);
      setDirty(true);
      showNotice(t('sync.space.detectedScopesNotice', { count: detected.length }));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (extra?: SaveWebDavConfigInput) => {
    setBusy(true);
    try {
      const scopesToSave = normalizeWebDavLinkedScopes(linkedScopes, 'default', 'CN');
      const input: SaveWebDavConfigInput = {
        baseUrl: baseUrl.trim(),
        username: username.trim(),
        remoteDir: remoteDir.trim() || '/FGAA',
        deviceName: deviceName.trim() || snap.config.deviceName,
        linkedProfileId: scopesToSave[0].profileId,
        linkedRegion: scopesToSave[0].region,
        linkedScopes: scopesToSave,
        ...(passwordDraft.trim() ? { password: passwordDraft.trim() } : {}),
        ...(passphraseDraft.trim() ? { passphrase: passphraseDraft.trim() } : {}),
        ...extra,
      };
      await coordinator.saveConfig(input);
      setPasswordDraft('');
      setPassphraseDraft('');
      setDirty(false);
      showNotice(t('sync.actions.saved'));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (enabled: boolean) => {
    await handleSave({ enabled });
  };

  const handleToggleScope = async (key: keyof WebDavSyncScopes, value: boolean) => {
    setBusy(true);
    try {
      await coordinator.saveConfig({ scopes: { [key]: value } });
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleApplyScopePreset = async (presetId: WebDavScopePresetId) => {
    setBusy(true);
    try {
      await coordinator.saveConfig({ scopes: { ...WEBDAV_SCOPE_PRESETS[presetId] } });
      showNotice(t('sync.actions.saved'));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setStatusMessage(null);
    setStatusError(false);
    try {
      const res = await coordinator.testConnection({
        baseUrl: baseUrl.trim() || undefined,
        username: username.trim() || undefined,
        password: passwordDraft.trim() || undefined,
        remoteDir: remoteDir.trim() || undefined,
      });
      if (!res.ok) {
        showNotice(res.error ?? t('sync.errors.connectionTestFailed'), true);
      } else if (!res.supportsConditionalWrite) {
        showNotice(t('sync.connection.degradedWarning'), true);
      } else {
        showNotice(
          `${t('sync.connection.capConditional')}: ${t('sync.connection.supported')}`,
        );
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setTesting(false);
    }
  };

  const handleInitOrJoin = async (mode: 'create' | 'join', targetSpaceId?: string) => {
    setBusy(true);
    try {
      if (dirty || passwordDraft.trim() || passphraseDraft.trim()) {
        await handleSave();
      }
      const scopesToSave = normalizeWebDavLinkedScopes(linkedScopes, 'default', 'CN');
      const res = await coordinator.initOrJoinSpace({
        mode,
        spaceId: mode === 'join' ? (targetSpaceId ?? joinSpaceId.trim()) || null : null,
        deviceName: deviceName.trim() || snap.config.deviceName,
        linkedProfileId: scopesToSave[0].profileId,
        linkedRegion: scopesToSave[0].region,
        linkedScopes: scopesToSave,
        passphrase: passphraseDraft.trim() || null,
      });
      showNotice(
        mode === 'create'
          ? t('sync.space.spaceCreated', { spaceId: res.spaceId })
          : t('sync.space.spaceJoined', { spaceId: res.spaceId }),
      );
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setBusy(true);
    try {
      const res = await coordinator.syncNow('manual');
      if (!res.ok) {
        showNotice(res.error ?? t('sync.errors.syncFailed'), true);
      } else {
        showNotice(t('sync.status.idle'));
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmFirstSync = async () => {
    setBusy(true);
    try {
      const res = await coordinator.confirmFirstSync(conflictChoices);
      if (!res.ok) {
        showNotice(res.error ?? t('sync.errors.firstSyncFailed'), true);
      } else {
        showNotice(t('sync.status.idle'));
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleResolveConflicts = async () => {
    setBusy(true);
    try {
      const res = await coordinator.resolveConflicts(conflictChoices);
      if (!res.ok) {
        showNotice(res.error ?? t('sync.errors.conflictResolveFailed'), true);
      } else {
        showNotice(t('sync.status.idle'));
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleRestorePoint = async (pointId: string) => {
    setBusy(true);
    try {
      await coordinator.restoreRecoveryPoint(pointId);
      showNotice(t('sync.recovery.restored'));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadBackup = async () => {
    setBusy(true);
    try {
      const res = await coordinator.uploadManualBackup();
      showNotice(t('sync.recovery.backupUploaded', { path: res.remotePath }));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleImportBackup = async (snapshotId: string) => {
    setBusy(true);
    try {
      await coordinator.importManualBackup(snapshotId);
      showNotice(t('sync.recovery.backupImported'));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const handleUnbind = async (clearRemote: boolean) => {
    setBusy(true);
    try {
      const res = await coordinator.unbind({
        clearRemote,
        confirmSpaceId: clearRemote ? clearConfirmInput.trim() : null,
      });
      if (!res.unbound) {
        showNotice(res.error ?? t('sync.errors.unbindFailed'), true);
      } else {
        setClearConfirmInput('');
        showNotice(
          res.remoteCleared ? t('sync.danger.clearedSuccess') : t('sync.danger.unboundSuccess'),
        );
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : String(error), true);
    } finally {
      setBusy(false);
    }
  };

  const saveBar = (
    <SettingsStickySaveBar
      dirty={dirty || Boolean(passwordDraft.trim()) || Boolean(passphraseDraft.trim())}
      saving={busy}
      isError={statusError}
      statusText={statusMessage ?? (dirty ? t('unsaved') : undefined)}
      saveLabel={t('sync.actions.save')}
      onSave={() => void handleSave()}
    />
  );

  const visibleConflicts = snap.firstSyncPreview?.conflicts ?? snap.activeConflicts;
  const degraded = snap.config.supportsConditionalWrite === false;
  const isConnected = Boolean(snap.config.spaceId) || Boolean(snap.connectionTest?.ok);
  const showConnectedSections = snap.config.enabled && isConnected;
  const activeScopePreset = detectWebDavScopePreset(snap.config.scopes);
  const enabledSwitchCount = countEnabledSyncSwitches(
    snap.config.scopes,
    snap.config.wifiOnlyAttachments,
  );

  return (
    <SettingsPaneLayout footer={saveBar}>
      {!embedded && (
        <div className="px-1">
          <h2 className="text-base font-semibold text-text-primary">{t('sync.title')}</h2>
          <p className="text-xs text-text-secondary">{t('sync.subtitle')}</p>
        </div>
      )}

      {/* 1. Master Switch (& Live Status Bar only once enabled and connected) */}
      <SettingsSectionBlock>
        <SettingsSwitchRow
          title={t('sync.enableTitle')}
          subtitle={t('sync.enableDesc')}
          checked={snap.config.enabled}
          disabled={busy}
          onChange={(checked) => void handleToggleEnabled(checked)}
        />

        {snap.config.enabled && !isConnected && (
          <div
            role="status"
            data-testid="sync-connect-first-hint"
            className="px-4 py-2.5 text-xs text-text-secondary bg-bg-tertiary/40"
          >
            {t('sync.connection.testFirstHint')}
          </div>
        )}

        {showConnectedSections && (
          <>
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              data-testid="sync-live-status-bar"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                {snap.online ? (
                  <Cloud className="h-4 w-4 shrink-0 text-accent" />
                ) : (
                  <CloudOff className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                )}
                <span className="font-medium text-text-primary">
                  {t(`sync.status.${snap.state}`)}
                </span>
                <span className="text-text-muted">·</span>
                <span className="text-text-secondary">
                  {snap.lastSyncedAt
                    ? t('sync.status.lastSynced', { time: snap.lastSyncedAt })
                    : t('sync.status.neverSynced')}
                </span>
                {snap.pendingDirtyCategories.length > 0 && (
                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-300">
                    {t('sync.status.pendingUploads', { count: snap.pendingDirtyCategories.length })}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy || !snap.config.enabled || !snap.config.spaceId || degraded}
                  onClick={() => void handleSyncNow()}
                  className={settingsPrimaryButtonClass}
                >
                  <RefreshCw
                    className={clsx('h-4 w-4', snap.state === 'syncing' && 'animate-spin')}
                  />
                  <span>{t('sync.actions.syncNow')}</span>
                </button>
                <button
                  type="button"
                  disabled={busy || !snap.config.enabled}
                  onClick={() => void coordinator.setPaused(!snap.config.paused)}
                  className={settingsSecondaryButtonClass}
                >
                  {snap.config.paused ? (
                    <>
                      <Play className="h-4 w-4" />
                      <span>{t('sync.actions.resume')}</span>
                    </>
                  ) : (
                    <>
                      <Pause className="h-4 w-4" />
                      <span>{t('sync.actions.pause')}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
            {!snap.online && (
              <div
                role="status"
                className="px-4 py-2.5 text-xs text-amber-600 dark:text-amber-300 bg-amber-500/10"
              >
                {t('sync.status.offlineNotice')}
              </div>
            )}
            {snap.lastError && (
              <div
                role="alert"
                className="flex items-start gap-2 px-4 py-2.5 text-xs text-error bg-error/10"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span className="min-w-0 break-words">
                  {snap.lastErrorCode ? `[${snap.lastErrorCode}] ` : ''}
                  {snap.lastError}
                </span>
              </div>
            )}
          </>
        )}
      </SettingsSectionBlock>

      {/* Security Banner: Pending Remote AI Base URL Change Confirmations */}
      {snap.pendingBaseUrlChanges.length > 0 && (
        <div
          role="alert"
          className="rounded-2xl border border-amber-500/50 bg-amber-500/10 p-4 space-y-3"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-700 dark:text-amber-300">
            <ShieldAlert className="h-4 w-4" />
            <span>{t('sync.security.baseUrlTitle')}</span>
          </div>
          {snap.pendingBaseUrlChanges.map((item) => (
            <div
              key={item.providerId}
              className="rounded-xl border border-border bg-bg-primary p-3 space-y-2"
            >
              <p className="text-xs text-text-primary">
                {t('sync.security.baseUrlDesc', {
                  name: item.providerName,
                  prev: item.previousBaseUrl,
                  next: item.incomingBaseUrl,
                })}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void coordinator.confirmBaseUrlChange(item.providerId, true)}
                  className={settingsPrimaryButtonClass}
                >
                  {t('sync.actions.approveBaseUrl')}
                </button>
                <button
                  type="button"
                  onClick={() => void coordinator.confirmBaseUrlChange(item.providerId, false)}
                  className={settingsSecondaryButtonClass}
                >
                  {t('sync.actions.rejectBaseUrl')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Missing Required Battle Assets / Optional Pending Attachments */}
      {snap.missingAssets.missingRequiredBattleBlobs.length > 0 && (
        <div
          role="alert"
          className="rounded-2xl border border-error/40 bg-error/10 p-4 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-error">
              <AlertTriangle className="h-4 w-4" />
              <span>{t('sync.security.missingAssetsTitle')}</span>
            </div>
            {onJumpRepairStorage && (
              <button
                type="button"
                onClick={onJumpRepairStorage}
                className={settingsSecondaryButtonClass}
              >
                {t('sync.actions.repairAssets')}
              </button>
            )}
          </div>
          <p className="text-xs text-text-secondary">{t('sync.security.missingAssetsDesc')}</p>
          <ul className="list-disc pl-5 text-xs text-text-primary space-y-0.5">
            {snap.missingAssets.missingRequiredBattleBlobs.map((m) => (
              <li key={`${m.battleId}:${m.blobId}`}>
                {m.battleName} — {m.imageKind}/{m.imageName}
              </li>
            ))}
          </ul>
        </div>
      )}

      {snap.missingAssets.pendingOptionalBlobIds.length > 0 && (
        <div className="rounded-xl border border-border bg-bg-secondary px-4 py-2.5 text-xs text-text-secondary">
          {t('sync.security.pendingOptionalAttachments', {
            count: snap.missingAssets.pendingOptionalBlobIds.length,
          })}
        </div>
      )}

      {/* First Sync Preview & Conflict Resolution Panel */}
      {(snap.firstSyncPreview || visibleConflicts.length > 0) && (
        <SettingsSectionBlock
          title={
            snap.firstSyncPreview ? t('sync.preview.title') : t('sync.preview.conflictTitle')
          }
        >
          {snap.firstSyncPreview && (
            <div className="px-4 py-3 space-y-2">
              {snap.firstSyncPreview.isEmptyLocalDevice && (
                <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
                  {t('sync.preview.emptyLocalNote')}
                </div>
              )}
              <p className="text-xs font-medium text-text-primary">
                {t('sync.preview.counts', {
                  local: snap.firstSyncPreview.localTotalItems,
                  remote: snap.firstSyncPreview.remoteTotalItems,
                  inAdd: snap.firstSyncPreview.incomingAdditions,
                  outAdd: snap.firstSyncPreview.outgoingAdditions,
                  conflicts: snap.firstSyncPreview.conflictCount,
                })}
              </p>
              <p className="text-xs text-text-secondary">
                {t('sync.preview.attachmentSize', {
                  size: formatBytes(snap.firstSyncPreview.estimatedAttachmentBytes),
                })}
              </p>
            </div>
          )}

          {visibleConflicts.map((c) => {
            const chosen = conflictChoices[c.conflictId] ?? c.defaultStrategy;
            return (
              <div key={c.conflictId} className="px-4 py-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-text-primary">{c.title}</span>
                  <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-600 dark:text-amber-300">
                    {c.kind}
                  </span>
                </div>
                <p className="text-xs text-text-secondary">{c.description}</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <div className="rounded-xl border border-border bg-bg-primary p-2.5">
                    <div className="font-medium text-text-secondary mb-1">
                      {t('sync.preview.localLabel')}
                    </div>
                    <div className="break-all text-text-primary">{c.localSummary}</div>
                  </div>
                  <div className="rounded-xl border border-border bg-bg-primary p-2.5">
                    <div className="font-medium text-text-secondary mb-1">
                      {t('sync.preview.remoteLabel')}
                    </div>
                    <div className="break-all text-text-primary">{c.remoteSummary}</div>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {(['keep_local', 'use_remote', 'save_both'] as const).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      aria-pressed={chosen === opt}
                      onClick={() =>
                        setConflictChoices((prev) => ({ ...prev, [c.conflictId]: opt }))
                      }
                      className={clsx(
                        'inline-flex min-h-[40px] items-center rounded-xl border px-3 py-2 text-xs font-medium transition-colors',
                        chosen === opt
                          ? 'border-accent accent-action'
                          : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
                      )}
                    >
                      {opt === 'keep_local'
                        ? t('sync.preview.keepLocal')
                        : opt === 'use_remote'
                          ? t('sync.preview.useRemote')
                          : t('sync.preview.saveBoth')}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}

          <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
            {snap.firstSyncPreview && (
              <button
                type="button"
                disabled={busy}
                onClick={() => coordinator.cancelFirstSyncPreview()}
                className={settingsSecondaryButtonClass}
              >
                {t('sync.actions.cancelPreview')}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void (snap.firstSyncPreview
                  ? handleConfirmFirstSync()
                  : handleResolveConflicts())
              }
              className={settingsPrimaryButtonClass}
            >
              {t('sync.actions.confirmApply')}
            </button>
          </div>
        </SettingsSectionBlock>
      )}

      {/* 2. WebDAV Connection & Client Encryption (always available to configure/test) */}
      <div data-testid="sync-connection-section">
        <SettingsSectionBlock
          title={t('sync.connection.sectionTitle')}
          description={t('sync.connection.sectionDesc')}
        >
          <SettingsControlRow
            stacked
            title={t('sync.connection.baseUrl')}
            control={
              <input
                type="url"
                className={settingsInputClass}
                value={baseUrl}
                placeholder={t('sync.connection.baseUrlPlaceholder')}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  setDirty(true);
                }}
              />
            }
          />
          <SettingsControlRow
            stacked
            title={t('sync.connection.username')}
            control={
              <input
                type="text"
                className={settingsInputClass}
                value={username}
                placeholder={t('sync.connection.usernamePlaceholder')}
                onChange={(e) => {
                  setUsername(e.target.value);
                  setDirty(true);
                }}
              />
            }
          />
          <SettingsControlRow
            stacked
            title={t('sync.connection.password')}
            subtitle={
              snap.config.hasPassword
                ? t('sync.connection.passwordSaved', { hint: snap.config.passwordHint ?? '****' })
                : undefined
            }
            control={
              <div className="flex min-w-0 items-center gap-2">
                <input
                  type="password"
                  className={clsx(settingsInputClass, 'min-w-0 flex-1')}
                  value={passwordDraft}
                  placeholder={t('sync.connection.passwordPlaceholder')}
                  onChange={(e) => setPasswordDraft(e.target.value)}
                />
                {snap.config.hasPassword && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPendingConfirm({ kind: 'clearPassword' })}
                    className={clsx(settingsSecondaryButtonClass, 'shrink-0')}
                  >
                    {t('sync.connection.clearPassword')}
                  </button>
                )}
              </div>
            }
          />
          <SettingsControlRow
            stacked
            title={t('sync.connection.remoteDir')}
            control={
              <input
                type="text"
                className={settingsInputClass}
                value={remoteDir}
                placeholder={t('sync.connection.remoteDirPlaceholder')}
                onChange={(e) => {
                  setRemoteDir(e.target.value);
                  setDirty(true);
                }}
              />
            }
          />
          <SettingsControlRow
            stacked
            title={t('sync.connection.passphrase')}
            subtitle={
              snap.config.hasPassphrase
                ? t('sync.connection.passphraseSaved', {
                    hint: snap.config.passphraseHint ?? '****',
                  })
                : undefined
            }
            control={
              <div className="flex min-w-0 items-center gap-2">
                <KeyRound className="h-4 w-4 shrink-0 text-text-muted" />
                <input
                  type="password"
                  className={clsx(settingsInputClass, 'min-w-0 flex-1')}
                  value={passphraseDraft}
                  placeholder={t('sync.connection.passphrasePlaceholder')}
                  onChange={(e) => setPassphraseDraft(e.target.value)}
                />
                {snap.config.hasPassphrase && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPendingConfirm({ kind: 'clearPassphrase' })}
                    className={clsx(settingsSecondaryButtonClass, 'shrink-0')}
                  >
                    {t('sync.connection.clearPassphrase')}
                  </button>
                )}
              </div>
            }
          />
          <div className="px-4 py-3 space-y-2.5">
            <button
              type="button"
              disabled={testing || busy}
              onClick={() => void handleTestConnection()}
              className={settingsSecondaryButtonClass}
            >
              <RefreshCw className={clsx('h-4 w-4', testing && 'animate-spin')} />
              <span>
                {testing ? t('sync.actions.testing') : t('sync.actions.testConnection')}
              </span>
            </button>

            {snap.connectionTest && (
              <div className="flex flex-wrap gap-2 text-xs">
                {(
                  [
                    ['capRead', snap.connectionTest.canRead],
                    ['capWrite', snap.connectionTest.canWrite],
                    ['capConditional', snap.connectionTest.supportsConditionalWrite],
                    ['capCleanup', snap.connectionTest.canCleanup],
                  ] as const
                ).map(([labelKey, ok]) => (
                  <span
                    key={labelKey}
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium',
                      ok
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-error/15 text-error',
                    )}
                  >
                    {ok ? (
                      <CheckCircle2 className="h-3 w-3" />
                    ) : (
                      <AlertTriangle className="h-3 w-3" />
                    )}
                    {t(`sync.connection.${labelKey}`)}:{' '}
                    {ok ? t('sync.connection.supported') : t('sync.connection.unsupported')}
                  </span>
                ))}
              </div>
            )}

            {degraded && (
              <div
                role="alert"
                className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300"
              >
                {t('sync.connection.degradedWarning')}
              </div>
            )}
          </div>
        </SettingsSectionBlock>
      </div>

      {/* Connected-only sections: Space, Scopes, Recovery, Danger */}
      {showConnectedSections && (
        <>
          {/* 3. Space & Device Identity */}
          <div data-testid="sync-space-section" className="space-y-4">
            <SettingsSectionBlock
              title={t('sync.space.sectionTitle')}
              description={t('sync.space.sectionDesc')}
            >
              <SettingsControlRow
                stacked
                title={t('sync.space.deviceName')}
                subtitle={`${t('sync.space.deviceId')}: ${snap.config.deviceId}`}
                control={
                  <input
                    type="text"
                    className={settingsInputClass}
                    value={deviceName}
                    onChange={(e) => {
                      setDeviceName(e.target.value);
                      setDirty(true);
                    }}
                  />
                }
              />
              <div className="px-4 py-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="shrink-0 text-text-secondary">
                    {t('sync.space.currentSpace')}
                  </span>
                  <span className="min-w-0 break-all font-mono text-text-primary">
                    {snap.config.spaceId ?? t('sync.space.noSpace')}
                  </span>
                </div>

                {snap.connectionTest && snap.connectionTest.spaces.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-text-secondary">
                      {t('sync.space.discoveredSpaces')}
                    </div>
                    <div className="space-y-1.5">
                      {snap.connectionTest.spaces.map((sp) => (
                        <div
                          key={sp.spaceId}
                          className="flex items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-mono font-medium text-text-primary">
                              {sp.spaceId}
                            </div>
                            <div className="text-text-muted">
                              v{sp.schemaVersion ?? '?'} ·{' '}
                              {t('sync.space.devicesCount', { count: sp.devicesCount ?? 0 })}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleInitOrJoin('join', sp.spaceId)}
                            className={clsx(settingsSecondaryButtonClass, 'shrink-0')}
                          >
                            {t('sync.actions.joinSpace')}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleInitOrJoin('create')}
                    className={settingsPrimaryButtonClass}
                  >
                    {t('sync.actions.createSpace')}
                  </button>
                  <input
                    type="text"
                    className={clsx(settingsInputClass, 'max-w-[220px]')}
                    value={joinSpaceId}
                    placeholder={t('sync.space.manualSpacePlaceholder')}
                    onChange={(e) => setJoinSpaceId(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={busy || !joinSpaceId.trim()}
                    onClick={() => void handleInitOrJoin('join')}
                    className={settingsSecondaryButtonClass}
                  >
                    {t('sync.actions.joinSpace')}
                  </button>
                </div>
              </div>
            </SettingsSectionBlock>

            {/* Collapsed multi-region profile ID editor */}
            <div data-testid="sync-linked-scopes-card">
              <SettingsCollapsibleCard
                title={t('sync.space.linkedScopesTitle')}
                subtitle={t('sync.space.linkedScopesCollapsedSubtitle', {
                  summary: linkedScopesSummary,
                })}
                defaultOpen={defaultLinkedScopesOpenForTest}
              >
                <div className="space-y-2.5 p-4" data-testid="fgaa-sync-linked-scopes">
                  <p className="text-xs text-text-secondary">{t('sync.space.linkedScopesDesc')}</p>
                  <div className="flex flex-wrap gap-2">
                    {normalizedScopes.map((sc, idx) => (
                      <div
                        key={`${sc.profileId}:${sc.region}`}
                        className={clsx(
                          'inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary pl-2.5 text-xs',
                          normalizedScopes.length > 1 ? 'pr-0.5' : 'pr-2.5',
                        )}
                      >
                        <span className="font-mono font-medium text-text-primary">
                          {sc.profileId}
                        </span>
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                          {sc.region}
                        </span>
                        {idx === 0 && (
                          <span className="text-[10px] text-text-muted">
                            ({t('sync.space.primaryScopeBadge')})
                          </span>
                        )}
                        {normalizedScopes.length > 1 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleRemoveScope(idx)}
                            className="ml-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-bg-hover hover:text-error"
                            aria-label={t('sync.space.removeScope')}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      className={clsx(settingsInputClass, 'w-40')}
                      value={newScopeProfileId}
                      placeholder={t('sync.space.profilePlaceholder')}
                      onChange={(e) => setNewScopeProfileId(e.target.value)}
                    />
                    <select
                      aria-label={t('sync.space.regionSelectAria')}
                      className={settingsSelectClass}
                      value={newScopeRegion}
                      onChange={(e) => setNewScopeRegion(e.target.value)}
                    >
                      {(['CN', 'JP', 'NA', 'TW', 'KR'] as const).map((r) => (
                        <option key={r} value={r}>
                          {t(`sync.regions.${r}`)}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleAddScope}
                      className={settingsSecondaryButtonClass}
                    >
                      <Plus className="h-4 w-4" />
                      <span>{t('sync.space.addScope')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDetectLocalScopes()}
                      className={settingsSecondaryButtonClass}
                    >
                      <Sparkles className="h-4 w-4" />
                      <span>{t('sync.space.detectLocalScopes')}</span>
                    </button>
                  </div>
                </div>
              </SettingsCollapsibleCard>
            </div>
          </div>

          {/* 4. Sync Scope Presets + Expandable 11-Switch Granularity */}
          <div data-testid="sync-scopes-section" className="space-y-4">
            <SettingsSectionBlock
              title={t('sync.scopes.sectionTitle')}
              description={t('sync.scopes.presetsDesc')}
            >
              <div className="space-y-3 p-4" data-testid="sync-scope-presets">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(
                    [
                      ['core_only', 'presetCoreTitle', 'presetCoreDesc'],
                      ['full_personal', 'presetFullTitle', 'presetFullDesc'],
                    ] as const
                  ).map(([presetId, titleKey, descKey]) => {
                    const selected = activeScopePreset === presetId;
                    return (
                      <button
                        key={presetId}
                        type="button"
                        aria-pressed={selected}
                        disabled={busy}
                        data-testid={`sync-scope-preset-${presetId}`}
                        onClick={() => void handleApplyScopePreset(presetId)}
                        className={clsx(
                          'flex min-h-[68px] flex-col items-start justify-center gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors disabled:opacity-50',
                          selected
                            ? 'border-accent accent-action'
                            : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
                        )}
                      >
                        <span className="text-xs font-semibold">
                          {t(`sync.scopes.${titleKey}`)}
                        </span>
                        <span
                          className={clsx(
                            'text-[11px] leading-snug',
                            selected ? 'text-on-accent/85' : 'text-text-secondary',
                          )}
                        >
                          {t(`sync.scopes.${descKey}`)}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {activeScopePreset === 'custom' && (
                  <p role="status" className="text-xs text-text-secondary">
                    {t('sync.scopes.presetCustomNotice', { enabled: enabledSwitchCount })}
                  </p>
                )}
              </div>
            </SettingsSectionBlock>

            <div data-testid="sync-scopes-custom-card">
              <SettingsCollapsibleCard
                title={t('sync.scopes.customDetailsTitle')}
                subtitle={t('sync.scopes.customDetailsSubtitle', { enabled: enabledSwitchCount })}
                defaultOpen={defaultScopesCustomOpenForTest}
              >
                <SettingsSwitchRow
                  title={t('sync.scopes.battles')}
                  subtitle={t('sync.scopes.battlesDesc')}
                  checked={snap.config.scopes.battles}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('battles', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.customSupportImages')}
                  subtitle={t('sync.scopes.customSupportImagesDesc')}
                  checked={snap.config.scopes.customSupportImages}
                  disabled={busy || !snap.config.scopes.battles}
                  onChange={(v) => void handleToggleScope('customSupportImages', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.globalSettings')}
                  subtitle={t('sync.scopes.globalSettingsDesc')}
                  checked={snap.config.scopes.globalSettings}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('globalSettings', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.accountProfile')}
                  subtitle={t('sync.scopes.accountProfileDesc')}
                  checked={snap.config.scopes.accountProfile}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('accountProfile', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.aiChats')}
                  subtitle={t('sync.scopes.aiChatsDesc')}
                  checked={snap.config.scopes.aiChats}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('aiChats', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.attachments')}
                  subtitle={t('sync.scopes.attachmentsDesc')}
                  checked={snap.config.scopes.attachments}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('attachments', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.screenshots')}
                  subtitle={t('sync.scopes.screenshotsDesc')}
                  checked={snap.config.scopes.screenshots}
                  disabled={busy || !snap.config.scopes.attachments}
                  onChange={(v) => void handleToggleScope('screenshots', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.personalReports')}
                  subtitle={t('sync.scopes.personalReportsDesc')}
                  checked={snap.config.scopes.personalReports}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('personalReports', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.schedules')}
                  subtitle={t('sync.scopes.schedulesDesc')}
                  checked={snap.config.scopes.schedules}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('schedules', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.longTermPlans')}
                  subtitle={t('sync.scopes.longTermPlansDesc')}
                  checked={snap.config.scopes.longTermPlans}
                  disabled={busy}
                  onChange={(v) => void handleToggleScope('longTermPlans', v)}
                />
                <SettingsSwitchRow
                  title={t('sync.scopes.wifiOnlyAttachments')}
                  subtitle={t('sync.scopes.wifiOnlyAttachmentsDesc')}
                  checked={snap.config.wifiOnlyAttachments}
                  disabled={busy}
                  onChange={(v) => void handleSave({ wifiOnlyAttachments: v })}
                />
                <div className="flex items-start gap-2 px-4 py-3 text-xs text-text-secondary bg-bg-tertiary/40">
                  <HardDrive className="h-4 w-4 shrink-0 text-text-muted mt-0.5" />
                  <span>{t('sync.scopes.longTaskBoundary')}</span>
                </div>
              </SettingsCollapsibleCard>
            </div>
          </div>

          {/* 5. Local Recovery Points & One-Way Backups (collapsed by default) */}
          <div data-testid="sync-recovery-card">
            <SettingsCollapsibleCard
              title={t('sync.recovery.sectionTitle')}
              subtitle={t('sync.recovery.sectionDesc')}
              defaultOpen={defaultRecoveryOpenForTest}
            >
              <div className="px-4 py-3 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void coordinator.refreshRecoveryPoints()}
                    className={settingsSecondaryButtonClass}
                  >
                    <History className="h-4 w-4" />
                    <span>{t('sync.actions.refreshRecovery')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy || !snap.config.baseUrl}
                    onClick={() => void handleUploadBackup()}
                    className={settingsSecondaryButtonClass}
                  >
                    <Upload className="h-4 w-4" />
                    <span>{t('sync.actions.uploadBackup')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy || !snap.config.baseUrl}
                    onClick={() => void coordinator.refreshBackupSnapshots()}
                    className={settingsSecondaryButtonClass}
                  >
                    <Download className="h-4 w-4" />
                    <span>{t('sync.recovery.backupSnapshotsTitle')}</span>
                  </button>
                </div>

                {snap.recoveryPoints.length === 0 ? (
                  <p className="text-xs text-text-muted">{t('sync.recovery.empty')}</p>
                ) : (
                  <div className="space-y-1.5">
                    {snap.recoveryPoints.map((pt) => (
                      <div
                        key={pt.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-text-primary truncate">
                            {pt.summary ?? pt.reason}
                          </div>
                          <div className="text-text-muted">
                            {pt.createdAt} · {pt.reason} · {formatBytes(pt.sizeBytes)}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            setPendingConfirm({
                              kind: 'restorePoint',
                              pointId: pt.id,
                              label: pt.summary ?? pt.reason,
                            })
                          }
                          className={clsx(settingsSecondaryButtonClass, 'shrink-0')}
                        >
                          {t('sync.actions.restorePoint')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {snap.backupSnapshots.length > 0 && (
                  <div className="space-y-1.5 border-t border-border pt-3">
                    <div className="text-xs font-medium text-text-secondary">
                      {t('sync.recovery.backupSnapshotsTitle')}
                    </div>
                    {snap.backupSnapshots.map((bk) => (
                      <div
                        key={bk.snapshotId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-text-primary truncate">
                            {bk.label || bk.snapshotId}
                          </div>
                          <div className="text-text-muted">
                            {bk.createdAt} · {formatBytes(bk.sizeBytes)}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            setPendingConfirm({
                              kind: 'importBackup',
                              snapshotId: bk.snapshotId,
                              label: bk.label || bk.snapshotId,
                            })
                          }
                          className={clsx(settingsSecondaryButtonClass, 'shrink-0')}
                        >
                          {t('sync.actions.importBackup')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </SettingsCollapsibleCard>
          </div>

          {/* 6. Danger Zone: Unbind & Clear Remote (collapsed by default) */}
          <div data-testid="sync-danger-card">
            <SettingsCollapsibleCard
              title={t('sync.danger.sectionTitle')}
              subtitle={t('sync.danger.sectionSubtitle')}
              defaultOpen={defaultDangerOpenForTest}
            >
              <div className="px-4 py-3 space-y-2">
                <p className="text-xs text-text-secondary">{t('sync.danger.unbindDesc')}</p>
                <button
                  type="button"
                  disabled={busy || (!snap.config.spaceId && !snap.config.baseUrl)}
                  onClick={() => setPendingConfirm({ kind: 'unbind' })}
                  className={settingsSecondaryButtonClass}
                >
                  <Unlink className="h-4 w-4" />
                  <span>{t('sync.actions.unbind')}</span>
                </button>
              </div>

              {snap.config.spaceId && (
                <div className="px-4 py-3 space-y-2.5 bg-error/5">
                  <p className="text-xs text-error">
                    {t('sync.danger.clearRemoteDesc', { spaceId: snap.config.spaceId })}
                  </p>
                  <input
                    type="text"
                    className={settingsInputClass}
                    value={clearConfirmInput}
                    placeholder={t('sync.danger.confirmClearPrompt', {
                      spaceId: snap.config.spaceId,
                    })}
                    onChange={(e) => setClearConfirmInput(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={busy || clearConfirmInput.trim() !== snap.config.spaceId}
                    onClick={() => void handleUnbind(true)}
                    className={clsx(
                      settingsSecondaryButtonClass,
                      'border-error/50 text-error hover:bg-error/10',
                    )}
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>{t('sync.actions.clearRemote')}</span>
                  </button>
                </div>
              )}
            </SettingsCollapsibleCard>
          </div>
        </>
      )}

      <ConfirmDialog
        open={pendingConfirm !== null}
        title={
          pendingConfirm?.kind === 'clearPassword'
            ? t('sync.confirm.clearPasswordTitle')
            : pendingConfirm?.kind === 'clearPassphrase'
              ? t('sync.confirm.clearPassphraseTitle')
              : pendingConfirm?.kind === 'restorePoint'
                ? t('sync.confirm.restorePointTitle')
                : pendingConfirm?.kind === 'importBackup'
                  ? t('sync.confirm.importBackupTitle')
                  : pendingConfirm?.kind === 'unbind'
                    ? t('sync.confirm.unbindTitle')
                    : ''
        }
        message={
          pendingConfirm?.kind === 'clearPassword'
            ? t('sync.confirm.clearPasswordDesc')
            : pendingConfirm?.kind === 'clearPassphrase'
              ? t('sync.confirm.clearPassphraseDesc')
              : pendingConfirm?.kind === 'restorePoint'
                ? t('sync.confirm.restorePointDesc', { label: pendingConfirm.label })
                : pendingConfirm?.kind === 'importBackup'
                  ? t('sync.confirm.importBackupDesc', { label: pendingConfirm.label })
                  : pendingConfirm?.kind === 'unbind'
                    ? t('sync.confirm.unbindDesc')
                    : undefined
        }
        confirmText={
          pendingConfirm?.kind === 'clearPassword'
            ? t('sync.connection.clearPassword')
            : pendingConfirm?.kind === 'clearPassphrase'
              ? t('sync.connection.clearPassphrase')
              : pendingConfirm?.kind === 'restorePoint'
                ? t('sync.actions.restorePoint')
                : pendingConfirm?.kind === 'importBackup'
                  ? t('sync.actions.importBackup')
                  : t('sync.actions.unbind')
        }
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => {
          const action = pendingConfirm;
          setPendingConfirm(null);
          if (!action) return;
          if (action.kind === 'clearPassword') {
            void handleSave({ clearPassword: true });
          } else if (action.kind === 'clearPassphrase') {
            void handleSave({ clearPassphrase: true });
          } else if (action.kind === 'restorePoint') {
            void handleRestorePoint(action.pointId);
          } else if (action.kind === 'importBackup') {
            void handleImportBackup(action.snapshotId);
          } else if (action.kind === 'unbind') {
            void handleUnbind(false);
          }
        }}
      />
    </SettingsPaneLayout>
  );
}
