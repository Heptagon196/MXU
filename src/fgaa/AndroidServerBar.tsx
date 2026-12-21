import { useEffect } from 'react';
import { Globe, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import {
  ALL_FGA_SERVERS,
  isFgaGameServer,
  useAndroidServerStore,
  type FgaGameServer,
} from '@/stores/androidServerStore';
import { isAndroidNativeHost } from './androidConnection';

/**
 * Compact Game Server / Client switcher displayed ONLY at the top of the Android Tasks page.
 * Desktop (PC) intentionally omits this bar because PC supports multiple simultaneous
 * instances/emulators via per-instance outer Resource selection.
 */
export function AndroidServerBar({
  embedded = false,
  variant = 'default',
  className,
}: {
  embedded?: boolean;
  variant?: 'default' | 'cardRow';
  className?: string;
} = {}) {
  const { t } = useTranslation('fgaa');
  const android = isAndroidNativeHost();
  const server = useAndroidServerStore((s) => s.server);
  const packageName = useAndroidServerStore((s) => s.packageName);
  const installedGames = useAndroidServerStore((s) => s.installedGames);
  const gamesLoaded = useAndroidServerStore((s) => s.gamesLoaded);
  const setServer = useAndroidServerStore((s) => s.setServer);
  const setPackageName = useAndroidServerStore((s) => s.setPackageName);
  const refreshInstalledGames = useAndroidServerStore((s) => s.refreshInstalledGames);
  const syncActiveInstanceTasks = useAndroidServerStore((s) => s.syncActiveInstanceTasks);
  const syncOverlayServer = useAndroidServerStore((s) => s.syncOverlayServer);

  const isRunning = useAppStore((s) => s.instances.some((inst) => inst.isRunning));
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);

  useEffect(() => {
    if (!android) return;
    if (!gamesLoaded) {
      void refreshInstalledGames();
    }
    void syncOverlayServer(useAndroidServerStore.getState().server);
  }, [android, gamesLoaded, refreshInstalledGames, syncOverlayServer]);

  useEffect(() => {
    if (!android || !activeInstanceId) return;
    syncActiveInstanceTasks();
  }, [android, activeInstanceId, server, syncActiveInstanceTasks]);

  if (!android) return null;

  const hasInstalledMatch = installedGames.some((g) => g.packageName === packageName);
  const isCardRow = variant === 'cardRow';
  const selectClassName = isCardRow
    ? 'w-full min-w-0 flex-1 min-h-[40px] cursor-pointer truncate rounded-lg border-0 bg-transparent px-1 py-1 text-sm font-medium text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60'
    : clsx(settingsSelectClass, 'min-w-0 flex-1 truncate px-2.5 py-1 text-xs font-medium');

  return (
    <div
      id="fgaa-android-server-bar"
      data-testid="android-server-bar"
      className={clsx(
        isCardRow
          ? 'flex w-full min-w-0 flex-1 flex-nowrap items-center gap-2'
          : embedded
            ? 'flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 text-xs'
            : 'flex shrink-0 flex-nowrap items-center gap-2 border-b border-border bg-bg-secondary/90 px-2.5 py-1.5 text-xs',
        className,
      )}
    >
      {isCardRow ? (
        <Globe size={15} className="shrink-0 text-accent" aria-hidden="true" />
      ) : (
        !embedded && (
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-text-secondary">
            <Globe size={14} className="shrink-0 text-accent" aria-hidden="true" />
            <span>{t('androidServer.label')}</span>
          </span>
        )
      )}

      {installedGames.length > 0 ? (
        <select
          data-testid="android-server-select"
          aria-label={t('androidServer.packageSelect')}
          disabled={isRunning}
          value={hasInstalledMatch ? `pkg:${packageName}` : `srv:${server}`}
          onChange={(event) => {
            const val = event.target.value;
            if (val.startsWith('pkg:')) {
              setPackageName(val.slice(4));
            } else if (val.startsWith('srv:')) {
              const next = val.slice(4);
              if (isFgaGameServer(next)) setServer(next);
            }
          }}
          className={selectClassName}
        >
          <optgroup label={t('androidServer.installedPackages')}>
            {installedGames.map((game) => (
              <option key={game.packageName} value={`pkg:${game.packageName}`}>
                {game.label} ({t(`settings.options.${game.server}`, { defaultValue: game.server })})
              </option>
            ))}
          </optgroup>
          <optgroup label={t('androidServer.allServers')}>
            {ALL_FGA_SERVERS.map((srv) => (
              <option key={srv} value={`srv:${srv}`}>
                {t(`settings.options.${srv}`, { defaultValue: srv })}
              </option>
            ))}
          </optgroup>
        </select>
      ) : (
        <select
          data-testid="android-server-select"
          aria-label={t('tasks.server')}
          disabled={isRunning}
          value={server}
          onChange={(event) => {
            const next = event.target.value as FgaGameServer;
            if (isFgaGameServer(next)) setServer(next);
          }}
          className={selectClassName}
        >
          {ALL_FGA_SERVERS.map((srv) => (
            <option key={srv} value={srv}>
              {t(`settings.options.${srv}`, { defaultValue: srv })}
            </option>
          ))}
        </select>
      )}

      {!isCardRow && (
        <button
          type="button"
          disabled={isRunning}
          aria-label={t('virtualConnection.refresh')}
          title={t('virtualConnection.refresh')}
          onClick={() => void refreshInstalledGames()}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw size={15} />
        </button>
      )}
    </div>
  );
}
