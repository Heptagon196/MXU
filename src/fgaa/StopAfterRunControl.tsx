import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formButtonClass } from '@/components/FormControls';
import type { RuntimeRun } from './runtimeEvents';

export function StopAfterRunControl({ instanceId, run }: { instanceId: string; run: RuntimeRun }) {
  const { t } = useTranslation('fgaa');
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState(false);
  const active = run.status === 'running' || run.status === 'paused';
  useEffect(() => {
    if (pending !== null && (run.stopAfterRun === pending || !active)) setPending(null);
  }, [pending, run.stopAfterRun, active]);
  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => { setPending(null); setError(true); }, 10000);
    return () => window.clearTimeout(timer);
  }, [pending]);
  if (!active || run.mode !== 'Battle') return null;
  const request = async () => {
    const enabled = !run.stopAfterRun;
    setError(false);
    setPending(enabled);
    try { await invoke('fgaa_set_stop_after_run', { instanceId, nativeTaskId: run.nativeTaskId, enabled }); }
    catch { setPending(null); setError(true); }
  };
  return <>
    <button type="button" className={formButtonClass} aria-pressed={run.stopAfterRun === true}
      disabled={pending !== null} onClick={() => void request()}>
      {t(pending !== null ? 'runtime.controlPending' : run.stopAfterRun ? 'runtime.cancelStopAfterRun' : 'runtime.stopAfterRun')}
    </button>
    {error && <span role="alert" className="text-error">{t('runtime.stopAfterRunFailed')}</span>}
  </>;
}
