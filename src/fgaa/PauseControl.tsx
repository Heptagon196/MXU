import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { Loader2, Pause, Play } from 'lucide-react';
import clsx from 'clsx';
import type { RuntimeRun } from './runtimeEvents';
import { StopAfterRunControl } from './StopAfterRunControl';

export function PauseControl({ instanceId, run }: { instanceId: string; run: RuntimeRun }) {
  const { t } = useTranslation('fgaa');
  const [pending, setPending] = useState<'paused' | 'running' | null>(null);
  const [error, setError] = useState(false);
  const active = run.status === 'running' || run.status === 'paused';
  useEffect(() => {
    if (pending && (run.status === pending || !active)) setPending(null);
  }, [pending, run.status, active]);
  useEffect(() => {
    if (!pending) return;
    const timeout = window.setTimeout(() => {
      setPending(null);
      setError(true);
    }, 10000);
    return () => window.clearTimeout(timeout);
  }, [pending]);
  if (!active) return null;
  const paused = run.status === 'paused';
  const request = async () => {
    setError(false);
    setPending(paused ? 'running' : 'paused');
    try {
      await invoke('fgaa_set_paused', {
        instanceId,
        nativeTaskId: run.nativeTaskId,
        paused: !paused,
      });
    } catch {
      setPending(null);
      setError(true);
    }
  };
  return (
    <>
      <button
        type="button"
        data-testid="runtime-pause-btn"
        aria-pressed={paused}
        disabled={pending !== null}
        onClick={() => void request()}
        className={clsx(
          'inline-flex min-h-[40px] sm:min-h-[28px] shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
          paused
            ? 'accent-action font-semibold shadow-xs'
            : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
        )}
      >
        {pending !== null ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
        ) : paused ? (
          <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Pause className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
        )}
        <span>{t(pending ? 'runtime.controlPending' : paused ? 'runtime.resume' : 'runtime.pause')}</span>
        {paused && pending === null && (
          <span
            data-testid="runtime-paused-badge"
            className="rounded-full bg-on-accent/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none"
          >
            {t('runtime.states.paused')}
          </span>
        )}
      </button>
      {error && (
        <span role="alert" className="text-xs text-error">
          {t('runtime.controlFailed')}
        </span>
      )}
      <StopAfterRunControl key={run.runId} instanceId={instanceId} run={run} />
    </>
  );
}
