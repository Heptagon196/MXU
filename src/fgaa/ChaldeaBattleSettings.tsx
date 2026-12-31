import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, ChevronRight, MapPinned, Plus, Shirt, Users, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import { resolveActiveProfileScope } from './ai/profileScopeResolver';
import type { FgaConfig } from './battleLibrary';
import { CatalogPicker } from './CatalogPicker';
import { useChaldeaDataStore } from './chaldea/chaldeaDataStore';
import { pickLocalizedEntityName, rarityFrameClass } from './chaldea/wikiHelpers';
import { FgoAssetImage } from './FgoAssetImage';
import { FormationEditor, type FormationMemberTab } from './FormationEditor';
import { QuestVariantSettings } from './QuestVariantSettings';
import { enterSkillDisplay } from './skillDisplay';
import { queryChaldeaCatalog, type CatalogEntry, type CatalogKind } from './chaldeaCatalog';
import {
  chaldeaRegionForFga,
  readChaldeaConfig,
  editChaldeaConfig,
  type ChaldeaRegion,
} from './chaldeaConfig';
import {
  editPartyEditorConfig,
  evaluatePartyEditorRuntimeGuard,
  partyEditorConfigKey,
  readPartyEditorConfig,
} from './partyEditorConfig';

export function SelectionSummary({
  kind,
  ids,
  region,
  onResolved,
}: {
  kind: CatalogKind;
  ids: number[];
  region: ChaldeaRegion | null;
  onResolved?: (entry: CatalogEntry | null) => void;
}) {
  const { t } = useTranslation('fgaa');
  const [names, setNames] = useState<Record<number, string>>({});
  const key = ids.join(',');
  useEffect(() => {
    setNames({});
    if (!region || !key) {
      onResolved?.(null);
      return;
    }
    const controller = new AbortController();
    const resolve = async () => {
      const entries: CatalogEntry[] = [];
      const values = key.split(',').map(Number);
      for (let index = 0; index < values.length; index += 100) {
        const result = await queryChaldeaCatalog(
          { kind, region, ids: values.slice(index, index + 100), limit: 100 },
          controller.signal,
        );
        entries.push(...result.entries);
      }
      if (!controller.signal.aborted) {
        setNames(Object.fromEntries(entries.map((e) => [e.id, e.name])));
        onResolved?.(entries[0] ?? null);
      }
    };
    void resolve().catch(() => {
      if (!controller.signal.aborted) onResolved?.(null);
    });
    return () => controller.abort();
  }, [key, kind, region, onResolved]);
  return (
    <span className="text-sm text-text-secondary break-words">
      {ids.map((id) => names[id] ?? t('catalog.unresolved', { id })).join('、') || t('catalog.none')}
    </span>
  );
}

export interface FormationOpenRequest {
  seq: number;
  slotIndex?: number;
  tab?: FormationMemberTab;
}

