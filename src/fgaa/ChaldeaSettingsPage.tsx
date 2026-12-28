import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CloudDownload,
  Globe,
  Filter,
  Hand,
  Loader2,
  RefreshCw,
  Trash2,
  UserCheck,
  Volume2,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useSettingsNestedSubpage } from '@/components/SettingsPage';
import {
  SettingsNavRow,
  SettingsPaneLayout,
  SettingsSectionBlock,
  SettingsStickySaveBar,
  SettingsSubpageHeader,
  SettingsSwitchRow,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import {
  chaldeaGroups,
  requestChaldeaSettings,
  sendChaldeaDataAction,
  type ChaldeaSettings,
} from './chaldeaSettings';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { formatBytes } from './chaldea/wikiHelpers';
import { VoiceModelPanel } from './chaldea/voice/VoiceModelPanel';
import type { VoiceAsrStatus } from './chaldea/voice/types';
import { getVoiceBridge } from './chaldea/voice/voiceBridge';
import { ChaldeaAccountSyncModal } from './laplace/ChaldeaAccountSyncModal';
import { chaldeaAccountStatus } from './laplace/laplaceWorkerClient';
import type { ChaldeaAccountStatus } from './laplace/types';
import { setWebViewReclaimBlockToken } from '@/utils/memoryTrim';

type ChaldeaGroupKey = keyof typeof chaldeaGroups;
type ChaldeaSubGroupKey = ChaldeaGroupKey | 'voice';

const groupIcons: Record<ChaldeaGroupKey, typeof CloudDownload> = {
  updates: CloudDownload,
  mirrors: Globe,
  filters: Filter,
  interaction: Hand,
};

export function ChaldeaSettingsPage({
  active,
  embedded: _embedded = false,
}: {
  active: boolean;
  embedded?: boolean;
}) {
  void _embedded;
  const { t } = useTranslation('fgaa');
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [values, setValues] = useState<ChaldeaSettings>();
  const [status, setStatus] = useState('loading');
  const [attempt, setAttempt] = useState(0);
  const [subGroup, setSubGroup] = useState<ChaldeaSubGroupKey | null>(null);
  useSettingsNestedSubpage(subGroup !== null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceAsrStatus | null>(null);
  const [accountStatus, setAccountStatus] = useState<ChaldeaAccountStatus>({ loggedIn: false });
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [accountSyncOpen, setAccountSyncOpen] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const dataStatus = useChaldeaDataStore((s) => s.status);
  const clearCache = useChaldeaDataStore((s) => s.clearCache);
  const isSyncing = dataStatus.phase === 'downloading' || dataStatus.phase === 'compiling';

  useEffect(() => {
    if (status !== 'saved') return;
    const timer = window.setTimeout(() => setStatus(''), 2500);
    return () => window.clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    if (!active || status === 'dirty' || status === 'saving') return;
    let current = true;
    setStatus('loading');
    requestChaldeaSettings()
      .then((next) => {
        if (current) {
          setValues(next);
          setStatus('');
        }
      })
      .catch(() => {
        if (current) setStatus('error');
      });
    return () => {
      current = false;
    };
    // Refresh on entering the category, preserving an unsaved form across categories.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, attempt]);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    setStatusLoadError(null);
    void getVoiceBridge()
      .getStatus()
      .then((next) => {
        if (alive) setVoiceStatus(next);
      })
      .catch((error) => {
        if (alive) {
          setStatusLoadError(
            t('chaldeaSettings.loadStatusFailed', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
    void chaldeaAccountStatus()
      .then((next) => {
        if (alive) setAccountStatus(next);
      })
      .catch((error) => {
        if (alive) {
          setStatusLoadError(
            t('chaldeaSettings.loadStatusFailed', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
    return () => {
      alive = false;
    };
  }, [active, t]);

  const hasUnsavedChaldeaSettings = status === 'dirty' || status === 'saving';
  useEffect(() => {
    setWebViewReclaimBlockToken(
      'chaldea-settings',
      hasUnsavedChaldeaSettings,
      'chaldea_settings_dirty',
    );
    return () => setWebViewReclaimBlockToken('chaldea-settings', false);
  }, [hasUnsavedChaldeaSettings]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (status === 'dirty' || status === 'saving') {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [status]);

  const handleSave = async () => {
    if (!values) return;
    setStatus('saving');
    try {
      setValues(await requestChaldeaSettings(values));
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  };

  const saveBar = (
    <SettingsStickySaveBar
      dirty={status === 'dirty'}
      saving={status === 'saving'}
      isError={status === 'error'}
      statusText={status ? t(`chaldeaSettings.${status}`) : undefined}
      saveLabel={t('chaldeaSettings.save')}
      onSave={() => void handleSave()}
      extraAction={
        status === 'error' ? (
          <button
            type="button"
            className={settingsSecondaryButtonClass}
            onClick={() => setAttempt((v) => v + 1)}
          >
            {t('chaldeaRetry')}
          </button>
        ) : undefined
      }
    />
  );

  if (subGroup === 'voice') {
    return (
      <SettingsPaneLayout>
        <SettingsSubpageHeader
          headerId="settings:chaldea-voice"
          depth={2}
          title={t('chaldeaSettings.voice')}
          backLabel={t('globals.chaldea')}
          onBack={() => setSubGroup(null)}
        />
        <VoiceModelPanel
          embedded
          initialStatus={voiceStatus}
          onStatusChange={(next) => setVoiceStatus(next)}
        />
      </SettingsPaneLayout>
    );
  }

  if (subGroup && values) {
    const keys = chaldeaGroups[subGroup];
    return (
      <SettingsPaneLayout footer={saveBar}>
        <SettingsSubpageHeader
          headerId="settings:chaldea-sub"
          depth={2}
          title={t(`chaldeaSettings.${subGroup}`)}
          backLabel={t('globals.chaldea')}
          onBack={() => setSubGroup(null)}
        />
        <SettingsSectionBlock
          title={android ? undefined : t(`chaldeaSettings.${subGroup}`)}
          description={t(`chaldeaSettings.${subGroup}Detail`)}
        >
          {keys.map((key) => (
            <SettingsSwitchRow
              key={key}
              title={t(`chaldeaSettings.fields.${key}`)}
              checked={values[key]}
              disabled={status === 'saving' || status === 'loading'}
              onChange={(checked) => {
                setValues({ ...values, [key]: checked });
                setStatus('dirty');
              }}
            />
          ))}
        </SettingsSectionBlock>
      </SettingsPaneLayout>
    );
  }

  return (
    <SettingsPaneLayout footer={saveBar}>
      {statusLoadError && (
        <div
          role="alert"
          className="rounded-xl border border-error/30 bg-error/10 px-3.5 py-2.5 text-xs text-error"
        >
          {statusLoadError}
        </div>
      )}
      {/* Quick Data Update Trigger + Native Rust Cache Summary */}
      <SettingsSectionBlock title={t('chaldeaSettings.updates')} description={t('chaldeaSettings.detail')}>
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-text-primary">
                {t('chaldeaSettings.nativeCacheTitle')}
              </div>
              <p className="mt-0.5 text-xs text-text-secondary">
                {dataStatus.ready
                  ? t('chaldeaSettings.nativeCacheReady', {
                      servants: dataStatus.servantCount,
                      ces: dataStatus.ceCount,
                      items: dataStatus.itemCount,
                      size: formatBytes(dataStatus.cacheSizeBytes),
                    })
                  : isSyncing
                    ? `${dataStatus.detail} (${Math.round((dataStatus.progress || 0) * 100)}%)`
                    : t('chaldeaSettings.nativeCacheEmpty')}
              </p>
              {dataStatus.updatedUtc && (
                <p className="mt-0.5 font-mono text-[11px] text-text-muted">
                  {t('chaldeaSettings.dataVersion', { version: dataStatus.updatedUtc })}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isSyncing}
                className={settingsPrimaryButtonClass}
                onClick={() => sendChaldeaDataAction('refresh')}
              >
                <RefreshCw className={`h-4 w-4 ${isSyncing ? 'animate-spin' : ''}`} />
                <span>
                  {isSyncing
                    ? t('chaldeaSettings.updating')
                    : t('chaldeaSettings.checkUpdate')}
                </span>
              </button>
              {dataStatus.hasCache && (
                <button
                  type="button"
                  disabled={isSyncing}
                  className={settingsSecondaryButtonClass}
                  onClick={() => setConfirmClearCache(true)}
                >
                  <Trash2 className="h-4 w-4" />
                  <span>{t('chaldeaSettings.clearCache')}</span>
                </button>
              )}
            </div>
          </div>
          {isSyncing && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
              <div
                className="h-full rounded-full bg-accent transition-all duration-200"
                style={{ width: `${Math.max(4, Math.min(100, Math.round((dataStatus.progress || 0) * 100)))}%` }}
              />
            </div>
          )}
        </div>
      </SettingsSectionBlock>

      {values ? (
        <SettingsSectionBlock title={t('chaldeaSettings.categoriesTitle')}>
          <SettingsNavRow
            id="chaldea-nav-account"
            icon={UserCheck}
            iconTone={accountStatus.loggedIn ? 'emerald' : 'accent'}
            title={t('laplace.teams.connectAccount')}
            subtitle={t('laplace.account.subtitle')}
            badge={
              accountStatus.loggedIn
                ? accountStatus.username || t('chaldeaSettings.accountConnected')
                : t('laplace.account.tab.login')
            }
            onClick={() => setAccountSyncOpen(true)}
          />
          <SettingsNavRow
            id="chaldea-nav-voice"
            icon={Volume2}
            iconTone="accent"
            title={t('chaldeaSettings.voice')}
            subtitle={t('chaldeaSettings.voiceDetail')}
            badge={
              voiceStatus?.activeModelId
                ? t(`voiceAsr.models.${voiceStatus.activeModelId}.title`)
                : t('voiceAsr.status.notInstalled')
            }
            onClick={() => setSubGroup('voice')}
          />
          {(Object.keys(chaldeaGroups) as ChaldeaGroupKey[]).map((group) => {
            const keys = chaldeaGroups[group];
            const enabledCount = keys.filter((k) => values[k]).length;
            return (
              <SettingsNavRow
                key={group}
                id={`chaldea-nav-${group}`}
                icon={groupIcons[group]}
                iconTone={group === 'updates' ? 'accent' : group === 'mirrors' ? 'emerald' : 'slate'}
                title={t(`chaldeaSettings.${group}`)}
                subtitle={t(`chaldeaSettings.${group}Detail`)}
                badge={`${enabledCount}/${keys.length}`}
                onClick={() => setSubGroup(group)}
              />
            );
          })}
        </SettingsSectionBlock>
      ) : (
        <div className="rounded-2xl border border-border bg-bg-secondary p-4 text-sm text-text-secondary space-y-2">
          {status === 'error' ? (
            <p role="alert" className="text-error">
              {t('chaldeaSettings.error')}
            </p>
          ) : (
            <div role="status" className="flex items-center gap-2">
              {status === 'loading' && (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
              )}
              <span>{status && t(`chaldeaSettings.${status}`)}</span>
            </div>
          )}
          {status === 'error' && (
            <button
              type="button"
              className={settingsSecondaryButtonClass}
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('chaldeaRetry')}
            </button>
          )}
        </div>
      )}
      {accountSyncOpen && (
        <ChaldeaAccountSyncModal
          onStatusChanged={setAccountStatus}
          onClose={() => setAccountSyncOpen(false)}
        />
      )}
      <ConfirmDialog
        open={confirmClearCache}
        title={t('chaldeaSettings.clearCacheConfirmTitle')}
        message={t('chaldeaSettings.clearCacheConfirmDesc')}
        confirmText={t('chaldeaSettings.clearCache')}
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setConfirmClearCache(false)}
        onConfirm={() => {
          setConfirmClearCache(false);
          void clearCache();
        }}
      />
    </SettingsPaneLayout>
  );
}
