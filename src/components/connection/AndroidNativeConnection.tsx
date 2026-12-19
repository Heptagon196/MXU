import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, Monitor, SlidersHorizontal, Smartphone, Tv } from 'lucide-react';
import { maaService } from '@/services/maaService';
import { useAppStore } from '@/stores/appStore';
import { formButtonClass, formInputClass, primaryButtonClass } from '../FormControls';
import { startGlobalCallbackListener, waitForCtrlResult } from './callbackCache';
import { androidControllerConfig, type NativeCapture, type NativeInput, type VirtualCapture } from '@/fgaa/androidConnection';
import { AndroidVirtualSetup } from './AndroidVirtualSetup';

export function AndroidNativeConnection({
  instanceId,
  running,
  shortSide,
  compactMobile = false,
  expanded = true,
  onToggleExpanded,
  onOpenScreenshot,
}: {
  instanceId: string;
  running: boolean;
  shortSide?: number;
  compactMobile?: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  onOpenScreenshot?: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const setConnection = useAppStore((state) => state.setInstanceConnectionStatus);
  const registerName = useAppStore((state) => state.registerCtrlIdName);
  const [capture, setCapture] = useState<NativeCapture | null>(null);
  const [input, setInput] = useState<NativeInput | null>(null);
  const [virtual, setVirtual] = useState<VirtualCapture | null>(null);
  const [source, setSource] = useState<'local' | 'virtual'>(() =>
    localStorage.getItem('fgaa-android-screen') === 'virtual' ? 'virtual' : 'local',
  );
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [queryFailed, setQueryFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const operation = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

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
        setCapture(nextCapture);
        setInput(nextInput);
        setVirtual(nextVirtual);
        if (nextVirtual.active) setSource('virtual');
        setQueryFailed(false);
        const ready =
          connection === 'Connected' &&
          (nextVirtual.active || (nextCapture.active && nextInput.enabled));
        setConnected(ready);
        setConnection(instanceId, ready ? 'Connected' : 'Disconnected');
      } catch {
        if (!current || id !== query || operation.current) return;
        setCapture(null);
        setInput(null);
        setVirtual(null);
        setConnected(false);
        setConnection(instanceId, 'Disconnected');
        setQueryFailed(true);
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [instanceId, revision, setConnection, t]);

  const perform = async (action: () => Promise<unknown>) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      if (alive.current) setError(String(cause));
    } finally {
      operation.current = false;
      if (alive.current) {
        setBusy(false);
        setRevision((value) => value + 1);
      }
    }
  };

  const connectController = async (expandScreenshot: boolean) => {
    const config = await androidControllerConfig(shortSide);
    try {
      await maaService.getVersion();
    } catch {
      await maaService.init();
    }
    await maaService.createInstance(instanceId);
    await startGlobalCallbackListener();
    setConnection(instanceId, 'Connecting');
    try {
      const id = await maaService.connectController(instanceId, config);
      registerName(instanceId, id, t('nativeConnection.title'), 'device');
      if ((await waitForCtrlResult(id)) !== 'succeeded')
        throw new Error(t('nativeConnection.failed'));
      const status = await maaService.getConnectionStatus(instanceId);
      if (status !== 'Connected') throw new Error(t('nativeConnection.captureRequired'));
      setConnection(instanceId, 'Connected');
      if (expandScreenshot && !compactMobile)
        useAppStore.getState().setScreenshotPanelExpanded(true);
      if (alive.current) setConnected(true);
    } catch (cause) {
      setConnection(instanceId, 'Disconnected');
      throw cause;
    }
  };

  const connect = () => perform(() => connectController(source === 'virtual'));

  const ready =
    source === 'virtual'
      ? Boolean(
          virtual?.active &&
            !virtual.draining &&
            virtual.session >= 0 &&
            virtual.width > 0 &&
            virtual.height > 0,
        )
      : Boolean(
          input?.enabled &&
            !input.pending &&
            !input.heldContacts &&
            !input.fault &&
            capture?.active &&
            !capture.requesting &&
            capture.session >= 0 &&
            capture.width > 0 &&
            capture.height > 0,
        );

  const displayedError =
    (source === 'virtual' ? virtual?.error : '') ||
    error ||
    (queryFailed ? t('nativeConnection.queryFailed') : '');

  const modeDisabled =
    connected ||
    busy ||
    running ||
    !!capture?.active ||
    !!capture?.requesting ||
    !!virtual?.active ||
    !!virtual?.draining;

  const handleSelectMode = (next: 'local' | 'virtual') => {
    if (modeDisabled || next === source) return;
    setSource(next);
    localStorage.setItem('fgaa-android-screen', next);
  };

  const statusText = t(
    connected
      ? 'nativeConnection.connected'
      : !input || !capture || !virtual
        ? 'nativeConnection.checking'
        : source === 'virtual'
          ? ready
            ? 'nativeConnection.ready'
            : 'virtualConnection.notReady'
          : !input.enabled
            ? 'nativeConnection.inputRequired'
            : capture.requesting
              ? 'nativeConnection.requesting'
              : !ready
                ? 'nativeConnection.notReady'
                : 'nativeConnection.ready',
  );

  const detailsBody = (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 text-xs text-text-secondary">
        <p role="status">{statusText}</p>
        {connected && (
          <span className="shrink-0 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
            {t('connectionBar.connectedBadge')}
          </span>
        )}
      </div>
      {source === 'virtual' && !virtual?.active && (
        <AndroidVirtualSetup
          disabled={busy || running || !!capture?.active}
          active={false}
          perform={perform}
          onStarted={instanceId && '__TAURI__' in window ? () => connectController(true) : undefined}
        />
      )}
      <div className="flex flex-wrap gap-2">
        {source === 'local' && (
          <>
            {(!input?.enabled || !!input.fault) && (
              <button
                className={formButtonClass}
                disabled={busy || running}
                onClick={() => void perform(() => invoke('fgaa_android_input_settings'))}
              >
                {t('nativeConnection.inputSettings')}
              </button>
            )}
            {!capture?.active && (
              <button
                className={formButtonClass}
                disabled={busy || running || !capture || capture.requesting}
                onClick={() => void perform(() => invoke('fgaa_android_capture_start'))}
              >
                {t('nativeConnection.capture')}
              </button>
            )}
          </>
        )}
        {!connected && (
          <button
            className={primaryButtonClass}
            disabled={busy || running || !ready || !instanceId}
            onClick={() => void connect()}
          >
            {t(
              busy
                ? 'nativeConnection.working'
                : source === 'virtual'
                  ? 'virtualConnection.connect'
                  : 'nativeConnection.connect',
            )}
          </button>
        )}
        {(source === 'virtual' || !!capture?.active) && (
          <button
            className={formButtonClass}
            disabled={busy || running}
            onClick={() =>
              void perform(() =>
                invoke(
                  source === 'virtual'
                    ? 'fgaa_android_virtual_disconnect'
                    : 'fgaa_android_capture_stop',
                ),
              )
            }
          >
            {t('nativeConnection.disconnect')}
          </button>
        )}
      </div>
      {displayedError && (
        <p className="text-xs text-error break-words" role="alert">
          {displayedError}
        </p>
      )}
    </div>
  );

  if (compactMobile) {
    return (
      <section className="space-y-2" aria-label={t('nativeConnection.title')}>
        {/* Always-exposed compact control bar: Mode Switcher + Live Screenshot button + Collapse toggle */}
        <div className="flex items-center gap-2">
          <div
            role="radiogroup"
            aria-label={t('virtualConnection.mode')}
            className="inline-flex min-w-0 flex-1 items-center rounded-lg border border-border bg-bg-tertiary p-0.5"
          >
            <button
              type="button"
              id="fgaa-mode-local"
              role="radio"
              aria-checked={source === 'local'}
              disabled={modeDisabled}
              onClick={() => handleSelectMode('local')}
              className={`inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors disabled:opacity-60 ${
                source === 'local'
                  ? 'bg-bg-primary text-accent shadow-sm'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <Smartphone size={14} className="shrink-0" />
              <span className="truncate">{t('connectionBar.localShort')}</span>
            </button>
            <button
              type="button"
              id="fgaa-mode-virtual"
              role="radio"
              aria-checked={source === 'virtual'}
              disabled={modeDisabled}
              onClick={() => handleSelectMode('virtual')}
              className={`inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors disabled:opacity-60 ${
                source === 'virtual'
                  ? 'bg-bg-primary text-accent shadow-sm'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <Tv size={14} className="shrink-0" />
              <span className="truncate">{t('connectionBar.virtualShort')}</span>
            </button>
          </div>

          {onOpenScreenshot && (
            <button
              type="button"
              id="fgaa-mobile-screenshot-button"
              onClick={onOpenScreenshot}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 text-xs font-medium text-text-primary hover:bg-bg-hover transition-colors"
              title={t('connectionBar.liveScreenshot')}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  connected ? 'bg-success' : ready ? 'bg-amber-500' : 'bg-text-muted/40'
                }`}
              />
              <Monitor size={14} />
              <span>{t('connectionBar.liveScreenshot')}</span>
            </button>
          )}

          {onToggleExpanded && (
            <button
              type="button"
              id="fgaa-mobile-connection-toggle"
              aria-expanded={expanded}
              aria-label={expanded ? t('connectionBar.collapse') : t('connectionBar.expand')}
              title={t('connectionBar.settings')}
              onClick={onToggleExpanded}
              className={`relative inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs transition-colors ${
                expanded
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
              }`}
            >
              <SlidersHorizontal size={14} />
              {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              {!expanded && displayedError && (
                <span className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-error" />
              )}
            </button>
          )}
        </div>

        {/* Surface error even while collapsed so failures are never hidden */}
        {!expanded && displayedError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-lg border border-error/30 bg-error/10 px-2.5 py-1.5 text-xs text-error"
          >
            <span className="truncate">{displayedError}</span>
            {onToggleExpanded && (
              <button
                type="button"
                onClick={onToggleExpanded}
                className="shrink-0 font-medium underline"
              >
                {t('connectionBar.expand')}
              </button>
            )}
          </div>
        )}

        {/* Collapsible setup / manual actions */}
        {expanded && (
          <div className="rounded-lg border border-border bg-bg-primary p-3">{detailsBody}</div>
        )}
      </section>
    );
  }

  return (
    <section className="space-y-2" aria-label={t('nativeConnection.title')}>
      {!connected && (
        <label className="block space-y-1 text-sm text-text-primary">
          <span>{t('virtualConnection.mode')}</span>
          <select
            className={`${formInputClass} w-full`}
            value={source}
            disabled={modeDisabled}
            onChange={(event) => handleSelectMode(event.target.value as 'local' | 'virtual')}
          >
            <option value="local">{t('virtualConnection.local')}</option>
            <option value="virtual">{t('virtualConnection.virtual')}</option>
          </select>
        </label>
      )}
      {connected && (
        <p className="text-sm text-text-primary">
          {t(source === 'virtual' ? 'virtualConnection.virtual' : 'virtualConnection.local')}
        </p>
      )}
      {detailsBody}
    </section>
  );
}
