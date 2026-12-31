import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  BellPlus,
  BookmarkPlus,
  CalendarClock,
  Check,
  ChevronRight,
  Clock,
  FlaskConical,
  Layers,
  Loader2,
  Maximize2,
  Package,
  Shirt,
  Swords,
  UserRound,
  Users,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import type { FgaConfig } from '../battleLibrary';
import { useBattleStore } from '../battleStore';
import { queryChaldeaCatalog, type CatalogQuery, type CatalogResult } from '../chaldeaCatalog';
import {
  chaldeaConfigKey,
  chaldeaRegions,
  readChaldeaConfig,
  type ChaldeaRegion,
} from '../chaldeaConfig';
import { FgoAssetImage } from '../FgoAssetImage';
import type { Formation } from '../formation';
import {
  useChaldeaDataStore,
  type WikiCeSummary,
  type WikiIndexSection,
  type WikiMysticCodeSummary,
  type WikiServantSummary,
} from '../chaldea/chaldeaDataStore';
import { pickLocalizedEntityName } from '../chaldea/wikiHelpers';
import { useBattleSessionStore } from '../laplace/useBattleSessionStore';
import type { BattleQuestRef } from '../laplace/types';
import { useShellNavigationStore } from '../shellNavigationStore';
import { resolveActiveProfileScope } from './profileScopeResolver';
import {
  PARTY_WIDGET_CATALOG_TIMEOUT_MS,
  appendUniqueReminderPolicy,
  buildBattleDraftFromPartyWidget,
  buildReminderSchedulePolicy,
  isReminderAlreadyScheduled,
  resolvePartyWidgetQuestRefCore,
  type AiMaterialsWidgetData,
  type AiPartyWidgetData,
  type AiReminderItem,
  type AiRemindersWidgetData,
  type AiRichWidgetData,
  type AiRichWidgetKind,
} from './aiRichWidgetsCore';
import { CompactMaterialRow, MaterialListModal } from './MaterialStripWidget';
import { resolveAndSortMaterialsByRarity } from './materialStripCore';

function normalizeEntityLookup(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[〔〕【】\[\]（）()「」『』·・･\s\-_:：]/g, '');
}

function matchesEntityName(
  entry: {
    nameCn?: string;
    nameTw?: string;
    nameJp?: string;
    nameEn?: string;
    nameKr?: string;
    aliases?: string[];
  },
  query: string | undefined,
): boolean {
  if (!query) return false;
  const needle = normalizeEntityLookup(query);
  if (!needle) return false;
  const candidates = [
    entry.nameCn,
    entry.nameTw,
    entry.nameJp,
    entry.nameEn,
    entry.nameKr,
    ...(entry.aliases ?? []),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && normalizeEntityLookup(candidate) === needle) {
      return true;
    }
  }
  return false;
}

function useEnsureWikiSections(sections: readonly WikiIndexSection[]) {
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const chaldeaStatusReady = useChaldeaDataStore((s) => s.status.ready);
  const loadedSections = useChaldeaDataStore((s) => s.loadedSections);
  const ensureSection = useChaldeaDataStore((s) => s.ensureSection);
  const refreshIndex = useChaldeaDataStore((s) => s.refreshIndex);

  useEffect(() => {
    if (!wikiIndex) {
      if (chaldeaStatusReady) {
        void refreshIndex().catch(() => {});
      }
      return;
    }
    for (const sec of sections) {
      if (!loadedSections[sec]) {
        void ensureSection(sec).catch(() => {});
      }
    }
  }, [sections, wikiIndex, chaldeaStatusReady, loadedSections, ensureSection, refreshIndex]);

  return wikiIndex;
}

const PARTY_SECTIONS: readonly WikiIndexSection[] = ['core', 'craftEssences', 'misc'];
const ITEM_SECTIONS: readonly WikiIndexSection[] = ['items'];

export interface PartyWidgetLaplaceHandoff {
  region: ChaldeaRegion;
  draft: FgaConfig;
  formation: Formation | null;
  questRef: BattleQuestRef | null;
  hasServants: boolean;
  needsQuest: boolean;
  title: string;
}

export { PARTY_WIDGET_CATALOG_TIMEOUT_MS };

