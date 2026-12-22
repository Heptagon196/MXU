import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Users } from 'lucide-react';
import { toast } from 'sonner';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import type { FgaConfig } from './battleLibrary';
import { CatalogPicker } from './CatalogPicker';
import { FormationEditor } from './FormationEditor';
import { QuestVariantSettings } from './QuestVariantSettings';
import { enterSkillDisplay } from './skillDisplay';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind } from './chaldeaCatalog';
import { chaldeaRegionForFga, chaldeaRegions, readChaldeaConfig, editChaldeaConfig, missingChaldeaBindings, type ChaldeaRegion } from './chaldeaConfig';
import {
  editPartyEditorConfig,
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
  readPartyEditorConfig,
} from './partyEditorConfig';

function SelectionSummary({ kind, ids, region, onResolved }: {
  kind: CatalogKind; ids: number[]; region: ChaldeaRegion | null;
  onResolved?: (entry: CatalogEntry | null) => void;
}) {
  const { t } = useTranslation('fgaa');
  const [names, setNames] = useState<Record<number, string>>({});
  const key = ids.join(',');
  useEffect(() => {
    setNames({});
    if (!region || !key) { onResolved?.(null); return; }
    const controller = new AbortController();
    const resolve = async () => {
      const entries: CatalogEntry[] = [];
      const values = key.split(',').map(Number);
      for (let index = 0; index < values.length; index += 100) {
        const result = await queryChaldeaCatalog({ kind, region, ids: values.slice(index, index + 100), limit: 100 }, controller.signal);
        entries.push(...result.entries);
      }
      if (!controller.signal.aborted) {
        setNames(Object.fromEntries(entries.map(e => [e.id, e.name])));
        onResolved?.(entries[0] ?? null);
      }
    };
    void resolve().catch(() => { if (!controller.signal.aborted) onResolved?.(null); });
    return () => controller.abort();
  }, [key, kind, region, onResolved]);
  return <span className="text-sm text-text-secondary break-words">
    {ids.map(id => names[id] ?? t('catalog.unresolved', { id })).join('、') || t('catalog.none')}
  </span>;
}

