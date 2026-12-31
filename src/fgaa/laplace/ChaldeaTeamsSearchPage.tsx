import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import i18next from 'i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Download,
  FlaskConical,
  Loader2,
  MapPinned,
  Play,
  Plus,
  RotateCcw,
  ScanSearch,
  Search,
  SlidersHorizontal,
  Sparkles,
  ThumbsUp,
  Trophy,
  UserCheck,
  WifiOff,
  X,
} from 'lucide-react';
import { formInputClass } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import { buildChaldeaTeamAdaptPrompt } from '../ai/battleGenerationAndTuning';
import type { FgaConfig } from '../battleLibrary';
import {
  queryChaldeaCatalog,
  type CatalogEntry,
  type CatalogKind,
} from '../chaldeaCatalog';
import type { ChaldeaRegion } from '../chaldeaConfig';

const LazyCatalogPicker = lazy(() =>
  import('../CatalogPicker').then((mod) => ({ default: mod.CatalogPicker })),
);
import { FgoAssetImage } from '../FgoAssetImage';
import { emptyFormation, type Formation } from '../formation';
import { partyEditorConfigKey } from '../partyEditorConfig';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  buildDraftPreviewFromDecodedTeam,
  parseShareInput,
  type BattleDraftConversionResult,
} from './battleDraftBridge';
import { ChaldeaAccountSyncModal } from './ChaldeaAccountSyncModal';
import {
  chaldeaAccountStatus,
  chaldeaDecodeTeamShare,
  chaldeaSearchTeams,
} from './laplaceWorkerClient';
import { useBattleSessionStore } from './useBattleSessionStore';
import type {
  ChaldeaAccountStatus,
  DecodedTeamSummary,
  TeamBoxDeficit,
  TeamSearchMode,
} from './types';

export { buildChaldeaTeamAdaptPrompt };

export interface LocalTeamFilterState {
  includeServantIds: number[];
  excludeServantIds: number[];
  includeCeId: number | null;
  mysticCodeId: number | null;
  orderChange: 'all' | 'no_order_change' | 'with_order_change';
  attackStyle: 'all' | 'np_only' | 'with_crit';
  maxTurns: number | null;
  boxDoableOnly: boolean;
}

export const DEFAULT_LOCAL_TEAM_FILTERS: LocalTeamFilterState = {
  includeServantIds: [],
  excludeServantIds: [],
  includeCeId: null,
  mysticCodeId: null,
  orderChange: 'all',
  attackStyle: 'all',
  maxTurns: null,
  boxDoableOnly: false,
};

/**
 * Counts active filter criteria hosted inside the secondary filter modal so the
 * toolbar button can display an accurate badge without double-counting the
 * main-bar quick toggles ("Box doable" / "No swap").
 */
export function countAdvancedLocalFilters(filters: LocalTeamFilterState): number {
  return (
    filters.includeServantIds.length +
    filters.excludeServantIds.length +
    (filters.includeCeId !== null ? 1 : 0) +
    (filters.mysticCodeId !== null ? 1 : 0) +
    (filters.orderChange === 'with_order_change' ? 1 : 0) +
    (filters.attackStyle !== 'all' ? 1 : 0) +
    (filters.maxTurns !== null ? 1 : 0)
  );
}

/**
 * Pure local Box deficit calculator (used when Rust didn't compute deficits or when
 * AccountSnapshot updates locally). Checks servant ownership, NP level, and CE MLB.
 */
export function computeLocalTeamBoxDeficits(
  team: DecodedTeamSummary,
  snapshot: ProfileAccountSnapshot | null | undefined,
  langOrT?: string | ((key: string, params?: Record<string, string | number>) => string),
): TeamBoxDeficit[] {
  if (!snapshot) return team.boxDeficits ?? [];
  if (team.boxDeficits && team.boxDeficits.length > 0) return team.boxDeficits;

  const ownedServants = Object.values(snapshot.servants);
  const ownedCes = Object.values(snapshot.craftEssences);
  if (ownedServants.length === 0 && ownedCes.length === 0) return [];

  const tr =
    typeof langOrT === 'function'
      ? langOrT
      : (key: string, params?: Record<string, string | number>) =>
          i18next.t(key, {
            ns: 'fgaa',
            ...(typeof langOrT === 'string' ? { lng: langOrT } : {}),
            ...params,
          });

  const deficits: TeamBoxDeficit[] = [];
  for (const slot of team.slots) {
    if (slot.isSupport) continue;
    if (slot.svtId) {
      const svtFallbackName = slot.svtName || tr('laplace.teams.fallback.svtId', { id: slot.svtId });
      const matching = ownedServants.filter((s) => s.servantId === slot.svtId);
      if (matching.length === 0) {
        deficits.push({
          slot: slot.slot,
          kind: 'missing_servant',
          svtId: slot.svtId,
          label: tr('laplace.teams.deficit.missingServant', { name: svtFallbackName }),
        });
      } else if ((slot.npLevel ?? slot.npLv) && (slot.npLevel ?? slot.npLv)! > 1) {
        const reqNp = (slot.npLevel ?? slot.npLv)!;
        const bestNp = Math.max(...matching.map((s) => s.npLevel ?? 1));
        if (bestNp < reqNp) {
          deficits.push({
            slot: slot.slot ?? slot.position ?? 0,
            kind: 'np_level',
            svtId: slot.svtId,
            required: reqNp,
            owned: bestNp,
            label: tr('laplace.teams.deficit.npShortfall', {
              name: svtFallbackName,
              diff: reqNp - bestNp,
            }),
          });
        }
      }
    }
    if (slot.ceId) {
      const ceFallbackName = slot.ceName || tr('laplace.teams.fallback.ceId', { id: slot.ceId });
      const matchingCe = ownedCes.filter((c) => c.ceId === slot.ceId && c.count > 0);
      if (matchingCe.length === 0) {
        deficits.push({
          slot: slot.slot,
          kind: 'missing_ce',
          ceId: slot.ceId,
          label: tr('laplace.teams.deficit.missingCe', { name: ceFallbackName }),
        });
      } else if (slot.ceMlb && !matchingCe.some((c) => c.mlb === true)) {
        deficits.push({
          slot: slot.slot,
          kind: 'ce_not_mlb',
          ceId: slot.ceId,
          label: tr('laplace.teams.deficit.ceNotMlb', { name: ceFallbackName }),
        });
      }
    }
  }
  return deficits;
}

/**
 * Zero-latency local filter over decoded `DecodedTeamSummary[]` (never hits network).
 */
export function filterDecodedTeams(
  teams: DecodedTeamSummary[],
  filters: LocalTeamFilterState,
  snapshot?: ProfileAccountSnapshot | null,
): DecodedTeamSummary[] {
  return teams.filter((team) => {
    const svtIds = new Set(
      team.slots.map((s) => s.svtId).filter((id): id is number => typeof id === 'number' && id > 0),
    );
    const ceIds = new Set(
      team.slots.map((s) => s.ceId).filter((id): id is number => typeof id === 'number' && id > 0),
    );

    for (const req of filters.includeServantIds) {
      if (!svtIds.has(req)) return false;
    }
    for (const exc of filters.excludeServantIds) {
      if (svtIds.has(exc)) return false;
    }
    if (filters.includeCeId !== null && !ceIds.has(filters.includeCeId)) {
      return false;
    }
    if (filters.mysticCodeId !== null && team.mysticCodeId !== filters.mysticCodeId) {
      return false;
    }
    if (filters.orderChange === 'no_order_change' && team.hasOrderChange) return false;
    if (filters.orderChange === 'with_order_change' && !team.hasOrderChange) return false;
    if (filters.attackStyle === 'np_only' && team.hasCrit) return false;
    if (filters.attackStyle === 'with_crit' && !team.hasCrit) return false;
    if (filters.maxTurns !== null && team.turnCount > filters.maxTurns) return false;

    if (filters.boxDoableOnly) {
      const deficits = computeLocalTeamBoxDeficits(team, snapshot);
      if (deficits.length > 0) return false;
    }
    return true;
  });
}

