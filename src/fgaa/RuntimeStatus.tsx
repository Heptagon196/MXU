import { NavigationEvidenceImage } from './NavigationEvidenceImage';
import { useTranslation } from 'react-i18next';
import { Play } from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import { BattleRunStatistics } from './BattleRunStatistics';
import { SupportCaptureNamer } from './SupportCaptureNamer';
import { PauseControl } from './PauseControl';
import { taskOptionKey } from './taskInterface';
import { useBattleStore } from './battleStore';
import { readChaldeaConfig } from './chaldeaConfig';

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
  const locateCompleted = run.mode === 'Navigate' && run.status === 'completed';

  const handleStartFarmingAfterLocate = () => {
    if (!instanceId) return;
    const app = useAppStore.getState();
    const inst = app.instances.find((i) => i.id === instanceId);
    if (!inst) return;
    const targetQuestId = typeof run.details?.questId === 'number' ? run.details.questId : null;
    const libraryEntries = useBattleStore.getState().library.entries;
    const matchedParty =
      (targetQuestId
        ? libraryEntries.find((entry) => {
            const c = readChaldeaConfig(entry.data);
            return c.kind === 'ready' && c.value.quest?.id === targetQuestId;
          })
        : null) ??
      libraryEntries.find((e) => e.id === useBattleStore.getState().selectedId) ??
      libraryEntries[0] ??
      null;

    let battleTaskId = inst.selectedTasks.find((tk) => tk.taskName === 'FGAA.Battle')?.id;
    if (!battleTaskId) {
      const taskDef = app.projectInterface?.task.find((item) => item.name === 'FGAA.Battle');
      const added = app.addTaskToInstance(instanceId, taskDef ?? { name: 'FGAA.Battle' });
      battleTaskId = added?.id;
    }
    if (battleTaskId) {
      if (matchedParty) {
        app.setTaskOptionValue(instanceId, battleTaskId, taskOptionKey('Battle', 'battle_config'), {
          type: 'select',
          caseName: matchedParty.id,
        });
      }
      app.setTaskOptionValue(instanceId, battleTaskId, taskOptionKey('Battle', 'navigate_quest'), {
        type: 'switch',
        value: false,
      });
    }
    toast.success(t('nav.party.startFarmingReadyToast'));
  };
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
        {locateCompleted && (
          <button
            type="button"
            data-testid="runtime-post-locate-start-farming-btn"
            onClick={handleStartFarmingAfterLocate}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl accent-action px-3 py-1 text-xs font-medium"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('nav.party.startFarmingDirectly')}</span>
          </button>
        )}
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
