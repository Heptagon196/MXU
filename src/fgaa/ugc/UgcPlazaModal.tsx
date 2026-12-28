import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  CloudOff,
  Compass,
  Copy,
  Download,
  ExternalLink,
  GitBranch,
  Link2,
  Loader2,
  Lock,
  Play,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  CheckboxInput,
  formButtonClass,
  formInputClass,
  primaryButtonClass,
} from '@/components/FormControls';
import { SelectInput } from '@/components/ui/SelectInput';
import { useAppStore } from '@/stores/appStore';
import { validateFga, type BattleEntry, type FgaConfig } from '../battleLibrary';
import { useBattleStore } from '../battleStore';
import { readChaldeaConfig } from '../chaldeaConfig';
import { readConditionalBattlePlan } from '../conditionalBattle';
import { ConfigSubpage } from '../ConfigSubpage';
import { emptyFormation, validFormation } from '../formation';
import { readPartyEditorConfig } from '../partyEditorConfig';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  buildUgcPartyAdaptPrompt,
  type UgcPartyAdaptPromptInput,
} from '../ai/battleGenerationAndTuning';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import { getSharedAiRuntime } from '../ai/aiHostBridge';
import { resolveActiveProfileScope } from '../ai/profileScopeResolver';
import {
  computeFingerprintFromPlanInput,
  sharedStressReportStore,
} from '../stress/reportStore';
import { BatchStressRunner } from '../stress/runner';
import type { StressPlanInput, StressReport } from '../stress/types';
import { sharedTelemetryStore } from '../telemetry/telemetryStore';
import type { SupportLiquidityProfile, TelemetryServer } from '../telemetry/types';
import { useBattleCollectionsStore } from './battleCollectionsStore';
import {
  buildCollectionDiscussionTitle,
  buildPartyCollectionArchive,
  buildPartyDiscussionTitle,
  buildSanitizedUgcTelemetrySummary,
  buildSkillDiscussionTitle,
  extractOnlinePartyMeta,
  matchesUgcRegionFilter,
  parsePartyCollectionArchive,
  resolveDiscussionRegion,
  sanitizePartyForSharing,
  sanitizeVerificationMeta,
} from './partySanitizer';
import { rankPlazaDiscussions } from './plazaRanker';
import {
  createDefaultUgcSettings,
  ugcBuildManualSubmission,
  ugcDeleteDiscussion,
  ugcGetSettings,
  ugcInspectGitHubRepo,
  ugcListDiscussions,
  ugcListExternalSkills,
  ugcLoadDiscussion,
  ugcLoadDiscussionByUrl,
  ugcPublishDiscussion,
  ugcTokenStatus,
} from './ugcBridge';
import {
  evaluatePublishVerificationGate,
  getInitialVerificationStatus,
  sharedLocalVerdictCache,
  verifyRemotePartyLocally,
} from './verificationEngine';
import { VerificationBadge } from './VerificationBadge';
import type {
  BattleCollectionRecord,
  ExternalSkillDetail,
  ExternalSkillPackageInput,
  GitHubRepoInspectResult,
  GitHubRepoRef,
  LocalVerificationVerdict,
  OnlineAiSkillMeta,
  OnlineLocalizationRepoMeta,
  OnlinePartyCollectionMeta,
  OnlinePartyMeta,
  PartyBoxFitTier,
  PlazaFilterOptions,
  PlazaSortMode,
  RankedPlazaItem,
  UgcDiscussionKind,
  UgcDiscussionSummary,
  UgcLoadedDiscussion,
  UgcManualSubmission,
  UgcPublishPayload,
  UgcRegion,
  UgcSettings,
  UgcTokenStatus,
} from './types';
import {
  buildLocalizationRepoDiscussionTitle,
  importSingleServantPack,
  matchesLocalizationFilters,
  subscribeLocalizationRepo,
} from '../chaldea/localization/wikiLocBridge';
export { matchesLocalizationFilters };
import {
  ALL_LOCALIZATION_MODULES,
  type LocalizationModule,
  type ServantLocalizationPack,
} from '../chaldea/localization/types';
import { useWikiLocalizationStore } from '../chaldea/localization/useWikiLocalizationStore';
import { NavigationVerificationBadge } from '../navigation/NavigationVerificationBadge';
import { useNavigationCatalogStore } from '../navigation/navigationCatalogStore';
import {
  ugcNavCollectionInspect,
  ugcNavPackInstallFromDiscussion,
  ugcNavPackPublishFile,
} from '../navigation/navigationPackBridge';
import {
  HOST_NAV_PACK_CAPABILITY_VERSION,
  isEventWindowExpired,
  type NavPackInstallResult,
  type OnlineNavigationPackMeta,
} from '../navigation/types';

const UGC_REGION_OPTIONS: ReadonlyArray<'ALL' | UgcRegion> = ['ALL', 'cn', 'jp', 'na', 'tw', 'kr'];
const PLAZA_SORT_MODES: ReadonlyArray<PlazaSortMode> = [
  'default',
  'box_smart',
  'stability',
  'efficiency',
];

