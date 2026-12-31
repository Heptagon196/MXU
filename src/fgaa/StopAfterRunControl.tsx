import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { CircleStop, Flag, Loader2 } from 'lucide-react';
import clsx from 'clsx';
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
    const timer = window.setTimeout(() => {
      setPending(null);
      setError(true);
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [pending]);
  if (!active || run.mode !== 'Battle') return null;
  const armed = run.stopAfterRun === true;
  const request = async () => {
    const enabled = !run.stopAfterRun;
    setError(false);
    setPending(enabled);
    try {
      await invoke('fgaa_set_stop_after_run', {
        instanceId,
        nativeTaskId: run.nativeTaskId,
        enabled,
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
        data-testid="runtime-stop-after-run-btn"
        aria-pressed={armed}
        disabled={pending !== null}
        onClick={() => void request()}
        className={clsx(
          'inline-flex min-h-[40px] sm:min-h-[28px] shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
          armed
            ? 'border border-amber-500/45 bg-amber-500/15 font-semibold text-amber-700 hover:bg-amber-500/25 dark:text-amber-300'
            : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
        )}
      >
        {pending !== null ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
        ) : armed ? (
          <CircleStop className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Flag className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
        )}
        <span>
          {t(
            pending !== null
              ? 'runtime.controlPending'
              : armed
                ? 'runtime.cancelStopAfterRun'
                : 'runtime.stopAfterRun',
          )}
        </span>
        {armed && pending === null && (
          <span
            data-testid="runtime-stop-after-run-badge"
            className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold leading-none"
          >
            {t('runtimeExtra.stopAfterRunArmedBadge')}
          </span>
        )}
      </button>
      {error && (
        <span role="alert" className="text-xs text-error">
          {t('runtime.stopAfterRunFailed')}
        </span>
      )}
    </>
  );
}