function parseIdList(text: string): number[] {
  return text
    .split(/[\s,，]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

function buildFormationFromDecodedTeam(team: DecodedTeamSummary): Formation {
  const f = emptyFormation();
  team.slots.slice(0, 6).forEach((s, idx) => {
    f.slots[idx].svtId = s.svtId ?? null;
    f.slots[idx].ceId = s.ceId ?? null;
    f.slots[idx].lv = s.lv ?? 90;
    f.slots[idx].tdLv = s.npLevel ?? 1;
    f.slots[idx].ceLimitBreak = s.ceMlb ?? null;
    f.slots[idx].ceLv = s.ceLv ?? null;
    f.slots[idx].grandSvt = Boolean(s.isGrand);
    if (s.skills) {
      f.slots[idx].skillLvs = [...s.skills];
    }
    if (s.isSupport) f.supportSlot = idx;
  });
  if (team.mysticCodeId) {
    f.mysticCode = { id: team.mysticCodeId, level: 10 };
  }
  return f;
}

export interface ChaldeaTeamsSearchPageProps {
  region?: ChaldeaRegion;
  initialQuestId?: number;
  initialPhase?: number;
  accountSnapshot?: ProfileAccountSnapshot | null;
  zIndexClass?: string;
  onReplayTeamInVerticalEditor?: (team: DecodedTeamSummary) => void;
  onImportDraftToLibrary?: (draft: FgaConfig, team: DecodedTeamSummary) => void;
  onClose?: () => void;
}

export function ChaldeaTeamsSearchPage({
  region = 'cn',
  initialQuestId,
  initialPhase,
  accountSnapshot,
  zIndexClass = 'z-50',
  onReplayTeamInVerticalEditor,
  onImportDraftToLibrary,
  onClose,
}: ChaldeaTeamsSearchPageProps) {
  const { t, i18n } = useTranslation('fgaa');
  const lang = i18n.language;
  const isAndroid = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const hideDuplicateHeader = isAndroid && !onClose;
  const sessionStore = useBattleSessionStore();

  const [mode, setMode] = useState<TeamSearchMode>('quest');
  const [questIdInput, setQuestIdInput] = useState(
    initialQuestId && initialQuestId > 0 ? String(initialQuestId) : '',
  );
  const [phaseInput, setPhaseInput] = useState(
    initialQuestId && initialQuestId > 0 ? String(initialPhase ?? 3) : '',
  );
  const [shareInput, setShareInput] = useState('');
  const [authorInput, setAuthorInput] = useState('');
  const [mineSubMode, setMineSubMode] = useState<'mine' | 'voted'>('mine');

  const [hasSearched, setHasSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [cached, setCached] = useState(false);
  const [similarCount, setSimilarCount] = useState(0);
  const [teams, setTeams] = useState<DecodedTeamSummary[]>([]);
  const [accountStatus, setAccountStatus] = useState<ChaldeaAccountStatus>({ loggedIn: false });
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Local zero-latency filters
  const [includeSvtText, setIncludeSvtText] = useState('');
  const [excludeSvtText, setExcludeSvtText] = useState('');
  const [includeCeText, setIncludeCeText] = useState('');
  const [mcText, setMcText] = useState('');
  const [orderChange, setOrderChange] = useState<LocalTeamFilterState['orderChange']>('all');
  const [attackStyle, setAttackStyle] = useState<LocalTeamFilterState['attackStyle']>('all');
  const [maxTurnsText, setMaxTurnsText] = useState('');
  const [boxDoableOnly, setBoxDoableOnly] = useState(false);

  // Progressive disclosure modals & catalog pickers
  const [filtersModalOpen, setFiltersModalOpen] = useState(false);
  const [boxGuideOpen, setBoxGuideOpen] = useState(false);
  const [activeCatalogPicker, setActiveCatalogPicker] = useState<
    null | 'quest' | 'includeServant' | 'excludeServant' | 'includeCe' | 'mysticCode'
  >(null);
  const [catalogEntries, setCatalogEntries] = useState<Record<string, CatalogEntry>>({});

  // Import diff review modal state
  const [reviewingTeam, setReviewingTeam] = useState<{
    team: DecodedTeamSummary;
    preview: BattleDraftConversionResult;
  } | null>(null);

  const hasBoxSnapshot = Boolean(
    accountSnapshot &&
      (Object.keys(accountSnapshot.servants).length > 0 ||
        Object.keys(accountSnapshot.craftEssences).length > 0),
  );

  useEffect(() => {
    if (hasBoxSnapshot) setBoxGuideOpen(false);
  }, [hasBoxSnapshot]);

  useEffect(() => {
    let alive = true;
    void chaldeaAccountStatus()
      .then((res) => {
        if (alive) setAccountStatus(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const parsedQuestId = useMemo(() => {
    const n = Number(questIdInput.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }, [questIdInput]);

  const filters = useMemo<LocalTeamFilterState>(
    () => ({
      includeServantIds: parseIdList(includeSvtText),
      excludeServantIds: parseIdList(excludeSvtText),
      includeCeId: Number(includeCeText) > 0 ? Number(includeCeText) : null,
      mysticCodeId: Number(mcText) > 0 ? Number(mcText) : null,
      orderChange,
      attackStyle,
      maxTurns: Number(maxTurnsText) > 0 ? Number(maxTurnsText) : null,
      boxDoableOnly: hasBoxSnapshot && boxDoableOnly,
    }),
    [includeSvtText, excludeSvtText, includeCeText, mcText, orderChange, attackStyle, maxTurnsText, hasBoxSnapshot, boxDoableOnly],
  );

  // Lazily resolve human-readable names & icons for picked Quest / Servants / CE / Mystic Code
  useEffect(() => {
    const controller = new AbortController();
    const lookupGroups: Array<[CatalogKind, number[]]> = [
      ['quest', parsedQuestId ? [parsedQuestId] : []],
      ['servant', [...new Set([...filters.includeServantIds, ...filters.excludeServantIds])]],
      ['craftEssence', filters.includeCeId ? [filters.includeCeId] : []],
      ['mysticCode', filters.mysticCodeId ? [filters.mysticCodeId] : []],
    ];

    const resolveMissing = async () => {
      for (const [kind, ids] of lookupGroups) {
        const missing = ids.filter((id) => !catalogEntries[`${region}:${kind}:${id}`]);
        if (missing.length === 0) continue;
        try {
          const res = await queryChaldeaCatalog(
            { kind, region, ids: missing.slice(0, 100), limit: 100 },
            controller.signal,
          );
          if (controller.signal.aborted || res.entries.length === 0) continue;
          setCatalogEntries((prev) => {
            const next = { ...prev };
            for (const entry of res.entries) {
              next[`${region}:${kind}:${entry.id}`] = entry;
            }
            return next;
          });
        } catch {
          // Offline or unavailable catalog falls back cleanly to formatted labels.
        }
      }
    };
    void resolveMissing();
    return () => controller.abort();
  }, [
    region,
    parsedQuestId,
    filters.includeServantIds,
    filters.excludeServantIds,
    filters.includeCeId,
    filters.mysticCodeId,
    catalogEntries,
  ]);

  const getCatalogEntry = (kind: CatalogKind, id: number): CatalogEntry | undefined =>
    catalogEntries[`${region}:${kind}:${id}`];

  const selectedQuestEntry = parsedQuestId ? getCatalogEntry('quest', parsedQuestId) : undefined;
  const availableQuestPhases = useMemo(() => {
    const phases = new Set<number>([
      ...(selectedQuestEntry?.phases ?? []),
      ...(Number(phaseInput) > 0 ? [Number(phaseInput)] : []),
    ]);
    return [...phases].sort((a, b) => a - b);
  }, [selectedQuestEntry, phaseInput]);

  const advancedFilterCount = useMemo(() => countAdvancedLocalFilters(filters), [filters]);
  const hasAnyLocalFilter =
    advancedFilterCount > 0 ||
    filters.boxDoableOnly ||
    filters.orderChange !== 'all';

  const visibleTeams = useMemo(
    () => filterDecodedTeams(teams, filters, accountSnapshot),
    [teams, filters, accountSnapshot],
  );

  const resetLocalFilters = () => {
    setIncludeSvtText('');
    setExcludeSvtText('');
    setIncludeCeText('');
    setMcText('');
    setOrderChange('all');
    setAttackStyle('all');
    setMaxTurnsText('');
    setBoxDoableOnly(false);
  };

  const handleSearch = async (
    overrideMode?: TeamSearchMode,
    overrideQuest?: { questId?: number; phase?: number },
  ) => {
    const activeMode = overrideMode ?? mode;
    if ((activeMode === 'mine' || activeMode === 'voted') && !accountStatus.loggedIn) {
      setError(t('laplace.teams.loginNeededForMine'));
      return;
    }

    setHasSearched(true);
    setLoading(true);
    setError(null);
    setStatusNotice(null);
    try {
      if (activeMode === 'teamId') {
        const parsed = parseShareInput(shareInput);
        if (parsed.kind === 'data_v2' || parsed.kind === 'legacy_gzip' || parsed.dataV2) {
          const decoded = await chaldeaDecodeTeamShare({
            input: parsed.dataV2 ?? shareInput.trim(),
            accountSnapshot,
          });
          setTeams([decoded]);
          setOffline(false);
          setCached(false);
          setSimilarCount(0);
          return;
        }
      }

      const effectiveMode: TeamSearchMode =
        activeMode === 'mine' ? mineSubMode : activeMode;

      const resolvedQuestId =
        overrideQuest?.questId !== undefined
          ? overrideQuest.questId
          : Number(questIdInput) > 0
            ? Number(questIdInput)
            : undefined;
      const resolvedPhase =
        overrideQuest?.phase !== undefined
          ? overrideQuest.phase
          : Number(phaseInput) > 0
            ? Number(phaseInput)
            : undefined;

      const res = await chaldeaSearchTeams({
        mode: effectiveMode,
        region,
        questId: activeMode === 'quest' ? resolvedQuestId : undefined,
        phase: activeMode === 'quest' ? resolvedPhase : undefined,
        teamIdOrShare: activeMode === 'teamId' ? shareInput.trim() : undefined,
        author: activeMode === 'author' ? authorInput.trim() : undefined,
        accountSnapshot,
      });

      setTeams(res.teams ?? []);
      setOffline(Boolean(res.offline));
      setCached(Boolean(res.cached));
      setSimilarCount(res.similarQuestIds?.length ?? 0);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  };

  const handlePickQuestFromCatalog = async (ids: number[]) => {
    setActiveCatalogPicker(null);
    if (ids.length === 0) {
      setQuestIdInput('');
      setPhaseInput('');
      return;
    }
    const chosenId = ids[0];
    setMode('quest');
    setQuestIdInput(String(chosenId));
    let pickedPhase: number | undefined;
    try {
      const res = await queryChaldeaCatalog({
        kind: 'quest',
        region,
        ids: [chosenId],
        limit: 1,
      });
      const entry = res.entries[0];
      if (entry) {
        setCatalogEntries((prev) => ({
          ...prev,
          [`${region}:quest:${entry.id}`]: entry,
        }));
        const candidatePhases =
          entry.phasesWithEnemies && entry.phasesWithEnemies.length > 0
            ? entry.phasesWithEnemies
            : entry.phases;
        if (candidatePhases && candidatePhases.length > 0) {
          pickedPhase = candidatePhases[candidatePhases.length - 1];
        }
      }
    } catch {
      // Proceed with search even if phase metadata lookup fails.
    }
    setPhaseInput(pickedPhase ? String(pickedPhase) : '');
    void handleSearch('quest', { questId: chosenId, phase: pickedPhase });
  };

  const handleOpenBoxScan = () => {
    setBoxGuideOpen(false);
    onClose?.();
    const nav = useShellNavigationStore.getState();
    nav.setAssistantSubTab('tasks');
    nav.setPage('assistant');
  };

  const handleReplay = async (team: DecodedTeamSummary) => {
    const formation = buildFormationFromDecodedTeam(team);
    await sessionStore.replayShareData({
      region,
      formation,
      questRef: {
        questId: team.questId,
        phase: team.phase,
        enemyHash: team.enemyHash ?? null,
        questName: team.questName,
      },
      shareData: team.dataV2,
      environmentOverride: { random: 900 },
    });
    onReplayTeamInVerticalEditor?.(team);
  };

  const handleOpenImportReview = (team: DecodedTeamSummary) => {
    const preview = buildDraftPreviewFromDecodedTeam(team, {
      region,
      lang,
      replayedSnapshot:
        sessionStore.snapshot?.questId === team.questId ? sessionStore.snapshot : null,
    });
    setReviewingTeam({ team, preview });
  };

  const handleConfirmImport = () => {
    if (!reviewingTeam) return;
    onImportDraftToLibrary?.(reviewingTeam.preview.extendedDraft, reviewingTeam.team);
    setStatusNotice(
      t('laplace.teams.importSuccess', {
        name: String(reviewingTeam.preview.extendedDraft.autoskill_name || ''),
      }),
    );
    setReviewingTeam(null);
  };

  const handleConfirmImportBasicCmd = () => {
    if (!reviewingTeam || !reviewingTeam.preview.autoskillCmd) return;
    const basicDraft = structuredClone(reviewingTeam.preview.extendedDraft);
    basicDraft.autoskill_cmd = reviewingTeam.preview.autoskillCmd;
    delete basicDraft.fgaa_laplace_meta;
    if (
      partyEditorConfigKey in basicDraft &&
      basicDraft[partyEditorConfigKey] &&
      typeof basicDraft[partyEditorConfigKey] === 'object'
    ) {
      const party = structuredClone(basicDraft[partyEditorConfigKey] as FgaConfig);
      party.conditionalBattle = null;
      party.runtimeUnsupported = false;
      basicDraft[partyEditorConfigKey] = party;
    }
    onImportDraftToLibrary?.(basicDraft, reviewingTeam.team);
    setStatusNotice(
      t('laplace.writeback.basicImportSuccess', {
        name: String(basicDraft.autoskill_name || ''),
      }),
    );
    setReviewingTeam(null);
  };

  const handleAiAdapt = (team: DecodedTeamSummary, deficits: TeamBoxDeficit[]) => {
    const prompt = buildChaldeaTeamAdaptPrompt({
      teamId: team.id,
      questId: team.questId,
      phase: team.phase,
      region,
      questName: team.questName,
      enemyHash: team.enemyHash,
      author: team.username || team.author || t('laplace.teams.card.anonymous'),
      likes: team.up,
      turnCount: team.turnCount,
      hasOrderChange: team.hasOrderChange,
      hasCrit: team.hasCrit,
      mysticCodeId: team.mysticCodeId,
      mysticCodeName: team.mysticCodeName,
      slots: team.slots,
      notes: team.notes,
      boxDeficits: deficits,
    });
    onClose?.();
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };

  const connectAccountButton = (
    <button
      type="button"
      data-testid="teams-connect-account-btn"
      onClick={() => setAccountModalOpen(true)}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium hover:bg-bg-hover"
    >
      <UserCheck size={14} className={accountStatus.loggedIn ? 'text-emerald-500' : 'text-accent'} />
      <span>
        {accountStatus.loggedIn
          ? t('laplace.teams.connectedAs', {
              username: accountStatus.username ?? t('laplace.account.defaultUser'),
            })
          : t('laplace.teams.connectAccount')}
      </span>
    </button>
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-bg-primary text-text-primary"
      data-testid="chaldea-teams-search-page"
    >
      {/* Top Bar (hidden on Android when embedded inside ProductShell to preserve single top bar) */}
      {!hideDuplicateHeader && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-sm font-bold">
              <FlaskConical size={16} className="text-accent" />
              <span>{t('laplace.teams.title')}</span>
            </h1>
            <p className="text-[11px] text-text-secondary">{t('laplace.teams.subtitle')}</p>
          </div>

          <div className="flex items-center gap-2">
            {connectAccountButton}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label={t('laplace.common.close')}
                className="rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:bg-bg-hover"
              >
                <X size={15} />
              </button>
            )}
          </div>
        </header>
      )}

      {/* Query Mode Tabs + Input Bar */}
      <div className="border-b border-border bg-bg-secondary/40 px-4 py-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5" role="tablist">
            {(
              [
                ['quest', 'laplace.teams.mode.quest'],
                ['teamId', 'laplace.teams.mode.teamId'],
                ['author', 'laplace.teams.mode.author'],
                ['ranking', 'laplace.teams.mode.ranking'],
                ['mine', 'laplace.teams.mode.mine'],
              ] as const
            ).map(([id, key]) => (
              <button
                key={id}
                type="button"
                role="tab"
                data-testid={`teams-mode-tab-${id}`}
                aria-selected={mode === id}
                onClick={() => setMode(id)}
                className={`rounded-lg px-3 py-1 text-xs font-semibold transition ${
                  mode === id
                    ? 'accent-action'
                    : 'border border-border bg-bg-primary text-text-secondary hover:text-text-primary'
                }`}
              >
                {t(key)}
              </button>
            ))}
          </div>
          {hideDuplicateHeader && connectAccountButton}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {mode === 'quest' && (
            <>
              <div className="flex min-w-0 flex-1 basis-[220px] items-center gap-1.5">
                <button
                  type="button"
                  data-testid="teams-quest-picker-btn"
                  onClick={() => setActiveCatalogPicker('quest')}
                  className="inline-flex min-h-[40px] sm:min-h-[36px] min-w-0 flex-1 items-center justify-between gap-2 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-left text-xs transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <MapPinned size={14} className="shrink-0 text-accent" aria-hidden="true" />
                    <span
                      className={clsx(
                        'truncate',
                        parsedQuestId ? 'font-semibold text-text-primary' : 'text-text-secondary',
                      )}
                    >
                      {selectedQuestEntry
                        ? selectedQuestEntry.name
                        : parsedQuestId
                          ? t('laplace.header.questFallback', { id: parsedQuestId })
                          : t('laplace.teams.pickQuestByName')}
                    </span>
                  </span>
                  <span className="shrink-0 text-[11px] font-medium text-accent">
                    {parsedQuestId ? t('laplace.teams.changeQuest') : ''}
                  </span>
                </button>
                {parsedQuestId !== null && (
                  <button
                    type="button"
                    aria-label={t('laplace.teams.clearQuest')}
                    onClick={() => {
                      setQuestIdInput('');
                      setPhaseInput('');
                    }}
                    className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-[36px] sm:min-w-[36px] shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-muted hover:bg-bg-hover hover:text-text-primary"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <input
                type="number"
                inputMode="numeric"
                data-testid="teams-quest-id-input"
                aria-label={t('laplace.teams.questIdPlaceholder')}
                value={questIdInput}
                onChange={(e) => setQuestIdInput(e.target.value)}
                placeholder={t('laplace.teams.questIdPlaceholder')}
                className={clsx(formInputClass, 'w-36 sm:w-40 rounded-xl bg-bg-primary text-xs')}
              />
              {availableQuestPhases.length > 0 ? (
                <select
                  data-testid="teams-phase-input"
                  aria-label={t('laplace.teams.phasePlaceholder')}
                  value={phaseInput}
                  onChange={(e) => setPhaseInput(e.target.value)}
                  className={clsx(
                    settingsSelectClass,
                    'min-h-[40px] sm:min-h-[36px] w-28 rounded-xl bg-bg-primary py-1 text-xs',
                  )}
                >
                  <option value="">{t('laplace.teams.phasePlaceholder')}</option>
                  {availableQuestPhases.map((phase) => (
                    <option key={phase} value={String(phase)}>
                      {t('laplace.teams.phaseOption', { phase })}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="number"
                  min={1}
                  inputMode="numeric"
                  data-testid="teams-phase-input"
                  aria-label={t('laplace.teams.phasePlaceholder')}
                  value={phaseInput}
                  onChange={(e) => setPhaseInput(e.target.value)}
                  placeholder={t('laplace.teams.phasePlaceholder')}
                  className={clsx(formInputClass, 'w-20 rounded-xl bg-bg-primary text-xs')}
                />
              )}
            </>
          )}
          {mode === 'teamId' && (
            <input
              type="text"
              data-testid="teams-share-input"
              value={shareInput}
              onChange={(e) => setShareInput(e.target.value)}
              placeholder={t('laplace.teams.shareInputPlaceholder')}
              className={clsx(formInputClass, 'min-w-[220px] flex-1 rounded-xl bg-bg-primary text-xs')}
            />
          )}
          {mode === 'author' && (
            <input
              type="text"
              data-testid="teams-author-input"
              value={authorInput}
              onChange={(e) => setAuthorInput(e.target.value)}
              placeholder={t('laplace.teams.authorPlaceholder')}
              className={clsx(formInputClass, 'w-56 rounded-xl bg-bg-primary text-xs')}
            />
          )}
          {mode === 'mine' && (
            <div className="inline-flex rounded-xl border border-border bg-bg-primary p-0.5">
              {(['mine', 'voted'] as const).map((sub) => (
                <button
                  key={sub}
                  type="button"
                  aria-pressed={mineSubMode === sub}
                  onClick={() => setMineSubMode(sub)}
                  className={`min-h-[34px] rounded-lg px-2.5 py-1 text-xs font-medium ${
                    mineSubMode === sub ? 'accent-action' : 'text-text-secondary'
                  }`}
                >
                  {sub === 'mine'
                    ? t('laplace.teams.mineSub.mine')
                    : t('laplace.teams.mineSub.voted')}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            data-testid="teams-search-submit-btn"
            disabled={loading}
            onClick={() => void handleSearch()}
            className="inline-flex min-h-[40px] sm:min-h-[36px] items-center gap-1.5 rounded-xl accent-action px-4 py-1.5 font-semibold disabled:opacity-40"
          >
            <Search size={13} />
            <span>{t('laplace.teams.searchBtn')}</span>
          </button>

          {cached && (
            <span className="rounded-full bg-bg-primary px-2 py-0.5 text-[11px] text-text-secondary border border-border">
              {t('laplace.teams.cachedBadge')}
            </span>
          )}
          {similarCount > 1 && (
            <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">
              {t('laplace.teams.similarMerged')} ({similarCount})
            </span>
          )}
        </div>

        {/* Streamlined Local Filter Bar: 2 High-Frequency Toggles + Filter Sheet Button */}
        <div
          className="space-y-2"
          data-testid="teams-local-filter-bar"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              data-testid="teams-filter-box-doable"
              aria-pressed={hasBoxSnapshot ? boxDoableOnly : undefined}
              aria-expanded={!hasBoxSnapshot ? boxGuideOpen : undefined}
              onClick={() => {
                if (!hasBoxSnapshot) {
                  setBoxGuideOpen((prev) => !prev);
                  return;
                }
                setBoxDoableOnly((prev) => !prev);
              }}
              className={clsx(
                'inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                hasBoxSnapshot && boxDoableOnly
                  ? 'accent-action'
                  : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
              )}
            >
              <CheckCircle2
                size={13}
                className={
                  hasBoxSnapshot && boxDoableOnly
                    ? 'shrink-0'
                    : hasBoxSnapshot
                      ? 'shrink-0 text-emerald-500'
                      : 'shrink-0 text-text-muted'
                }
                aria-hidden="true"
              />
              <span>{t('laplace.teams.filter.boxDoable')}</span>
            </button>

            <button
              type="button"
              data-testid="teams-filter-no-swap"
              aria-pressed={orderChange === 'no_order_change'}
              onClick={() =>
                setOrderChange((prev) => (prev === 'no_order_change' ? 'all' : 'no_order_change'))
              }
              className={clsx(
                'inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                orderChange === 'no_order_change'
                  ? 'accent-action'
                  : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover',
              )}
            >
              <span>{t('laplace.teams.filter.ocNo')}</span>
            </button>

            <button
              type="button"
              data-testid="teams-open-filters-btn"
              onClick={() => setFiltersModalOpen(true)}
              className={clsx(
                'inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                advancedFilterCount > 0
                  ? 'border border-accent/45 bg-accent/12 text-accent hover:bg-accent/18'
                  : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
              )}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>{t('laplace.teams.filter.moreBtn')}</span>
              {advancedFilterCount > 0 && (
                <span
                  data-testid="teams-filters-badge"
                  className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full accent-action px-1 text-[10px] font-bold"
                >
                  {advancedFilterCount}
                </span>
              )}
            </button>

            {hasAnyLocalFilter && (
              <button
                type="button"
                data-testid="teams-reset-filters-btn"
                onClick={resetLocalFilters}
                className="inline-flex min-h-[40px] sm:min-h-[34px] items-center gap-1 rounded-full px-2.5 py-1 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary"
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{t('laplace.teams.filter.resetAll')}</span>
              </button>
            )}
          </div>

          {/* Actionable guidance when Box snapshot is missing (works on both mobile & desktop) */}
          {!hasBoxSnapshot && boxGuideOpen && (
            <div
              role="region"
              data-testid="teams-box-missing-guide"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-accent/35 bg-accent/10 px-3 py-2.5 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-semibold text-text-primary">
                  {t('laplace.teams.filter.boxGuideTitle')}
                </div>
                <p className="text-[11px] leading-relaxed text-text-secondary">
                  {t('laplace.teams.filter.boxGuideDesc')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="teams-box-guide-sync-btn"
                  onClick={() => {
                    setBoxGuideOpen(false);
                    setAccountModalOpen(true);
                  }}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl accent-action px-3 py-1.5 text-xs font-semibold"
                >
                  <UserCheck size={13} aria-hidden="true" />
                  <span>{t('laplace.teams.filter.boxGuideSyncBtn')}</span>
                </button>
                <button
                  type="button"
                  data-testid="teams-box-guide-scan-btn"
                  onClick={handleOpenBoxScan}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
                >
                  <ScanSearch size={13} aria-hidden="true" />
                  <span>{t('laplace.teams.filter.boxGuideScanBtn')}</span>
                </button>
                <button
                  type="button"
                  aria-label={t('laplace.common.close')}
                  onClick={() => setBoxGuideOpen(false)}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-text-muted hover:bg-bg-hover hover:text-text-primary"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}

          {/* Compact Removable Active Filter Chips (only when secondary filters are set) */}
          {advancedFilterCount > 0 && (
            <div
              data-testid="teams-active-filter-chips"
              className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5 text-[11px]"
            >
              {filters.includeServantIds.map((id) => {
                const entry = getCatalogEntry('servant', id);
                const label = entry?.name ?? t('laplace.teams.fallback.svtId', { id });
                return (
                  <span
                    key={`inc-svt-${id}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-2 py-0.5 text-text-primary"
                  >
                    <span className="text-accent font-semibold">+</span>
                    <span>{label}</span>
                    <button
                      type="button"
                      aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                      onClick={() =>
                        setIncludeSvtText(
                          filters.includeServantIds.filter((x) => x !== id).join(', '),
                        )
                      }
                      className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })}
              {filters.excludeServantIds.map((id) => {
                const entry = getCatalogEntry('servant', id);
                const label = entry?.name ?? t('laplace.teams.fallback.svtId', { id });
                return (
                  <span
                    key={`exc-svt-${id}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-error/35 bg-error/10 px-2 py-0.5 text-text-primary"
                  >
                    <span className="text-error font-semibold">-</span>
                    <span>{label}</span>
                    <button
                      type="button"
                      aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                      onClick={() =>
                        setExcludeSvtText(
                          filters.excludeServantIds.filter((x) => x !== id).join(', '),
                        )
                      }
                      className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })}
              {filters.includeCeId !== null && (() => {
                const entry = getCatalogEntry('craftEssence', filters.includeCeId);
                const label =
                  entry?.name ?? t('laplace.teams.fallback.ceId', { id: filters.includeCeId });
                return (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-text-primary">
                    <span>{label}</span>
                    <button
                      type="button"
                      aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                      onClick={() => setIncludeCeText('')}
                      className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })()}
              {filters.mysticCodeId !== null && (() => {
                const entry = getCatalogEntry('mysticCode', filters.mysticCodeId);
                const label = entry?.name ?? `#${filters.mysticCodeId}`;
                return (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-text-primary">
                    <span>{label}</span>
                    <button
                      type="button"
                      aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                      onClick={() => setMcText('')}
                      className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })()}
              {filters.orderChange === 'with_order_change' && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-text-primary">
                  <span>{t('laplace.teams.filter.ocYes')}</span>
                  <button
                    type="button"
                    aria-label={t('laplace.teams.filter.removeChipAria', {
                      name: t('laplace.teams.filter.ocYes'),
                    })}
                    onClick={() => setOrderChange('all')}
                    className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                  >
                    <X size={11} />
                  </button>
                </span>
              )}
              {filters.attackStyle !== 'all' && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-text-primary">
                  <span>
                    {filters.attackStyle === 'np_only'
                      ? t('laplace.teams.filter.atkNpOnly')
                      : t('laplace.teams.filter.atkCrit')}
                  </span>
                  <button
                    type="button"
                    aria-label={t('laplace.teams.filter.removeChipAria', {
                      name: t('laplace.teams.filter.attackType'),
                    })}
                    onClick={() => setAttackStyle('all')}
                    className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                  >
                    <X size={11} />
                  </button>
                </span>
              )}
              {filters.maxTurns !== null && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-text-primary">
                  <span>≤ {filters.maxTurns}T</span>
                  <button
                    type="button"
                    aria-label={t('laplace.teams.filter.removeChipAria', {
                      name: `${filters.maxTurns}T`,
                    })}
                    onClick={() => setMaxTurnsText('')}
                    className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                  >
                    <X size={11} />
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Notices & Errors */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-3">
        {offline && (
          <div className="flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <WifiOff size={14} />
            <span>{t('laplace.teams.offlineBanner')}</span>
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300"
          >
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}
        {statusNotice && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
          >
            <CheckCircle2 size={14} />
            <span>{statusNotice}</span>
          </div>
        )}

        {loading ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-2xl border border-border bg-bg-secondary p-8 text-xs text-text-secondary"
          >
            <Loader2 size={16} className="animate-spin text-accent" />
            <span>{t('laplace.teams.searching')}</span>
          </div>
        ) : !hasSearched && teams.length === 0 ? (
          <div
            data-testid="teams-initial-guide"
            className="mx-auto max-w-xl rounded-2xl border border-border bg-bg-secondary p-6 sm:p-8 text-center space-y-4"
          >
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-accent/12 text-accent">
              <Compass size={22} aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-sm font-semibold text-text-primary">
                {t('laplace.teams.initialGuideTitle')}
              </h2>
              <p className="text-xs leading-relaxed text-text-secondary">
                {t('laplace.teams.initialGuideDesc')}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                data-testid="teams-guide-pick-quest-btn"
                onClick={() => {
                  setMode('quest');
                  setActiveCatalogPicker('quest');
                }}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl accent-action px-4 py-2 text-xs font-semibold"
              >
                <MapPinned size={14} aria-hidden="true" />
                <span>{t('laplace.teams.initialGuidePickQuest')}</span>
              </button>
              <button
                type="button"
                data-testid="teams-guide-ranking-btn"
                onClick={() => {
                  setMode('ranking');
                  void handleSearch('ranking');
                }}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-4 py-2 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <Trophy size={14} className="text-accent" aria-hidden="true" />
                <span>{t('laplace.teams.initialGuideRanking')}</span>
              </button>
              <button
                type="button"
                data-testid="teams-guide-share-btn"
                onClick={() => setMode('teamId')}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
              >
                <span>{t('laplace.teams.initialGuideShare')}</span>
              </button>
            </div>
          </div>
        ) : visibleTeams.length === 0 ? (
          <div className="rounded-2xl border border-border bg-bg-secondary p-8 text-center space-y-3 text-xs text-text-secondary">
            <p>
              {teams.length > 0 && hasAnyLocalFilter
                ? t('laplace.teams.emptyFiltered')
                : t('laplace.teams.empty')}
            </p>
            {teams.length > 0 && hasAnyLocalFilter && (
              <button
                type="button"
                onClick={resetLocalFilters}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{t('laplace.teams.filter.resetAll')}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {visibleTeams.map((team) => {
              const deficits = computeLocalTeamBoxDeficits(team, accountSnapshot, (key, params) =>
                t(key, params),
              );
              return (
                <article
                  key={String(team.id)}
                  data-testid={`team-card-${team.id}`}
                  className="flex min-w-0 flex-col gap-2.5 rounded-2xl border border-border bg-bg-secondary p-3.5 text-xs shadow-xs"
                >
                  {/* Card Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-accent/15 px-1.5 py-0.5 font-mono font-bold text-accent">
                        {t('laplace.teams.card.turns', { turns: team.turnCount })}
                      </span>
                      <span className="rounded-md border border-border bg-bg-primary px-1.5 py-0.5">
                        {team.hasOrderChange
                          ? t('laplace.teams.card.swap')
                          : t('laplace.teams.card.noSwap')}
                      </span>
                      <span className="rounded-md border border-border bg-bg-primary px-1.5 py-0.5">
                        {team.hasCrit
                          ? t('laplace.teams.card.crit')
                          : t('laplace.teams.card.npOnly')}
                      </span>
                      {team.mysticCodeName && (
                        <span className="text-[11px] text-text-secondary">{team.mysticCodeName}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-[11px] text-text-secondary">
                      <span>@{team.username || team.author || t('laplace.teams.card.anonymous')}</span>
                      <span className="inline-flex items-center gap-0.5 font-mono">
                        <ThumbsUp size={11} /> {team.up}
                      </span>
                    </div>
                  </div>

                  {/* 6-Slot Formation Strip */}
                  <div className="grid grid-cols-6 gap-1.5">
                    {Array.from({ length: 6 }, (_, idx) => {
                      const slot = team.slots[idx];
                      return (
                        <div
                          key={idx}
                          className="flex min-w-0 flex-col items-center gap-0.5 overflow-hidden rounded-lg border border-border bg-bg-primary p-1 sm:p-1.5 text-center"
                        >
                          {slot?.svtIcon ? (
                            <FgoAssetImage
                              src={slot.svtIcon}
                              className="h-8 w-8 sm:h-9 sm:w-9 max-w-full rounded object-cover"
                            />
                          ) : (
                            <div className="grid h-8 w-8 sm:h-9 sm:w-9 max-w-full place-items-center rounded bg-bg-tertiary text-[11px] font-bold">
                              {slot?.svtId ? `#${idx + 1}` : '—'}
                            </div>
                          )}
                          <span className="max-w-full truncate text-[11px] font-semibold">
                            {slot?.svtName ||
                              (slot?.svtId ? t('laplace.teams.card.idLabel', { id: slot.svtId }) : '—')}
                          </span>
                          <div className="flex flex-wrap justify-center gap-0.5 text-[11px] text-text-secondary">
                            {(slot?.npLevel ?? slot?.npLv) && <span>NP{slot?.npLevel ?? slot?.npLv}</span>}
                            {slot?.isGrand && (
                              <span className="text-amber-500 font-bold">
                                {t('laplace.teams.card.grandBadge')}
                              </span>
                            )}
                            {slot?.isSupport && (
                              <span className="text-accent">
                                {t('laplace.teams.card.supportBadge')}
                              </span>
                            )}
                          </div>
                          {slot?.ceName && (
                            <span className="max-w-full truncate text-[11px] text-text-muted">
                              {slot.ceName}
                              {slot.ceMlb ? '★' : ''}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Box Deficit Badges */}
                  <div className="flex flex-wrap gap-1">
                    {deficits.length === 0 ? (
                      hasBoxSnapshot && (
                        <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                          {t('laplace.teams.card.boxReady')}
                        </span>
                      )
                    ) : (
                      deficits.map((d, i) => (
                        <span
                          key={`${d.kind}-${i}`}
                          data-testid={`team-deficit-badge-${team.id}-${i}`}
                          className="rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-600 dark:text-rose-300"
                        >
                          {d.label || d.message}
                        </span>
                      ))
                    )}
                  </div>

                  {/* Action Buttons */}
                  <div className="mt-auto flex flex-wrap gap-2 pt-1 border-t border-border/60">
                    <button
                      type="button"
                      data-testid={`team-replay-btn-${team.id}`}
                      onClick={() => void handleReplay(team)}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl accent-action px-3 py-1.5 font-semibold"
                    >
                      <Play size={13} />
                      <span>{t('laplace.teams.card.replayBtn')}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`team-import-btn-${team.id}`}
                      onClick={() => handleOpenImportReview(team)}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-1.5 font-semibold hover:bg-bg-hover"
                    >
                      <Download size={13} />
                      <span>{t('laplace.teams.card.importBtn')}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`team-ai-adapt-btn-${team.id}`}
                      onClick={() => handleAiAdapt(team, deficits)}
                      className="inline-flex min-h-[40px] flex-1 basis-full sm:basis-auto items-center justify-center gap-1.5 rounded-xl border border-accent/40 bg-accent/10 px-3 py-1.5 font-semibold text-accent transition-colors hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Sparkles size={14} />
                      <span>{t('ugc.plaza.aiAdaptChaldeaTeam')}</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Review & Import Diff Preview Modal (Never Overwrites Existing Plans!) */}
      <ModalDialog
        open={Boolean(reviewingTeam)}
        onClose={() => setReviewingTeam(null)}
        ariaLabel={t('laplace.teams.card.importBtn')}
        zIndexClass={zIndexClass}
        mobileVariant="sheet"
        panelClassName="max-w-lg text-xs"
        data-testid="teams-import-review-modal"
      >
        {reviewingTeam && (
          <>
            <ModalHeader
              title={
                <span className="block truncate">
                  {String(reviewingTeam.preview.extendedDraft.autoskill_name)}
                </span>
              }
              onClose={() => setReviewingTeam(null)}
              closeLabel={t('laplace.common.close')}
            />

            <ModalBody className="space-y-3">
              {reviewingTeam.preview.nonEquivalentItems.length > 0 && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-1.5">
                  <div className="font-bold text-amber-700 dark:text-amber-300">
                    {t('laplace.writeback.nonEquivTitle', {
                      count: reviewingTeam.preview.nonEquivalentItems.length,
                    })}
                  </div>
                  <p className="text-[11px] leading-relaxed text-text-secondary">
                    {t('laplace.writeback.nonEquivHint')}
                  </p>
                  <ul className="list-disc pl-5 space-y-0.5">
                    {reviewingTeam.preview.nonEquivalentItems.map((it, idx) => (
                      <li key={idx}>{it.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="space-y-1">
                <div className="font-semibold text-text-secondary">
                  {t('laplace.writeback.generatedCmd')}
                </div>
                <pre className="overflow-x-auto rounded-lg border border-border bg-bg-primary p-2 font-mono">
                  {reviewingTeam.preview.autoskillCmd || t('laplace.writeback.cmdBlocked')}
                </pre>
              </div>

              {reviewingTeam.preview.nonEquivalentItems.length > 0 &&
                reviewingTeam.preview.autoskillCmd && (
                  <details
                    data-testid="teams-import-advanced-options"
                    className="overflow-hidden rounded-xl border border-border bg-bg-primary"
                  >
                    <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover/70 hover:text-text-primary">
                      {t('laplace.writeback.advancedOptions')}
                    </summary>
                    <div className="space-y-2 border-t border-border/70 p-3">
                      <p className="text-[11px] leading-relaxed text-text-secondary">
                        {t('laplace.writeback.basicCmdHint')}
                      </p>
                      <button
                        type="button"
                        data-testid="teams-import-basic-cmd-btn"
                        onClick={handleConfirmImportBasicCmd}
                        className="inline-flex min-h-[36px] items-center rounded-xl border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {t('laplace.writeback.applyCmd')}
                      </button>
                    </div>
                  </details>
                )}
            </ModalBody>

            <ModalFooter>
              <button
                type="button"
                onClick={() => setReviewingTeam(null)}
                className="inline-flex min-h-[36px] items-center rounded-xl border border-border bg-bg-primary px-3.5 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('laplace.writeback.close')}
              </button>
              <button
                type="button"
                data-testid="teams-import-confirm-btn"
                onClick={handleConfirmImport}
                className="inline-flex min-h-[36px] items-center rounded-xl accent-action px-4 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {reviewingTeam.preview.nonEquivalentItems.length > 0
                  ? t('laplace.writeback.saveFullPlan')
                  : t('laplace.writeback.savePhase3')}
              </button>
            </ModalFooter>
          </>
        )}
      </ModalDialog>

      {/* Secondary Local Filter Sheet Modal */}
      <ModalDialog
        open={filtersModalOpen}
        onClose={() => setFiltersModalOpen(false)}
        ariaLabel={t('laplace.teams.filter.modalTitle')}
        zIndexClass={zIndexClass}
        mobileVariant="sheet"
        panelClassName="max-w-xl text-xs"
        data-testid="teams-filters-modal"
      >
        <ModalHeader
          title={t('laplace.teams.filter.modalTitle')}
          subtitle={t('laplace.teams.filter.modalSubtitle')}
          onClose={() => setFiltersModalOpen(false)}
          closeLabel={t('laplace.common.close')}
        />
        <ModalBody className="space-y-4">
          {/* Include Servants (CatalogPicker visual capsules) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-text-primary">
                {t('laplace.teams.filter.includeSvtLabel')}
              </span>
              <button
                type="button"
                data-testid="teams-filter-pick-include-svt"
                onClick={() => setActiveCatalogPicker('includeServant')}
                className="inline-flex min-h-[34px] items-center gap-1 rounded-xl border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/15"
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t('laplace.teams.filter.pickServant')}</span>
              </button>
            </div>
            {filters.includeServantIds.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {filters.includeServantIds.map((id) => {
                  const entry = getCatalogEntry('servant', id);
                  const label = entry?.name ?? t('laplace.teams.fallback.svtId', { id });
                  return (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-primary py-1 pl-1.5 pr-2 text-xs text-text-primary"
                    >
                      {entry?.icon && (
                        <FgoAssetImage
                          src={entry.icon}
                          alt={label}
                          className="h-5 w-5 rounded-full object-cover"
                        />
                      )}
                      <span className="max-w-[160px] truncate">{label}</span>
                      <button
                        type="button"
                        aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                        onClick={() =>
                          setIncludeSvtText(
                            filters.includeServantIds.filter((x) => x !== id).join(', '),
                          )
                        }
                        className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          {/* Exclude Servants (CatalogPicker visual capsules) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-text-primary">
                {t('laplace.teams.filter.excludeSvtLabel')}
              </span>
              <button
                type="button"
                data-testid="teams-filter-pick-exclude-svt"
                onClick={() => setActiveCatalogPicker('excludeServant')}
                className="inline-flex min-h-[34px] items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t('laplace.teams.filter.pickExcludeServant')}</span>
              </button>
            </div>
            {filters.excludeServantIds.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {filters.excludeServantIds.map((id) => {
                  const entry = getCatalogEntry('servant', id);
                  const label = entry?.name ?? t('laplace.teams.fallback.svtId', { id });
                  return (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-error/30 bg-error/10 py-1 pl-1.5 pr-2 text-xs text-text-primary"
                    >
                      {entry?.icon && (
                        <FgoAssetImage
                          src={entry.icon}
                          alt={label}
                          className="h-5 w-5 rounded-full object-cover"
                        />
                      )}
                      <span className="max-w-[160px] truncate">{label}</span>
                      <button
                        type="button"
                        aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                        onClick={() =>
                          setExcludeSvtText(
                            filters.excludeServantIds.filter((x) => x !== id).join(', '),
                          )
                        }
                        className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          {/* Craft Essence & Mystic Code visual pickers */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-text-primary">
                  {t('laplace.teams.filter.includeCeLabel')}
                </span>
                <button
                  type="button"
                  data-testid="teams-filter-pick-ce"
                  onClick={() => setActiveCatalogPicker('includeCe')}
                  className="inline-flex min-h-[34px] items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover"
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>{t('laplace.teams.filter.pickCe')}</span>
                </button>
              </div>
              {filters.includeCeId !== null && (() => {
                const entry = getCatalogEntry('craftEssence', filters.includeCeId);
                const label =
                  entry?.name ?? t('laplace.teams.fallback.ceId', { id: filters.includeCeId });
                return (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-primary py-1 pl-1.5 pr-2 text-xs text-text-primary">
                    {entry?.icon && (
                      <FgoAssetImage
                        src={entry.icon}
                        alt={label}
                        className="h-5 w-5 rounded object-cover"
                      />
                    )}
                    <span className="max-w-[170px] truncate">{label}</span>
                    <button
                      type="button"
                      aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                      onClick={() => setIncludeCeText('')}
                      className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })()}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-text-primary">
                  {t('laplace.teams.filter.mcLabel')}
                </span>
                <button
                  type="button"
                  data-testid="teams-filter-pick-mc"
                  onClick={() => setActiveCatalogPicker('mysticCode')}
                  className="inline-flex min-h-[34px] items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover"
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>{t('laplace.teams.filter.pickMc')}</span>
                </button>
              </div>
              {filters.mysticCodeId !== null && (() => {
                const entry = getCatalogEntry('mysticCode', filters.mysticCodeId);
                const label = entry?.name ?? `#${filters.mysticCodeId}`;
                return (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-primary py-1 pl-1.5 pr-2 text-xs text-text-primary">
                    {entry?.icon && (
                      <FgoAssetImage
                        src={entry.icon}
                        alt={label}
                        className="h-5 w-5 rounded object-cover"
                      />
                    )}
                    <span className="max-w-[170px] truncate">{label}</span>
                    <button
                      type="button"
                      aria-label={t('laplace.teams.filter.removeChipAria', { name: label })}
                      onClick={() => setMcText('')}
                      className="rounded-full p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })()}
            </div>
          </div>

          {/* Order Change & Attack Style Segmented Controls */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <div className="font-semibold text-text-primary">
                {t('laplace.teams.filter.orderChange')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['all', 'laplace.teams.filter.ocAll'],
                    ['no_order_change', 'laplace.teams.filter.ocNo'],
                    ['with_order_change', 'laplace.teams.filter.ocYes'],
                  ] as const
                ).map(([value, key]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={orderChange === value}
                    onClick={() => setOrderChange(value)}
                    className={clsx(
                      'min-h-[36px] rounded-full px-3 py-1 text-xs font-medium transition-colors',
                      orderChange === value
                        ? 'accent-action'
                        : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="font-semibold text-text-primary">
                {t('laplace.teams.filter.attackType')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['all', 'laplace.teams.filter.atkAll'],
                    ['np_only', 'laplace.teams.filter.atkNpOnly'],
                    ['with_crit', 'laplace.teams.filter.atkCrit'],
                  ] as const
                ).map(([value, key]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={attackStyle === value}
                    onClick={() => setAttackStyle(value)}
                    className={clsx(
                      'min-h-[36px] rounded-full px-3 py-1 text-xs font-medium transition-colors',
                      attackStyle === value
                        ? 'accent-action'
                        : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Max Turns Presets + Custom Input */}
          <div className="space-y-1.5">
            <div className="font-semibold text-text-primary">
              {t('laplace.teams.filter.maxTurns')}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(['', '3', '4', '6'] as const).map((preset) => (
                <button
                  key={preset || 'any'}
                  type="button"
                  aria-pressed={maxTurnsText === preset}
                  onClick={() => setMaxTurnsText(preset)}
                  className={clsx(
                    'min-h-[36px] rounded-full px-3 py-1 text-xs font-medium transition-colors',
                    maxTurnsText === preset
                      ? 'accent-action'
                      : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                  )}
                >
                  {preset ? `${preset}T` : t('laplace.teams.filter.maxTurnsAny')}
                </button>
              ))}
              <input
                type="number"
                min={1}
                max={20}
                inputMode="numeric"
                aria-label={t('laplace.teams.filter.maxTurnsCustom')}
                value={maxTurnsText}
                onChange={(e) => setMaxTurnsText(e.target.value)}
                placeholder={t('laplace.teams.filter.maxTurnsCustom')}
                className={clsx(formInputClass, 'w-28 rounded-xl bg-bg-primary px-2.5 py-1 text-xs')}
              />
            </div>
          </div>

          {/* Power-user fallback: synced numeric ID inputs collapsed by default */}
          <details
            data-testid="teams-filter-advanced-ids"
            className="overflow-hidden rounded-xl border border-border bg-bg-primary"
          >
            <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-text-secondary hover:bg-bg-hover/70 hover:text-text-primary">
              {t('laplace.teams.filter.advancedIdTitle')}
            </summary>
            <div className="space-y-2.5 border-t border-border/70 p-3">
              <p className="text-[11px] text-text-secondary">
                {t('laplace.teams.filter.advancedIdHint')}
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  data-testid="teams-filter-include-svt"
                  value={includeSvtText}
                  onChange={(e) => setIncludeSvtText(e.target.value)}
                  placeholder={t('laplace.teams.filter.includeSvt')}
                  className={clsx(formInputClass, 'rounded-lg bg-bg-secondary px-2.5 py-1.5 text-xs')}
                />
                <input
                  type="text"
                  data-testid="teams-filter-exclude-svt"
                  value={excludeSvtText}
                  onChange={(e) => setExcludeSvtText(e.target.value)}
                  placeholder={t('laplace.teams.filter.excludeSvt')}
                  className={clsx(formInputClass, 'rounded-lg bg-bg-secondary px-2.5 py-1.5 text-xs')}
                />
                <input
                  type="number"
                  data-testid="teams-filter-include-ce"
                  value={includeCeText}
                  onChange={(e) => setIncludeCeText(e.target.value)}
                  placeholder={t('laplace.teams.filter.includeCe')}
                  className={clsx(formInputClass, 'rounded-lg bg-bg-secondary px-2.5 py-1.5 text-xs')}
                />
                <input
                  type="number"
                  data-testid="teams-filter-mc-id"
                  value={mcText}
                  onChange={(e) => setMcText(e.target.value)}
                  placeholder={t('laplace.teams.filter.mcId')}
                  className={clsx(formInputClass, 'rounded-lg bg-bg-secondary px-2.5 py-1.5 text-xs')}
                />
              </div>
            </div>
          </details>
        </ModalBody>
        <ModalFooter>
          <button
            type="button"
            onClick={resetLocalFilters}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3.5 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t('laplace.teams.filter.resetAll')}</span>
          </button>
          <button
            type="button"
            onClick={() => setFiltersModalOpen(false)}
            className="inline-flex min-h-[38px] items-center rounded-xl accent-action px-4 py-1.5 text-xs font-semibold"
          >
            {hasSearched
              ? t('laplace.teams.filter.applyBtnWithCount', { count: visibleTeams.length })
              : t('laplace.teams.filter.applyBtn')}
          </button>
        </ModalFooter>
      </ModalDialog>

      {/* CatalogPicker for Quest / Servants / CE / Mystic Code (lazy-loaded, stacks cleanly at z-1300) */}
      {activeCatalogPicker && (
        <Suspense fallback={null}>
          {activeCatalogPicker === 'quest' && (
            <LazyCatalogPicker
              key={`teams-quest:${region}`}
              kind="quest"
              region={region}
              selected={parsedQuestId ? [parsedQuestId] : []}
              multiple={false}
              onClose={() => setActiveCatalogPicker(null)}
              onApply={(ids) => void handlePickQuestFromCatalog(ids)}
            />
          )}
          {activeCatalogPicker === 'includeServant' && (
            <LazyCatalogPicker
              key={`teams-inc-svt:${region}`}
              kind="servant"
              region={region}
              selected={filters.includeServantIds}
              multiple
              onClose={() => setActiveCatalogPicker(null)}
              onApply={(ids) => {
                setIncludeSvtText(ids.join(', '));
                setActiveCatalogPicker(null);
              }}
            />
          )}
          {activeCatalogPicker === 'excludeServant' && (
            <LazyCatalogPicker
              key={`teams-exc-svt:${region}`}
              kind="servant"
              region={region}
              selected={filters.excludeServantIds}
              multiple
              onClose={() => setActiveCatalogPicker(null)}
              onApply={(ids) => {
                setExcludeSvtText(ids.join(', '));
                setActiveCatalogPicker(null);
              }}
            />
          )}
          {activeCatalogPicker === 'includeCe' && (
            <LazyCatalogPicker
              key={`teams-inc-ce:${region}`}
              kind="craftEssence"
              region={region}
              selected={filters.includeCeId ? [filters.includeCeId] : []}
              multiple={false}
              onClose={() => setActiveCatalogPicker(null)}
              onApply={(ids) => {
                setIncludeCeText(ids[0] ? String(ids[0]) : '');
                setActiveCatalogPicker(null);
              }}
            />
          )}
          {activeCatalogPicker === 'mysticCode' && (
            <LazyCatalogPicker
              key={`teams-mc:${region}`}
              kind="mysticCode"
              region={region}
              selected={filters.mysticCodeId ? [filters.mysticCodeId] : []}
              multiple={false}
              onClose={() => setActiveCatalogPicker(null)}
              onApply={(ids) => {
                setMcText(ids[0] ? String(ids[0]) : '');
                setActiveCatalogPicker(null);
              }}
            />
          )}
        </Suspense>
      )}

      {accountModalOpen && (
        <ChaldeaAccountSyncModal
          region={region}
          currentSnapshot={accountSnapshot}
          zIndexClass={zIndexClass}
          onStatusChanged={setAccountStatus}
          onClose={() => setAccountModalOpen(false)}
        />
      )}
    </div>
  );
}
