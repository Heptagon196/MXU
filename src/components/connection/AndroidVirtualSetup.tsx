import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formButtonClass, formInputClass } from '../FormControls';
import { AndroidPrivilegeSettings } from '@/fgaa/AndroidPrivilegeSettings';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import {
  VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY,
  isPresetVirtualDisplayResolution,
  orchestrateVirtualShizukuConnect,
  resolveVirtualDisplayResolution,
} from '@/fgaa/androidConnection';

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
  const [resolution, setResolution] = useState(() =>
    resolveVirtualDisplayResolution(localStorage.getItem(VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY)),
  );
  const normalizedResolution = resolveVirtualDisplayResolution(resolution);
  const isCustomResolution = !isPresetVirtualDisplayResolution(normalizedResolution);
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
          value={normalizedResolution}
          disabled={disabled || active}
          onChange={(event) => {
            const next = resolveVirtualDisplayResolution(event.target.value);
            setResolution(next);
            localStorage.setItem(VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY, next);
          }}
        >
          <option value="1280x720">{t('virtualConnection.resolutionPreset720p')}</option>
          <option value="1920x1080">{t('virtualConnection.resolutionPreset1080p')}</option>
          <option value="auto">{t('virtualConnection.matchDevice')}</option>
          {isCustomResolution && (
            <option value={normalizedResolution}>
              {normalizedResolution.replace('x', ' × ')}
            </option>
          )}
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
