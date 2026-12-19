import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FgaConfig } from './battleLibrary';
import { CatalogPicker } from './CatalogPicker';
import { FormationEditor } from './FormationEditor';
import { QuestVariantSettings } from './QuestVariantSettings';
import { enterSkillDisplay } from './skillDisplay';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind } from './chaldeaCatalog';
import { chaldeaRegions, readChaldeaConfig, editChaldeaConfig, missingChaldeaBindings, type ChaldeaRegion } from './chaldeaConfig';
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
  const state = readChaldeaConfig(data);
  const partyEditorState = readPartyEditorConfig(data);
  const runtimeGuard = evaluatePartyEditorRuntimeGuard(data);
  const [picker, setPicker] = useState<CatalogKind | null>(null);
  const [questEntry, setQuestEntry] = useState<CatalogEntry | null>(null);
  const [formationOpen, setFormationOpen] = useState(false);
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
  const region = config?.region ?? null;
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
  return <section className="fga-config-card p-5 space-y-4" aria-label={t('catalog.title')}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && region && !picker) {
        event.preventDefault(); setPicker('item');
      }
    }}>
    <h2 className="font-semibold">{t('catalog.title')}</h2>
    <label className="flex items-center justify-between gap-3">
      {t('catalog.region')}
      <select aria-label={t('catalog.region')} className="rounded-lg bg-bg-secondary p-2" value={region ?? ''}
        onChange={event => onChanged(editChaldeaConfig(data, draft => { draft.region = event.target.value ? event.target.value as ChaldeaRegion : null; if (draft.quest) delete draft.quest.enemyHash; }))}>
        <option value="">{t('catalog.chooseRegion')}</option>
        {chaldeaRegions.map(value => <option key={value} value={value}>{t(`catalog.regions.${value}`)}</option>)}
      </select>
    </label>
    <button disabled={!region || partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported'} className="rounded-lg bg-bg-secondary p-3 text-accent disabled:opacity-50" onClick={() => {
      displaySession.current = enterSkillDisplay(); setFormationOpen(true);
    }}>{t('formation.open')}</button>
    {(partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported') && (
      <p role="alert" className="text-sm text-red-600">{t('formation.supportFilter.unsupportedPartyEditor')}</p>
    )}
    {partyEditorState.kind === 'ready' && runtimeGuard.blocked && (
      <p role="alert" className="text-sm text-amber-600">{t('formation.supportFilter.runtimeUnsupported')}</p>
    )}
    {partyEditorState.kind === 'ready' && !runtimeGuard.blocked && runtimeGuard.hostRuntimeReady && (
      <p role="status" className="text-sm text-emerald-600">{t('formation.workspace.check.hostRuntimeReady')}</p>
    )}
    {formationOpen && region && <FormationEditor
      initial={config?.formation ?? null}
      initialPartyEditor={partyEditorState.kind === 'ready' ? partyEditorState.value : null}
      legacyConfig={data}
      region={region}
      onClose={closeFormation}
      onSave={(value, version, nextPartyEditor, nextSkillCommand) => {
        let updated = editChaldeaConfig(data, draft => {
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
            { supportSlot: value?.supportSlot ?? 2, pruneIfDefault: true },
          );
        }
        onChanged(updated);
        closeFormation();
      }} />}
    <div className="grid gap-3 sm:grid-cols-2">
      {(['item', 'servant', 'craftEssence', 'quest'] as const).map(kind => <div key={kind} className="rounded-lg bg-bg-secondary p-3 space-y-2">
        <button className="text-accent font-medium disabled:opacity-50" disabled={!region}
          onClick={() => setPicker(kind)} aria-label={t('catalog.choose', { kind: t(`catalog.kinds.${kind}`) })}>
          {t(`catalog.kinds.${kind}`)}
        </button>
        <div><SelectionSummary kind={kind} ids={ids(kind)} region={region} onResolved={kind === 'quest' ? setQuestEntry : undefined} /></div>
      </div>)}
    </div>
    {config?.quest && <label className="flex items-center justify-between gap-3">
      {t('catalog.phase')}
      <select aria-label={t('catalog.phase')} className="rounded-lg bg-bg-secondary p-2" value={config.quest.phase ?? ''}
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
    {config?.itemIds !== undefined || config?.support !== undefined ? <div className="space-y-2 text-sm text-text-secondary">
      <p>{t('catalog.newReferencesActive')}</p>
      <button className="text-accent" onClick={() => onChanged(editChaldeaConfig(data, draft => { delete draft.itemIds; delete draft.support; }))}>
        {t('catalog.useLegacy')}
      </button>
    </div> : <p className="text-sm text-text-secondary">{t('catalog.legacyReferencesActive')}</p>}
    {missing.length > 0 && <p role="alert" className="text-sm text-red-600">{t('catalog.missingBindings', { ids: missing.join(', ') })}</p>}
    {picker && region && <CatalogPicker key={`${picker}:${region}`} kind={picker} region={region} selected={ids(picker)}
      multiple={picker !== 'quest'} onClose={() => setPicker(null)} onApply={(values, version) => apply(picker, values, version)} />}
  </section>;
}
