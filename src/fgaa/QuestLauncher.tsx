import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import type { SelectedTask, OptionValue } from '@/types/interface';
import { CatalogPicker } from './CatalogPicker';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import { chaldeaRegionForFga, editChaldeaConfig, readChaldeaConfig } from './chaldeaConfig';
import { NavigationVerificationBadge } from './navigation/NavigationVerificationBadge';
import { useNavigationCatalogStore } from './navigation/navigationCatalogStore';
import { formatQuestKey } from './navigation/types';
import { useOuterFgaServer } from './outerServer';
import { taskOptionKey } from './taskInterface';
import type { FgaConfig } from './battleLibrary';
import './battleLauncher.css';

export function QuestLauncher({ instanceId, task, disabled }: {
  instanceId: string; task: SelectedTask; disabled: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const setOption = useAppStore(s => s.setTaskOptionValue);
  const [open, setOpen] = useState(false);
  const [entry, setEntry] = useState<CatalogEntry | null>(null);
  const server = useOuterFgaServer(instanceId);
  const region = chaldeaRegionForFga(server);
  const option = task.optionValues[taskOptionKey('Navigate', 'quest_config')];
  const raw = option?.type === 'input' ? option.values.value ?? '' : '';
  let data: FgaConfig = {};
  let invalidJson = false;
  try { if (raw) data = { fgaa_chaldea: JSON.parse(raw) }; } catch { invalidJson = true; }
  const state = readChaldeaConfig(data);
  const config = state.kind === 'ready' ? state.value : null;
  const editable = !invalidJson && (state.kind === 'ready' || state.kind === 'absent');
  const quest = config?.quest;
  const id = quest?.id;
  const sameRegion = !config?.region || config.region === region;
  const navSnapshot = useNavigationCatalogStore((s) => s.snapshot);
  const questKey =
    config?.region && quest?.id && quest?.phase
      ? formatQuestKey(config.region, quest.id, quest.phase)
      : null;
  const navCatalogEntry =
    questKey && navSnapshot
      ? (navSnapshot.entries.find((e) => e.questKey.toUpperCase() === questKey.toUpperCase()) ??
        null)
      : null;
  useEffect(() => {
    setEntry(null);
    if (!id || !region || !sameRegion) return;
    const controller = new AbortController();
    void queryChaldeaCatalog({ kind: 'quest', region, ids: [id], limit: 1 }, controller.signal)
      .then(result => { if (!controller.signal.aborted) setEntry(result.entries.find(item => item.id === id) ?? null); })
      .catch(() => { /* Preserve unresolved IDs and the saved phase. */ });
    return () => controller.abort();
  }, [id, region, sameRegion]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const commit = (field: string, value: OptionValue) => {
    if (!disabled) setOption(instanceId, task.id, taskOptionKey('Navigate', field), value);
  };
  const save = (next: FgaConfig) => commit('quest_config', { type: 'input', values: { value: JSON.stringify(next.fgaa_chaldea) } });
  return <fieldset className="fga-launcher space-y-3" disabled={disabled} aria-label={t('tasks.modes.Navigate')}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && editable && region && !disabled) {
        event.preventDefault(); setOpen(true);
      }
    }}>
    <p className="text-sm text-text-secondary">{t('tasks.navigationHint')}</p>
    {!editable ? <p role="alert">{t('catalog.unsupportedConfig')}</p> : <>
      {!sameRegion && <p role="alert">{t('tasks.navigationRegionMismatch')}</p>}
      <button type="button" className="rounded-lg bg-bg-secondary p-3 text-accent disabled:opacity-50"
        disabled={!region} onClick={() => setOpen(true)}>{t('catalog.choose', { kind: t('catalog.kinds.quest') })}</button>
      <p className="text-sm break-words">{quest ? entry?.name ?? t('catalog.unresolved', { id: quest.id }) : t('catalog.none')}</p>
      {questKey && (
        <div
          data-testid="quest-launcher-nav-status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs"
        >
          <span className="font-mono text-text-secondary">{questKey}</span>
          <NavigationVerificationBadge entry={navCatalogEntry} compact />
        </div>
      )}
      {quest && <label className="fga-launch-server">{t('catalog.phase')}
        <select className={settingsSelectClass} aria-label={t('catalog.phase')} value={quest.phase ?? ''} disabled={!sameRegion}
          onChange={event => save(editChaldeaConfig(data, draft => {
            if (draft.quest) { draft.quest.phase = event.target.value ? Number(event.target.value) : null; delete draft.quest.enemyHash; }
          }))}>
          <option value="">{t('catalog.choosePhase')}</option>
          {[...new Set([...(entry?.id === quest.id ? entry.phases ?? [] : []), ...(quest.phase ? [quest.phase] : [])])]
            .map(phase => <option key={phase} value={phase}>{phase}</option>)}
        </select>
      </label>}
    </>}
    {open && region && editable && !disabled && <CatalogPicker key={region} kind="quest" region={region}
      selected={sameRegion && quest ? [quest.id] : []} onClose={() => setOpen(false)}
      onApply={(ids, dataVersion) => {
        save(editChaldeaConfig(data, draft => {
          draft.region = region; draft.dataVersion = dataVersion;
          draft.quest = ids.length ? { id: ids[0], phase: null } : null;
        }));
        setOpen(false);
      }} />}
  </fieldset>;
}