export function ChaldeaBattleSettings({ data, onChanged }: { data: FgaConfig; onChanged(changes: FgaConfig): void }) {
  const { t } = useTranslation('fgaa');
  const android = '__FGAA_ANDROID__' in window;
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const state = readChaldeaConfig(data);
  const partyEditorState = readPartyEditorConfig(data);
  const runtimeGuard = evaluatePartyEditorRuntimeGuard(data);
  const [picker, setPicker] = useState<CatalogKind | null>(null);
  const [questEntry, setQuestEntry] = useState<CatalogEntry | null>(null);
  const [formationOpen, setFormationOpen] = useState(false);
  const regionSelectRef = useRef<HTMLSelectElement>(null);
  const displaySession = useRef<Promise<() => Promise<void>> | null>(null);
  const closeFormation = () => {
    setFormationOpen(false);
    const pending = displaySession.current; displaySession.current = null;
    void pending?.then(release => release());
  };
  useEffect(() => () => { void displaySession.current?.then(release => release()); }, []);
  if (state.kind === 'invalid' || state.kind === 'unsupported') return <section className="fga-config-card p-5" aria-label={t('catalog.title')}>
    <h2>{t('catalog.title')}</h2><p role="alert">{t('catalog.unsupportedConfig')}</p>
  </section>;
  const config = state.kind === 'ready' ? state.value : null;
  const fallbackRegion: ChaldeaRegion =
    chaldeaRegionForFga(String(data.battle_config_server ?? '')) ??
    ((resolveActiveProfileScope({ instances, activeInstanceId }).detectedRegion.toLowerCase() || 'cn') as ChaldeaRegion);
  // Untouched legacy configs (no fgaa_chaldea block yet) inherit the configured game server (default CN);
  // if the user explicitly cleared region to null, respect null and guide them with a toast on click.
  const region: ChaldeaRegion | null = state.kind === 'absent' ? fallbackRegion : (config?.region ?? null);
  const ids = (kind: CatalogKind): number[] => kind === 'item' ? config?.itemIds ?? []
    : kind === 'servant' ? config?.support?.servantIds ?? []
    : kind === 'craftEssence' ? config?.support?.craftEssenceIds ?? []
    : kind === 'quest' && config?.quest ? [config.quest.id] : [];
  const apply = (kind: CatalogKind, values: number[], dataVersion: number) => {
    onChanged(editChaldeaConfig(data, draft => {
      draft.dataVersion = dataVersion;
      if (kind === 'item') draft.itemIds = values;
      if (kind === 'servant' || kind === 'craftEssence') {
        draft.support ??= { servantIds: [], craftEssenceIds: [] };
        draft.support[kind === 'servant' ? 'servantIds' : 'craftEssenceIds'] = values;
      }
      if (kind === 'quest') draft.quest = values.length ? { id: values[0], phase: null } : null;
    }));
    setPicker(null);
  };
  const missing = [
    ...missingChaldeaBindings('materials', config?.itemIds ?? []),
    ...missingChaldeaBindings('servants', config?.support?.servantIds ?? []),
    ...missingChaldeaBindings('craftEssences', config?.support?.craftEssenceIds ?? []),
  ];
  return <section className="fga-config-card p-4 space-y-3.5" aria-label={t('catalog.title')}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && region && !picker) {
        event.preventDefault(); setPicker('item');
      }
    }}>
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-sm font-semibold text-text-primary">{t('catalog.title')}</h2>
      <label className="flex items-center gap-2 text-xs text-text-secondary">
        <span>{t('catalog.region')}</span>
        <select ref={regionSelectRef} aria-label={t('catalog.region')} className={`${settingsSelectClass} min-h-[34px] py-1 text-xs`} value={region ?? ''}
          onChange={event => onChanged(editChaldeaConfig(data, draft => { draft.region = event.target.value ? event.target.value as ChaldeaRegion : null; if (draft.quest) delete draft.quest.enemyHash; }))}>
          <option value="">{t('catalog.chooseRegion')}</option>
          {chaldeaRegions.map(value => <option key={value} value={value}>{t(`catalog.regions.${value}`)}</option>)}
        </select>
      </label>
    </div>
    <button
      type="button"
      disabled={partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported'}
      className="flex w-full items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent/10 px-4 py-3 text-sm font-semibold text-accent transition-colors enabled:hover:bg-accent/15 disabled:opacity-45"
      onClick={() => {
        if (!region) {
          toast.info(
            t('catalog.selectRegionFirstToast', {
              region: t(`catalog.regions.${fallbackRegion}`),
            }),
          );
          regionSelectRef.current?.focus();
          return;
        }
        displaySession.current = enterSkillDisplay(); setFormationOpen(true);
      }}
    >
      <span className="inline-flex items-center gap-2">
        <Users size={16} aria-hidden="true" />
        {t('formation.open')}
      </span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>
    {(partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported') && (
      <p role="alert" className="text-xs text-error">{t('formation.supportFilter.unsupportedPartyEditor')}</p>
    )}
    {partyEditorState.kind === 'ready' && runtimeGuard.blocked && (
      <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">{t('formation.supportFilter.runtimeUnsupported')}</p>
    )}
    {partyEditorState.kind === 'ready' && !runtimeGuard.blocked && runtimeGuard.hostRuntimeReady && (
      <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">{t('formation.workspace.check.hostRuntimeReady')}</p>
    )}
    {formationOpen && region && <FormationEditor
      initial={config?.formation ?? null}
      initialPartyEditor={partyEditorState.kind === 'ready' ? partyEditorState.value : null}
      legacyConfig={data}
      region={region}
      onClose={closeFormation}
      onSave={(value, version, nextPartyEditor, nextSkillCommand) => {
        let updated = editChaldeaConfig(data, draft => {
          draft.region ??= region;
          draft.formation = value;
          if (version !== undefined) draft.dataVersion = version;
        });
        if (nextSkillCommand !== undefined && nextSkillCommand !== String(data.autoskill_cmd ?? '')) {
          updated = { ...updated, autoskill_cmd: nextSkillCommand };
        }
        if (nextPartyEditor === null) {
          if (partyEditorConfigKey in updated) {
            const cleaned = structuredClone(updated);
            delete cleaned[partyEditorConfigKey];
            updated = cleaned;
          }
        } else if (nextPartyEditor !== undefined) {
          updated = editPartyEditorConfig(
            updated,
            (draft) => {
              Object.assign(draft, structuredClone(nextPartyEditor));
            },
            { supportSlot: value?.supportSlot ?? 2, pruneIfDefault: false },
          );
        }
        onChanged(updated);
        closeFormation();
      }} />}
    {!android && (
      <div className="grid grid-cols-2 gap-2.5">
        {(['item', 'servant', 'craftEssence', 'quest'] as const).map(kind => (
          <button
            key={kind}
            type="button"
            disabled={!region}
            onClick={() => setPicker(kind)}
            aria-label={t('catalog.choose', { kind: t(`catalog.kinds.${kind}`) })}
            className="flex flex-col items-start gap-1 rounded-xl border border-border bg-bg-primary p-3 text-left transition-colors enabled:hover:border-accent/50 enabled:hover:bg-bg-hover/40 disabled:opacity-50"
          >
            <span className="flex w-full items-center justify-between gap-1 text-xs font-semibold text-accent">
              <span>{t(`catalog.kinds.${kind}`)}</span>
              <ChevronRight size={13} className="shrink-0 opacity-70" aria-hidden="true" />
            </span>
            <SelectionSummary kind={kind} ids={ids(kind)} region={region} onResolved={kind === 'quest' ? setQuestEntry : undefined} />
          </button>
        ))}
      </div>
    )}
    {config?.quest && <label className="flex items-center justify-between gap-3 text-xs font-medium text-text-secondary">
      {t('catalog.phase')}
      <select aria-label={t('catalog.phase')} className={`${settingsSelectClass} min-h-[34px] py-1 text-xs`} value={config.quest.phase ?? ''}
        onChange={event => onChanged(editChaldeaConfig(data, draft => {
          if (draft.quest) { draft.quest.phase = event.target.value ? Number(event.target.value) : null; delete draft.quest.enemyHash; }
        }))}>
        <option value="">{t('catalog.choosePhase')}</option>
        {[...new Set([...(questEntry?.id === config.quest.id ? questEntry.phases ?? [] : []), ...(config.quest.phase ? [config.quest.phase] : [])])]
          .map(phase => <option key={phase} value={phase}>{phase}</option>)}
      </select>
    </label>}
    {region && config?.quest?.phase && <QuestVariantSettings key={`${region}:${config.quest.id}:${config.quest.phase}`}
      region={region} questId={config.quest.id} phase={config.quest.phase} value={config.quest.enemyHash}
      onChange={value => onChanged(editChaldeaConfig(data, draft => {
        if (draft.quest) { if (value) draft.quest.enemyHash = value; else delete draft.quest.enemyHash; }
      }))} />}
    {!android && (config?.itemIds !== undefined || config?.support !== undefined ? <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-text-muted">
      <p>{t('catalog.newReferencesActive')}</p>
      <button type="button" className="font-medium text-accent hover:underline" onClick={() => onChanged(editChaldeaConfig(data, draft => { delete draft.itemIds; delete draft.support; }))}>
        {t('catalog.useLegacy')}
      </button>
    </div> : <p className="pt-0.5 text-xs text-text-muted">{t('catalog.legacyReferencesActive')}</p>)}
    {missing.length > 0 && <p role="alert" className="text-xs text-error">{t('catalog.missingBindings', { ids: missing.join(', ') })}</p>}
    {picker && region && <CatalogPicker key={`${picker}:${region}`} kind={picker} region={region} selected={ids(picker)}
      multiple={picker !== 'quest'} onClose={() => setPicker(null)} onApply={(values, version) => apply(picker, values, version)} />}
  </section>;
}
