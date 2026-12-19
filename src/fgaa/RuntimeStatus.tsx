import { NavigationEvidenceImage } from './NavigationEvidenceImage';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import { BattleRunStatistics } from './BattleRunStatistics';
import { SupportCaptureNamer } from './SupportCaptureNamer';
import { PauseControl } from './PauseControl';

export function RuntimeStatus() {
  const { t } = useTranslation('fgaa');
  const instanceId = useAppStore((state) => state.activeInstanceId);
  const run = useFgaaRuntimeStore((state) => {
    const runs = instanceId ? state.instances[instanceId] : undefined;
    return runs?.[runs.length - 1];
  });
  if (!run) return null;
  const battle = run.details?.battle as Record<string, unknown> | undefined;
  const latestCode = run.messages[run.messages.length - 1]?.payload.code;
  const navigating = run.status === 'running' && typeof latestCode === 'string' &&
    ['NavigationWaiting', 'NavigationClick', 'NavigationSwipe'].includes(latestCode);
  const failureMessage = run.status === 'failed' && typeof run.details?.message === 'string'
    ? run.details.message.trim().slice(0, 4096) : '';
  const navigationEvidence = typeof run.details?.evidence === 'string'
    ? run.details.evidence.trim().slice(0, 4096) : '';
  const missingRoute = run.reason === 'navigation_resource_missing';
  return (
    <section
      aria-label={t('runtime.title')}
      className="shrink-0 border-b border-border bg-bg-secondary px-4 py-2 text-sm"
    >
      <div role="status" className="flex flex-wrap items-center gap-3">
        <strong>{t(`runtime.states.${run.status}`)}</strong>
        {instanceId && <PauseControl key={run.runId} instanceId={instanceId} run={run} />}
        <span>{run.taskId ?? t('runtime.unknownTask')}</span>
        {run.mode && <span>{t(`tasks.modes.${run.mode}`, { defaultValue: run.mode })}</span>}
        {navigating && <span>{t(`runtime.messageCodes.${latestCode}`)}</span>}
        {run.reason && (
          <span>
            {t(`runtime.reasons.${run.reason}`, { defaultValue: t('runtime.otherReason') })}
          </span>
        )}
        {battle && typeof battle.runs === 'number' && (
          <span>{t('runtime.runs', { count: battle.runs })}</span>
        )}
        {run.incomplete && <span className="text-warning">{t('runtime.incomplete')}</span>}
      </div>
      {failureMessage && (
        <details key={`error-${run.runId}`} className="mt-1">
          <summary className="cursor-pointer text-text-secondary">
            {t('runtime.errorDetails')}
          </summary>
          <p className="max-h-36 overflow-auto whitespace-pre-wrap break-all text-xs text-text-secondary select-text">
            {failureMessage}
          </p>
        </details>
      )}
      {(navigationEvidence || missingRoute) && (
        <details key={`navigation-${run.runId}`} className="mt-1">
          <summary className="cursor-pointer text-text-secondary">{t('runtime.navigationDetails')}</summary>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all text-xs text-text-secondary select-text">
            {JSON.stringify({ reason: run.reason, ...(navigationEvidence ? { evidence: navigationEvidence } : {}),
              ...(missingRoute ? Object.fromEntries(['region','questId','phase'].flatMap<[string, string | number]>(key => {
                const value = run.details?.[key];
                return typeof value === 'string' ? [[key,value.slice(0,128)]] : typeof value === 'number' ? [[key,value]] : [];
              })) : {}) }, null, 2)}
          </pre>
          {typeof run.details?.navigationImage === 'string' && /^[a-f0-9]{64}$/.test(run.details.navigationImage)
            ? <NavigationEvidenceImage key={`${run.runId}-${run.details.navigationImage}`} hash={run.details.navigationImage} />
            : run.details?.navigationImageUnavailable === true
              ? <p>{t('runtime.navigationImageUnavailable')}</p> : null}
        </details>
      )}
      <BattleRunStatistics key={run.runId} value={run.details?.battle} />
      {run.reason === 'support_images_extracted' &&
        typeof run.details?.supportImageSession === 'string' && (
          <SupportCaptureNamer
            key={run.details.supportImageSession}
            session={run.details.supportImageSession}
          />
        )}
      {run.messages.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-text-secondary">
            {t('runtime.messages', { count: run.messages.length })}
          </summary>
          <ol className="max-h-36 overflow-auto text-xs text-text-secondary">
            {run.messages.map((event) => (
              <li key={event.sequence} className="py-1">
                {t(`runtime.messageCodes.${String(event.payload.code)}`, {
                  ...Object.fromEntries(
                    Object.entries(event.payload)
                      .filter(([key]) =>
                        [
                          'minutes',
                          'durationMs',
                          'runs',
                          'refills',
                          'ceDrops',
                          'cards',
                          'nps',
                          'party',
                          'servant',
                          'slot',
                        ].includes(key),
                      )
                      .map(([key, value]) => [
                        key,
                        Array.isArray(value) ? value.join(', ') : (value ?? '—'),
                      ]),
                  ),
                  defaultValue: t('runtime.unknownMessage'),
                })}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
