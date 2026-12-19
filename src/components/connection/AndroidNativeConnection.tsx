import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { maaService } from '@/services/maaService';
import { useAppStore } from '@/stores/appStore';
import { formButtonClass, formInputClass, primaryButtonClass } from '../FormControls';
import { startGlobalCallbackListener, waitForCtrlResult } from './callbackCache';
import { androidControllerConfig, type NativeCapture, type NativeInput, type VirtualCapture } from '@/fgaa/androidConnection';
import { AndroidVirtualSetup } from './AndroidVirtualSetup';

export function AndroidNativeConnection({ instanceId, running, shortSide }: {
  instanceId: string; running: boolean; shortSide?: number;
}) {
  const { t } = useTranslation('fgaa');
  const setConnection = useAppStore(state => state.setInstanceConnectionStatus);
  const registerName = useAppStore(state => state.registerCtrlIdName);
  const [capture, setCapture] = useState<NativeCapture | null>(null);
  const [input, setInput] = useState<NativeInput | null>(null);
  const [virtual, setVirtual] = useState<VirtualCapture | null>(null);
  const [source, setSource] = useState<'local' | 'virtual'>(() => localStorage.getItem('fgaa-android-screen') === 'virtual' ? 'virtual' : 'local');
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [queryFailed, setQueryFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const operation = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    let query = 0;
    const refresh = async () => {
      if (operation.current || document.visibilityState !== 'visible') return;
      const id = ++query;
      try {
        const [nextCapture, nextInput, nextVirtual, connection] = await Promise.all([
          invoke<NativeCapture>('fgaa_android_capture_status'),
          invoke<NativeInput>('fgaa_android_input_status'),
          invoke<VirtualCapture>('fgaa_android_virtual_capture_status'),
          maaService.getConnectionStatus(instanceId).catch(() => 'Disconnected'),
        ]);
        if (!current || id !== query || operation.current) return;
        setCapture(nextCapture); setInput(nextInput);
        setVirtual(nextVirtual);
        if (nextVirtual.active) setSource('virtual');
        setQueryFailed(false);
        const ready = connection === 'Connected' && (nextVirtual.active || (nextCapture.active && nextInput.enabled));
        setConnected(ready);
        setConnection(instanceId, ready ? 'Connected' : 'Disconnected');
      } catch {
        if (!current || id !== query || operation.current) return;
        setCapture(null); setInput(null); setVirtual(null); setConnected(false);
        setConnection(instanceId, 'Disconnected');
        setQueryFailed(true);
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { current = false; window.clearInterval(timer); window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh); };
  }, [instanceId, revision, setConnection, t]);

  const perform = async (action: () => Promise<unknown>) => {
    if (operation.current) return;
    operation.current = true; setBusy(true); setError('');
    try { await action(); }
    catch (cause) { if (alive.current) setError(String(cause)); }
    finally {
      operation.current = false;
      if (alive.current) { setBusy(false); setRevision(value => value + 1); }
    }
  };
  const connectController = async (expandScreenshot: boolean) => {
    const config = await androidControllerConfig(shortSide);
    try { await maaService.getVersion(); } catch { await maaService.init(); }
    await maaService.createInstance(instanceId);
    await startGlobalCallbackListener();
    setConnection(instanceId, 'Connecting');
    try {
      const id = await maaService.connectController(instanceId, config);
      registerName(instanceId, id, t('nativeConnection.title'), 'device');
      if (await waitForCtrlResult(id) !== 'succeeded') throw new Error(t('nativeConnection.failed'));
      const status = await maaService.getConnectionStatus(instanceId);
      if (status !== 'Connected') throw new Error(t('nativeConnection.captureRequired'));
      setConnection(instanceId, 'Connected');
      if (expandScreenshot) useAppStore.getState().setScreenshotPanelExpanded(true);
      if (alive.current) setConnected(true);
    } catch (cause) { setConnection(instanceId, 'Disconnected'); throw cause; }
  };
  const connect = () => perform(() => connectController(source === 'virtual'));
  const ready = source === 'virtual' ? virtual?.active && !virtual.draining && virtual.session >= 0 && virtual.width > 0 && virtual.height > 0
    : input?.enabled && !input.pending && !input.heldContacts && !input.fault
      && capture?.active && !capture.requesting && capture.session >= 0 && capture.width > 0 && capture.height > 0;
  const displayedError = error || (source === 'virtual' ? virtual?.error : '') || (queryFailed ? t('nativeConnection.queryFailed') : '');
  return <section className="space-y-2" aria-label={t('nativeConnection.title')}>
    {!connected && <label className="block space-y-1 text-sm text-text-primary">
      <span>{t('virtualConnection.mode')}</span>
      <select className={`${formInputClass} w-full`} value={source} disabled={busy || running || !!capture?.active || !!capture?.requesting || !!virtual?.active || !!virtual?.draining}
        onChange={event => { const next = event.target.value as 'local' | 'virtual'; setSource(next); localStorage.setItem('fgaa-android-screen', next); }}>
        <option value="local">{t('virtualConnection.local')}</option>
        <option value="virtual">{t('virtualConnection.virtual')}</option>
      </select>
    </label>}
    {connected && <p className="text-sm text-text-primary">{t(source === 'virtual' ? 'virtualConnection.virtual' : 'virtualConnection.local')}</p>}
    <p className="text-xs text-text-secondary" role="status">{t(connected ? 'nativeConnection.connected'
      : !input || !capture || !virtual ? 'nativeConnection.checking'
        : source === 'virtual' ? ready ? 'nativeConnection.ready' : 'virtualConnection.notReady' : !input.enabled ? 'nativeConnection.inputRequired'
        : capture.requesting ? 'nativeConnection.requesting' : !ready ? 'nativeConnection.notReady' : 'nativeConnection.ready')}</p>
    {source === 'virtual' && !virtual?.active && <AndroidVirtualSetup disabled={busy || running || !!capture?.active} active={false} perform={perform}
      onStarted={instanceId ? () => connectController(true) : undefined} />}
    <div className="flex flex-wrap gap-2">
      {source === 'local' && <>{(!input?.enabled || !!input.fault) && <button className={formButtonClass} disabled={busy || running}
        onClick={() => void perform(() => invoke('fgaa_android_input_settings'))}>{t('nativeConnection.inputSettings')}</button>}
      {!capture?.active && <button className={formButtonClass} disabled={busy || running || !capture || capture.requesting}
        onClick={() => void perform(() => invoke('fgaa_android_capture_start'))}>{t('nativeConnection.capture')}</button>}</>}
      {!connected && <button className={primaryButtonClass} disabled={busy || running || !ready || !instanceId}
        onClick={() => void connect()}>{t(busy ? 'nativeConnection.working' : source === 'virtual' ? 'virtualConnection.connect' : 'nativeConnection.connect')}</button>
      }
      {(source === 'virtual' || !!capture?.active) && <button className={formButtonClass} disabled={busy || running}
        onClick={() => void perform(() => invoke(source === 'virtual' ? 'fgaa_android_virtual_disconnect' : 'fgaa_android_capture_stop'))}>{t('nativeConnection.disconnect')}</button>}
    </div>
    {displayedError && <p className="text-xs text-error break-words" role="alert">{displayedError}</p>}
  </section>;
}
