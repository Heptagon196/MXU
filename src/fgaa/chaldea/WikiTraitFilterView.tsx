import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  CloudDownload,
  Grid2x2,
  Info,
  List,
  Search,
  Swords,
  UserRound,
  X,
} from 'lucide-react';
import { ModalDialog } from '@/components/ui/Modal';
import { FgoAssetImage } from '../FgoAssetImage';
import {
  useChaldeaDataStore,
  type TraitExprGroup,
  type TraitExprNode,
  type WikiEnemySummary,
  type WikiServantSummary,
  type WikiTraitCatalogEntry,
} from './chaldeaDataStore';
import {
  collectExprTraitIds,
  countExprTerms,
  evaluateTraitExpr,
  exprToTokens,
  formatTraitExprFormula,
  insertTraitsIntoTokens,
  normalizeToRootGroup,
  parseTokensToExpr,
  type TraitExprToken,
} from './wikiTraitExpr';
import {
  attributeLabel,
  cardMeta,
  classNameDisplay,
  genderLabel,
  matchesLocalizedEntityQuery,
  npTypeLabel,
  pickLocalizedEntityName,
  pickSecondaryEntityName,
  rarityFrameClass,
  rarityTextClass,
} from './wikiHelpers';
import { TraitExprBuilder } from './TraitExprBuilder';
import { TraitPickerModal } from './TraitPickerModal';

const PAGE_STEP = 60;