export function ChaldeaBattleSettings({
  data,
  onChanged,
  effectiveRegion,
  onFocusServer,
  openFormationRequest,
  stepNumber,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
  effectiveRegion?: ChaldeaRegion | null;
  onFocusServer?: () => void;
  openFormationRequest?: FormationOpenRequest | null;
  stepNumber?: number;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const state = readChaldeaConfig(data);
  const partyEditorState = readPartyEditorConfig(data);
  const runtimeGuard = evaluatePartyEditorRuntimeGuard(data);
  const [questPickerOpen, setQuestPickerOpen] = useState(false);
  const [questEntry, setQuestEntry] = useState<CatalogEntry | null>(null);
  const [formationOpen, setFormationOpen] = useState(false);
  const [initialMemberTarget, setInitialMemberTarget] = useState<{
    slotIndex?: number;
    tab?: FormationMemberTab;
  } | null>(null);
  const lastHandledRequestSeq = useRef(0);
  const displaySession = useRef<Promise<() => Promise<void>> | null>(null);

  const closeFormation = () => {
    setFormationOpen(false);
    setInitialMemberTarget(null);
    const pending = displaySession.current;
    displaySession.current = null;
    void pending?.then((release) => release());
  };

  useEffect(() => () => {
    void displaySession.current?.then((release) => release());
  }, []);

  const config = state.kind === 'ready' ? state.value : null;
  const fallbackRegion: ChaldeaRegion =
    chaldeaRegionForFga(String(data.battle_config_server ?? '')) ??
    ((resolveActiveProfileScope({ instances, activeInstanceId }).detectedRegion.toLowerCase() ||
      'cn') as ChaldeaRegion);
  const resolvedRegion: ChaldeaRegion | null =
    effectiveRegion !== undefined
      ? effectiveRegion
      : state.kind === 'absent'
        ? fallbackRegion
        : (config?.region ?? chaldeaRegionForFga(String(data.battle_config_server ?? '')) ?? null);

  const servantLookup = useMemo(() => {
    const map = new Map<number, { name: string; icon?: string; rarity: number }>();
    if (!wikiIndex) return map;
    for (const s of wikiIndex.servants) {
      map.set(s.id, {
        name: pickLocalizedEntityName(s, i18n.language),
        icon: s.icon ?? undefined,
        rarity: s.rarity,
      });
    }
    return map;
  }, [wikiIndex, i18n.language]);

  const ceLookup = useMemo(() => {
    const map = new Map<number, { name: string; icon?: string }>();
    if (!wikiIndex) return map;
    for (const c of wikiIndex.craftEssences) {
      map.set(c.id, {
        name: pickLocalizedEntityName(c, i18n.language),
        icon: c.icon ?? undefined,
      });
    }
    return map;
  }, [wikiIndex, i18n.language]);

  const mcLookup = useMemo(() => {
    const map = new Map<number, { name: string; icon?: string }>();
    if (!wikiIndex) return map;
    for (const m of wikiIndex.mysticCodes) {
      map.set(m.id, {
        name: pickLocalizedEntityName(m, i18n.language),
        icon: (m.masterFaceFemale || m.icon) ?? undefined,
      });
    }
    return map;
  }, [wikiIndex, i18n.language]);

  const launchFormation = (memberTarget: { slotIndex?: number; tab?: FormationMemberTab } | null) => {
    if (partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported') return;
    if (!resolvedRegion) {
      toast.info(
        t('catalog.selectRegionFirstToast', {
          region: t(`catalog.regions.${fallbackRegion}`),
        }),
      );
      onFocusServer?.();
      return;
    }
    setInitialMemberTarget(memberTarget);
    displaySession.current = enterSkillDisplay();
    setFormationOpen(true);
  };

  useEffect(() => {
    if (!openFormationRequest || openFormationRequest.seq === lastHandledRequestSeq.current) return;
    lastHandledRequestSeq.current = openFormationRequest.seq;
    launchFormation({
      slotIndex: openFormationRequest.slotIndex,
      tab: openFormationRequest.tab,
    });
  }, [openFormationRequest]);

  if (state.kind === 'invalid' || state.kind === 'unsupported') {
    return (
      <section className="fga-config-card p-5" aria-label={t('battleDetail.formationAndQuestTitle')}>
        <h2 className="text-sm font-semibold text-text-primary">
          {t('battleDetail.formationAndQuestTitle')}
        </h2>
        <p role="alert" className="mt-2 text-xs text-error">
          {t('catalog.unsupportedConfig')}
        </p>
      </section>
    );
  }

  const questIds = config?.quest ? [config.quest.id] : [];
  const formation = config?.formation ?? null;
  const slots = formation?.slots ?? Array.from({ length: 6 }, () => null);
  const supportSlot = formation?.supportSlot ?? 2;
  const configuredSlotCount = slots.filter(
    (slot) => slot && typeof slot.svtId === 'number' && slot.svtId > 0,
  ).length;
  const mysticCodeId = formation?.mysticCode?.id ?? null;
  const mysticCodeMeta = mysticCodeId ? mcLookup.get(mysticCodeId) : null;
  const formationDisabled =
    partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported';

  const applyQuest = (values: number[], dataVersion: number) => {
    onChanged(
      editChaldeaConfig(data, (draft) => {
        draft.region ??= resolvedRegion;
        draft.dataVersion = dataVersion;
        draft.quest = values.length ? { id: values[0], phase: null } : null;
      }),
    );
    setQuestPickerOpen(false);
  };

  return (
    <section
      className="fga-config-card p-4 space-y-3.5"
      aria-label={t('battleDetail.formationAndQuestTitle')}
      data-testid="chaldea-battle-settings"
    >
      {/* Header: Step Badge + Title + Status Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {stepNumber !== undefined && (
            <span
              aria-hidden="true"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 font-mono text-[11px] font-bold text-accent"
            >
              {stepNumber}
            </span>
          )}
          <h2 className="text-sm font-semibold text-text-primary">
            {t('battleDetail.formationAndQuestTitle')}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {configuredSlotCount > 0 && (
            <span className="inline-flex items-center rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
              {t('battleDetail.formationConfiguredCount', { count: configuredSlotCount })}
            </span>
          )}
          {partyEditorState.kind === 'ready' && !runtimeGuard.blocked && runtimeGuard.hostRuntimeReady && (
            <span
              role="status"
              className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
            >
              <CheckCircle2 size={11} aria-hidden="true" />
              <span>{t('formation.workspace.check.hostRuntimeReady')}</span>
            </span>
          )}
        </div>
      </div>

      {/* 6-Slot Visual Formation Preview Strip */}
      <div className="space-y-2.5" data-testid="chaldea-formation-preview">
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
          {slots.map((slot, idx) => {
            const isSupport = idx === supportSlot;
            const svtId = slot?.svtId ?? null;
            const ceId = slot?.ceId ?? null;
            const svtMeta = svtId ? servantLookup.get(svtId) : null;
            const ceMeta = ceId ? ceLookup.get(ceId) : null;
            const hasSvt = typeof svtId === 'number' && svtId > 0;
            const svtLabel = svtMeta?.name || (hasSvt ? `#${svtId}` : `${idx + 1}`);
            return (
              <button
                key={idx}
                type="button"
                disabled={formationDisabled}
                onClick={() => launchFormation({ slotIndex: idx })}
                className={`group relative flex min-h-[78px] flex-col items-center justify-center rounded-xl border p-1.5 text-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-45 ${
                  hasSvt
                    ? isSupport
                      ? 'border-accent/45 bg-accent/8 hover:border-accent hover:bg-accent/12'
                      : 'border-border/80 bg-bg-primary/90 hover:border-accent/50 hover:bg-bg-hover/60'
                    : 'border-dashed border-border/80 bg-bg-primary/45 hover:border-accent/45 hover:bg-bg-hover/40'
                }`}
              >
                {isSupport && (
                  <span className="absolute right-1 top-1 z-10 rounded bg-accent px-1 py-0.2 text-[9px] font-bold leading-tight text-on-accent">
                    {t('battleDetail.formationSupportTag')}
                  </span>
                )}
                {hasSvt ? (
                  <>
                    <div className="relative h-10 w-10 shrink-0">
                      <FgoAssetImage
                        src={svtMeta?.icon}
                        alt={svtLabel}
                        className={`h-10 w-10 rounded-lg border-2 object-cover ${rarityFrameClass(svtMeta?.rarity ?? 4)}`}
                        fallback={
                          <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-border bg-bg-secondary font-mono text-[10px] font-bold text-text-secondary">
                            {idx + 1}
                          </div>
                        }
                      />
                      {ceId && (
                        <div
                          title={ceMeta?.name}
                          className="absolute -bottom-1 -right-1 h-4 w-4 overflow-hidden rounded border border-border bg-bg-primary shadow-xs"
                        >
                          {ceMeta?.icon ? (
                            <FgoAssetImage
                              src={ceMeta.icon}
                              alt={ceMeta.name}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <span className="flex h-full w-full items-center justify-center text-[8px] font-bold text-accent">
                              CE
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <span className="mt-1 line-clamp-1 w-full text-[10px] font-medium text-text-primary group-hover:text-accent">
                      {svtLabel}
                    </span>
                  </>
                ) : (
                  <>
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-bg-tertiary/70 text-text-muted group-hover:text-accent">
                      <Plus size={14} aria-hidden="true" />
                    </div>
                    <span className="mt-1 font-mono text-[10px] text-text-muted">
                      {idx < 3 ? `P${idx + 1}` : `B${idx - 2}`}
                    </span>
                  </>
                )}
              </button>
            );
          })}
        </div>

        {/* Formation Editor Primary CTA + Mystic Code Summary */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={formationDisabled}
            className="flex min-h-[42px] flex-1 items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent/10 px-3.5 py-2 text-xs font-semibold text-accent transition-colors enabled:hover:bg-accent/16 disabled:opacity-45"
            onClick={() => launchFormation(null)}
          >
            <span className="inline-flex items-center gap-2">
              <Users size={15} aria-hidden="true" />
              <span>{t('formation.open')}</span>
            </span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>

          {mysticCodeId && (
            <button
              type="button"
              disabled={formationDisabled}
              onClick={() => launchFormation(null)}
              className="inline-flex min-h-[42px] max-w-[200px] items-center gap-2 rounded-xl border border-border/80 bg-bg-primary/80 px-2.5 py-1.5 text-left text-xs transition hover:border-accent/45 hover:bg-bg-hover/50"
            >
              {mysticCodeMeta?.icon ? (
                <FgoAssetImage
                  src={mysticCodeMeta.icon}
                  alt={mysticCodeMeta.name}
                  className="h-6 w-6 shrink-0 rounded-md object-cover"
                />
              ) : (
                <Shirt size={14} className="shrink-0 text-text-secondary" aria-hidden="true" />
              )}
              <span className="min-w-0 truncate font-medium text-text-primary">
                {mysticCodeMeta?.name || `${t('battleDetail.formationMysticCodeLabel')} #${mysticCodeId}`}
              </span>
            </button>
          )}
        </div>
      </div>

      {(partyEditorState.kind === 'invalid' || partyEditorState.kind === 'unsupported') && (
        <p role="alert" className="text-xs text-error">
          {t('formation.supportFilter.unsupportedPartyEditor')}
        </p>
      )}
      {partyEditorState.kind === 'ready' && runtimeGuard.blocked && (
        <p
          role="alert"
          className="flex items-center gap-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
          <span>{t('formation.supportFilter.runtimeUnsupported')}</span>
        </p>
      )}

      {/* Target Quest Picker (Always visible on Desktop & Android) */}
      <div className="space-y-2.5 border-t border-border/60 pt-3">
        <button
          type="button"
          data-testid="chaldea-quest-picker-btn"
          disabled={!resolvedRegion}
          onClick={() => setQuestPickerOpen(true)}
          aria-label={t('catalog.choose', { kind: t('catalog.kinds.quest') })}
          className="flex min-h-[48px] w-full flex-col items-start gap-1 rounded-xl border border-border/80 bg-bg-primary/80 p-3 text-left transition-colors enabled:hover:border-accent/50 enabled:hover:bg-bg-hover/40 disabled:opacity-50"
        >
          <span className="flex w-full items-center justify-between gap-2 text-xs font-semibold text-accent">
            <span className="inline-flex items-center gap-1.5">
              <MapPinned size={13} aria-hidden="true" />
              <span>{t('battleDetail.questLabel')}</span>
            </span>
            <ChevronRight size={13} className="shrink-0 opacity-70" aria-hidden="true" />
          </span>
          <SelectionSummary
            kind="quest"
            ids={questIds}
            region={resolvedRegion}
            onResolved={setQuestEntry}
          />
        </button>

        {config?.quest && (
          <label className="flex items-center justify-between gap-3 rounded-xl bg-bg-tertiary/45 px-3 py-2 text-xs font-medium text-text-secondary">
            <span>{t('catalog.phase')}</span>
            <select
              aria-label={t('catalog.phase')}
              className={`${settingsSelectClass} min-h-[36px] py-1 text-xs`}
              value={config.quest.phase ?? ''}
              onChange={(event) =>
                onChanged(
                  editChaldeaConfig(data, (draft) => {
                    if (draft.quest) {
                      draft.quest.phase = event.target.value ? Number(event.target.value) : null;
                      delete draft.quest.enemyHash;
                    }
                  }),
                )
              }
            >
              <option value="">{t('catalog.choosePhase')}</option>
              {[
                ...new Set([
                  ...(questEntry?.id === config.quest.id ? questEntry.phases ?? [] : []),
                  ...(config.quest.phase ? [config.quest.phase] : []),
                ]),
              ].map((phase) => (
                <option key={phase} value={phase}>
                  {phase}
                </option>
              ))}
            </select>
          </label>
        )}

        {resolvedRegion && config?.quest?.phase && (
          <QuestVariantSettings
            key={`${resolvedRegion}:${config.quest.id}:${config.quest.phase}`}
            region={resolvedRegion}
            questId={config.quest.id}
            phase={config.quest.phase}
            value={config.quest.enemyHash}
            onChange={(value) =>
              onChanged(
                editChaldeaConfig(data, (draft) => {
                  if (draft.quest) {
                    if (value) draft.quest.enemyHash = value;
                    else delete draft.quest.enemyHash;
                  }
                }),
              )
            }
          />
        )}
      </div>

      {formationOpen && resolvedRegion && (
        <FormationEditor
          initial={config?.formation ?? null}
          initialPartyEditor={partyEditorState.kind === 'ready' ? partyEditorState.value : null}
          legacyConfig={data}
          region={resolvedRegion}
          initialOpenMember={initialMemberTarget}
          onClose={closeFormation}
          onSave={(value, version, nextPartyEditor, nextSkillCommand) => {
            let updated = editChaldeaConfig(data, (draft) => {
              draft.region ??= resolvedRegion;
              draft.formation = value;
              if (version !== undefined) draft.dataVersion = version;
            });
            if (
              nextSkillCommand !== undefined &&
              nextSkillCommand !== String(data.autoskill_cmd ?? '')
            ) {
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
          }}
        />
      )}

      {questPickerOpen && resolvedRegion && (
        <CatalogPicker
          key={`quest:${resolvedRegion}`}
          kind="quest"
          region={resolvedRegion}
          selected={questIds}
          multiple={false}
          onClose={() => setQuestPickerOpen(false)}
          onApply={(values, version) => applyQuest(values, version)}
        />
      )}
    </section>
  );
}
