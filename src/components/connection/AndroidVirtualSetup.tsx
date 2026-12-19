import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formButtonClass, formInputClass } from '../FormControls';
import { AndroidPrivilegeSettings } from '@/fgaa/AndroidPrivilegeSettings';

type Game = { packageName: string; label: string; server: string };
type Service = { connection: string; error: string; display?: { generation: number; displayId: number; frames: number } };
const delay = () => new Promise(resolve => window.setTimeout(resolve, 250));

export function AndroidVirtualSetup({ disabled, active, perform, onStarted }: {
  disabled: boolean; active: boolean; perform: (action: () => Promise<unknown>) => Promise<void>;
  onStarted?: () => Promise<void>;
}) {
  const { t } = useTranslation('fgaa');
  const [games, setGames] = useState<Game[]>([]);
  const [selected, setSelected] = useState(() => localStorage.getItem('fgaa-android-game') ?? '');
  const [resolution, setResolution] = useState(() => {
    const saved = localStorage.getItem('fgaa-android-display-mode');
    // Keep explicit presets, but avoid recreating Unity with a different density
    // on first use. Native automatic mode uses the full device display metrics.
    return saved === '1280x720' || saved === '1920x1080' ? saved : 'auto';
  });
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setLoaded(false); setFailed(false);
    void invoke<{ games: Game[] }>('fgaa_android_virtual_games').then(result => {
      if (!current) return;
      setGames(result.games); setSelected(previous => result.games.some(game => game.packageName === previous) ? previous : result.games[0]?.packageName ?? '');
      setLoaded(true);
    }).catch(() => { if (current) { setFailed(true); setLoaded(true); } });
    return () => { current = false; };
  }, [revision]);
  const start = () => perform(async () => {
    let created = false;
    try {
      let service = await invoke<Service>('fgaa_android_virtual_connect');
      for (let attempt = 0; service.connection === 'connecting' && attempt < 60; attempt++) {
        await delay(); service = await invoke<Service>('fgaa_android_virtual_status');
      }
      if (service.connection !== 'connected') {
        if (service.error === 'Virtual service connection timed out (binding)')
          throw Error(t('virtualConnection.managerWakeupFailed'));
        throw Error(service.error || t('virtualConnection.serviceFailed'));
      }
      if (!service.display || service.display.displayId < 0) {
        const [width, height] = resolution === 'auto' ? [0, 0] : resolution.split('x').map(Number);
        service = await invoke<Service>('fgaa_android_virtual_create', { width, height, density: 0 });
        created = true;
      }
      const generation = service.display!.generation;
      await invoke('fgaa_android_virtual_launch_game', { generation, packageName: selected });
      for (let attempt = 0; attempt < 40; attempt++) {
        service = await invoke<Service>('fgaa_android_virtual_status');
        if (service.connection !== 'connected' || service.display?.generation !== generation)
          throw Error(t('virtualConnection.serviceFailed'));
        if (service.display.frames > 0) {
          await invoke('fgaa_android_virtual_capture_start', { generation });
          created = false;
          await onStarted?.();
          return;
        }
        await delay();
      }
      throw Error(t('virtualConnection.noFrame'));
    } catch (error) {
      if (created) try { await invoke('fgaa_android_virtual_disconnect'); }
      catch (cleanupError) { throw Error(`${String(error)}; ${t('virtualConnection.cleanupFailed')}: ${String(cleanupError)}`); }
      throw error;
    }
  });
  return <div className="space-y-3">
    <AndroidPrivilegeSettings compact />
    <p className="text-xs text-text-secondary">{t('virtualConnection.description')}</p>
    <label className="block space-y-1 text-sm text-text-primary">
      <span>{t('virtualConnection.game')}</span>
      <select className={`${formInputClass} w-full`} value={selected} disabled={disabled || active || !loaded || !games.length}
        onChange={event => { setSelected(event.target.value); localStorage.setItem('fgaa-android-game', event.target.value); }}>
        {!games.length && <option value="">{t(loaded ? 'virtualConnection.noGames' : 'virtualConnection.loading')}</option>}
        {games.map(game => <option key={game.packageName} value={game.packageName}>{game.label} · {t(`settings.options.${game.server}`, { defaultValue: game.server })} · {game.packageName}</option>)}
      </select>
    </label>
    <label className="block space-y-1 text-sm text-text-primary">
      <span>{t('virtualConnection.resolution')}</span>
      <select className={`${formInputClass} w-full`} value={resolution} disabled={disabled || active}
        onChange={event => { setResolution(event.target.value); localStorage.setItem('fgaa-android-display-mode', event.target.value); }}>
        <option value="auto">{t('virtualConnection.matchDevice')}</option>
        <option value="1280x720">1280 × 720</option><option value="1920x1080">1920 × 1080</option>
      </select>
    </label>
    <div className="flex flex-wrap gap-2">
      <button className={formButtonClass} disabled={disabled || active || !loaded || !selected || failed} onClick={() => void start()}>{t('virtualConnection.start')}</button>
      <button className={formButtonClass} disabled={disabled || active} onClick={() => setRevision(value => value + 1)}>{t('virtualConnection.refresh')}</button>
    </div>
    {failed && <p className="text-xs text-error" role="alert">{t('virtualConnection.gamesFailed')}</p>}
  </div>;
}
