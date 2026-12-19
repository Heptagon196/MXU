import { RecordingBrowser } from "./RecordingBrowser";
import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { FolderOpen, Images, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SupportImageImport } from './SupportImageImport';
import { SupportImageBrowser } from './SupportImageBrowser';
import { PendingSupportCaptures } from './PendingSupportCaptures';
import { formButtonClass } from '@/components/FormControls';

type StorageInfo = {
  dataDirectory: string;
  configurationDirectory: string;
  servants: number;
  ces: number;
  friends: number;
};
export function StorageSettings() {
  const { t } = useTranslation('fgaa');
  const native = isTauri();
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [directoryError, setDirectoryError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [copied, setCopied] = useState<number | null>(null);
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
    if (!native) return;
    let alive = true;
    setBusy(true);
    setError(false);
    invoke<StorageInfo>('fgaa_support_storage_info')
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
  }, [native, revision]);
  return (
    <section className="fga-config-card" aria-label={t('globals.groups.storage')}>
      {!native && <p className="fga-config-preference">{t('settings.supportNativeOnly')}</p>}
      {native && (
        <div className="flex flex-wrap gap-2 p-4">
          <p className="w-full text-sm text-text-secondary">{t('globals.storageChangeHint')}</p>
          <button
            type="button"
            className={formButtonClass}
            disabled={busy}
            onClick={() => void changeDirectory(false)}
          >
            {t('globals.chooseStorageDirectory')}
          </button>
          <button
            type="button"
            className={formButtonClass}
            disabled={busy}
            onClick={() => void changeDirectory(true)}
          >
            {t('globals.defaultStorageDirectory')}
          </button>
        </div>
      )}
      {info && (
        <>
          <div className="fga-config-preference">
            <span className="fga-config-label">
              <FolderOpen size={20} /> {t('globals.storageData')}
            </span>
            <span className="fga-config-value">{info.dataDirectory}</span>
          </div>
          <div className="fga-config-preference">
            <span className="fga-config-label">{t('globals.storageConfigs')}</span>
            <span className="fga-config-value">{info.configurationDirectory}</span>
          </div>
          <p className="fga-config-preference">{t('globals.supportCounts', info)}</p>
        </>
      )}
      <button
        type="button"
        className="fga-config-preference"
        disabled={!native || busy}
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
        <span className="fga-config-label">
          <Images size={20} /> {t('settings.extractSupport')}
        </span>
        <span className="fga-config-value">{t('globals.extractPreservesImages')}</span>
      </button>
      {copied !== null && (
        <p className="fga-config-preference" role="status">
          {t('settings.supportExtracted', { count: copied })}
        </p>
      )}
      {busy && (
        <p className="fga-config-preference" role="status">
          {t('globals.loading')}
        </p>
      )}
      {directoryError && (
        <p className="fga-config-preference" role="alert">
          {t('globals.storageChangeFailed')}
        </p>
      )}
      {error && (
        <p className="fga-config-preference" role="alert">
          {t('settings.supportReadFailed')}
        </p>
      )}
      {native && (
        <SupportImageImport
          key={info?.dataDirectory}
          onImported={() => setRevision((value) => value + 1)}
        />
      )}
      {native && <RecordingBrowser revision={revision} />}
      {native && <SupportImageBrowser revision={revision} />}
      {native && (
        <PendingSupportCaptures
          revision={revision}
          onChanged={() => setRevision((value) => value + 1)}
        />
      )}
      {native && (
        <button
          type="button"
          className="fga-global-tune-entry"
          disabled={busy}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw size={20} />
          {t('globals.refreshStorage')}
        </button>
      )}
    </section>
  );
}