function formatCompactPercent(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
  const pct = Math.max(0, Math.min(1, rate)) * 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function boxFitPillClasses(tier: PartyBoxFitTier): string {
  switch (tier) {
    case 'ready':
      return 'border-success/30 bg-success/12 text-success';
    case 'buildable_or_support':
      return 'border-accent/35 bg-accent/12 text-[var(--color-accent-text)]';
    case 'missing_core':
      return 'border-warning/30 bg-warning/10 text-warning';
    case 'unknown':
    default:
      return 'border-border bg-bg-tertiary text-text-muted';
  }
}

function buildStressPlanInputForParty(
  entry: BattleEntry,
  chaldeaDataVersion: string | number,
): StressPlanInput | null {
  const chaldeaState = readChaldeaConfig(entry.data);
  const chaldea = chaldeaState.kind === 'ready' ? chaldeaState.value : null;
  const formation =
    chaldea?.formation && validFormation(chaldea.formation)
      ? chaldea.formation
      : emptyFormation();
  const hasServant = formation.slots.some((s) => s.svtId !== null);
  const cmd = String(entry.data.autoskill_cmd ?? '').trim();
  const partyState = readPartyEditorConfig(entry.data);
  const partyEditor = partyState.kind === 'ready' ? partyState.value : null;
  const condState = readConditionalBattlePlan(partyEditor?.conditionalBattle);
  const conditionalPlan = condState.kind === 'ready' ? condState.value : null;
  if (!hasServant && !cmd && !conditionalPlan) {
    return null;
  }
  return {
    planId: entry.id,
    formation,
    skillCommand: cmd,
    conditionalPlan,
    partyEditor,
    chaldeaDataVersion,
    accountSnapshotVersion: 0,
  };
}

function loadCachedVerdictsByItemId(): Record<string, LocalVerificationVerdict> {
  const all = sharedLocalVerdictCache.listAll();
  const byItem: Record<string, LocalVerificationVerdict> = {};
  for (const [key, verdict] of Object.entries(all)) {
    const itemId = key.split('::')[0];
    if (!itemId) continue;
    const prev = byItem[itemId];
    if (!prev || (verdict.verifiedAt || '') > (prev.verifiedAt || '')) {
      byItem[itemId] = verdict;
    }
  }
  return byItem;
}

export interface UgcPlazaModalProps {
  kind: UgcDiscussionKind;
  embedded?: boolean;
  initialTab?: 'browse' | 'publish';
  initialQuery?: string;
  initialQuestKey?: string | null;
  initialRegion?: UgcRegion | null;
  initialPublishNavFilePath?: string | null;
  initialShareParty?: BattleEntry | null;
  initialShareCollection?: BattleCollectionRecord | null;
  onClose(): void;
  /** Called when a GitHub repo party collection subscription post is selected for subscription. */
  onSubscribePartyRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
  /** Called when a single Discussion AI skill is downloaded for permission audit & one-time install. */
  onImportDiscussionSkill?(pkg: ExternalSkillPackageInput, originUrl: string, authorLogin: string): void;
  /** Called when a GitHub repo AI skill index post is selected for inspection & install. */
  onInspectSkillRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
  /** Called when a GitHub localization repo post is selected or subscribed. */
  onSubscribeLocalizationRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
  /** Called after a single-servant localization pack is installed from the plaza. */
  onInstalledLocalizationPack?(svtId: number): void;
  /** Called after a `.fgaanav` navigation pack is installed from the plaza via the unified installer. */
  onInstalledNavigationPack?(result: NavPackInstallResult): void;
  /** Called when a GitHub navigation pack collection repo post is selected for inspection/subscription. */
  onSubscribeNavigationRepo?(repoRef: GitHubRepoRef, discussionUrl: string): void;
}

export { buildUgcPartyAdaptPrompt };

function buildAdaptInputFromSummary(item: UgcDiscussionSummary): UgcPartyAdaptPromptInput {
  const isCollection = item.itemType === 'collection';
  const rawMeta =
    item.meta && typeof item.meta === 'object'
      ? (item.meta as Partial<OnlinePartyMeta> & Partial<OnlinePartyCollectionMeta>)
      : null;
  const resolvedRegion = resolveDiscussionRegion(item);
  return {
    title: rawMeta?.displayName || item.title,
    author: item.authorLogin,
    kind: isCollection ? 'collection' : 'party',
    region: resolvedRegion ?? rawMeta?.region ?? null,
    questId: typeof rawMeta?.questId === 'number' ? rawMeta.questId : null,
    questName: typeof rawMeta?.questName === 'string' ? rawMeta.questName : null,
    tags: item.tags.length > 0 ? item.tags : (rawMeta?.tags ?? []),
    servantIds: Array.isArray(rawMeta?.servantIds) ? rawMeta.servantIds : undefined,
    craftEssenceIds: Array.isArray(rawMeta?.craftEssenceIds) ? rawMeta.craftEssenceIds : undefined,
    hasConditionalBattle: Boolean(rawMeta?.hasConditionalBattle),
    previewItems: Array.isArray(rawMeta?.previewItems) ? rawMeta.previewItems : undefined,
    notes: typeof rawMeta?.description === 'string' ? rawMeta.description : null,
    originUrl: item.url,
    discussionNumber: item.number,
  };
}

function buildAdaptInputFromDetail(detail: UgcLoadedDiscussion): UgcPartyAdaptPromptInput {
  const isCollection = detail.marker === 'collection';
  const rawMeta =
    detail.meta && typeof detail.meta === 'object'
      ? (detail.meta as Partial<OnlinePartyMeta> & Partial<OnlinePartyCollectionMeta>)
      : null;
  const region =
    rawMeta?.region ??
    resolveDiscussionRegion({ region: rawMeta?.region ?? null, title: detail.title });

  let questId: number | null = typeof rawMeta?.questId === 'number' ? rawMeta.questId : null;
  let phase: number | null = null;
  let mysticCodeId: number | null = null;
  let slotsSummary: string[] | undefined;
  let payloadNotes = '';
  let previewItems = Array.isArray(rawMeta?.previewItems) ? rawMeta.previewItems : undefined;

  if (!isCollection && detail.payload && typeof detail.payload === 'object') {
    const fgaData = detail.payload as FgaConfig;
    const chaldeaState = readChaldeaConfig(fgaData);
    if (chaldeaState.kind === 'ready') {
      const chaldea = chaldeaState.value;
      if (!questId && chaldea.quest?.id) questId = chaldea.quest.id;
      if (chaldea.quest?.phase) phase = chaldea.quest.phase;
      if (chaldea.formation?.mysticCode?.id) mysticCodeId = chaldea.formation.mysticCode.id;
      if (chaldea.formation) {
        const supportSlot = chaldea.formation.supportSlot;
        slotsSummary = chaldea.formation.slots.slice(0, 6).map((slot, idx) => {
          const pos = idx + 1;
          if (!slot.svtId && !slot.ceId) return `${pos}号位: 空位`;
          const role = idx === supportSlot ? '助战' : '自有';
          const parts: string[] = [];
          if (slot.svtId) parts.push(`fgaa://servant/${slot.svtId}`);
          if (slot.lv) parts.push(`Lv${slot.lv}`);
          if (slot.tdLv) parts.push(`NP${slot.tdLv}`);
          if (slot.skillLvs.some((v) => typeof v === 'number' && v > 0)) {
            parts.push(
              `技能 ${slot.skillLvs.map((v) => (typeof v === 'number' && v > 0 ? String(v) : '?')).join('/')}`,
            );
          }
          const cePart = slot.ceId
            ? ` | 礼装 fgaa://ce/${slot.ceId}${slot.ceLimitBreak ? ' (满破)' : ''}`
            : '';
          return `${pos}号位[${role}]: ${parts.join(', ') || '未指定'}${cePart}`;
        });
      }
    }
    if (typeof fgaData.autoskill_notes === 'string' && fgaData.autoskill_notes.trim()) {
      payloadNotes = fgaData.autoskill_notes.trim();
    }
  } else if (isCollection && detail.payload && typeof detail.payload === 'object') {
    try {
      const archive = parsePartyCollectionArchive(JSON.stringify(detail.payload));
      if (archive.entries.length > 0) {
        previewItems = archive.entries.slice(0, 8).map((entry) => {
          const c = readChaldeaConfig(entry.data);
          const svtIds =
            c.kind === 'ready' && c.value.formation
              ? c.value.formation.slots
                  .map((s) => s.svtId)
                  .filter((id): id is number => typeof id === 'number' && id > 0)
              : undefined;
          return {
            title: entry.title || String(entry.data.autoskill_name || ''),
            questId: c.kind === 'ready' ? (c.value.quest?.id ?? null) : null,
            servantIds: svtIds,
          };
        });
      }
    } catch {
      // Keep metadata previewItems fallback when payload is a repo ref or non-archive
    }
  }

  const combinedNotes = [
    detail.introduction?.trim(),
    typeof rawMeta?.description === 'string' ? rawMeta.description.trim() : '',
    payloadNotes,
  ]
    .filter((s): s is string => Boolean(s))
    .filter((s, idx, arr) => arr.indexOf(s) === idx)
    .join('\n\n');

  return {
    title: rawMeta?.displayName || detail.title,
    author: detail.authorLogin,
    kind: isCollection ? 'collection' : 'party',
    region,
    questId,
    questName: typeof rawMeta?.questName === 'string' ? rawMeta.questName : null,
    phase,
    tags: rawMeta?.tags ?? [],
    servantIds: Array.isArray(rawMeta?.servantIds) ? rawMeta.servantIds : undefined,
    craftEssenceIds: Array.isArray(rawMeta?.craftEssenceIds) ? rawMeta.craftEssenceIds : undefined,
    slotsSummary,
    mysticCodeId,
    hasConditionalBattle: Boolean(rawMeta?.hasConditionalBattle),
    previewItems,
    notes: combinedNotes || null,
    originUrl: detail.url,
    discussionNumber: detail.number,
  };
}

function downloadBase64Attachment(fileName: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export function UgcPlazaModal({
  kind,
  embedded = false,
  initialTab = 'browse',
  initialQuery = '',
  initialQuestKey = null,
  initialRegion = null,
  initialPublishNavFilePath = null,
  initialShareParty = null,
  initialShareCollection = null,
  onClose,
  onSubscribePartyRepo,
  onImportDiscussionSkill,
  onInspectSkillRepo,
  onSubscribeLocalizationRepo,
  onInstalledLocalizationPack,
  onInstalledNavigationPack,
  onSubscribeNavigationRepo,
}: UgcPlazaModalProps) {
  const { t } = useTranslation('fgaa');
  const battleEntries = useBattleStore((s) => s.library.entries);
  const addBattle = useBattleStore((s) => s.add);
  const saveBattle = useBattleStore((s) => s.save);
  const importCollectionArchive = useBattleCollectionsStore((s) => s.importCollectionArchive);
  const collections = useBattleCollectionsStore((s) => s.collections);
  const instances = useAppStore((s) => s.instances);
  const activeInstanceId = useAppStore((s) => s.activeInstanceId);

  const activeScope = useMemo(
    () =>
      resolveActiveProfileScope({
        instances,
        activeInstanceId,
      }).scope,
    [instances, activeInstanceId],
  );

  const [tab, setTab] = useState<'browse' | 'publish'>(initialTab);
  const [settings, setSettings] = useState<UgcSettings>(() => createDefaultUgcSettings());
  const [tokenStatus, setTokenStatus] = useState<UgcTokenStatus>({
    configured: false,
    enabled: false,
    login: null,
    tokenHint: null,
    backend: 'unknown',
  });
  const [sourceId, setSourceId] = useState('official');

  // Local Box Snapshot & Telemetry Liquidity (100% client-side, zero upload)
  const [localAccountSnapshot, setLocalAccountSnapshot] =
    useState<ProfileAccountSnapshot | null>(null);
  const [localLiquidityProfile, setLocalLiquidityProfile] =
    useState<SupportLiquidityProfile | null>(null);
  const [localVerdictsByItemId, setLocalVerdictsByItemId] = useState<
    Record<string, LocalVerificationVerdict>
  >(() => loadCachedVerdictsByItemId());

  // Local Smart Sort & Filter State (Browse tab, party plaza)
  const [sortMode, setSortMode] = useState<PlazaSortMode>('default');
  const [plazaFilters, setPlazaFilters] = useState<PlazaFilterOptions>({
    minPassRate95: false,
    excludeCritLuck: false,
    excludeMismatch: false,
    hideWaivedUnverified: false,
  });

  // Detail verification state
  const [verifyingDetail, setVerifyingDetail] = useState(false);
  const [verifyDetailError, setVerifyDetailError] = useState<string | null>(null);

  // Browse state
  const [query, setQuery] = useState(initialQuery || initialQuestKey || '');
  const [regionFilter, setRegionFilter] = useState<'ALL' | UgcRegion>(initialRegion ?? 'ALL');
  const [locTypeFilter, setLocTypeFilter] = useState<'all' | 'single_pack' | 'repo'>('all');
  const [locModuleFilter, setLocModuleFilter] = useState<LocalizationModule | null>(null);
  // Navigation Pack browse filters (Milestone 4)
  const [navQuestKeyFilter, setNavQuestKeyFilter] = useState(initialQuestKey ?? '');
  const [navStartFilter, setNavStartFilter] = useState<'all' | 'terminal' | 'map' | 'quest_list'>('all');
  const [navCompatibleOnly, setNavCompatibleOnly] = useState(false);
  const [navHideExpired, setNavHideExpired] = useState(false);
  const [navPublishFilePath, setNavPublishFilePath] = useState(initialPublishNavFilePath ?? '');
  const navCanRollback = useNavigationCatalogStore((s) => Boolean(s.snapshot?.canRollback));
  const navRollback = useNavigationCatalogStore((s) => s.rollback);
  const navApplySnapshot = useNavigationCatalogStore((s) => s.applySnapshot);
  const [mineOnly, setMineOnly] = useState(false);
  const [directUrl, setDirectUrl] = useState('');
  const [listMode, setListMode] = useState<'graphql' | 'public_html' | null>(null);
  const [items, setItems] = useState<UgcDiscussionSummary[]>([]);
  const [hasNextPage, setHasNextPage] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [downloadingDetail, setDownloadingDetail] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<UgcDiscussionSummary | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<UgcLoadedDiscussion | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Publish state
  const [publishMode, setPublishMode] = useState<
    | 'single_party'
    | 'collection_archive'
    | 'collection_repo'
    | 'single_skill'
    | 'skill_repo'
    | 'localization_repo'
    | 'navigation_pack_file'
    | 'navigation_pack_repo'
  >(() => {
    if (kind === 'navigation') return 'navigation_pack_file';
    if (kind === 'localization') return 'localization_repo';
    if (kind === 'skill') return 'single_skill';
    if (initialShareCollection) {
      return initialShareCollection.kind === 'github_repo_subscription'
        ? 'collection_repo'
        : 'collection_archive';
    }
    return 'single_party';
  });
  const [selectedPartyId, setSelectedPartyId] = useState<string>(
    initialShareParty?.id ?? battleEntries[0]?.id ?? '',
  );
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>(
    initialShareCollection?.id ?? collections[0]?.id ?? '',
  );
  const [installedSkills, setInstalledSkills] = useState<ExternalSkillDetail[]>([]);
  const [selectedSkillId, setSelectedSkillId] = useState<string>('');
  const [publishRepoUrl, setPublishRepoUrl] = useState<string>(
    initialShareCollection?.subscription?.repoRef.canonicalUrl ?? '',
  );
  const [publishRepoInspect, setPublishRepoInspect] = useState<GitHubRepoInspectResult | null>(
    null,
  );
  const [inspectingPublishRepo, setInspectingPublishRepo] = useState(false);
  const [stripLocalPaths, setStripLocalPaths] = useState(false);
  const [clearNotes, setClearNotes] = useState(false);
  const [publishTitle, setPublishTitle] = useState('');
  const [publishTags, setPublishTags] = useState('');
  const [publishIntro, setPublishIntro] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [manualSubmission, setManualSubmission] = useState<UgcManualSubmission | null>(null);

  // Option A Publish Verification Gate state
  const [precheckReport, setPrecheckReport] = useState<StressReport | null>(null);
  const [precheckFresh, setPrecheckFresh] = useState(false);
  const [runningPrecheck, setRunningPrecheck] = useState(false);
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [unsupportedMechanicWaiver, setUnsupportedMechanicWaiver] = useState(false);
  const [waiverNote, setWaiverNote] = useState('');

  const enabledSources = useMemo(
    () => settings.sources.filter((s) => s.enabled),
    [settings.sources],
  );

  // Hydrate strictly local Box snapshot & support liquidity profile (zero outbound network)
  useEffect(() => {
    let alive = true;
    const rt = getSharedAiRuntime();
    void rt.snapshotStore
      .hydrateFromPersistence(activeScope)
      .then(() => {
        if (!alive) return;
        const snap = rt.snapshotStore.getOrCreate(activeScope);
        setLocalAccountSnapshot(snap);
      })
      .catch(() => {
        if (!alive) return;
        setLocalAccountSnapshot(rt.snapshotStore.getOrCreate(activeScope));
      });
    void sharedTelemetryStore
      .hydrate()
      .then(() => {
        if (!alive) return;
        setLocalLiquidityProfile(sharedTelemetryStore.getLiquidityProfile());
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeScope]);

  const hasLocalBox = useMemo(
    () => Boolean(localAccountSnapshot && Object.keys(localAccountSnapshot.servants).length > 0),
    [localAccountSnapshot],
  );

  const visibleItems = useMemo(() => {
    if (kind === 'party') {
      return items.filter((item) => matchesUgcRegionFilter(item, regionFilter));
    }
    if (kind === 'localization') {
      return items.filter((item) =>
        matchesLocalizationFilters(item, locTypeFilter, locModuleFilter),
      );
    }
    if (kind === 'navigation') {
      const targetQk = navQuestKeyFilter.trim().toUpperCase();
      return items.filter((item) => {
        if (!matchesUgcRegionFilter(item, regionFilter)) return false;
        const meta =
          item.meta && typeof item.meta === 'object'
            ? (item.meta as Partial<OnlineNavigationPackMeta>)
            : null;
        if (targetQk) {
          const keys = Array.isArray(meta?.questKeys) ? meta!.questKeys : [];
          const matchesMeta = keys.some((k) => k.toUpperCase() === targetQk || k.toUpperCase().includes(targetQk));
          const matchesTitle = item.title.toUpperCase().includes(targetQk);
          if (!matchesMeta && !matchesTitle) return false;
        }
        if (navCompatibleOnly && meta && typeof meta.minHostCapabilityVersion === 'number') {
          if (meta.minHostCapabilityVersion > HOST_NAV_PACK_CAPABILITY_VERSION) return false;
        }
        if (navHideExpired && meta?.eventWindow && isEventWindowExpired(meta.eventWindow)) {
          return false;
        }
        if (navStartFilter !== 'all' && meta?.verifiedStartsByQuest) {
          const allStarts = Object.values(meta.verifiedStartsByQuest).flat();
          if (!allStarts.includes(navStartFilter)) return false;
        }
        return true;
      });
    }
    return items;
  }, [
    items,
    kind,
    regionFilter,
    locTypeFilter,
    locModuleFilter,
    navQuestKeyFilter,
    navStartFilter,
    navCompatibleOnly,
    navHideExpired,
  ]);

  const rankedPartyItems = useMemo(() => {
    if (kind !== 'party') return [];
    const server: TelemetryServer =
      activeScope.region === 'JP' ||
      activeScope.region === 'NA' ||
      activeScope.region === 'TW' ||
      activeScope.region === 'KR'
        ? activeScope.region
        : 'CN';
    return rankPlazaDiscussions(visibleItems, {
      sortMode,
      filters: plazaFilters,
      accountSnapshot: localAccountSnapshot,
      liquidityProfile: localLiquidityProfile,
      localVerdicts: localVerdictsByItemId,
      server,
      profileId: activeScope.profileId,
    });
  }, [
    kind,
    visibleItems,
    sortMode,
    plazaFilters,
    localAccountSnapshot,
    localLiquidityProfile,
    localVerdictsByItemId,
    activeScope,
  ]);

  useEffect(() => {
    void Promise.all([ugcGetSettings(), ugcTokenStatus()])
      .then(([cfg, tok]) => {
        setSettings(cfg);
        setTokenStatus(tok);
        const firstEnabled = cfg.sources.find((s) => s.enabled);
        if (firstEnabled) setSourceId(firstEnabled.id);
      })
      .catch(() => {});
    if (kind === 'skill') {
      void ugcListExternalSkills()
        .then((list) => {
          setInstalledSkills(list);
          if (list[0]) setSelectedSkillId(list[0].record.qualifiedId);
        })
        .catch(() => {});
    }
  }, [kind]);

  const fetchList = async (append = false) => {
    setLoadingList(true);
    setErrorMessage(null);
    try {
      const res = await ugcListDiscussions({
        sourceId,
        kind,
        query: query.trim() || undefined,
        page: append ? (nextPage ?? 1) : 1,
        cursor: append ? nextCursor : null,
        mineOnly: tokenStatus.configured && tokenStatus.enabled ? mineOnly : false,
      });
      setListMode(res.mode);
      setItems((prev) => (append ? [...prev, ...res.items] : res.items));
      setHasNextPage(res.hasNextPage);
      setNextCursor(res.nextCursor);
      setNextPage(res.nextPage);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    if (tab === 'browse') {
      void fetchList(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, sourceId, mineOnly]);

  const handleOpenDetail = async (item: UgcDiscussionSummary) => {
    setLoadingDetail(true);
    setErrorMessage(null);
    setStatusMessage(null);
    setVerifyDetailError(null);
    try {
      const loaded = await ugcLoadDiscussion({
        sourceId,
        kind,
        discussionId: item.id,
        discussionNumber: item.number,
      });
      setSelectedDetail(loaded);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleLoadByUrl = async () => {
    const trimmed = directUrl.trim();
    if (!trimmed) return;
    setLoadingDetail(true);
    setErrorMessage(null);
    setStatusMessage(null);
    setVerifyDetailError(null);
    try {
      const loaded = await ugcLoadDiscussionByUrl({ kind, url: trimmed });
      setSelectedDetail(loaded);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  };

  const detailVerification = useMemo(() => {
    if (!selectedDetail || kind !== 'party') return null;
    const rawMeta =
      selectedDetail.meta && typeof selectedDetail.meta === 'object'
        ? (selectedDetail.meta as Partial<OnlinePartyMeta>)
        : null;
    return sanitizeVerificationMeta(rawMeta?.verification);
  }, [selectedDetail, kind]);

  const detailVerdict = selectedDetail
    ? (localVerdictsByItemId[selectedDetail.id] ?? null)
    : null;
  const detailVerificationStatus =
    detailVerdict?.status ?? getInitialVerificationStatus(detailVerification);

  const handleVerifyDetail = async (withBox: boolean, forceOnCurrentData = false) => {
    if (!selectedDetail || verifyingDetail) return;
    if (!selectedDetail.payload || typeof selectedDetail.payload !== 'object') {
      setVerifyDetailError(t('ugc.verification.verifyRequiresLoad'));
      return;
    }
    setVerifyingDetail(true);
    setVerifyDetailError(null);
    try {
      const payloadCfg = validateFga(selectedDetail.payload as FgaConfig);
      const chaldeaState = readChaldeaConfig(payloadCfg);
      const inferredDataVer =
        chaldeaState.kind === 'ready' && chaldeaState.value.dataVersion
          ? String(chaldeaState.value.dataVersion)
          : detailVerification?.chaldeaDataVersion || '0';

      const verdict = await verifyRemotePartyLocally({
        itemId: selectedDetail.id,
        config: payloadCfg,
        verification: detailVerification,
        currentChaldeaDataVersion: inferredDataVer,
        accountSnapshot: withBox ? localAccountSnapshot : null,
        forceOnCurrentData,
        bypassCache: true,
      });

      setLocalVerdictsByItemId((prev) => ({
        ...prev,
        [selectedDetail.id]: verdict,
      }));

      if (verdict.status === 'mismatch') {
        toast.error(
          t('ugc.verification.mismatchDetectedToast', {
            actual: formatCompactPercent(verdict.actualPassRate),
            claimed: formatCompactPercent(verdict.claimedPassRate),
          }),
        );
      } else if (verdict.status === 'fits_my_box') {
        toast.success(
          t('ugc.verification.fitsMyBoxSuccessToast', {
            rate: formatCompactPercent(verdict.boxPassRate ?? verdict.actualPassRate),
          }),
        );
      } else if (verdict.status === 'verified') {
        toast.success(
          t('ugc.verification.verifiedSuccessToast', {
            rate: formatCompactPercent(verdict.actualPassRate),
          }),
        );
      } else if (verdict.status === 'stale') {
        toast.info(t('ugc.verification.staleDetectedToast'));
      }
    } catch (err) {
      setVerifyDetailError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyingDetail(false);
    }
  };

  const handleAiAdaptSummary = (item: UgcDiscussionSummary) => {
    const prompt = buildUgcPartyAdaptPrompt(buildAdaptInputFromSummary(item));
    onClose();
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };

  const handleAiAdaptDetail = (detail: UgcLoadedDiscussion) => {
    const prompt = buildUgcPartyAdaptPrompt(buildAdaptInputFromDetail(detail));
    onClose();
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };

  const handleDeleteDiscussion = async (discussionId: string) => {
    if (deletingId) return;
    setDeletingId(discussionId);
    setErrorMessage(null);
    try {
      const res = await ugcDeleteDiscussion({ sourceId, discussionId });
      if (res.deleted) {
        setItems((prev) => prev.filter((item) => item.id !== discussionId));
        if (selectedDetail?.id === discussionId) setSelectedDetail(null);
        setStatusMessage(t('ugc.plaza.deletedPost'));
      }
      setPendingDeleteItem(null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingId(null);
    }
  };

  const handleDownloadDetail = async () => {
    if (!selectedDetail || downloadingDetail) return;
    setDownloadingDetail(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      if (kind === 'party') {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          onSubscribePartyRepo?.(selectedDetail.repoRef, selectedDetail.url);
          onClose();
          return;
        }
        if (selectedDetail.marker === 'collection' && selectedDetail.payload) {
          const archive = parsePartyCollectionArchive(JSON.stringify(selectedDetail.payload));
          const { collection } = await importCollectionArchive(archive, selectedDetail.url);
          setStatusMessage(
            t('ugc.plaza.downloadedCollection', {
              name: collection.name,
              count: collection.entryIds.length,
            }),
          );
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const validated = validateFga(selectedDetail.payload as FgaConfig);
          addBattle(validated);
          await saveBattle();
          setStatusMessage(
            t('ugc.plaza.downloadedParty', {
              name: String(validated.autoskill_name || selectedDetail.title),
            }),
          );
          return;
        }
      } else if (kind === 'localization') {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          if (onSubscribeLocalizationRepo) {
            onSubscribeLocalizationRepo(selectedDetail.repoRef, selectedDetail.url);
            return;
          }
          const meta = selectedDetail.meta as Partial<OnlineLocalizationRepoMeta> | null;
          const res = await subscribeLocalizationRepo({
            repoRef: selectedDetail.repoRef,
            discussionUrl: selectedDetail.url,
            options: {
              name: meta?.displayName || selectedDetail.title,
              description: meta?.description || selectedDetail.introduction || '',
              targetLocale: meta?.targetLocale === 'zh-TW' ? 'zh-TW' : 'zh-CN',
              enabledModules: meta?.moduleCoverage?.length
                ? meta.moduleCoverage
                : [...ALL_LOCALIZATION_MODULES],
              syncScope: 'all_servants',
              autoUpdatePolicy: 'auto_apply_safe',
            },
          });
          await Promise.all([
            useWikiLocalizationStore.getState().loadConfig().catch(() => {}),
            useWikiLocalizationStore.getState().loadMergedIndex().catch(() => {}),
          ]);
          setStatusMessage(
            t('wikiLoc.plaza.subscribedLocRepo', { name: res.subscription.name }),
          );
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const pack = selectedDetail.payload as ServantLocalizationPack;
          const mods = pack.meta?.modules?.length
            ? pack.meta.modules
            : [...ALL_LOCALIZATION_MODULES];
          const record = await importSingleServantPack({
            pack,
            sourceMeta: {
              sourceKind: 'discussion',
              originUrl: selectedDetail.url,
              author: selectedDetail.authorLogin || pack.meta?.author || null,
              title: selectedDetail.title,
            },
            selectedModules: mods,
          });
          await Promise.all([
            useWikiLocalizationStore.getState().loadConfig().catch(() => {}),
            useWikiLocalizationStore.getState().loadMergedIndex().catch(() => {}),
            useWikiLocalizationStore.getState().resolveServant(record.svtId, true).catch(() => {}),
          ]);
          onInstalledLocalizationPack?.(record.svtId);
          setStatusMessage(
            t('wikiLoc.plaza.installedSinglePack', { name: record.servantName || selectedDetail.title }),
          );
          return;
        }
      } else if (kind === 'navigation') {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          onSubscribeNavigationRepo?.(selectedDetail.repoRef, selectedDetail.url);
          onClose();
          return;
        }
        const installRes = await ugcNavPackInstallFromDiscussion(
          sourceId,
          selectedDetail.number,
          selectedDetail.id,
        );
        if (installRes.catalog) {
          navApplySnapshot(installRes.catalog);
        }
        if (installRes.status === 'rejected') {
          setErrorMessage(installRes.message || t('nav.settings.installRejected'));
          return;
        }
        const installedMsg = t('nav.ugc.installedFromPlaza', {
          pack: installRes.packId || selectedDetail.title,
        });
        setStatusMessage(installedMsg);
        toast.success(installedMsg);
        onInstalledNavigationPack?.(installRes);
        return;
      } else {
        if (selectedDetail.isSubscribable && selectedDetail.repoRef) {
          onInspectSkillRepo?.(selectedDetail.repoRef, selectedDetail.url);
          onClose();
          return;
        }
        if (selectedDetail.payload && typeof selectedDetail.payload === 'object') {
          const pkg = selectedDetail.payload as ExternalSkillPackageInput;
          onImportDiscussionSkill?.(pkg, selectedDetail.url, selectedDetail.authorLogin || 'community');
          onClose();
          return;
        }
      }
      setErrorMessage(t('ugc.plaza.invalidPayload'));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloadingDetail(false);
    }
  };

  // Pre-share sanitization preview for party / collection archive
  const selectedPartyEntry = useMemo(
    () => battleEntries.find((e) => e.id === selectedPartyId) ?? initialShareParty ?? null,
    [battleEntries, selectedPartyId, initialShareParty],
  );
  const selectedCollection = useMemo(
    () => collections.find((c) => c.id === selectedCollectionId) ?? initialShareCollection ?? null,
    [collections, selectedCollectionId, initialShareCollection],
  );
  const partySanitization = useMemo(() => {
    if (publishMode !== 'single_party' || !selectedPartyEntry) return null;
    try {
      return sanitizePartyForSharing(selectedPartyEntry.data, {
        clearFriendNames: true,
        stripLocalPaths,
        clearNotes,
      });
    } catch {
      return null;
    }
  }, [publishMode, selectedPartyEntry, stripLocalPaths, clearNotes]);

  const selectedPartyDataVersion = useMemo(() => {
    if (!selectedPartyEntry) return '0';
    const c = readChaldeaConfig(selectedPartyEntry.data);
    return c.kind === 'ready' && c.value.dataVersion ? String(c.value.dataVersion) : '0';
  }, [selectedPartyEntry]);

  // Probe cached fresh StressReport whenever the selected party changes in Publish tab
  useEffect(() => {
    if (publishMode !== 'single_party' || !selectedPartyEntry) {
      setPrecheckReport(null);
      setPrecheckFresh(false);
      setPrecheckError(null);
      return;
    }
    let alive = true;
    setPrecheckError(null);
    const input = buildStressPlanInputForParty(selectedPartyEntry, selectedPartyDataVersion);
    if (!input) {
      setPrecheckReport(null);
      setPrecheckFresh(false);
      return;
    }
    const fastFp = computeFingerprintFromPlanInput(input, 'fast');
    const stdFp = computeFingerprintFromPlanInput(input, 'standard');
    void Promise.all([
      sharedStressReportStore.loadFreshReport(selectedPartyEntry.id, stdFp),
      sharedStressReportStore.loadFreshReport(selectedPartyEntry.id, fastFp),
    ])
      .then(([stdRes, fastRes]) => {
        if (!alive) return;
        if (stdRes.report && !stdRes.stale) {
          setPrecheckReport(stdRes.report);
          setPrecheckFresh(true);
        } else if (fastRes.report && !fastRes.stale) {
          setPrecheckReport(fastRes.report);
          setPrecheckFresh(true);
        } else if (stdRes.report || fastRes.report) {
          setPrecheckReport(stdRes.report ?? fastRes.report);
          setPrecheckFresh(false);
        } else {
          setPrecheckReport(null);
          setPrecheckFresh(false);
        }
      })
      .catch(() => {
        if (!alive) return;
        setPrecheckReport(null);
        setPrecheckFresh(false);
      });
    return () => {
      alive = false;
    };
  }, [publishMode, selectedPartyEntry, selectedPartyDataVersion]);

  const selectedPartyTelemetrySummary = useMemo(() => {
    if (publishMode !== 'single_party' || !selectedPartyEntry) return null;
    const summaries = sharedTelemetryStore.getSummaries({ planId: selectedPartyEntry.id });
    if (summaries.length === 0) return null;
    const fallbackServer: TelemetryServer =
      activeScope.region === 'JP' ||
      activeScope.region === 'NA' ||
      activeScope.region === 'TW' ||
      activeScope.region === 'KR'
        ? activeScope.region
        : 'CN';
    return buildSanitizedUgcTelemetrySummary(summaries[0], fallbackServer);
  }, [publishMode, selectedPartyEntry, activeScope.region, localLiquidityProfile]);

  const publishGate = useMemo(() => {
    if (publishMode !== 'single_party') return null;
    const cfg = partySanitization?.sanitized ?? selectedPartyEntry?.data ?? null;
    return evaluatePublishVerificationGate({
      config: cfg,
      stressReport: precheckReport,
      stressReportFresh: precheckFresh,
      chaldeaDataVersion: selectedPartyDataVersion,
      telemetrySummary: selectedPartyTelemetrySummary,
      unsupportedMechanicWaiver,
      waiverNote,
    });
  }, [
    publishMode,
    partySanitization,
    selectedPartyEntry,
    precheckReport,
    precheckFresh,
    selectedPartyDataVersion,
    selectedPartyTelemetrySummary,
    unsupportedMechanicWaiver,
    waiverNote,
  ]);

  const handleRunPrePublishCheck = async () => {
    if (!selectedPartyEntry || runningPrecheck) return;
    setRunningPrecheck(true);
    setPrecheckError(null);
    try {
      const input = buildStressPlanInputForParty(selectedPartyEntry, selectedPartyDataVersion);
      if (!input) {
        setPrecheckError(t('ugc.publishGate.statusBlockedInvalidConfig'));
        return;
      }
      const runner = new BatchStressRunner();
      const report = await runner.run({
        input,
        config: {
          profile: 'fast',
          rngMode: 'min_0.9',
          critPolicy: 'guaranteed_only',
          allowLongTask: false,
        },
      });
      await sharedStressReportStore.saveReport(report).catch(() => {});
      setPrecheckReport(report);
      setPrecheckFresh(true);
      toast.success(
        t('ugc.publishGate.precheckDoneToast', {
          rate: formatCompactPercent(report.simPassRate),
        }),
      );
    } catch (err) {
      setPrecheckError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningPrecheck(false);
    }
  };

  const collectionArchivePreview = useMemo(() => {
    if (publishMode !== 'collection_archive' || !selectedCollection) return null;
    const byId = new Map(battleEntries.map((e) => [e.id, e]));
    const memberEntries = selectedCollection.entryIds
      .map((id) => byId.get(id))
      .filter((e): e is BattleEntry => Boolean(e));
    if (memberEntries.length === 0) return null;
    try {
      return buildPartyCollectionArchive(selectedCollection, memberEntries, {
        clearFriendNames: true,
        stripLocalPaths,
        clearNotes,
      });
    } catch {
      return null;
    }
  }, [publishMode, selectedCollection, battleEntries, stripLocalPaths, clearNotes]);

  const handleInspectPublishRepo = async () => {
    if (!publishRepoUrl.trim() || inspectingPublishRepo) return;
    setInspectingPublishRepo(true);
    setErrorMessage(null);
    try {
      if (publishMode === 'navigation_pack_repo') {
        const navInspect = await ugcNavCollectionInspect(publishRepoUrl.trim());
        setPublishRepoInspect({
          repoRef: navInspect.repoRef,
          resolvedRef: navInspect.resolvedRef,
          commitSha: navInspect.commitSha,
          treeSha: '',
          subtreeFingerprint: '',
          detectedKind: 'navigation_pack_collection',
          collectionSummary: null,
          skillItems: [],
          navigationCollectionIndex: navInspect.index,
          warnings: [],
        });
        if (!publishTitle.trim()) {
          setPublishTitle(`[NavPack] ${navInspect.index.name}`);
        }
        return;
      }
      const res = await ugcInspectGitHubRepo({
        url: publishRepoUrl.trim(),
        expectedKind:
          publishMode === 'collection_repo'
            ? 'party_collection'
            : publishMode === 'localization_repo'
              ? 'wiki_localization_repo'
              : 'ai_skill',
      });
      setPublishRepoInspect(res);
      if (!publishTitle.trim()) {
        if (res.localizationRepoSummary) {
          setPublishTitle(
            buildLocalizationRepoDiscussionTitle({
              displayName: res.localizationRepoSummary.name,
              targetLocale: res.localizationRepoSummary.targetLocale,
              servantCount: res.localizationRepoSummary.servantCount,
            }),
          );
        } else if (res.collectionSummary) {
          setPublishTitle(
            buildCollectionDiscussionTitle({
              schemaVersion: 1,
              kind: 'fgaa.onlinePartyCollection',
              id: res.collectionSummary.id,
              displayName: res.collectionSummary.name,
              description: res.collectionSummary.description,
              region: res.collectionSummary.region,
              tags: res.collectionSummary.tags,
              itemCount: res.collectionSummary.itemCount,
              isRepoSubscription: true,
              previewItems: res.collectionSummary.previewItems.map((p) => ({ title: p.title })),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          );
        } else if (res.skillItems[0]) {
          const first = res.skillItems[0];
          setPublishTitle(
            buildSkillDiscussionTitle({
              schemaVersion: 1,
              kind: 'fgaa.onlineAiSkill',
              id: first.rawId,
              version: first.version,
              title: first.title,
              when: first.when,
              tools: first.tools,
              effects: first.effects,
              tags: [],
              isRepoReference: true,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          );
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectingPublishRepo(false);
    }
  };

  const handleCopyManualText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('ugc.plaza.copiedNotice'));
    } catch {
      toast.error(t('ugc.plaza.copyFailedNotice'));
    }
  };

  const buildPublishInput = (): { title: string; payload: UgcPublishPayload } => {
    const tags = publishTags
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const now = new Date().toISOString();

    if (publishMode === 'single_party') {
      if (!partySanitization) throw new Error(t('ugc.plaza.errSelectParty'));
      if (!publishGate || !publishGate.canPublish) {
        throw new Error(t('ugc.publishGate.blockedSubmitHint'));
      }
      const meta = extractOnlinePartyMeta(partySanitization.sanitized, {
        tags,
        description: publishIntro.trim(),
        verification: publishGate.verificationMeta ?? undefined,
        ...(publishGate.verificationMeta?.telemetrySummary
          ? { telemetrySummary: publishGate.verificationMeta.telemetrySummary }
          : {}),
      });
      return {
        title: publishTitle.trim() || buildPartyDiscussionTitle(meta),
        payload: {
          marker: 'party',
          meta,
          data: partySanitization.sanitized,
        },
      };
    }

    if (publishMode === 'collection_archive') {
      if (!selectedCollection || !collectionArchivePreview) {
        throw new Error(t('ugc.plaza.errSelectCollection'));
      }
      const meta: OnlinePartyCollectionMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlinePartyCollection',
        id: selectedCollection.id,
        displayName: selectedCollection.name,
        description: publishIntro.trim() || selectedCollection.description,
        region: selectedCollection.region ?? null,
        tags: tags.length ? tags : selectedCollection.tags,
        itemCount: collectionArchivePreview.archive.entries.length,
        isRepoSubscription: false,
        previewItems: collectionArchivePreview.archive.entries.slice(0, 8).map((e) => ({
          title: e.title || String(e.data.autoskill_name || ''),
        })),
        createdAt: selectedCollection.createdAt,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || buildCollectionDiscussionTitle(meta),
        payload: {
          marker: 'collection',
          meta,
          data: collectionArchivePreview.archive,
        },
      };
    }

    if (publishMode === 'collection_repo') {
      if (!publishRepoInspect?.collectionSummary) {
        throw new Error(t('ugc.plaza.errInspectPartyRepo'));
      }
      const cs = publishRepoInspect.collectionSummary;
      const meta: OnlinePartyCollectionMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlinePartyCollection',
        id: cs.id,
        displayName: cs.name,
        description: publishIntro.trim() || cs.description,
        region: cs.region,
        tags: tags.length ? tags : cs.tags,
        itemCount: cs.itemCount,
        isRepoSubscription: true,
        previewItems: cs.previewItems.slice(0, 10).map((p) => ({ title: p.title })),
        createdAt: now,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || buildCollectionDiscussionTitle(meta),
        payload: {
          marker: 'collection',
          meta,
          repoRef: publishRepoInspect.repoRef,
          expectedRepoKind: 'party_collection',
        },
      };
    }

    if (publishMode === 'localization_repo') {
      if (!publishRepoInspect?.localizationRepoSummary) {
        throw new Error(t('wikiLoc.plaza.errInspectLocRepo'));
      }
      const ls = publishRepoInspect.localizationRepoSummary;
      const meta: OnlineLocalizationRepoMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlineLocalizationRepo',
        id: ls.id,
        displayName: ls.name,
        description: publishIntro.trim() || ls.description,
        targetLocale: ls.targetLocale === 'zh-TW' ? 'zh-TW' : 'zh-CN',
        servantCount: ls.servantCount,
        entityCount: ls.entityCount,
        moduleCoverage: ls.moduleCoverage.length ? ls.moduleCoverage : [...ALL_LOCALIZATION_MODULES],
        isRepoSubscription: true,
        previewServants: ls.previewServants.slice(0, 12).map((p) => ({
          svtId: p.svtId,
          collectionNo: p.collectionNo,
          nameCn: p.nameCn || p.nameJp || `ID ${p.svtId}`,
          modules: p.modules,
        })),
        tags,
        createdAt: now,
        updatedAt: now,
      };
      return {
        title:
          publishTitle.trim() ||
          buildLocalizationRepoDiscussionTitle({
            displayName: meta.displayName,
            targetLocale: meta.targetLocale,
            servantCount: meta.servantCount,
          }),
        payload: {
          marker: 'localization_repo',
          meta,
          repoRef: publishRepoInspect.repoRef,
          expectedRepoKind: 'wiki_localization_repo',
        },
      };
    }

    if (publishMode === 'navigation_pack_repo') {
      if (!publishRepoInspect?.navigationCollectionIndex) {
        throw new Error(t('nav.ugc.errInspectNavRepo'));
      }
      const idx = publishRepoInspect.navigationCollectionIndex;
      const meta = {
        schemaVersion: 1,
        kind: 'fgaa.navigationPack',
        packId: idx.collectionId,
        packVersion: '1.0.0',
        packSha256: '',
        byteLength: 0,
        displayName: idx.name,
        description: publishIntro.trim() || idx.description,
        region: (idx.packs[0]?.region as UgcRegion) || 'cn',
        locale: idx.packs[0]?.locale || 'zh-CN',
        scopeKind: 'chapter',
        minHostCapabilityVersion: idx.minHostCapabilityVersion,
        questKeys: Object.keys(idx.byQuestKey),
        verifiedStartsByQuest: Object.fromEntries(
          idx.packs.flatMap((p) => Object.entries(p.verifiedStartsByQuest)),
        ),
        verificationTier: 'rules_replayed',
        eventWindow: null,
        tags,
        isRepoSubscription: true,
        createdAt: now,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || `[NavCollection] ${idx.name}`,
        payload: {
          marker: 'navigation_pack',
          meta,
          repoRef: publishRepoInspect.repoRef,
          expectedRepoKind: 'navigation_pack_collection',
        },
      };
    }

    if (publishMode === 'single_skill') {
      const skill = installedSkills.find((s) => s.record.qualifiedId === selectedSkillId);
      if (!skill) throw new Error(t('ugc.plaza.errSelectSkill'));
      const meta: OnlineAiSkillMeta = {
        schemaVersion: 1,
        kind: 'fgaa.onlineAiSkill',
        id: skill.pkg.manifest.id,
        version: skill.pkg.manifest.version,
        title: skill.pkg.manifest.title,
        when: skill.pkg.manifest.when,
        tools: skill.pkg.manifest.tools,
        effects: skill.pkg.manifest.effects,
        tags,
        isRepoReference: false,
        createdAt: skill.record.installedAt,
        updatedAt: now,
      };
      return {
        title: publishTitle.trim() || buildSkillDiscussionTitle(meta),
        payload: {
          marker: 'skill',
          meta,
          data: skill.pkg,
        },
      };
    }

    if (!publishRepoInspect || publishRepoInspect.skillItems.length === 0) {
      throw new Error(t('ugc.plaza.errInspectSkillRepo'));
    }
    const first = publishRepoInspect.skillItems[0];
    const expectedRepoKind =
      publishRepoInspect.detectedKind === 'ai_skill_directory'
        ? 'ai_skill_directory'
        : 'ai_skill_single';
    const meta: OnlineAiSkillMeta = {
      schemaVersion: 1,
      kind: 'fgaa.onlineAiSkill',
      id: first.rawId,
      version: first.version,
      title: first.title,
      when: first.when,
      tools: first.tools,
      effects: first.effects,
      tags,
      isRepoReference: true,
      repoEntryKind: expectedRepoKind,
      createdAt: now,
      updatedAt: now,
    };
    return {
      title: publishTitle.trim() || buildSkillDiscussionTitle(meta),
      payload: {
        marker: 'skill',
        meta,
        repoRef: publishRepoInspect.repoRef,
        expectedRepoKind,
      },
    };
  };

  const handlePublishOrBuildManual = async (manualOnly: boolean) => {
    setPublishing(true);
    setErrorMessage(null);
    setPublishedUrl(null);
    setManualSubmission(null);
    try {
      if (publishMode === 'navigation_pack_file') {
        const trimmedPath = navPublishFilePath.trim();
        if (!trimmedPath) {
          throw new Error(t('nav.settings.filePathRequired'));
        }
        const tags = publishTags
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const res = await ugcNavPackPublishFile({
          sourceId,
          title: publishTitle.trim() || trimmedPath.split(/[\\/]/).pop() || 'Navigation Pack',
          introduction: publishIntro.trim(),
          filePath: trimmedPath,
          tags,
        });
        setPublishedUrl(res.url);
        return;
      }
      const { title, payload } = buildPublishInput();
      if (manualOnly || !tokenStatus.configured || !tokenStatus.enabled) {
        const manual = await ugcBuildManualSubmission({
          kind,
          title,
          introduction: publishIntro.trim(),
          payload,
        });
        setManualSubmission(manual);
      } else {
        const res = await ugcPublishDiscussion({
          sourceId,
          kind,
          title,
          introduction: publishIntro.trim(),
          payload,
        });
        setPublishedUrl(res.url);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishing(false);
    }
  };

  const activeSanitizerWarnings =
    publishMode === 'single_party'
      ? (partySanitization?.warnings ?? [])
      : publishMode === 'collection_archive'
        ? (collectionArchivePreview?.warnings ?? [])
        : [];
  const hasLocalPathWarning = activeSanitizerWarnings.some((w) => w.kind === 'local_path');

  const modalTitle =
    kind === 'party'
      ? t('ugc.plaza.titleParty')
      : kind === 'localization'
        ? t('wikiLoc.plaza.titleLocalization')
        : kind === 'navigation'
          ? t('nav.ugc.plazaTitle')
          : t('ugc.plaza.titleSkill');

  const bodyContent = (
      <div className={embedded ? 'space-y-4 text-sm' : 'p-4 max-w-4xl mx-auto space-y-4 text-sm'}>
        {/* Top bar: tabs + source selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div role="tablist" aria-label={modalTitle} className="flex items-center gap-1.5">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'browse'}
              onClick={() => setTab('browse')}
              className={`${formButtonClass} min-h-[40px] sm:min-h-0 ${tab === 'browse' ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
            >
              {t('ugc.plaza.browseTab')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'publish'}
              onClick={() => setTab('publish')}
              className={`${formButtonClass} min-h-[40px] sm:min-h-0 ${tab === 'publish' ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
            >
              {t('ugc.plaza.publishTab')}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <SelectInput
              aria-label={t('ugc.plaza.sourceSelectorLabel')}
              value={sourceId}
              onValueChange={setSourceId}
              className="min-w-[160px]"
            >
              {enabledSources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id === 'official' ? t('ugc.settings.officialSourceName') : s.displayName}
                </option>
              ))}
            </SelectInput>
            {listMode && (
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                {listMode === 'graphql'
                  ? t('ugc.plaza.modeGraphql')
                  : t('ugc.plaza.modePublicHtml')}
              </span>
            )}
          </div>
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-error/30 bg-error/10 p-3 text-xs text-error"
          >
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <div
            role="status"
            className="rounded-xl border border-success/30 bg-success/12 p-3 text-xs text-success"
          >
            {statusMessage}
          </div>
        )}

        {/* BROWSE TAB */}
        {tab === 'browse' && (
          <div className="space-y-3">
            {/* Search & direct URL import */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <div className="flex min-w-0 flex-wrap gap-1.5">
                <input
                  type="text"
                  aria-label={t('ugc.plaza.searchButtonAria')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void fetchList(false);
                  }}
                  placeholder={t('ugc.plaza.searchPlaceholder')}
                  className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary text-xs`}
                />
                <button
                  type="button"
                  aria-label={t('ugc.plaza.searchButtonAria')}
                  title={t('ugc.plaza.searchButtonAria')}
                  disabled={loadingList}
                  onClick={() => void fetchList(false)}
                  className={formButtonClass}
                >
                  <Search size={14} />
                </button>
              </div>
              <div className="flex min-w-0 flex-wrap gap-1.5">
                <input
                  type="url"
                  aria-label={t('ugc.plaza.importByUrl')}
                  value={directUrl}
                  onChange={(e) => setDirectUrl(e.target.value)}
                  placeholder={t('ugc.plaza.importByUrlPlaceholder')}
                  className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary text-xs`}
                />
                <button
                  type="button"
                  disabled={!directUrl.trim() || loadingDetail}
                  onClick={() => void handleLoadByUrl()}
                  className={formButtonClass}
                >
                  {loadingDetail ? <Loader2 size={14} className="animate-spin text-accent" /> : <Link2 size={14} />}
                  <span>{t('ugc.plaza.importByUrl')}</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              {(kind === 'party' || kind === 'navigation') && (
                <div
                  className="flex flex-wrap items-center gap-1"
                  data-testid="fgaa-ugc-region-filter"
                  role="group"
                  aria-label={t('ugc.plaza.regionGroupAria')}
                >
                  <span className="text-text-secondary mr-1">
                    {t('ugc.plaza.regionFilterLabel')}
                  </span>
                  {UGC_REGION_OPTIONS.map((reg) => {
                    const active = regionFilter === reg;
                    return (
                      <button
                        key={reg}
                        type="button"
                        aria-pressed={active}
                        data-testid={`fgaa-ugc-region-btn-${reg.toLowerCase()}`}
                        onClick={() => setRegionFilter(reg)}
                        className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          active
                            ? 'border-accent bg-accent/15 text-accent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                        }`}
                      >
                        {reg === 'ALL' ? t('ugc.plaza.regionAll') : reg.toUpperCase()}
                      </button>
                    );
                  })}
                </div>
              )}
              {kind === 'localization' && (
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    className="flex flex-wrap items-center gap-1"
                    data-testid="fgaa-ugc-loc-type-filter"
                    role="group"
                    aria-label={t('ugc.plaza.typeGroupAria')}
                  >
                    {(
                      [
                        ['all', t('wikiLoc.plaza.typeAll')],
                        ['single_pack', t('wikiLoc.plaza.typeSinglePack')],
                        ['repo', t('wikiLoc.plaza.typeRepo')],
                      ] as const
                    ).map(([typeKey, label]) => (
                      <button
                        key={typeKey}
                        type="button"
                        aria-pressed={locTypeFilter === typeKey}
                        data-testid={`fgaa-ugc-loc-type-${typeKey}`}
                        onClick={() => setLocTypeFilter(typeKey)}
                        className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          locTypeFilter === typeKey
                            ? 'border-accent bg-accent/15 text-accent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div
                    className="flex flex-wrap items-center gap-1"
                    data-testid="fgaa-ugc-loc-module-filter"
                    role="group"
                    aria-label={t('ugc.plaza.moduleGroupAria')}
                  >
                    <span className="text-text-secondary">{t('wikiLoc.plaza.moduleFilterLabel')}</span>
                    {ALL_LOCALIZATION_MODULES.map((mod) => {
                      const active = locModuleFilter === mod;
                      return (
                        <button
                          key={mod}
                          type="button"
                          aria-pressed={active}
                          data-testid={`fgaa-ugc-loc-mod-${mod}`}
                          onClick={() => setLocModuleFilter(active ? null : mod)}
                          className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            active
                              ? 'border-accent bg-accent/15 text-accent'
                              : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                          }`}
                        >
                          {t(`wikiLoc.module.${mod}`)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <label
                className={`inline-flex items-center gap-1.5 ${
                  tokenStatus.configured && tokenStatus.enabled
                    ? 'text-text-primary'
                    : 'text-text-muted opacity-60'
                }`}
                title={
                  tokenStatus.configured && tokenStatus.enabled
                    ? undefined
                    : t('ugc.plaza.mineOnlyNeedToken')
                }
              >
                <CheckboxInput
                  disabled={!tokenStatus.configured || !tokenStatus.enabled}
                  checked={mineOnly}
                  onChange={(e) => setMineOnly(e.target.checked)}
                />
                <span>{t('ugc.plaza.mineOnly')}</span>
              </label>
            </div>

            {/* Navigation Pack Filter Bar (Milestone 4) */}
            {kind === 'navigation' && (
              <div
                data-testid="ugc-nav-filter-bar"
                className="rounded-xl border border-border bg-bg-secondary/80 p-3 space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    data-testid="ugc-nav-questkey-filter"
                    aria-label={t('nav.ugc.filterQuestKeyLabel')}
                    value={navQuestKeyFilter}
                    onChange={(e) => setNavQuestKeyFilter(e.target.value)}
                    placeholder={t('nav.ugc.filterQuestKeyPlaceholder')}
                    className={`${formInputClass} min-w-[180px] flex-1 rounded-lg bg-bg-primary text-xs font-mono`}
                  />
                  <div
                    role="group"
                    aria-label={t('nav.ugc.startFilterAria')}
                    className="flex flex-wrap items-center gap-1"
                  >
                    {(['all', 'terminal', 'map', 'quest_list'] as const).map((st) => (
                      <button
                        key={st}
                        type="button"
                        aria-pressed={navStartFilter === st}
                        data-testid={`ugc-nav-start-filter-${st}`}
                        onClick={() => setNavStartFilter(st)}
                        className={`min-h-[36px] sm:min-h-0 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                          navStartFilter === st
                            ? 'accent-action border-transparent'
                            : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                        }`}
                      >
                        {st === 'all'
                          ? t('ugc.plaza.regionAll')
                          : t(`nav.starts.${st}`, { defaultValue: st })}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-secondary">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <CheckboxInput
                        data-testid="ugc-nav-filter-compatible"
                        checked={navCompatibleOnly}
                        onChange={(e) => setNavCompatibleOnly(e.target.checked)}
                      />
                      <span>{t('nav.ugc.compatibleOnly')}</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <CheckboxInput
                        data-testid="ugc-nav-filter-hide-expired"
                        checked={navHideExpired}
                        onChange={(e) => setNavHideExpired(e.target.checked)}
                      />
                      <span>{t('nav.ugc.hideExpired')}</span>
                    </label>
                  </div>
                  {navCanRollback && (
                    <button
                      type="button"
                      data-testid="ugc-nav-quick-rollback"
                      onClick={() =>
                        void navRollback().then(() => {
                          toast.success(t('nav.settings.rollbackSuccess'));
                        })
                      }
                      className={formButtonClass}
                    >
                      <RotateCcw size={13} />
                      <span>{t('nav.settings.rollbackCatalog')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Local Smart Sort & Filter Bar (Party Plaza, 100% Client-Side) */}
            {kind === 'party' && (
              <div
                data-testid="ugc-plaza-smart-sort-bar"
                className="rounded-xl border border-border bg-bg-secondary/80 p-2.5 space-y-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    role="group"
                    aria-label={t('ugc.smartSort.sortGroupAria')}
                    className="flex flex-wrap items-center gap-1"
                  >
                    <span className="inline-flex items-center gap-1 text-text-secondary mr-1">
                      <ArrowUpDown size={12} aria-hidden="true" />
                      <span>{t('ugc.smartSort.sortLabel')}</span>
                    </span>
                    {PLAZA_SORT_MODES.map((mode) => {
                      const active = sortMode === mode;
                      const labelKey =
                        mode === 'box_smart'
                          ? 'ugc.smartSort.sortBoxSmart'
                          : mode === 'stability'
                            ? 'ugc.smartSort.sortStability'
                            : mode === 'efficiency'
                              ? 'ugc.smartSort.sortEfficiency'
                              : 'ugc.smartSort.sortDefault';
                      return (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={active}
                          data-testid={`ugc-plaza-sort-${mode}`}
                          onClick={() => setSortMode(mode)}
                          className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            active
                              ? 'accent-action border-transparent font-semibold'
                              : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                          }`}
                        >
                          {t(labelKey)}
                        </button>
                      );
                    })}
                  </div>
                  <span
                    data-testid="ugc-plaza-local-privacy-badge"
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px] text-text-secondary"
                  >
                    <Lock size={11} className="shrink-0 text-success" aria-hidden="true" />
                    <span>{t('ugc.smartSort.localOnlyPrivacyBadge')}</span>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[11px] text-text-secondary">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <CheckboxInput
                      data-testid="ugc-plaza-filter-min95"
                      checked={Boolean(plazaFilters.minPassRate95)}
                      onChange={(e) =>
                        setPlazaFilters((prev) => ({ ...prev, minPassRate95: e.target.checked }))
                      }
                    />
                    <span>{t('ugc.smartSort.filterMinPass95')}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <CheckboxInput
                      data-testid="ugc-plaza-filter-nocrit"
                      checked={Boolean(plazaFilters.excludeCritLuck)}
                      onChange={(e) =>
                        setPlazaFilters((prev) => ({
                          ...prev,
                          excludeCritLuck: e.target.checked,
                        }))
                      }
                    />
                    <span>{t('ugc.smartSort.filterExcludeCrit')}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <CheckboxInput
                      data-testid="ugc-plaza-filter-nomismatch"
                      checked={Boolean(plazaFilters.excludeMismatch)}
                      onChange={(e) =>
                        setPlazaFilters((prev) => ({
                          ...prev,
                          excludeMismatch: e.target.checked,
                        }))
                      }
                    />
                    <span>{t('ugc.smartSort.filterHideMismatch')}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <CheckboxInput
                      data-testid="ugc-plaza-filter-nowaived"
                      checked={Boolean(plazaFilters.hideWaivedUnverified)}
                      onChange={(e) =>
                        setPlazaFilters((prev) => ({
                          ...prev,
                          hideWaivedUnverified: e.target.checked,
                        }))
                      }
                    />
                    <span>{t('ugc.smartSort.filterHideWaived')}</span>
                  </label>
                </div>
              </div>
            )}

            {/* Detail preview panel */}
            {selectedDetail && (
              <div
                data-testid="ugc-plaza-detail-panel"
                className="rounded-xl border border-accent/40 bg-bg-secondary p-4 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-text-primary break-words">
                      {selectedDetail.title}
                    </div>
                    <div className="mt-0.5 text-xs text-text-secondary flex flex-wrap items-center gap-2">
                      <span>@{selectedDetail.authorLogin}</span>
                      <span>·</span>
                      <span>
                        {t('ugc.plaza.storageMode', { mode: selectedDetail.manifest.mode })}
                      </span>
                      {selectedDetail.isSubscribable ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-[var(--color-accent-text)]">
                          <GitBranch size={11} />
                          {t('ugc.plaza.supportsRepoUpdates')}
                        </span>
                      ) : (
                        <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-secondary">
                          {t('ugc.plaza.oneTimeDownloadBadge')}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {kind === 'party' && (
                      <button
                        type="button"
                        data-testid="ugc-plaza-ai-adapt-detail"
                        onClick={() => handleAiAdaptDetail(selectedDetail)}
                        className={`${formButtonClass} min-h-[40px] border-accent/40 bg-accent/10 text-[var(--color-accent-text)] enabled:hover:bg-accent/15`}
                      >
                        <Sparkles size={14} />
                        <span>{t('ugc.plaza.aiAdaptParty')}</span>
                      </button>
                    )}
                    <a
                      href={selectedDetail.url}
                      target="_blank"
                      rel="noreferrer"
                      className={`${formButtonClass} min-h-[40px]`}
                    >
                      <ExternalLink size={13} />
                      <span>{t('ugc.plaza.originalPost')}</span>
                    </a>
                    <button
                      type="button"
                      data-testid="ugc-plaza-detail-install-btn"
                      disabled={downloadingDetail}
                      onClick={() => void handleDownloadDetail()}
                      className={`${primaryButtonClass} min-h-[40px]`}
                    >
                      {downloadingDetail ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Download size={14} />
                      )}
                      <span>
                        {kind === 'party'
                          ? selectedDetail.isSubscribable
                            ? t('ugc.plaza.subscribeCollection')
                            : selectedDetail.marker === 'collection'
                              ? t('ugc.plaza.downloadArchive')
                              : t('ugc.plaza.downloadParty')
                          : kind === 'localization'
                            ? selectedDetail.isSubscribable
                              ? t('wikiLoc.plaza.subscribeLocRepo')
                              : t('wikiLoc.plaza.downloadSinglePack')
                            : kind === 'navigation'
                              ? selectedDetail.isSubscribable
                                ? t('nav.ugc.inspectAndSubscribeCollection')
                                : t('nav.ugc.installNavPack')
                              : selectedDetail.isSubscribable
                                ? t('ugc.plaza.inspectRepoSkill')
                                : t('ugc.plaza.importSingleSkill')}
                      </span>
                    </button>
                  </div>
                </div>
                {kind === 'party' && selectedDetail.marker === 'party' && (
                  <VerificationBadge
                    variant="detail"
                    status={detailVerificationStatus}
                    verification={detailVerification}
                    verdict={detailVerdict}
                    verifying={verifyingDetail}
                    verifyError={verifyDetailError}
                    hasLocalBox={hasLocalBox}
                    canVerifyLocally={Boolean(
                      selectedDetail.payload && typeof selectedDetail.payload === 'object',
                    )}
                    onVerifyLocal={(opts) =>
                      void handleVerifyDetail(false, opts?.forceOnCurrentData)
                    }
                    onVerifyWithBox={(opts) =>
                      void handleVerifyDetail(true, opts?.forceOnCurrentData)
                    }
                  />
                )}
                {kind === 'navigation' && (() => {
                  const navMeta =
                    selectedDetail.meta && typeof selectedDetail.meta === 'object'
                      ? (selectedDetail.meta as Partial<OnlineNavigationPackMeta>)
                      : null;
                  if (!navMeta) return null;
                  const expired = isEventWindowExpired(navMeta.eventWindow);
                  const compatible =
                    typeof navMeta.minHostCapabilityVersion !== 'number' ||
                    navMeta.minHostCapabilityVersion <= HOST_NAV_PACK_CAPABILITY_VERSION;
                  const startsMap = navMeta.verifiedStartsByQuest ?? {};
                  const gapsMap = navMeta.missingGapsByQuest ?? {};
                  return (
                    <div
                      data-testid="ugc-nav-detail-preview"
                      className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-medium text-text-primary">
                          {navMeta.packId} · v{navMeta.packVersion ?? '1.0.0'}
                          {typeof navMeta.byteLength === 'number' && navMeta.byteLength > 0
                            ? ` · ${(navMeta.byteLength / 1024).toFixed(1)} KiB`
                            : ''}
                        </span>
                        <NavigationVerificationBadge
                          badgeKind={
                            !compatible
                              ? 'incompatible'
                              : expired
                                ? 'expired'
                                : navMeta.verificationTier === 'author_reported_device'
                                  ? 'author_reported_device'
                                  : 'rules_replayed'
                          }
                          compact
                        />
                      </div>
                      {Array.isArray(navMeta.questKeys) && navMeta.questKeys.length > 0 && (
                        <div className="space-y-1.5">
                          {navMeta.questKeys.map((qk) => {
                            const starts = startsMap[qk] ?? [];
                            const gaps = gapsMap[qk] ?? [];
                            return (
                              <div
                                key={qk}
                                className="rounded-lg border border-border bg-bg-secondary px-2.5 py-2 space-y-1"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                  <span className="font-mono font-medium text-text-primary">{qk}</span>
                                  <div className="flex flex-wrap items-center gap-1">
                                    {starts.map((st) => (
                                      <span
                                        key={st}
                                        className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] text-text-primary"
                                      >
                                        <Compass className="h-3 w-3 text-accent" aria-hidden="true" />
                                        {t(`nav.starts.${st}`, { defaultValue: st })}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                                {gaps.length > 0 && (
                                  <div className="text-[11px] text-amber-700 dark:text-amber-300">
                                    {t('nav.ugc.missingGapsPrefix')}: {gaps.join(' · ')}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <div className="flex items-start gap-1.5 text-[11px] text-text-muted">
                        <CloudOff className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('nav.webdavLocalOnlyNotice')}</span>
                      </div>
                    </div>
                  );
                })()}
                {selectedDetail.introduction && (
                  <p className="rounded-lg border border-border bg-bg-primary/60 p-2.5 text-xs text-text-secondary whitespace-pre-wrap break-words">
                    {selectedDetail.introduction}
                  </p>
                )}
              </div>
            )}

            {/* Discussion cards */}
            {loadingList && items.length === 0 ? (
              <div role="status" className="py-10 text-center text-xs text-text-muted">
                <Loader2 size={18} className="mx-auto mb-2 animate-spin text-accent" />
                {t('ugc.plaza.loadingPosts')}
              </div>
            ) : (kind === 'party' ? rankedPartyItems.length : visibleItems.length) === 0 ? (
              <div className="py-10 text-center text-xs text-text-muted space-y-2">
                <div>
                  {kind === 'party' && regionFilter !== 'ALL' && items.length > 0
                    ? t('ugc.plaza.emptyForRegion', { region: regionFilter.toUpperCase() })
                    : t('ugc.plaza.empty')}
                </div>
                {kind === 'party' && regionFilter !== 'ALL' && items.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setRegionFilter('ALL')}
                    className={formButtonClass}
                  >
                    {t('ugc.plaza.showAllRegions')}
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2" data-testid="ugc-plaza-card-list">
                {(kind === 'party'
                  ? (rankedPartyItems as Array<
                      RankedPlazaItem<UgcDiscussionSummary> | { item: UgcDiscussionSummary }
                    >)
                  : visibleItems.map(
                      (item): RankedPlazaItem<UgcDiscussionSummary> | { item: UgcDiscussionSummary } => ({
                        item,
                      }),
                    )
                ).map((entry) => {
                  const item = entry.item;
                  const ranked: RankedPlazaItem<UgcDiscussionSummary> | null =
                    'boxFit' in entry ? entry : null;
                  const itemRegion = resolveDiscussionRegion(item);
                  return (
                  <div
                    key={item.id}
                    data-testid={`ugc-plaza-card-${item.id}`}
                    className="rounded-xl border border-border bg-bg-secondary p-3 flex flex-wrap items-center justify-between gap-2 hover:border-accent/40 transition-colors min-w-0"
                  >
                    <button
                      type="button"
                      onClick={() => void handleOpenDetail(item)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className="font-medium text-text-primary truncate max-w-full">
                          {item.title}
                        </span>
                        {item.isRepoReference && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] text-[var(--color-accent-text)]">
                            <GitBranch size={10} />
                            {t('ugc.plaza.githubRepoBadge')}
                          </span>
                        )}
                        {itemRegion && (
                          <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] text-text-secondary">
                            {itemRegion.toUpperCase()}
                          </span>
                        )}
                      </div>
                      {ranked && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <VerificationBadge
                            variant="pill"
                            status={ranked.verificationStatus}
                            verification={ranked.verification}
                            verdict={ranked.verdict}
                            testId={`ugc-plaza-verify-pill-${item.id}`}
                          />
                          {ranked.boxFit.tier !== 'unknown' && (
                            <span
                              data-testid={`ugc-plaza-boxfit-${item.id}`}
                              data-box-fit-tier={ranked.boxFit.tier}
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${boxFitPillClasses(ranked.boxFit.tier)}`}
                            >
                              {ranked.boxFit.tier === 'ready'
                                ? t('ugc.smartSort.boxFitReady')
                                : ranked.boxFit.tier === 'buildable_or_support'
                                  ? t('ugc.smartSort.boxFitBuildable')
                                  : t('ugc.smartSort.boxFitMissingCore', {
                                      count: ranked.boxFit.missingCount,
                                    })}
                            </span>
                          )}
                          {ranked.medianDurationSec !== null && (
                            <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-mono tabular-nums text-text-secondary">
                              {t('ugc.smartSort.medianDurationShort', {
                                sec: Math.round(ranked.medianDurationSec),
                              })}
                            </span>
                          )}
                          {ranked.supportHitRate !== null && (
                            <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-mono tabular-nums text-text-secondary">
                              {t('ugc.smartSort.supportHitRate', {
                                rate: formatCompactPercent(ranked.supportHitRate),
                              })}
                            </span>
                          )}
                        </div>
                      )}
                      {kind === 'navigation' && (() => {
                        const navMeta =
                          item.meta && typeof item.meta === 'object'
                            ? (item.meta as Partial<OnlineNavigationPackMeta>)
                            : null;
                        if (!navMeta) return null;
                        const expired = isEventWindowExpired(navMeta.eventWindow);
                        const compatible =
                          typeof navMeta.minHostCapabilityVersion !== 'number' ||
                          navMeta.minHostCapabilityVersion <= HOST_NAV_PACK_CAPABILITY_VERSION;
                        const allStarts = [
                          ...new Set(Object.values(navMeta.verifiedStartsByQuest ?? {}).flat()),
                        ];
                        return (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <NavigationVerificationBadge
                              badgeKind={
                                !compatible
                                  ? 'incompatible'
                                  : expired
                                    ? 'expired'
                                    : !allStarts.includes('terminal') && allStarts.length > 0
                                      ? 'partial_start_only'
                                      : navMeta.verificationTier === 'author_reported_device'
                                        ? 'author_reported_device'
                                        : 'rules_replayed'
                              }
                              compact
                              data-testid={`ugc-nav-card-badge-${item.id}`}
                            />
                            {Array.isArray(navMeta.questKeys) &&
                              navMeta.questKeys.slice(0, 3).map((qk) => (
                                <span
                                  key={qk}
                                  className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] text-text-secondary"
                                >
                                  {qk}
                                </span>
                              ))}
                            {allStarts.map((st) => (
                              <span
                                key={st}
                                className="rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px] text-text-secondary"
                              >
                                {t(`nav.starts.${st}`, { defaultValue: st })}
                              </span>
                            ))}
                          </div>
                        );
                      })()}
                      <div className="mt-1 text-[11px] text-text-secondary truncate">
                        @{item.authorLogin} · #{item.number} · {item.updatedAt.slice(0, 10)}
                        {item.tags.length > 0 ? ` · ${item.tags.join(' / ')}` : ''}
                      </div>
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {kind === 'party' && (
                        <button
                          type="button"
                          data-testid={`ugc-plaza-ai-adapt-card-${item.id}`}
                          aria-label={t('ugc.plaza.aiAdaptParty')}
                          title={t('ugc.plaza.aiAdaptParty')}
                          onClick={() => handleAiAdaptSummary(item)}
                          className={`${formButtonClass} min-h-[40px] border-accent/40 bg-accent/10 text-[var(--color-accent-text)] enabled:hover:bg-accent/15`}
                        >
                          <Sparkles size={14} />
                          <span>{t('ugc.plaza.aiAdaptShort')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`ugc-plaza-view-card-${item.id}`}
                        onClick={() => void handleOpenDetail(item)}
                        className={`${formButtonClass} min-h-[40px]`}
                      >
                        {t('ugc.plaza.viewPost')}
                      </button>
                      {item.isMine && tokenStatus.configured && tokenStatus.enabled && (
                        <button
                          type="button"
                          title={t('ugc.plaza.deletePost')}
                          aria-label={t('ugc.plaza.deletePost')}
                          disabled={deletingId === item.id}
                          onClick={() => setPendingDeleteItem(item)}
                          className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 items-center justify-center gap-1 rounded-lg border border-error/30 px-2 py-1.5 text-xs text-error hover:bg-error/10 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {deletingId === item.id ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                  );
                })}
                {hasNextPage && (
                  <div className="pt-2 text-center">
                    <button
                      type="button"
                      disabled={loadingList}
                      onClick={() => void fetchList(true)}
                      className={formButtonClass}
                    >
                      {loadingList && <Loader2 size={13} className="animate-spin text-accent" />}
                      <span>{t('ugc.plaza.loadMore')}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* PUBLISH TAB */}
        {tab === 'publish' && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2" role="group" aria-label={t('ugc.plaza.publishTab')}>
              {kind === 'party' ? (
                <>
                  {(
                    [
                      ['single_party', t('ugc.plaza.modeSingleParty')],
                      ['collection_archive', t('ugc.plaza.modeCollectionArchive')],
                      ['collection_repo', t('ugc.plaza.modeCollectionRepo')],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={publishMode === m}
                      onClick={() => setPublishMode(m)}
                      className={`${formButtonClass} ${publishMode === m ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </>
              ) : kind === 'localization' ? (
                <button
                  type="button"
                  aria-pressed={publishMode === 'localization_repo'}
                  onClick={() => setPublishMode('localization_repo')}
                  className={`${formButtonClass} bg-accent/15 text-accent border-accent/40`}
                >
                  {t('wikiLoc.plaza.modeLocRepo')}
                </button>
              ) : kind === 'navigation' ? (
                <>
                  {(
                    [
                      ['navigation_pack_file', t('nav.ugc.modeSingleNavPack')],
                      ['navigation_pack_repo', t('nav.ugc.modeNavCollectionRepo')],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={publishMode === m}
                      onClick={() => setPublishMode(m)}
                      className={`${formButtonClass} ${publishMode === m ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </>
              ) : (
                <>
                  {(
                    [
                      ['single_skill', t('ugc.plaza.modeSingleSkill')],
                      ['skill_repo', t('ugc.plaza.modeSkillRepo')],
                    ] as const
                  ).map(([m, label]) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={publishMode === m}
                      onClick={() => setPublishMode(m)}
                      className={`${formButtonClass} ${publishMode === m ? 'bg-accent/15 text-accent border-accent/40' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </>
              )}
            </div>

            {publishMode === 'single_party' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.selectPartyLabel')}
                </label>
                <SelectInput
                  aria-label={t('ugc.plaza.selectPartyLabel')}
                  value={selectedPartyId}
                  onValueChange={setSelectedPartyId}
                  className="w-full"
                >
                  {battleEntries.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {String(entry.data.autoskill_name || entry.id)}
                    </option>
                  ))}
                </SelectInput>
              </div>
            )}

            {publishMode === 'collection_archive' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.selectCollectionLabel')}
                </label>
                <SelectInput
                  aria-label={t('ugc.plaza.selectCollectionLabel')}
                  value={selectedCollectionId}
                  onValueChange={setSelectedCollectionId}
                  className="w-full"
                >
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {t('ugc.plaza.collectionOptionCount', {
                        name: c.name,
                        count: c.entryIds.length,
                      })}
                    </option>
                  ))}
                </SelectInput>
              </div>
            )}

            {publishMode === 'navigation_pack_file' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('nav.settings.localFilePathLabel')}
                </label>
                <input
                  type="text"
                  value={navPublishFilePath}
                  onChange={(e) => setNavPublishFilePath(e.target.value)}
                  placeholder={t('nav.settings.localFilePathPlaceholder')}
                  className={`${formInputClass} w-full rounded-lg bg-bg-primary py-2 text-xs`}
                />
                <p className="text-[11px] text-text-muted">{t('nav.ugc.publishSizeHint')}</p>
              </div>
            )}

            {(publishMode === 'collection_repo' ||
              publishMode === 'skill_repo' ||
              publishMode === 'localization_repo' ||
              publishMode === 'navigation_pack_repo') && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.repoUrlInputLabel')}
                </label>
                <div className="flex min-w-0 flex-wrap gap-2">
                  <input
                    type="url"
                    aria-label={t('ugc.plaza.repoUrlInputLabel')}
                    value={publishRepoUrl}
                    onChange={(e) => setPublishRepoUrl(e.target.value)}
                    placeholder={t('ugc.plaza.repoUrlPlaceholder')}
                    className={`${formInputClass} min-w-0 flex-1 rounded-lg bg-bg-primary py-2 text-xs`}
                  />
                  <button
                    type="button"
                    disabled={!publishRepoUrl.trim() || inspectingPublishRepo}
                    onClick={() => void handleInspectPublishRepo()}
                    className={formButtonClass}
                  >
                    {inspectingPublishRepo && <Loader2 size={14} className="animate-spin text-accent" />}
                    <span>{t('ugc.collections.inspectRepo')}</span>
                  </button>
                </div>
                {publishRepoInspect && (
                  <div className="rounded-lg border border-success/30 bg-success/12 p-2.5 text-xs text-success">
                    {publishRepoInspect.navigationCollectionIndex
                      ? t('nav.ugc.repoInspectPassedNav', {
                          url: publishRepoInspect.repoRef.canonicalUrl,
                          count: publishRepoInspect.navigationCollectionIndex.packs.length,
                        })
                      : publishRepoInspect.localizationRepoSummary
                        ? t('wikiLoc.plaza.repoInspectPassedLoc', {
                            url: publishRepoInspect.repoRef.canonicalUrl,
                            count: publishRepoInspect.localizationRepoSummary.servantCount,
                          })
                        : publishRepoInspect.collectionSummary
                          ? t('ugc.plaza.repoInspectPassedParties', {
                              url: publishRepoInspect.repoRef.canonicalUrl,
                              count: publishRepoInspect.collectionSummary.itemCount,
                            })
                          : t('ugc.plaza.repoInspectPassedSkills', {
                              url: publishRepoInspect.repoRef.canonicalUrl,
                              count: publishRepoInspect.skillItems.length,
                            })}
                  </div>
                )}
              </div>
            )}

            {publishMode === 'single_skill' && (
              <div className="space-y-2">
                <label className="block text-xs font-medium text-text-secondary">
                  {t('ugc.plaza.selectSkillLabel')}
                </label>
                <SelectInput
                  aria-label={t('ugc.plaza.selectSkillLabel')}
                  value={selectedSkillId}
                  onValueChange={setSelectedSkillId}
                  className="w-full"
                >
                  {installedSkills.map((s) => (
                    <option key={s.record.qualifiedId} value={s.record.qualifiedId}>
                      {`${s.record.title} (${s.record.qualifiedId})`}
                    </option>
                  ))}
                </SelectInput>
              </div>
            )}

            {/* Option A Mario-Maker Pre-Publish Verification Gate */}
            {publishMode === 'single_party' && publishGate && (
              <div
                data-testid="ugc-publish-gate-card"
                data-gate-mode={publishGate.mode}
                className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5 text-xs min-w-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-text-primary">
                    {publishGate.mode === 'verified' ? (
                      <ShieldCheck size={15} className="text-success shrink-0" aria-hidden="true" />
                    ) : publishGate.mode === 'waived' ? (
                      <ShieldAlert size={15} className="text-warning shrink-0" aria-hidden="true" />
                    ) : (
                      <AlertTriangle size={15} className="text-warning shrink-0" aria-hidden="true" />
                    )}
                    <span>{t('ugc.publishGate.sectionTitle')}</span>
                  </span>
                  <button
                    type="button"
                    data-testid="ugc-publish-run-precheck-btn"
                    disabled={runningPrecheck || !selectedPartyEntry}
                    onClick={() => void handleRunPrePublishCheck()}
                    className={`inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 disabled:cursor-not-allowed ${
                      publishGate.mode === 'blocked'
                        ? 'accent-action border-transparent'
                        : 'border-border bg-bg-primary text-text-primary hover:bg-bg-hover'
                    }`}
                  >
                    {runningPrecheck ? (
                      <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Play size={13} aria-hidden="true" />
                    )}
                    <span>
                      {runningPrecheck
                        ? t('ugc.publishGate.runningPrecheck')
                        : precheckReport && precheckFresh
                          ? t('ugc.publishGate.rerunPrecheckButton')
                          : t('ugc.publishGate.runPrecheckButton')}
                    </span>
                  </button>
                </div>

                {publishGate.mode === 'verified' && publishGate.verificationMeta?.simulationProof && (
                  <div
                    role="status"
                    data-testid="ugc-publish-gate-status"
                    className="rounded-lg border border-success/30 bg-success/12 p-2.5 text-success space-y-1"
                  >
                    <div className="font-medium font-mono tabular-nums">
                      {publishGate.verificationMeta.telemetrySummary
                        ? t('ugc.publishGate.statusPassedWithTelemetry', {
                            rate: formatCompactPercent(
                              publishGate.verificationMeta.simulationProof.passRate,
                            ),
                            runs: publishGate.verificationMeta.telemetrySummary.runsCompleted,
                          })
                        : t('ugc.publishGate.statusPassed', {
                            rate: formatCompactPercent(
                              publishGate.verificationMeta.simulationProof.passRate,
                            ),
                          })}
                    </div>
                    <div className="text-[11px] text-text-secondary">
                      {t('ugc.publishGate.autoAttachHint')}
                    </div>
                  </div>
                )}

                {publishGate.mode === 'waived' && (
                  <div
                    role="status"
                    data-testid="ugc-publish-gate-status"
                    className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-warning"
                  >
                    {t('ugc.publishGate.statusWaived')}
                  </div>
                )}

                {publishGate.mode === 'blocked' && (
                  <div
                    role="status"
                    data-testid="ugc-publish-gate-status"
                    className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-warning"
                  >
                    {publishGate.blockReason === 'pass_rate_zero'
                      ? t('ugc.publishGate.statusBlockedZeroPass')
                      : publishGate.blockReason === 'invalid_config'
                        ? t('ugc.publishGate.statusBlockedInvalidConfig')
                        : t('ugc.publishGate.statusBlockedNotVerified')}
                  </div>
                )}

                {precheckError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-error/30 bg-error/10 p-2 text-error"
                  >
                    {t('ugc.publishGate.precheckError', { message: precheckError })}
                  </div>
                )}

                {/* Explicit unsupported-mechanic waiver opt-in */}
                {publishGate.mode !== 'verified' && (
                  <div className="space-y-2 pt-1 border-t border-border/70">
                    <label className="inline-flex items-start gap-2 cursor-pointer text-text-primary">
                      <CheckboxInput
                        data-testid="ugc-publish-waiver-checkbox"
                        checked={unsupportedMechanicWaiver}
                        onChange={(e) => setUnsupportedMechanicWaiver(e.target.checked)}
                      />
                      <span>{t('ugc.publishGate.waiverCheckboxLabel')}</span>
                    </label>
                    {unsupportedMechanicWaiver && (
                      <input
                        type="text"
                        data-testid="ugc-publish-waiver-note-input"
                        aria-label={t('ugc.publishGate.waiverCheckboxLabel')}
                        value={waiverNote}
                        onChange={(e) => setWaiverNote(e.target.value)}
                        placeholder={t('ugc.publishGate.waiverNotePlaceholder')}
                        className={`${formInputClass} w-full rounded-lg bg-bg-primary text-xs`}
                      />
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Pre-share sanitization panel */}
            {(publishMode === 'single_party' || publishMode === 'collection_archive') && (
              <div className="rounded-xl border border-border bg-bg-secondary p-3 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
                    <ShieldCheck size={14} className="text-success" />
                    <span>{t('ugc.plaza.sanitizerTitle')}</span>
                  </span>
                  <div className="flex items-center gap-3">
                    {hasLocalPathWarning && !stripLocalPaths && (
                      <button
                        type="button"
                        onClick={() => setStripLocalPaths(true)}
                        className="rounded border border-warning/30 bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning"
                      >
                        {t('ugc.plaza.stripPaths')}
                      </button>
                    )}
                    <label className="inline-flex items-center gap-1.5 text-text-secondary">
                      <CheckboxInput
                        checked={clearNotes}
                        onChange={(e) => setClearNotes(e.target.checked)}
                      />
                      <span>{t('ugc.plaza.clearNotesCheckbox')}</span>
                    </label>
                  </div>
                </div>
                {activeSanitizerWarnings.length === 0 ? (
                  <p className="text-success">
                    {t('ugc.plaza.sanitizerClean')}
                  </p>
                ) : (
                  <ul className="space-y-1 text-warning">
                    {activeSanitizerWarnings.map((w, idx) => (
                      <li key={idx} className="flex items-center gap-1.5">
                        <AlertTriangle size={12} className="shrink-0" />
                        <span>
                          {w.message} ({w.sample})
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">
                  {t('ugc.plaza.titleInputLabel')}
                </label>
                <input
                  type="text"
                  aria-label={t('ugc.plaza.titleInputLabel')}
                  value={publishTitle}
                  onChange={(e) => setPublishTitle(e.target.value)}
                  className={`${formInputClass} w-full rounded-lg bg-bg-primary text-xs`}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-text-secondary">
                  {t('ugc.plaza.tagsInputLabel')}
                </label>
                <input
                  type="text"
                  aria-label={t('ugc.plaza.tagsInputLabel')}
                  value={publishTags}
                  onChange={(e) => setPublishTags(e.target.value)}
                  placeholder={t('ugc.plaza.tagsPlaceholder')}
                  className={`${formInputClass} w-full rounded-lg bg-bg-primary text-xs`}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs text-text-secondary">
                {t('ugc.plaza.introLabel')}
              </label>
              <textarea
                rows={3}
                aria-label={t('ugc.plaza.introLabel')}
                value={publishIntro}
                onChange={(e) => setPublishIntro(e.target.value)}
                placeholder={t('ugc.plaza.introPlaceholder')}
                className={`${formInputClass} w-full rounded-lg bg-bg-primary py-2 text-xs`}
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {tokenStatus.configured && tokenStatus.enabled && (
                  <button
                    type="button"
                    data-testid="ugc-publish-direct-btn"
                    disabled={
                      publishing ||
                      (publishMode === 'single_party' && !publishGate?.canPublish)
                    }
                    onClick={() => void handlePublishOrBuildManual(false)}
                    className={`${primaryButtonClass} min-h-[40px] sm:min-h-0`}
                  >
                    {publishing ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Send size={14} />
                    )}
                    <span>{t('ugc.plaza.publishDirect')}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="ugc-publish-manual-btn"
                  disabled={
                    publishing ||
                    (publishMode === 'single_party' && !publishGate?.canPublish)
                  }
                  onClick={() => void handlePublishOrBuildManual(true)}
                  className={`${formButtonClass} min-h-[40px] sm:min-h-0`}
                >
                  <Copy size={14} />
                  <span>{t('ugc.plaza.buildManual')}</span>
                </button>
              </div>
              {publishMode === 'single_party' && !publishGate?.canPublish && (
                <p className="text-[11px] text-text-secondary">
                  {t('ugc.publishGate.blockedSubmitHint')}
                </p>
              )}
            </div>

            {publishedUrl && (
              <div className="rounded-xl border border-success/30 bg-success/12 p-3 text-xs text-success flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 size={14} />
                  <span>{t('ugc.plaza.publishSuccess', { url: publishedUrl })}</span>
                </span>
                <a
                  href={publishedUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline font-medium"
                >
                  {t('ugc.plaza.openPost')}
                </a>
              </div>
            )}

            {manualSubmission && (
              <div className="rounded-xl border border-border bg-bg-secondary p-3.5 space-y-2.5 text-xs">
                <div className="font-medium text-text-primary">
                  {t('ugc.plaza.manualPackGenerated', { mode: manualSubmission.storageMode })}
                </div>
                <p className="text-text-secondary whitespace-pre-wrap">
                  {manualSubmission.instructions}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyManualText(manualSubmission.body)}
                    className={formButtonClass}
                  >
                    <Copy size={13} />
                    <span>{t('ugc.plaza.manualCopyBody')}</span>
                  </button>
                  {manualSubmission.commentParts.map((part, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => void handleCopyManualText(part)}
                      className={formButtonClass}
                    >
                      <Copy size={13} />
                      <span>{t('ugc.plaza.manualCopyPart', { index: idx + 1 })}</span>
                    </button>
                  ))}
                  {manualSubmission.attachmentFileName && manualSubmission.attachmentBase64 && (
                    <button
                      type="button"
                      onClick={() =>
                        downloadBase64Attachment(
                          manualSubmission.attachmentFileName!,
                          manualSubmission.attachmentBase64!,
                        )
                      }
                      className={primaryButtonClass}
                    >
                      <Download size={13} />
                      <span>{t('ugc.plaza.manualDownloadAttachment')}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <ConfirmDialog
          open={Boolean(pendingDeleteItem)}
          destructive
          zIndexClass="z-[150]"
          title={t('ugc.plaza.deletePostConfirmTitle')}
          message={t('ugc.plaza.deletePostConfirmDesc', {
            title: pendingDeleteItem?.title ?? '',
          })}
          confirmText={t('ugc.plaza.deletePost')}
          cancelText={t('skill.cancel')}
          confirmDisabled={Boolean(deletingId)}
          onConfirm={() => {
            if (pendingDeleteItem) {
              void handleDeleteDiscussion(pendingDeleteItem.id);
            }
          }}
          onCancel={() => {
            if (!deletingId) setPendingDeleteItem(null);
          }}
        />
      </div>
  );

  if (embedded) return bodyContent;

  return (
    <ConfigSubpage title={modalTitle} onClose={onClose}>
      {bodyContent}
    </ConfigSubpage>
  );
}