function EnemyTraitModal({
  enemy,
  traitNameMap,
  onSelectTrait,
  onClose,
}: {
  enemy: WikiEnemySummary;
  traitNameMap: Map<number, string>;
  onSelectTrait: (traitId: number, name: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const displayLang = i18n.language;
  const enemyDisplayName = pickLocalizedEntityName(enemy, displayLang);
  const enemySecondaryName = pickSecondaryEntityName(enemy, enemyDisplayName, displayLang);
  const resolvedTraits = useMemo(() => {
    const list: Array<{ id: number; name: string }> = [];
    for (const tid of enemy.traitIds) {
      const name = traitNameMap.get(tid);
      if (name) {
        list.push({ id: tid, name });
      }
    }
    return list;
  }, [enemy, traitNameMap]);

  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t('wiki.traitFilter.enemyTraitsAria', {
        defaultValue: '{{name}} 敌人特性',
        name: enemyDisplayName,
      })}
      mobileVariant="sheet"
      surface="primary"
      size="lg"
    >
      <div className="flex items-center gap-3 border-b border-border bg-bg-secondary px-4 py-3">
        <div className="relative h-12 w-12 shrink-0">
          <FgoAssetImage
            src={enemy.icon}
            alt={enemyDisplayName}
            className="h-12 w-12 rounded-xl border border-border object-cover"
            fallback={
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-bg-primary text-[10px] font-bold text-text-muted">
                {t('wiki.traitFilter.enemyBadgeShort', '敌')}
              </div>
            }
          />
          {enemy.classIcon && (
            <FgoAssetImage
              src={enemy.classIcon}
              alt={enemy.className}
              className="absolute -bottom-1 -right-1 h-5 w-5 rounded-full bg-bg-primary/90 p-0.5 shadow-xs"
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-bold text-text-primary">{enemyDisplayName}</h3>
          {enemySecondaryName && (
            <p className="truncate text-[11px] text-text-muted">{enemySecondaryName}</p>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-text-secondary">
            <span className="rounded bg-bg-primary px-1.5 py-0.5 font-medium">
              {classNameDisplay(enemy.className) || t('wiki.traitFilter.unknownClass', '未知职阶')}
            </span>
            {enemy.attribute && (
              <span className="rounded bg-bg-primary px-1.5 py-0.5 font-medium">
                {t('wiki.traitFilter.attributeSuffix', {
                  defaultValue: '{{attr}}属性',
                  attr: attributeLabel(enemy.attribute),
                })}
              </span>
            )}
            {enemy.gender && (
              <span className="rounded bg-bg-primary px-1.5 py-0.5 font-medium">
                {genderLabel(enemy.gender)}
              </span>
            )}
            <span className="font-mono text-text-muted">ID {enemy.id}</span>
          </div>
        </div>
        <button
          type="button"
          aria-label={t('wiki.actions.close', '关闭')}
          onClick={onClose}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="max-h-[55vh] overflow-y-auto p-4">
        <div className="mb-2 text-xs font-bold text-text-secondary">
          {t('wiki.traitFilter.heldTraitsHint', '持有特性（点击可按该特性反查从者与敌人）')}
        </div>
        {resolvedTraits.length === 0 ? (
          <p className="text-xs text-text-muted">
            {t('wiki.traitFilter.noRecognizedTraits', '暂无可识别特性')}
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {resolvedTraits.map((tr) => (
              <button
                key={tr.id}
                type="button"
                onClick={() => {
                  onSelectTrait(tr.id, tr.name);
                  onClose();
                }}
                className="min-h-9 rounded-full border border-accent/40 bg-accent/10 px-3 py-1 text-xs font-medium text-accent underline decoration-dotted underline-offset-2 transition hover:bg-accent/18 active:scale-[0.98] sm:min-h-7 sm:px-2.5"
              >
                {tr.name}
              </button>
            ))}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}

export function resolveTraitEditorInitialExpanded(
  initialEditorExpanded: boolean | undefined,
  initialExpr: TraitExprNode | null | undefined,
): boolean {
  if (typeof initialEditorExpanded === 'boolean') return initialEditorExpanded;
  return countExprTerms(normalizeToRootGroup(initialExpr)) !== 1;
}

export function WikiTraitFilterView({
  initialExpr,
  initialTitle,
  initialEditorExpanded,
  backLabel,
  omittedFilters,
  onOpenServant,
  onBack,
  showDesktopBack = true,
  onHeaderTitleChange,
}: {
  initialExpr?: TraitExprNode | null;
  initialTitle?: string;
  initialEditorExpanded?: boolean;
  backLabel?: string;
  omittedFilters?: Array<{ key: string; label: string; value: string }>;
  onOpenServant: (id: number) => void;
  onBack?: () => void;
  showDesktopBack?: boolean;
  onHeaderTitleChange?: (title: string | undefined) => void;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const displayLang = i18n.language;
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const syncData = useChaldeaDataStore((s) => s.syncData);
  const status = useChaldeaDataStore((s) => s.status);
  const ensureSection = useChaldeaDataStore((s) => s.ensureSection);
  const enemiesLoaded = useChaldeaDataStore((s) => s.loadedSections.enemies);
  const enemiesLoading = useChaldeaDataStore((s) => s.loadingSections.enemies);

  // Lazy-load the enemies section (~349 KB) on demand when Trait Filter mounts or refreshes.
  useEffect(() => {
    if ((status.ready || wikiIndex) && !enemiesLoaded) {
      void ensureSection('enemies');
    }
  }, [status.ready, wikiIndex, enemiesLoaded, ensureSection]);

  const [tokens, setTokens] = useState<TraitExprToken[]>(() => exprToTokens(initialExpr));
  const [cursor, setCursor] = useState<number>(() => exprToTokens(initialExpr).length);
  const [lastValidExpr, setLastValidExpr] = useState<TraitExprGroup>(() =>
    normalizeToRootGroup(initialExpr),
  );
  const [isDirty, setIsDirty] = useState(false);
  const [editorExpanded, setEditorExpanded] = useState<boolean>(() =>
    resolveTraitEditorInitialExpanded(initialEditorExpanded, initialExpr),
  );
  const [pickerOpen, setPickerOpen] = useState<boolean>(false);
  const [resultTab, setResultTab] = useState<'servants' | 'enemies'>('servants');
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [fieldRole, setFieldRole] = useState<'all' | 'create' | 'effect'>('all');
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const [selectedEnemy, setSelectedEnemy] = useState<WikiEnemySummary | null>(null);

  // Sync when navigating into a new trait filter target
  useEffect(() => {
    const nextTokens = exprToTokens(initialExpr);
    setTokens(nextTokens);
    setCursor(nextTokens.length);
    setLastValidExpr(normalizeToRootGroup(initialExpr));
    setIsDirty(false);
    setEditorExpanded(resolveTraitEditorInitialExpanded(initialEditorExpanded, initialExpr));
    setPickerOpen(false);
    setUserPickedTab(false);
    setFieldRole('all');
    setVisibleCount(PAGE_STEP);
  }, [initialExpr, initialEditorExpanded]);

  const parseResult = useMemo(() => parseTokensToExpr(tokens), [tokens]);

  useEffect(() => {
    if (parseResult.ok && parseResult.expr) {
      setLastValidExpr(parseResult.expr);
    }
  }, [parseResult]);

  const activeExpr: TraitExprGroup =
    parseResult.ok && parseResult.expr ? parseResult.expr : lastValidExpr;

  const formulaSummary = useMemo(() => formatTraitExprFormula(activeExpr), [activeExpr]);
  const termCount = useMemo(() => countExprTerms(activeExpr), [activeExpr]);
  const hasFilter = termCount > 0;

  const existingTraitIds = useMemo(() => {
    const ids = new Set<number>();
    for (const tok of tokens) {
      if (tok.kind === 'term') ids.add(tok.traitId);
    }
    return ids;
  }, [tokens]);

  // Update mobile topbar title cleanly (Android single topbar)
  useEffect(() => {
    if (!onHeaderTitleChange) return;
    if (formulaSummary) {
      const compact = initialTitle && !isDirty ? initialTitle : formulaSummary;
      onHeaderTitleChange(
        t('wiki.traitFilter.mobileHeaderWithFormula', {
          defaultValue: '特性筛选 · {{formula}}',
          formula: compact.length > 18 ? `${compact.slice(0, 18)}…` : compact,
        }),
      );
    } else {
      onHeaderTitleChange(t('wiki.traitFilter.mobileHeaderEmpty', '特性反查（从者 / 敌人）'));
    }
    return () => onHeaderTitleChange(undefined);
  }, [formulaSummary, initialTitle, isDirty, onHeaderTitleChange, t]);

  const traitCatalog = useMemo<WikiTraitCatalogEntry[]>(
    () => wikiIndex?.traitCatalog ?? [],
    [wikiIndex],
  );
  const traitNameMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const entry of traitCatalog) {
      m.set(entry.id, entry.name);
    }
    return m;
  }, [traitCatalog]);

  // Hydrate placeholder `#id` token labels once traitCatalog loads (e.g. from AI deep links)
  useEffect(() => {
    if (traitNameMap.size === 0) return;
    setTokens((prev) => {
      let changed = false;
      const next = prev.map((tok) => {
        if (tok.kind === 'term' && tok.name === `#${tok.traitId}`) {
          const resolved = traitNameMap.get(tok.traitId);
          if (resolved && resolved !== tok.name) {
            changed = true;
            return { ...tok, name: resolved };
          }
        }
        return tok;
      });
      return changed ? next : prev;
    });
  }, [traitNameMap]);

  const fieldTraitIdSet = useMemo(() => {
    const s = new Set<number>();
    for (const entry of traitCatalog) {
      if (entry.category === 'field') s.add(entry.id);
    }
    return s;
  }, [traitCatalog]);

  const referencedFieldIds = useMemo(
    () => collectExprTraitIds(activeExpr).filter((tid) => fieldTraitIdSet.has(tid)),
    [activeExpr, fieldTraitIdSet],
  );
  const hasFieldFilter = referencedFieldIds.length > 0;

  const evalServantWithRole = useCallback(
    (s: WikiServantSummary, role: 'all' | 'create' | 'effect'): boolean => {
      if (!hasFilter) return true;
      const set = new Set<number>(s.traitIds ?? []);
      if (role === 'all' || role === 'create') {
        for (const fid of s.fieldCreateIds ?? []) set.add(fid);
      }
      if (role === 'all' || role === 'effect') {
        for (const fid of s.fieldEffectIds ?? []) set.add(fid);
      }
      return evaluateTraitExpr(activeExpr, set);
    },
    [activeExpr, hasFilter],
  );

  const playableServants = useMemo<WikiServantSummary[]>(() => {
    if (!wikiIndex) return [];
    return wikiIndex.servants.filter(
      (s) => s.collectionNo > 0 && s.svtType !== 'enemyCollectionDetail',
    );
  }, [wikiIndex]);

  const allEnemies = useMemo<WikiEnemySummary[]>(() => wikiIndex?.enemies ?? [], [wikiIndex]);
  const needsEnemySync =
    enemiesLoaded &&
    !enemiesLoading &&
    allEnemies.length <= 20 &&
    status.phase !== 'downloading' &&
    status.phase !== 'compiling';

  const fieldRoleCounts = useMemo(() => {
    if (!hasFieldFilter) return { all: 0, create: 0, effect: 0 };
    const q = search.trim().toLowerCase();
    let all = 0;
    let create = 0;
    let effect = 0;
    for (const s of playableServants) {
      if (
        q &&
        !(matchesLocalizedEntityQuery(s, q) || String(s.collectionNo).includes(q))
      ) {
        continue;
      }
      if (evalServantWithRole(s, 'all')) all += 1;
      if (evalServantWithRole(s, 'create')) create += 1;
      if (evalServantWithRole(s, 'effect')) effect += 1;
    }
    return { all, create, effect };
  }, [hasFieldFilter, playableServants, search, evalServantWithRole]);

  const matchedServants = useMemo(() => {
    const q = search.trim().toLowerCase();
    const role = hasFieldFilter ? fieldRole : 'all';
    return playableServants.filter((s) => {
      if (!evalServantWithRole(s, role)) return false;
      if (!q) return true;
      return matchesLocalizedEntityQuery(s, q) || String(s.collectionNo).includes(q);
    });
  }, [playableServants, hasFieldFilter, fieldRole, evalServantWithRole, search]);

  const matchedEnemies = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allEnemies.filter((e) => {
      if (hasFilter) {
        const set = new Set(e.traitIds ?? []);
        if (!evaluateTraitExpr(activeExpr, set)) return false;
      }
      if (!q) return true;
      return (
        matchesLocalizedEntityQuery(e, q) ||
        String(e.id).includes(q) ||
        classNameDisplay(e.className).toLowerCase().includes(q)
      );
    });
  }, [allEnemies, activeExpr, hasFilter, search]);

  // Auto-switch to Enemies tab if 0 servants match but enemies do (until user explicitly clicks a tab)
  useEffect(() => {
    if (userPickedTab) return;
    if (matchedServants.length === 0 && matchedEnemies.length > 0) {
      setResultTab('enemies');
    } else if (matchedServants.length > 0) {
      setResultTab('servants');
    }
  }, [matchedServants.length, matchedEnemies.length, userPickedTab]);

  useEffect(() => {
    setVisibleCount(PAGE_STEP);
  }, [resultTab, activeExpr, fieldRole, search]);

  const handleTokensChange = useCallback((nextTokens: TraitExprToken[], nextCursor: number) => {
    setTokens(nextTokens);
    setCursor(Math.max(0, Math.min(nextCursor, nextTokens.length)));
    setIsDirty(true);
  }, []);

  const handleClearTokens = useCallback(() => {
    setTokens([]);
    setCursor(0);
    setIsDirty(true);
    setEditorExpanded(true);
  }, []);

  const handleConfirmTraits = useCallback(
    (items: Array<{ id: number; name: string }>) => {
      if (items.length === 0) return;
      const mapped = items.map((item) => ({ traitId: item.id, name: item.name }));
      const res = insertTraitsIntoTokens(tokens, mapped, { cursor, joinOp: 'and' });
      setTokens(res.tokens);
      setCursor(res.cursor);
      setIsDirty(true);
    },
    [tokens, cursor],
  );

  const handleSelectPresetGroup = useCallback(
    (terms: Array<{ id: number; name: string }>, op: 'and' | 'or') => {
      if (terms.length === 0) return;
      const mapped = terms.map((term) => ({ traitId: term.id, name: term.name }));
      const res = insertTraitsIntoTokens(tokens, mapped, {
        cursor,
        joinOp: op,
        wrapInParens: true,
      });
      setTokens(res.tokens);
      setCursor(res.cursor);
      setIsDirty(true);
    },
    [tokens, cursor],
  );

  const handleJumpSingleTrait = useCallback((traitId: number, name: string) => {
    const nextTokens = exprToTokens({
      kind: 'term',
      traitId,
      name,
      negated: false,
    });
    setTokens(nextTokens);
    setCursor(nextTokens.length);
    setIsDirty(true);
    setEditorExpanded(false);
    setUserPickedTab(false);
  }, []);

  const activeListLen =
    resultTab === 'servants' ? matchedServants.length : matchedEnemies.length;
  const resolvedBackLabel = backLabel || t('wiki.actions.back', '返回');

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-bg-primary">
      {/* Desktop Top Header (hidden on Android so ProductShell keeps single topbar) */}
      {showDesktopBack && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary/95 px-3 py-2.5 backdrop-blur-xs sm:px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                title={resolvedBackLabel}
                className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 text-xs font-medium text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8"
              >
                <ArrowLeft size={14} className="shrink-0" aria-hidden="true" />
                <span className="max-w-[200px] truncate">{resolvedBackLabel}</span>
              </button>
            )}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-bold text-text-primary">
                {t('wiki.traitFilter.desktopHeader', '特性筛选（从者 / 敌人）')}
              </h2>
              <span className="shrink-0 rounded-full border border-border bg-bg-tertiary px-2.5 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                {t('wiki.traitFilter.summaryMatches', {
                  defaultValue: '从者 {{servants}} · 敌人 {{enemies}}',
                  servants: matchedServants.length,
                  enemies: matchedEnemies.length,
                })}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Minimalist Calculator Formula Editor + Result Controls */}
      <div className="shrink-0 border-b border-border bg-bg-secondary/40 px-3 py-2.5 sm:px-4">
        {omittedFilters && omittedFilters.length > 0 && (
          <div
            role="status"
            data-testid="wiki-trait-omitted-notice"
            className="mb-2.5 flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 leading-relaxed">
              <span className="font-medium">
                {t(
                  'wiki.traitFilter.omittedBannerTitle',
                  '以下列表条件未带入高级特性表达式：',
                )}
              </span>
              <span className="break-words">
                {omittedFilters.map((item, idx) => (
                  <span key={`${item.key}-${idx}`}>
                    {idx > 0 ? ' · ' : ' '}
                    <span>
                      {item.label}: {item.value}
                    </span>
                  </span>
                ))}
              </span>
            </div>
          </div>
        )}
        <TraitExprBuilder
          tokens={tokens}
          cursor={cursor}
          parseResult={parseResult}
          expanded={editorExpanded}
          onToggleExpanded={() => setEditorExpanded((v) => !v)}
          onTokensChange={handleTokensChange}
          onCursorChange={setCursor}
          onOpenPicker={() => setPickerOpen(true)}
          onClear={handleClearTokens}
        />

        {/* Result Tabs + Search + View Toggle */}
        <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5">
          <div
            role="tablist"
            className="inline-flex rounded-xl border border-border bg-bg-primary p-0.5 text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={resultTab === 'servants'}
              onClick={() => {
                setResultTab('servants');
                setUserPickedTab(true);
              }}
              className={`inline-flex min-h-9 items-center gap-1 rounded-lg px-2.5 font-semibold transition sm:min-h-7 ${
                resultTab === 'servants'
                  ? 'accent-action shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <UserRound size={13} />
              {t('wiki.traitFilter.servantsTab', {
                defaultValue: '从者 ({{count}})',
                count: matchedServants.length,
              })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={resultTab === 'enemies'}
              onClick={() => {
                setResultTab('enemies');
                setUserPickedTab(true);
              }}
              className={`inline-flex min-h-9 items-center gap-1 rounded-lg px-2.5 font-semibold transition sm:min-h-7 ${
                resultTab === 'enemies'
                  ? 'accent-action shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <Swords size={13} />
              {t('wiki.traitFilter.enemiesTab', {
                defaultValue: '敌人 ({{count}})',
                count: matchedEnemies.length,
              })}
            </button>
          </div>

          <div className="relative min-w-[140px] flex-1">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                resultTab === 'servants'
                  ? t('wiki.traitFilter.searchServantsPlaceholder', '在结果中搜索从者…')
                  : t('wiki.traitFilter.searchEnemiesPlaceholder', '在结果中搜索敌人…')
              }
              className="min-h-10 w-full rounded-xl border border-border bg-bg-primary py-1.5 pl-8 pr-8 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8"
            />
            {search && (
              <button
                type="button"
                aria-label={t('wiki.actions.clear', '清空')}
                onClick={() => setSearch('')}
                className="absolute right-1.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text-primary"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            aria-label={
              viewMode === 'list'
                ? t('wiki.view.switchToGrid', '切换网格视图')
                : t('wiki.view.switchToList', '切换列表视图')
            }
            title={
              viewMode === 'list'
                ? t('wiki.view.switchToGrid', '切换网格视图')
                : t('wiki.view.switchToList', '切换列表视图')
            }
            onClick={() => setViewMode((m) => (m === 'list' ? 'grid' : 'list'))}
            className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-xl border border-border bg-bg-primary px-2.5 text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8 sm:min-w-8"
          >
            {viewMode === 'list' ? <Grid2x2 size={14} /> : <List size={14} />}
          </button>
        </div>

        {/* Field Role Sub-Filter when expression includes battle field trait(s) */}
        {hasFieldFilter && resultTab === 'servants' && (
          <div className="fgaa-no-scrollbar mt-2 flex items-center gap-1.5 overflow-x-auto text-[11px]">
            <span className="shrink-0 text-text-muted">
              {t('wiki.traitFilter.fieldRoleLabel', '场地角色：')}
            </span>
            {(
              [
                [
                  'all',
                  t('wiki.common.allWithCount', {
                    defaultValue: '全部 ({{count}})',
                    count: fieldRoleCounts.all,
                  }),
                ],
                [
                  'create',
                  t('wiki.traitFilter.fieldCreateWithCount', {
                    defaultValue: '可制造场地 ({{count}})',
                    count: fieldRoleCounts.create,
                  }),
                ],
                [
                  'effect',
                  t('wiki.traitFilter.fieldEffectWithCount', {
                    defaultValue: '场地特效 ({{count}})',
                    count: fieldRoleCounts.effect,
                  }),
                ],
              ] as const
            ).map(([rk, lbl]) => (
              <button
                key={rk}
                type="button"
                onClick={() => setFieldRole(rk)}
                className={`min-h-8 shrink-0 rounded-full border px-2.5 py-0.5 font-semibold transition sm:min-h-7 ${
                  fieldRole === rk
                    ? 'border-accent accent-action shadow-xs'
                    : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        )}

        {/* Prompt to fetch full enemy dataset if local cache pre-dates `entities.json` */}
        {resultTab === 'enemies' && needsEnemySync && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-text-primary">
            <span className="min-w-0 flex-1">
              {t(
                'wiki.traitFilter.enemySyncHint',
                '当前本地缓存仅含部分剧情 Boss，同步完整敌人数据库（约 154 KB）即可查询全部小怪与敌方单位。',
              )}
            </span>
            <button
              type="button"
              onClick={() => void syncData({ force: false })}
              className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold accent-action transition sm:min-h-7"
            >
              <CloudDownload size={13} />
              <span>{t('wiki.traitFilter.syncNow', '立即同步')}</span>
            </button>
          </div>
        )}
      </div>

      {/* Results Body (Always Visible, Independent Vertical Scroll) */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5 sm:px-4">
        {resultTab === 'servants' ? (
          matchedServants.length === 0 ? (
            <div className="py-14 text-center text-xs text-text-muted">
              {t('wiki.traitFilter.noMatchedServants', '没有符合当前特性条件的从者')}
            </div>
          ) : viewMode === 'list' ? (
            <div className="space-y-1.5">
              {matchedServants.slice(0, visibleCount).map((s) => {
                const npCm = cardMeta(s.npCard);
                const svtName = pickLocalizedEntityName(s, displayLang);
                const canCreateField =
                  hasFieldFilter &&
                  referencedFieldIds.some((fid) => (s.fieldCreateIds ?? []).includes(fid));
                const hasFieldEffect =
                  hasFieldFilter &&
                  referencedFieldIds.some((fid) => (s.fieldEffectIds ?? []).includes(fid));
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => onOpenServant(s.id)}
                    className="flex w-full items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover active:scale-[0.995]"
                  >
                    <div className="relative h-12 w-12 shrink-0">
                      <FgoAssetImage
                        src={s.icon}
                        alt={svtName}
                        className={`h-12 w-12 rounded-xl border-2 object-cover ${rarityFrameClass(s.rarity)}`}
                        fallback={
                          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-bg-primary text-xs font-bold">
                            {s.collectionNo}
                          </div>
                        }
                      />
                      {s.classIcon && (
                        <FgoAssetImage
                          src={s.classIcon}
                          alt={s.className}
                          className="absolute -bottom-1 -right-1 h-5 w-5 rounded-full bg-bg-primary/90 p-0.5 shadow-xs"
                        />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-bold text-text-primary">
                          {svtName}
                        </span>
                        <span className={`shrink-0 text-[11px] font-bold ${rarityTextClass(s.rarity)}`}>
                          {s.rarity}★
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${npCm.bg} ${npCm.border} ${npCm.text}`}
                        >
                          {npCm.code}·{npTypeLabel(s.npType)}
                        </span>
                        <span className="truncate text-[10px] text-text-muted">
                          {classNameDisplay(s.className)} · {attributeLabel(s.attribute)}
                        </span>
                        {canCreateField && (
                          <span className="rounded-md border border-accent/40 bg-accent/12 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                            {t('wiki.traitFilter.fieldCreateTag', '可制造场地')}
                          </span>
                        )}
                        {hasFieldEffect && (
                          <span className="rounded-md border border-warning/40 bg-warning/12 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
                            {t('wiki.traitFilter.fieldEffectTag', '场地特效')}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono">
                      <div className="text-[10px] text-text-muted">
                        No.{String(s.collectionNo).padStart(3, '0')}
                      </div>
                      <div className="text-[11px] font-semibold text-text-primary">
                        {s.atkMax.toLocaleString()}
                      </div>
                      <div className="text-[10px] text-text-secondary">
                        {s.hpMax.toLocaleString()}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-6 md:grid-cols-8">
              {matchedServants.slice(0, visibleCount).map((s) => {
                const svtName = pickLocalizedEntityName(s, displayLang);
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => onOpenServant(s.id)}
                    className="flex flex-col items-center rounded-xl border border-border/80 bg-bg-secondary p-1.5 text-center transition hover:border-accent/60 active:scale-95"
                  >
                    <div className="relative aspect-square w-full">
                      {s.icon && (
                        <FgoAssetImage
                          src={s.icon}
                          alt={svtName}
                          className={`h-full w-full rounded-lg border-2 object-cover ${rarityFrameClass(s.rarity)}`}
                        />
                      )}
                      <span className="absolute left-0.5 top-0.5 rounded bg-bg-primary/85 px-1 text-[9px] font-bold text-warning">
                        {s.rarity}★
                      </span>
                      {s.classIcon && (
                        <FgoAssetImage
                          src={s.classIcon}
                          alt=""
                          className="absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full bg-bg-primary/90 p-0.5"
                        />
                      )}
                    </div>
                    <span className="mt-1 line-clamp-2 w-full text-[10px] font-medium leading-tight text-text-primary">
                      {svtName}
                    </span>
                  </button>
                );
              })}
            </div>
          )
        ) : matchedEnemies.length === 0 ? (
          <div className="py-14 text-center text-xs text-text-muted">
            {t('wiki.traitFilter.noMatchedEnemies', '没有符合当前特性条件的敌人')}
          </div>
        ) : viewMode === 'list' ? (
          <div className="space-y-1.5">
            {matchedEnemies.slice(0, visibleCount).map((e) => {
              const enemyName = pickLocalizedEntityName(e, displayLang);
              const previewTraits = e.traitIds
                .filter((tid) => tid >= 1000 && tid < 100_000)
                .map((tid) => traitNameMap.get(tid))
                .filter((n): n is string => Boolean(n))
                .slice(0, 5);
              return (
                <button
                  key={e.id}
                  type="button"
                  onClick={() => {
                    if (e.hasDetail) {
                      onOpenServant(e.id);
                    } else {
                      setSelectedEnemy(e);
                    }
                  }}
                  className="flex w-full items-center gap-3 rounded-2xl border border-border/80 bg-bg-secondary/90 px-3 py-2 text-left transition hover:border-accent/50 hover:bg-bg-hover active:scale-[0.995]"
                >
                  <div className="relative h-12 w-12 shrink-0">
                    <FgoAssetImage
                      src={e.icon}
                      alt={enemyName}
                      className="h-12 w-12 rounded-xl border border-border object-cover"
                      fallback={
                        <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-bg-primary text-[10px] font-bold text-text-muted">
                          {t('wiki.traitFilter.enemyBadgeShort', '敌')}
                        </div>
                      }
                    />
                    {e.classIcon && (
                      <FgoAssetImage
                        src={e.classIcon}
                        alt={e.className}
                        className="absolute -bottom-1 -right-1 h-5 w-5 rounded-full bg-bg-primary/90 p-0.5 shadow-xs"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-bold text-text-primary">
                        {enemyName}
                      </span>
                      {e.svtType === 'enemyCollectionDetail' && (
                        <span className="shrink-0 rounded border border-error/35 bg-error/12 px-1.5 py-0.5 text-[10px] font-bold text-error">
                          Boss
                        </span>
                      )}
                      {e.svtType === 'enemyCollection' && (
                        <span className="shrink-0 rounded border border-warning/35 bg-warning/12 px-1.5 py-0.5 text-[10px] font-semibold text-warning">
                          {t('wiki.traitFilter.storyEnemyTag', '剧情敌')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-text-muted">
                      <span>
                        {classNameDisplay(e.className) ||
                          t('wiki.traitFilter.unknownClass', '未知职阶')}
                      </span>
                      {e.attribute && <span>· {attributeLabel(e.attribute)}</span>}
                      {e.gender && <span>· {genderLabel(e.gender)}</span>}
                    </div>
                    {previewTraits.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {previewTraits.map((tn, ti) => (
                          <span
                            key={`${e.id}-tr-${ti}`}
                            className="rounded bg-bg-primary px-1.5 py-0.5 text-[10px] text-text-secondary"
                          >
                            {tn}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="shrink-0 text-right font-mono text-[10px] text-text-muted">
                    #{e.id}
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-4 gap-2 sm:grid-cols-6 md:grid-cols-8">
            {matchedEnemies.slice(0, visibleCount).map((e) => {
              const enemyName = pickLocalizedEntityName(e, displayLang);
              return (
                <button
                  key={e.id}
                  type="button"
                  onClick={() => {
                    if (e.hasDetail) {
                      onOpenServant(e.id);
                    } else {
                      setSelectedEnemy(e);
                    }
                  }}
                  className="flex flex-col items-center rounded-xl border border-border/80 bg-bg-secondary p-1.5 text-center transition hover:border-accent/60 active:scale-95"
                >
                  <div className="relative aspect-square w-full">
                    <FgoAssetImage
                      src={e.icon}
                      alt={enemyName}
                      className="h-full w-full rounded-lg border border-border object-cover"
                      fallback={
                        <div className="flex h-full w-full items-center justify-center rounded-lg border border-border bg-bg-primary text-xs text-text-muted">
                          {t('wiki.traitFilter.enemyBadgeShort', '敌')}
                        </div>
                      }
                    />
                    {e.classIcon && (
                      <FgoAssetImage
                        src={e.classIcon}
                        alt=""
                        className="absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full bg-bg-primary/90 p-0.5"
                      />
                    )}
                  </div>
                  <span className="mt-1 line-clamp-2 w-full text-[10px] font-medium leading-tight text-text-primary">
                    {enemyName}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {activeListLen > visibleCount && (
          <div className="mt-3 flex justify-center pb-4">
            <button
              type="button"
              onClick={() => setVisibleCount((n) => n + PAGE_STEP)}
              className="min-h-10 rounded-xl border border-border bg-bg-secondary px-4 py-1.5 text-xs font-semibold text-accent transition hover:bg-bg-hover sm:min-h-8"
            >
              {t('wiki.traitFilter.loadMoreButton', {
                defaultValue: '加载更多（已显示 {{shown}} / {{total}}）',
                shown: visibleCount,
                total: activeListLen,
              })}
            </button>
          </div>
        )}
      </div>

      {/* Multi-select Trait Picker Modal */}
      {pickerOpen && (
        <TraitPickerModal
          catalog={traitCatalog}
          existingTraitIds={existingTraitIds}
          allowPresetGroups
          onConfirmTraits={handleConfirmTraits}
          onSelectPresetGroup={handleSelectPresetGroup}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {/* Enemy Traits Detail Modal */}
      {selectedEnemy && (
        <EnemyTraitModal
          enemy={selectedEnemy}
          traitNameMap={traitNameMap}
          onSelectTrait={handleJumpSingleTrait}
          onClose={() => setSelectedEnemy(null)}
        />
      )}
    </div>
  );
}
