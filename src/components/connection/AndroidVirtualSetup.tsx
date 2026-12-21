import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formButtonClass, formInputClass } from '../FormControls';
import { AndroidPrivilegeSettings } from '@/fgaa/AndroidPrivilegeSettings';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { orchestrateVirtualShizukuConnect } from '@/fgaa/androidConnection';

export function AndroidVirtualSetup({
  disabled,
  active,
  perform,
  onStarted,
}: {
  disabled: boolean;
  active: boolean;
  perform: (action: () => Promise<unknown>) => Promise<void>;
  onStarted?: () => Promise<void>;
}) {
  const { t } = useTranslation('fgaa');
  const games = useAndroidServerStore((s) => s.installedGames);
  const selected = useAndroidServerStore((s) => s.packageName);
  const loaded = useAndroidServerStore((s) => s.gamesLoaded);
  const failed = useAndroidServerStore((s) => s.gamesFailed);
  const setPackageName = useAndroidServerStore((s) => s.setPackageName);
  const refreshInstalledGames = useAndroidServerStore((s) => s.refreshInstalledGames);
  const [resolution, setResolution] = useState(() => {
    const saved = localStorage.getItem('fgaa-android-display-mode');
    return saved === '1280x720' || saved === '1920x1080' ? saved : 'auto';
  });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    void refreshInstalledGames();
  }, [revision, refreshInstalledGames]);

  const effectiveSelected = games.some((game) => game.packageName === selected)
    ? selected
    : (games[0]?.packageName ?? '');

  const start = () =>
    perform(async () => {
      await orchestrateVirtualShizukuConnect({
        packageName: effectiveSelected,
        resolution,
        connectMaa: async () => {
          await onStarted?.();
        },
      });
    });

  return (
    <div className="space-y-3">
      <AndroidPrivilegeSettings compact />
      <p className="text-xs text-text-secondary">{t('virtualConnection.description')}</p>
      <label className="block space-y-1 text-sm text-text-primary">
        <span>{t('virtualConnection.game')}</span>
        <select
          className={`${formInputClass} w-full`}
          value={effectiveSelected}
          disabled={disabled || active || !loaded || !games.length}
          onChange={(event) => {
            setPackageName(event.target.value);
          }}
        >
          {!games.length && (
            <option value="">{t(loaded ? 'virtualConnection.noGames' : 'virtualConnection.loading')}</option>
          )}
          {games.map((game) => (
            <option key={game.packageName} value={game.packageName}>
              {game.label} · {t(`settings.options.${game.server}`, { defaultValue: game.server })} ·{' '}
              {game.packageName}
            </option>
          ))}
        </select>
      </label>
      <label className="block space-y-1 text-sm text-text-primary">
        <span>{t('virtualConnection.resolution')}</span>
        <select
          className={`${formInputClass} w-full`}
          value={resolution}
          disabled={disabled || active}
          onChange={(event) => {
            setResolution(event.target.value);
            localStorage.setItem('fgaa-android-display-mode', event.target.value);
          }}
        >
          <option value="auto">{t('virtualConnection.matchDevice')}</option>
          <option value="1280x720">1280 × 720</option>
          <option value="1920x1080">1920 × 1080</option>
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          className={formButtonClass}
          disabled={disabled || active || !loaded || !effectiveSelected || failed}
          onClick={() => void start()}
        >
          {t('virtualConnection.start')}
        </button>
        <button
          className={formButtonClass}
          disabled={disabled || active}
          onClick={() => setRevision((value) => value + 1)}
        >
          {t('virtualConnection.refresh')}
        </button>
      </div>
      {failed && (
        <p className="text-xs text-error" role="alert">
          {t('virtualConnection.gamesFailed')}
        </p>
      )}
    </div>
  );
}
