import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CloudDownload, Globe, Filter, Hand, RefreshCw } from 'lucide-react';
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

type ChaldeaGroupKey = keyof typeof chaldeaGroups;

const groupIcons: Record<ChaldeaGroupKey, typeof CloudDownload> = {
  updates: CloudDownload,
  mirrors: Globe,
  filters: Filter,
  interaction: Hand,
};

export function ChaldeaSettingsPage({
  active,
  embedded = false,
}: {
  active: boolean;
  embedded?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const [values, setValues] = useState<ChaldeaSettings>();
  const [status, setStatus] = useState('loading');
  const [attempt, setAttempt] = useState(0);
  const [subGroup, setSubGroup] = useState<ChaldeaGroupKey | null>(null);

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
      <div className={embedded ? 'space-y-4' : 'space-y-4 max-w-3xl'}>
      {/* Quick Data Update Trigger */}
      <SettingsSectionBlock title={t('chaldeaSettings.updates')} description={t('chaldeaSettings.detail')}>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-text-primary">立即检查 Chaldea 游戏数据</div>
            <p className="mt-0.5 text-xs text-text-secondary">
              启动应用时会自动同步；也可在此手动触发重新拉取。
            </p>
          </div>
          <button
            type="button"
            className={settingsPrimaryButtonClass}
            onClick={() => sendChaldeaDataAction('refresh')}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>检查更新</span>
          </button>
        </div>
      </SettingsSectionBlock>

      {values ? (
        <SettingsSectionBlock title="分类设置">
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
          <p role="status">{status && t(`chaldeaSettings.${status}`)}</p>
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
      </div>
    </SettingsPaneLayout>
  );
}
