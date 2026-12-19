import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { formButtonClass } from '@/components/FormControls';
import type { RuntimeRun } from './runtimeEvents';
import { StopAfterRunControl } from './StopAfterRunControl';

export function PauseControl({ instanceId, run }: {instanceId: string; run: RuntimeRun}) {
  const { t } = useTranslation('fgaa');
  const [pending, setPending] = useState<'paused' | 'running' | null>(null);
  const [error, setError] = useState(false);
  const active = run.status === 'running' || run.status === 'paused';
  useEffect(() => {
    if (pending && (run.status === pending || !active)) setPending(null);
  }, [pending, run.status, active]);
  useEffect(() => {
    if (!pending) return;
    const timeout = window.setTimeout(() => { setPending(null); setError(true); }, 10000);
    return () => window.clearTimeout(timeout);
  }, [pending]);
  if (!active) return null;
  const paused = run.status === 'paused';
  const request = async () => {
    setError(false);
    setPending(paused ? 'running' : 'paused');
    try { await invoke('fgaa_set_paused', {instanceId, nativeTaskId: run.nativeTaskId, paused: !paused}); }
    catch { setPending(null); setError(true); }
  };
  return <>
    <button type="button" className={formButtonClass} disabled={pending !== null} onClick={() => void request()}>
      {t(pending ? 'runtime.controlPending' : paused ? 'runtime.resume' : 'runtime.pause')}
    </button>
    {error && <span role="alert" className="text-error">{t('runtime.controlFailed')}</span>}
    <StopAfterRunControl key={run.runId} instanceId={instanceId} run={run} />
  </>;
}