export async function resolvePartyWidgetQuestRef(
  data: Pick<AiPartyWidgetData, 'questId' | 'questName'>,
  region: ChaldeaRegion,
  catalogQuery: (
    query: CatalogQuery,
    signal?: AbortSignal,
  ) => Promise<CatalogResult> = queryChaldeaCatalog,
  timeoutMs: number = PARTY_WIDGET_CATALOG_TIMEOUT_MS,
): Promise<BattleQuestRef | null> {
  return resolvePartyWidgetQuestRefCore(data, region, catalogQuery, timeoutMs);
}

export function buildLaplaceHandoffFromPartyWidget(
  data: AiPartyWidgetData,
  options: {
    region: ChaldeaRegion;
    resolvedSlots?: ReadonlyArray<{ servantId?: number | null; ceId?: number | null }>;
    resolvedMysticCodeId?: number | null;
    questRef?: BattleQuestRef | null;
  },
): PartyWidgetLaplaceHandoff {
  const draft = buildBattleDraftFromPartyWidget(data, {
    region: options.region,
    resolvedSlots: options.resolvedSlots,
    resolvedMysticCodeId: options.resolvedMysticCodeId,
    draftNamePrefix: '',
  });

  const questRef = options.questRef ?? null;
  if (questRef) {
    const existingChaldea: Record<string, unknown> =
      draft[chaldeaConfigKey] && typeof draft[chaldeaConfigKey] === 'object'
        ? { ...(draft[chaldeaConfigKey] as Record<string, unknown>) }
        : { version: 1, region: options.region };
    existingChaldea.quest = {
      id: questRef.questId,
      phase: questRef.phase,
      ...(questRef.enemyHash ? { enemyHash: questRef.enemyHash } : {}),
    };
    draft[chaldeaConfigKey] = existingChaldea as FgaConfig[string];
  }

  const parsed = readChaldeaConfig(draft);
  const formation = parsed.kind === 'ready' ? (parsed.value.formation ?? null) : null;
  const hasServants = Boolean(
    formation?.slots.some((slot) => typeof slot?.svtId === 'number' && slot.svtId > 0),
  );

  return {
    region: options.region,
    draft,
    formation,
    questRef,
    hasServants,
    needsQuest: hasServants && !questRef,
    title: data.title,
  };
}

export function applyPartyWidgetHandoffToBattleSession(handoff: PartyWidgetLaplaceHandoff): void {
  const prev = useBattleSessionStore.getState();
  if (prev.active || prev.sessionId) {
    void prev.dispose().catch(() => {});
  }
  useBattleSessionStore.setState({
    sessionId: null,
    active: false,
    busy: false,
    error: null,
    inputFingerprint: null,
    region: handoff.region,
    configuration: handoff.draft,
    formation: handoff.formation,
    questRef: handoff.questRef,
    bundle: null,
    snapshot: null,
    trace: [],
    traceLength: 0,
    exportData: null,
    replayLogs: [],
    replayWarnings: [],
    convertedPlan: null,
    counterexampleHighlight: null,
  });
}

