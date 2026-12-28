import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import i18next from 'i18next';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Filter,
  FlaskConical,
  Loader2,
  Play,
  Search,
  Sparkles,
  ThumbsUp,
  UserCheck,
  WifiOff,
  X,
} from 'lucide-react';
import { CheckboxInput, formInputClass } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import { buildChaldeaTeamAdaptPrompt } from '../ai/battleGenerationAndTuning';
import type { FgaConfig } from '../battleLibrary';
import type { ChaldeaRegion } from '../chaldeaConfig';
import { FgoAssetImage } from '../FgoAssetImage';
import { emptyFormation, type Formation } from '../formation';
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
  initialPhase = 3,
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
  const [questIdInput, setQuestIdInput] = useState(initialQuestId ? String(initialQuestId) : '93000001');
  const [phaseInput, setPhaseInput] = useState(String(initialPhase));
  const [shareInput, setShareInput] = useState('');
  const [authorInput, setAuthorInput] = useState('');
  const [mineSubMode, setMineSubMode] = useState<'mine' | 'voted'>('mine');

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

  const visibleTeams = useMemo(
    () => filterDecodedTeams(teams, filters, accountSnapshot),
    [teams, filters, accountSnapshot],
  );

  const handleSearch = async (overrideMode?: TeamSearchMode) => {
    const activeMode = overrideMode ?? mode;
    if ((activeMode === 'mine' || activeMode === 'voted') && !accountStatus.loggedIn) {
      setError(t('laplace.teams.loginNeededForMine'));
      return;
    }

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

      const res = await chaldeaSearchTeams({
        mode: effectiveMode,
        region,
        questId: Number(questIdInput) > 0 ? Number(questIdInput) : undefined,
        phase: Number(phaseInput) > 0 ? Number(phaseInput) : undefined,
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
              <input
                type="number"
                data-testid="teams-quest-id-input"
                value={questIdInput}
                onChange={(e) => setQuestIdInput(e.target.value)}
                placeholder={t('laplace.teams.questIdPlaceholder')}
                className={clsx(formInputClass, 'w-40 rounded-lg bg-bg-primary text-xs')}
              />
              <input
                type="number"
                data-testid="teams-phase-input"
                value={phaseInput}
                onChange={(e) => setPhaseInput(e.target.value)}
                placeholder={t('laplace.teams.phasePlaceholder')}
                className={clsx(formInputClass, 'w-24 rounded-lg bg-bg-primary text-xs')}
              />
            </>
          )}
          {mode === 'teamId' && (
            <input
              type="text"
              data-testid="teams-share-input"
              value={shareInput}
              onChange={(e) => setShareInput(e.target.value)}
              placeholder={t('laplace.teams.shareInputPlaceholder')}
              className={clsx(formInputClass, 'min-w-[260px] flex-1 rounded-lg bg-bg-primary text-xs')}
            />
          )}
          {mode === 'author' && (
            <input
              type="text"
              data-testid="teams-author-input"
              value={authorInput}
              onChange={(e) => setAuthorInput(e.target.value)}
              placeholder={t('laplace.teams.authorPlaceholder')}
              className={clsx(formInputClass, 'w-56 rounded-lg bg-bg-primary text-xs')}
            />
          )}
          {mode === 'mine' && (
            <div className="inline-flex rounded-lg border border-border bg-bg-primary p-0.5">
              {(['mine', 'voted'] as const).map((sub) => (
                <button
                  key={sub}
                  type="button"
                  aria-pressed={mineSubMode === sub}
                  onClick={() => setMineSubMode(sub)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium ${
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
            className="inline-flex items-center gap-1.5 rounded-xl accent-action px-4 py-1.5 font-semibold disabled:opacity-40"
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

        {/* Zero-Latency Local Filter Bar */}
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-bg-primary/70 p-2.5 text-xs"
          data-testid="teams-local-filter-bar"
        >
          <span className="inline-flex items-center gap-1 font-semibold text-text-secondary">
            <Filter size={12} />
          </span>
          <input
            type="text"
            data-testid="teams-filter-include-svt"
            value={includeSvtText}
            onChange={(e) => setIncludeSvtText(e.target.value)}
            placeholder={t('laplace.teams.filter.includeSvt')}
            className={clsx(formInputClass, 'w-32 px-2 py-1 text-[11px]')}
          />
          <input
            type="text"
            data-testid="teams-filter-exclude-svt"
            value={excludeSvtText}
            onChange={(e) => setExcludeSvtText(e.target.value)}
            placeholder={t('laplace.teams.filter.excludeSvt')}
            className={clsx(formInputClass, 'w-32 px-2 py-1 text-[11px]')}
          />
          <input
            type="number"
            data-testid="teams-filter-include-ce"
            value={includeCeText}
            onChange={(e) => setIncludeCeText(e.target.value)}
            placeholder={t('laplace.teams.filter.includeCe')}
            className={clsx(formInputClass, 'w-28 px-2 py-1 text-[11px]')}
          />
          <input
            type="number"
            value={mcText}
            onChange={(e) => setMcText(e.target.value)}
            placeholder={t('laplace.teams.filter.mcId')}
            className={clsx(formInputClass, 'w-28 px-2 py-1 text-[11px]')}
          />
          <select
            aria-label={t('laplace.teams.filter.orderChange')}
            data-testid="teams-filter-oc"
            value={orderChange}
            onChange={(e) => setOrderChange(e.target.value as LocalTeamFilterState['orderChange'])}
            className={clsx(settingsSelectClass, 'min-h-[34px] rounded-md bg-bg-secondary px-2 py-1 text-[11px]')}
          >
            <option value="all">{t('laplace.teams.filter.ocAll')}</option>
            <option value="no_order_change">{t('laplace.teams.filter.ocNo')}</option>
            <option value="with_order_change">{t('laplace.teams.filter.ocYes')}</option>
          </select>
          <select
            aria-label={t('laplace.teams.filter.attackType')}
            data-testid="teams-filter-attack"
            value={attackStyle}
            onChange={(e) => setAttackStyle(e.target.value as LocalTeamFilterState['attackStyle'])}
            className={clsx(settingsSelectClass, 'min-h-[34px] rounded-md bg-bg-secondary px-2 py-1 text-[11px]')}
          >
            <option value="all">{t('laplace.teams.filter.atkAll')}</option>
            <option value="np_only">{t('laplace.teams.filter.atkNpOnly')}</option>
            <option value="with_crit">{t('laplace.teams.filter.atkCrit')}</option>
          </select>
          <input
            type="number"
            min={1}
            max={20}
            value={maxTurnsText}
            onChange={(e) => setMaxTurnsText(e.target.value)}
            placeholder={t('laplace.teams.filter.maxTurns')}
            className={clsx(formInputClass, 'w-20 px-2 py-1 text-[11px]')}
          />
          <label
            className={`inline-flex items-center gap-1.5 text-[11px] ${
              hasBoxSnapshot ? 'cursor-pointer text-text-primary' : 'cursor-not-allowed text-text-muted'
            }`}
            title={hasBoxSnapshot ? undefined : t('laplace.teams.filter.boxMissingReason')}
          >
            <CheckboxInput
              data-testid="teams-filter-box-doable"
              disabled={!hasBoxSnapshot}
              checked={hasBoxSnapshot && boxDoableOnly}
              onChange={(e) => setBoxDoableOnly(e.target.checked)}
            />
            <span>{t('laplace.teams.filter.boxDoable')}</span>
          </label>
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
        ) : visibleTeams.length === 0 ? (
          <div className="rounded-2xl border border-border bg-bg-secondary p-8 text-center text-xs text-text-secondary">
            {t('laplace.teams.empty')}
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
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-1">
                  <div className="font-bold text-amber-700 dark:text-amber-300">
                    {t('laplace.writeback.nonEquivTitle', {
                      count: reviewingTeam.preview.nonEquivalentItems.length,
                    })}
                  </div>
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
                {t('laplace.writeback.savePhase3')}
              </button>
            </ModalFooter>
          </>
        )}
      </ModalDialog>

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
