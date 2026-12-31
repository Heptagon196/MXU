import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { FolderOpen, Images, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  SettingsCollapsibleCard,
  SettingsSectionBlock,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { RecordingBrowser, type RecordingItem } from './RecordingBrowser';
import { SupportImageImport } from './SupportImageImport';
import { SupportImageBrowser } from './SupportImageBrowser';
import { PendingSupportCaptures, type PendingSupportSession } from './PendingSupportCaptures';

type StorageInfo = {
  dataDirectory: string;
  configurationDirectory: string;
  servants: number;
  ces: number;
  friends: number;
};

const SUPPORT_SERVER_TABS: { id: string | null; labelKey: string }[] = [
  { id: null, labelKey: 'globals.supportScopeShared' },
  { id: 'Cn', labelKey: 'catalog.regions.cn' },
  { id: 'Jp', labelKey: 'catalog.regions.jp' },
  { id: 'En', labelKey: 'catalog.regions.na' },
  { id: 'Tw', labelKey: 'catalog.regions.tw' },
  { id: 'Kr', labelKey: 'catalog.regions.kr' },
];

export function StorageSettings({
  defaultLegacySupportOpen = false,
  forceNativeForTest,
  initialInfoForTest,
  initialPendingSessionsForTest,
  initialRecordingsForTest,
}: {
  defaultLegacySupportOpen?: boolean;
  forceNativeForTest?: boolean;
  initialInfoForTest?: StorageInfo;
  initialPendingSessionsForTest?: PendingSupportSession[];
  initialRecordingsForTest?: RecordingItem[];
}) {
  const { t } = useTranslation('fgaa');
  const native = forceNativeForTest ?? isTauri();
  const [info, setInfo] = useState<StorageInfo | null>(initialInfoForTest ?? null);
  const [serverScope, setServerScope] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [directoryError, setDirectoryError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [copied, setCopied] = useState<number | null>(null);
  const [confirmResetDir, setConfirmResetDir] = useState(false);

  const changeDirectory = async (reset: boolean) => {
    setBusy(true);
    setError(false);
    setDirectoryError(false);
    try {
      if (await invoke<boolean>('fgaa_choose_data_directory', { reset })) {
        setCopied(null);
        setRevision((value) => value + 1);
      }
    } catch {
      setDirectoryError(true);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!native || initialInfoForTest !== undefined) return;
    let alive = true;
    setBusy(true);
    setError(false);
    invoke<StorageInfo>(
      'fgaa_support_storage_info',
      serverScope ? { server: serverScope } : undefined,
    )
      .then((value) => {
        if (alive) setInfo(value);
      })
      .catch(() => {
        if (alive) setError(true);
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [native, revision, serverScope, initialInfoForTest]);

  return (
    <section className="space-y-4" aria-label={t('globals.groups.storage')}>
      {/* Pending support captures pin to top only when batches exist or read fails */}
      {native && (
        <PendingSupportCaptures
          revision={revision}
          server={serverScope}
          initialSessionsForTest={initialPendingSessionsForTest}
          onChanged={() => setRevision((value) => value + 1)}
        />
      )}

      {/* Main Section 1: Data Directory */}
      <SettingsSectionBlock title={t('globals.storageDirectorySectionTitle')}>
        {!native && (
          <p className="px-4 py-3 text-sm text-text-secondary">
            {t('settings.supportNativeOnly')}
          </p>
        )}

        {native && (
          <div className="space-y-3 p-4">
            <p className="text-xs text-text-secondary leading-relaxed">
              {t('globals.storageChangeHint')}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={busy}
                onClick={() => void changeDirectory(false)}
              >
                {t('globals.chooseStorageDirectory')}
              </button>
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={busy}
                onClick={() => setConfirmResetDir(true)}
              >
                {t('globals.defaultStorageDirectory')}
              </button>
              <button
                type="button"
                className={settingsSecondaryButtonClass}
                disabled={busy}
                onClick={() => setRevision((value) => value + 1)}
              >
                <RefreshCw className="h-4 w-4" />
                <span>{t('globals.refreshStorage')}</span>
              </button>
            </div>
          </div>
        )}

        {info && (
          <>
            <div className="space-y-1 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
                <FolderOpen className="h-4 w-4 shrink-0 text-accent" />
                <span>{t('globals.storageData')}</span>
              </div>
              <p className="break-all font-mono text-xs text-text-secondary">
                {info.dataDirectory}
              </p>
            </div>
            <div className="space-y-1 px-4 py-3">
              <div className="text-sm font-medium text-text-primary">
                {t('globals.storageConfigs')}
              </div>
              <p className="break-all font-mono text-xs text-text-secondary">
                {info.configurationDirectory}
              </p>
            </div>
          </>
        )}

        {busy && (
          <div
            className="flex items-center gap-2 px-4 py-3 text-xs text-text-secondary"
            role="status"
          >
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
            <span>{t('globals.loading')}</span>
          </div>
        )}
        {directoryError && (
          <div className="p-4">
            <p
              className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
              role="alert"
            >
              {t('globals.storageChangeFailed')}
            </p>
          </div>
        )}
        {error && (
          <div className="p-4">
            <p
              className="rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
              role="alert"
            >
              {t('settings.supportReadFailed')}
            </p>
          </div>
        )}
      </SettingsSectionBlock>

      {/* Main Section 2: Task Recordings */}
      {native && (
        <RecordingBrowser revision={revision} initialItemsForTest={initialRecordingsForTest} />
      )}

      {/* Collapsed Advanced Section: Legacy FGA Support Image Library */}
      {native && (
        <div data-testid="legacy-support-images-card">
          <SettingsCollapsibleCard
            title={t('globals.legacySupportCardTitle')}
            subtitle={
              info
                ? t('globals.legacySupportCardSubtitleWithCounts', info)
                : t('globals.legacySupportCardSubtitle')
            }
            defaultOpen={defaultLegacySupportOpen}
          >
            <div className="space-y-2 p-4" data-testid="support-server-tabs">
              <div className="text-xs font-medium text-text-secondary">
                {t('globals.supportServerScopeLabel')}
              </div>
              <div
                role="tablist"
                aria-label={t('globals.supportServerScopeLabel')}
                className="flex flex-wrap gap-1.5"
              >
                {SUPPORT_SERVER_TABS.map((tab) => {
                  const active = serverScope === tab.id;
                  return (
                    <button
                      key={tab.id ?? 'shared'}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setServerScope(tab.id)}
                      className={`inline-flex min-h-[40px] items-center rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? 'accent-action'
                          : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                      }`}
                    >
                      {t(tab.labelKey)}
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-text-muted">{t('globals.supportServerScopeHint')}</p>
            </div>

            {info && (
              <p className="px-4 py-3 text-xs text-text-secondary">
                {t('globals.supportCounts', info)}
              </p>
            )}

            <div className="space-y-3 p-4">
              <button
                type="button"
                className="flex min-h-[52px] w-full flex-col items-start gap-1 rounded-xl border border-border bg-bg-primary px-3.5 py-2.5 text-left transition-colors hover:bg-bg-hover active:bg-bg-active disabled:cursor-not-allowed disabled:opacity-50"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(false);
                  try {
                    setCopied(await invoke<number>('fgaa_extract_support_images'));
                    setRevision((value) => value + 1);
                  } catch {
                    setError(true);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <span className="flex items-center gap-2 text-sm font-medium text-text-primary">
                  <Images className="h-4 w-4 shrink-0 text-accent" />
                  <span>{t('settings.extractSupport')}</span>
                </span>
                <span className="text-xs text-text-secondary">
                  {t('globals.extractPreservesImages')}
                </span>
              </button>

              {copied !== null && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400" role="status">
                  {t('settings.supportExtracted', { count: copied })}
                </p>
              )}
            </div>

            <div className="space-y-4 p-4">
              <SupportImageImport
                key={`${info?.dataDirectory ?? ''}:${serverScope ?? 'shared'}`}
                server={serverScope}
                onImported={() => setRevision((value) => value + 1)}
              />
              <SupportImageBrowser revision={revision} server={serverScope} />
            </div>
          </SettingsCollapsibleCard>
        </div>
      )}

      <ConfirmDialog
        open={confirmResetDir}
        title={t('globals.resetStorageConfirmTitle')}
        message={t('globals.resetStorageConfirmDesc')}
        confirmText={t('globals.defaultStorageDirectory')}
        cancelText={t('translation:common.cancel')}
        destructive
        onCancel={() => setConfirmResetDir(false)}
        onConfirm={() => {
          setConfirmResetDir(false);
          void changeDirectory(true);
        }}
      />
    </section>
  );
}