function PartyPreviewWidget({ data }: { data: AiPartyWidgetData }) {
  const { t, i18n } = useTranslation('fgaa');
  const displayLang = i18n.language;
  const wikiIndex = useEnsureWikiSections(PARTY_SECTIONS);
  const navigateToWikiTarget = useShellNavigationStore((s) => s.navigateToWikiTarget);
  const setPage = useShellNavigationStore((s) => s.setPage);
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);

  const [savedDraftName, setSavedDraftName] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [openingLaplace, setOpeningLaplace] = useState(false);

  const resolvedSlots = useMemo(() => {
    return data.slots.map((slot) => {
      let servant: WikiServantSummary | undefined;
      let ce: WikiCeSummary | undefined;
      if (wikiIndex) {
        servant =
          (slot.servantId !== undefined
            ? wikiIndex.servants.find((s) => s.id === slot.servantId)
            : undefined) ??
          wikiIndex.servants.find((s) => matchesEntityName(s, slot.servantName));
        if (slot.ceId !== undefined || slot.ceName) {
          ce =
            (slot.ceId !== undefined
              ? wikiIndex.craftEssences.find((c) => c.id === slot.ceId)
              : undefined) ??
            wikiIndex.craftEssences.find((c) => matchesEntityName(c, slot.ceName));
        }
      }
      return { slot, servant, ce };
    });
  }, [data.slots, wikiIndex]);

  const resolvedMc = useMemo<WikiMysticCodeSummary | undefined>(() => {
    if (!wikiIndex || (!data.mysticCode && data.mysticCodeId === undefined)) return undefined;
    return (
      (data.mysticCodeId !== undefined
        ? wikiIndex.mysticCodes.find((m) => m.id === data.mysticCodeId)
        : undefined) ??
      wikiIndex.mysticCodes.find((m) => matchesEntityName(m, data.mysticCode))
    );
  }, [wikiIndex, data.mysticCode, data.mysticCodeId]);

  const handleOpenLaplace = async () => {
    if (openingLaplace) return;
    setOpeningLaplace(true);
    try {
      const detected = resolveActiveProfileScope({
        instances,
        activeInstanceId,
      }).detectedRegion.toLowerCase();
      const fallbackWikiRegion = useChaldeaDataStore.getState().wikiRegion;
      const region: ChaldeaRegion = chaldeaRegions.includes(detected as ChaldeaRegion)
        ? (detected as ChaldeaRegion)
        : chaldeaRegions.includes(fallbackWikiRegion as ChaldeaRegion)
          ? (fallbackWikiRegion as ChaldeaRegion)
          : 'cn';

      const questRef = await resolvePartyWidgetQuestRef(data, region);
      const handoff = buildLaplaceHandoffFromPartyWidget(data, {
        region,
        resolvedSlots: resolvedSlots.map((r) => ({
          servantId: r.servant?.id ?? r.slot.servantId ?? null,
          ceId: r.ce?.id ?? r.slot.ceId ?? null,
        })),
        resolvedMysticCodeId: resolvedMc?.id ?? data.mysticCodeId ?? null,
        questRef,
      });

      applyPartyWidgetHandoffToBattleSession(handoff);
      navigateToWikiTarget({ route: 'laplace' });

      if (handoff.hasServants && handoff.questRef) {
        toast.success(
          t('ai.widgets.party.laplaceReadyToast', {
            title: data.title,
            quest: handoff.questRef.questName || `#${handoff.questRef.questId}`,
          }),
        );
      } else if (handoff.hasServants) {
        toast.info(t('ai.widgets.party.laplacePickQuestToast', { title: data.title }));
      } else {
        toast.info(t('ai.widgets.party.laplaceOpenedToast', { title: data.title }));
      }
    } finally {
      setOpeningLaplace(false);
    }
  };

  const handleSaveBattleDraft = async () => {
    if (savingDraft) return;
    const battleStore = useBattleStore.getState();
    if (battleStore.blocked) {
      toast.error(t('ai.widgets.party.battleStoreBlocked'));
      return;
    }

    setSavingDraft(true);
    try {
      const detected = resolveActiveProfileScope({
        instances,
        activeInstanceId,
      }).detectedRegion.toLowerCase();
      const region: ChaldeaRegion | null = chaldeaRegions.includes(detected as ChaldeaRegion)
        ? (detected as ChaldeaRegion)
        : null;

      const draft = buildBattleDraftFromPartyWidget(data, {
        region,
        resolvedSlots: resolvedSlots.map((r) => ({
          servantId: r.servant?.id ?? r.slot.servantId ?? null,
          ceId: r.ce?.id ?? r.slot.ceId ?? null,
        })),
        resolvedMysticCodeId: resolvedMc?.id ?? data.mysticCodeId ?? null,
        draftNamePrefix: t('ai.widgets.party.draftPrefix'),
      });

      battleStore.add(draft);
      await useBattleStore.getState().save();
      const finalName = String(draft.autoskill_name || data.title);
      setSavedDraftName(finalName);
      toast.success(t('ai.widgets.party.draftSavedToast', { name: finalName }));
    } catch {
      toast.error(t('ai.widgets.party.battleStoreBlocked'));
    } finally {
      setSavingDraft(false);
    }
  };

  return (
    <section
      data-testid="ai-rich-widget-party"
      className="my-2.5 min-w-0 overflow-hidden rounded-2xl border border-border bg-bg-secondary/95"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-bg-tertiary/40 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/12 text-accent">
            <Users className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4 className="m-0 truncate text-sm font-semibold text-text-primary">{data.title}</h4>
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                {t('ai.widgets.party.slotCount', { count: data.slots.length })}
              </span>
            </div>
            {data.questName && (
              <p className="m-0 mt-0.5 truncate text-xs text-text-secondary">
                {data.questName}
                {data.questId ? (
                  <span className="ml-1 font-mono text-[11px] text-text-muted">#{data.questId}</span>
                ) : null}
              </p>
            )}
          </div>
        </div>

        {(data.mysticCode || resolvedMc) && (
          <button
            type="button"
            onClick={() => {
              if (resolvedMc) {
                navigateToWikiTarget({
                  route: 'mysticCodes',
                  detail: { kind: 'mysticCode', id: resolvedMc.id },
                });
              } else if (data.mysticCode) {
                navigateToWikiTarget({ route: 'mysticCodes', search: data.mysticCode });
              }
            }}
            aria-label={t('ai.widgets.party.openMcAria', {
              name: resolvedMc ? pickLocalizedEntityName(resolvedMc, displayLang) : data.mysticCode,
            })}
            className="inline-flex min-h-[40px] max-w-full items-center gap-1.5 rounded-xl border border-border bg-bg-primary/90 px-2.5 py-1 text-xs font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <FgoAssetImage
              src={resolvedMc?.masterFaceFemale ?? resolvedMc?.icon}
              fallbackSrc={resolvedMc?.icon}
              alt=""
              className="h-5 w-5 shrink-0 rounded object-cover"
              fallback={<Shirt className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />}
            />
            <span className="truncate">
              {t('ai.widgets.party.mysticCodeLabel', {
                name: resolvedMc ? pickLocalizedEntityName(resolvedMc, displayLang) : data.mysticCode,
              })}
            </span>
          </button>
        )}
      </div>

      {/* 6-slot responsive grid (2 cols on 390px mobile, 3 cols on desktop/tablet = FGO 3-front + 3-back rhythm) */}
      <div className="p-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {resolvedSlots.map(({ slot, servant, ce }, idx) => {
            const servantDisplayName =
              slot.servantName && !/^#\d+$/.test(slot.servantName)
                ? slot.servantName
                : servant
                  ? pickLocalizedEntityName(servant, displayLang)
                  : slot.servantName;
            const ceDisplayName =
              slot.ceName || (ce ? pickLocalizedEntityName(ce, displayLang) : undefined);

            return (
              <div
                key={`${idx}_${slot.servantId ?? slot.servantName}`}
                className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border/80 bg-bg-primary/80 p-2.5"
              >
                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-1">
                    <span
                      className={`truncate rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        slot.isSupport
                          ? 'bg-accent/12 text-accent'
                          : 'bg-bg-tertiary text-text-secondary'
                      }`}
                    >
                      {slot.role}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-text-muted">#{idx + 1}</span>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      const targetId = servant?.id ?? slot.servantId;
                      if (targetId !== undefined) {
                        navigateToWikiTarget({
                          route: 'servants',
                          detail: { kind: 'servant', id: targetId },
                        });
                      } else {
                        navigateToWikiTarget({
                          route: 'servants',
                          search: servantDisplayName,
                        });
                      }
                    }}
                    aria-label={t('ai.widgets.party.openServantAria', { name: servantDisplayName })}
                    className="group flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-lg p-0.5 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-bg-tertiary">
                      <FgoAssetImage
                        src={servant?.icon}
                        fallbackSrc={servant?.classIcon}
                        alt=""
                        className="h-full w-full object-cover"
                        fallback={
                          <UserRound className="h-5 w-5 text-text-muted" aria-hidden="true" />
                        }
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-text-primary group-hover:text-accent">
                        {servantDisplayName}
                      </div>
                      {(slot.npLevel || slot.skills) && (
                        <div className="mt-0.5 flex flex-wrap items-center gap-1 font-mono text-[11px] tabular-nums text-text-secondary">
                          {slot.npLevel ? (
                            <span>{t('ai.widgets.party.npShort', { level: slot.npLevel })}</span>
                          ) : null}
                          {slot.npLevel && slot.skills ? <span className="text-text-muted">·</span> : null}
                          {slot.skills ? <span className="truncate">{slot.skills}</span> : null}
                        </div>
                      )}
                    </div>
                  </button>
                </div>

                {ceDisplayName && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetCeId = ce?.id ?? slot.ceId;
                      if (targetCeId !== undefined) {
                        navigateToWikiTarget({
                          route: 'craftEssences',
                          detail: { kind: 'craftEssence', id: targetCeId },
                        });
                      } else {
                        navigateToWikiTarget({
                          route: 'craftEssences',
                          search: ceDisplayName,
                        });
                      }
                    }}
                    aria-label={t('ai.widgets.party.openCeAria', { name: ceDisplayName })}
                    className="flex min-h-[40px] w-full min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-bg-secondary/80 px-1.5 py-1 text-left transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <div className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded bg-bg-tertiary">
                      <FgoAssetImage
                        src={ce?.icon ?? ce?.equipFace}
                        fallbackSrc={ce?.equipFace}
                        alt=""
                        className="h-full w-full object-cover"
                        fallback={<Layers className="h-3 w-3 text-text-muted" aria-hidden="true" />}
                      />
                    </div>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-text-secondary">
                      {ceDisplayName}
                    </span>
                    {slot.ceMlb && (
                      <span className="shrink-0 rounded bg-accent/12 px-1 py-0.5 text-[10px] font-semibold text-accent">
                        {t('ai.widgets.party.mlb')}
                      </span>
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {data.notes && (
          <p className="m-0 mt-2.5 break-words rounded-xl border border-border/70 bg-bg-primary/60 px-3 py-2 text-xs leading-relaxed text-text-secondary">
            {data.notes}
          </p>
        )}
      </div>

      {/* Footer actions */}
      <div className="flex flex-wrap items-center gap-2 border-t border-border/80 bg-bg-tertiary/30 px-3.5 py-2.5">
        <button
          type="button"
          data-testid="ai-party-try-laplace-btn"
          disabled={openingLaplace}
          onClick={() => void handleOpenLaplace()}
          className="accent-action inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 sm:flex-none"
        >
          {openingLaplace ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
          ) : (
            <FlaskConical className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">{t('ai.widgets.party.tryInLaplace')}</span>
        </button>

        {savedDraftName ? (
          <>
            <span className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/12 px-3 py-2 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
              <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{t('ai.widgets.party.savedBattleDraft')}</span>
            </span>
            <button
              type="button"
              onClick={() => setPage('battle')}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Swords className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
              <span className="truncate">{t('ai.widgets.party.openBattleLibrary')}</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={savingDraft}
            onClick={() => void handleSaveBattleDraft()}
            className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60 sm:flex-none"
          >
            {savingDraft ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
            ) : (
              <BookmarkPlus className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            )}
            <span className="truncate">{t('ai.widgets.party.saveBattleDraft')}</span>
          </button>
        )}
      </div>
    </section>
  );
}

function MaterialsDeficitWidget({ data }: { data: AiMaterialsWidgetData }) {
  const { t, i18n } = useTranslation('fgaa');
  const displayLang = i18n.language;
  const wikiIndex = useEnsureWikiSections(ITEM_SECTIONS);
  const navigateToWikiTarget = useShellNavigationStore((s) => s.navigateToWikiTarget);
  const [modalOpen, setModalOpen] = useState(false);

  const sortedItems = useMemo(
    () =>
      resolveAndSortMaterialsByRarity(
        data.items.map((item) => ({
          itemId: item.itemId,
          name: item.name,
          owned: item.owned,
          required: item.required,
          deficit: item.deficit,
          progressPct: item.progressPct,
          sourceHint: item.sourceHint,
        })),
        wikiIndex?.items,
        displayLang,
      ),
    [data.items, wikiIndex?.items, displayLang],
  );

  const hasQuantities = data.hasQuantities ?? data.items.some((i) => i.required !== undefined);
  const deficitCount = useMemo(
    () => data.items.filter((i) => (i.deficit ?? 0) > 0).length,
    [data.items],
  );

  // Pure material drop/box list (no deficit tracking) renders as a sleek 1-line rarity-sorted strip + modal.
  if (!hasQuantities) {
    return (
      <section
        data-testid="ai-rich-widget-materials"
        className="my-2.5 min-w-0 overflow-hidden rounded-2xl border border-border bg-bg-secondary/95 px-3 py-2"
      >
        {data.title && (
          <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-text-primary">
            <Package className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span className="truncate">{data.title}</span>
          </div>
        )}
        <CompactMaterialRow
          items={data.items}
          title={data.title || t('ai.widgets.materials.defaultTitle')}
        />
      </section>
    );
  }

  return (
    <section
      data-testid="ai-rich-widget-materials"
      className="my-2.5 min-w-0 overflow-hidden rounded-2xl border border-border bg-bg-secondary/95"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-bg-tertiary/40 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/12 text-accent">
            <Package className="h-4 w-4" aria-hidden="true" />
          </span>
          <h4 className="m-0 truncate text-sm font-semibold text-text-primary">
            {data.title || t('ai.widgets.materials.defaultTitle')}
          </h4>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
            {t('ai.widgets.materials.itemCount', { count: sortedItems.length })}
          </span>
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              deficitCount > 0
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                : 'border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {deficitCount > 0
              ? t('ai.widgets.materials.deficitSummary', { count: deficitCount })
              : t('ai.widgets.materials.allSufficient')}
          </span>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            aria-label={t('ai.materialStrip.expandAria', { count: sortedItems.length })}
            className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-1 text-[11px] font-medium text-accent transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Maximize2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('ai.materialStrip.fullListShort')}</span>
          </button>
        </div>
      </div>

      <div className="divide-y divide-border/70 px-3 py-1">
        {sortedItems.map((item) => {
          const displayName = item.name;
          const deficit = item.deficit ?? 0;
          const required = item.required ?? 0;
          const progressPct = item.progressPct ?? 100;
          const isComplete = deficit <= 0;

          return (
            <div key={item.key} className="py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (item.itemId !== null) {
                      navigateToWikiTarget({
                        route: 'items',
                        detail: { kind: 'item', id: item.itemId },
                      });
                    } else {
                      navigateToWikiTarget({ route: 'items', search: displayName });
                    }
                  }}
                  aria-label={t('ai.widgets.materials.openItemAria', { name: displayName })}
                  className="group flex min-h-[40px] min-w-0 flex-1 items-center gap-2.5 rounded-xl px-1 py-0.5 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/70 bg-bg-tertiary">
                    <FgoAssetImage
                      src={item.icon}
                      alt=""
                      className="h-full w-full object-cover"
                      fallback={<Package className="h-4 w-4 text-accent" aria-hidden="true" />}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-xs font-semibold text-text-primary group-hover:text-accent">
                        {displayName}
                      </span>
                      <ChevronRight
                        className="h-3.5 w-3.5 shrink-0 text-text-muted group-hover:text-accent"
                        aria-hidden="true"
                      />
                    </div>
                    {item.sourceHint && (
                      <div className="mt-0.5">
                        <span className="inline-block max-w-full truncate rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                          {item.sourceHint}
                        </span>
                      </div>
                    )}
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
                  <span className="text-text-secondary">
                    {item.owned !== undefined
                      ? t('ai.widgets.materials.ownedOfRequired', {
                          owned: item.owned,
                          required,
                        })
                      : t('ai.widgets.materials.requiredOnly', { required })}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                      isComplete
                        ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {isComplete
                      ? t('ai.widgets.materials.sufficient')
                      : t('ai.widgets.materials.deficitCount', { count: deficit })}
                  </span>
                </div>
              </div>

              <div
                role="progressbar"
                aria-label={t('ai.widgets.materials.progressAria', {
                  name: displayName,
                  pct: progressPct,
                })}
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary"
              >
                <div
                  className={`h-full rounded-full transition-all ${
                    isComplete ? 'bg-emerald-500' : 'bg-accent'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>

      <MaterialListModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={data.title || t('ai.widgets.materials.defaultTitle')}
        items={sortedItems}
      />
    </section>
  );
}

function RemindersSubscribeWidget({ data }: { data: AiRemindersWidgetData }) {
  const { t } = useTranslation('fgaa');
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);
  const updateInstance = useAppStore((s) => s.updateInstance);
  const openScheduleTab = useShellNavigationStore((s) => s.openScheduleTab);

  const targetInstance = useMemo(
    () => instances.find((i) => i.id === activeInstanceId) ?? instances[0] ?? null,
    [instances, activeInstanceId],
  );

  const handleSubscribe = (item: AiReminderItem) => {
    const store = useAppStore.getState();
    const target =
      store.instances.find((i) => i.id === store.activeInstanceId) ?? store.instances[0] ?? null;
    if (!target) {
      toast.error(t('ai.widgets.reminders.noInstance'));
      return;
    }

    const policy = buildReminderSchedulePolicy(item, {
      policyName: t('ai.widgets.reminders.policyName', { name: item.name }),
      notificationTitle: t('ai.widgets.reminders.notifTitle', { name: item.name }),
      notificationBody:
        item.note || t('ai.widgets.reminders.notifBodyFallback', { name: item.eventName || item.name }),
    });

    const { policies, added } = appendUniqueReminderPolicy(target.schedulePolicies, policy, item);
    if (!added) {
      toast.info(t('ai.widgets.reminders.alreadySubscribedToast', { name: item.name }));
      return;
    }

    updateInstance(target.id, { schedulePolicies: policies });
    toast.success(t('ai.widgets.reminders.subscribedToast', { name: item.name }));
  };

  return (
    <section
      data-testid="ai-rich-widget-reminders"
      className="my-2.5 min-w-0 overflow-hidden rounded-2xl border border-border bg-bg-secondary/95"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-bg-tertiary/40 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent/12 text-accent">
            <CalendarClock className="h-4 w-4" aria-hidden="true" />
          </span>
          <h4 className="m-0 truncate text-sm font-semibold text-text-primary">
            {data.title || t('ai.widgets.reminders.defaultTitle')}
          </h4>
        </div>
      </div>

      <div className="divide-y divide-border/70 px-3 py-1">
        {data.reminders.map((item) => {
          const subscribed = isReminderAlreadyScheduled(item, targetInstance?.schedulePolicies);
          const dateLabel = item.oneShotDate ?? item.date ?? t('ai.widgets.reminders.noDateHint');

          return (
            <div
              key={item.id}
              className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="break-words text-xs font-semibold text-text-primary">
                    {item.name}
                  </span>
                  {item.eventName && item.eventName !== item.name && (
                    <span className="max-w-full truncate rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                      {item.eventName}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums text-text-secondary">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                    <span>{dateLabel}</span>
                    <span>{item.time}</span>
                  </span>
                </div>
                {item.note && (
                  <p className="m-0 mt-1 break-words text-xs text-text-secondary">{item.note}</p>
                )}
              </div>

              <button
                type="button"
                aria-pressed={subscribed}
                disabled={subscribed}
                onClick={() => handleSubscribe(item)}
                className={`inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  subscribed
                    ? 'cursor-default border border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                    : 'accent-action'
                }`}
              >
                {subscribed ? (
                  <>
                    <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{t('ai.widgets.reminders.subscribed')}</span>
                  </>
                ) : (
                  <>
                    <BellPlus className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{t('ai.widgets.reminders.subscribe')}</span>
                  </>
                )}
              </button>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-end border-t border-border/80 bg-bg-tertiary/30 px-3.5 py-2">
        <button
          type="button"
          onClick={() => openScheduleTab()}
          className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <CalendarClock className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <span>{t('ai.widgets.reminders.viewPlansAndReminders')}</span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

export function AiRichWidgetLoadingCard({ kind }: { kind: AiRichWidgetKind }) {
  const { t } = useTranslation('fgaa');
  const labelKey =
    kind === 'fgaa-party'
      ? 'ai.widgets.loadingParty'
      : kind === 'fgaa-materials'
        ? 'ai.widgets.loadingMaterials'
        : 'ai.widgets.loadingReminders';

  return (
    <div
      role="status"
      data-testid="ai-rich-widget-loading"
      className="my-2 flex min-h-[48px] items-center gap-2.5 rounded-2xl border border-border bg-bg-secondary/90 px-3.5 py-2.5 text-xs text-text-secondary"
    >
      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" aria-hidden="true" />
      <span className="truncate">{t(labelKey)}</span>
    </div>
  );
}

export function AiRichWidgetBlock({ data }: { data: AiRichWidgetData }) {
  if (data.kind === 'fgaa-party') {
    return <PartyPreviewWidget data={data} />;
  }
  if (data.kind === 'fgaa-materials') {
    return <MaterialsDeficitWidget data={data} />;
  }
  return <RemindersSubscribeWidget data={data} />;
}
