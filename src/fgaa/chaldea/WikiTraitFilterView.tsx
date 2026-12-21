import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  CloudDownload,
  Filter,
  Grid2x2,
  List,
  Plus,
  RotateCcw,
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
  addBracketGroupAtPath,
  addTermAtPath,
  collectExprTraitIds,
  countExprTerms,
  evaluateTraitExpr,
  formatTraitExprFormula,
  hasActiveTraitTerms,
  normalizeToRootGroup,
  removeNodeAtPath,
  toggleGroupOpAtPath,
  toggleNegateAtPath,
  wrapNodeInBracket,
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

const PAGE_STEP = 60;

const COMMON_TRAIT_IDS = new Set<number>([
  1, 2, 3,
  200, 201, 202, 203, 204,
  300, 301, 302, 303, 304, 305,
  1000, 1002, 1132, 1172, 1177, 2000, 2001, 2002, 2004, 2005, 2007, 2008, 2009, 2010,
  2011, 2012, 2018, 2019, 2037, 2040, 2076, 2113, 2114, 2466, 2631, 2632, 2654, 2666,
  2667, 2731, 2735, 2780, 2781, 2795, 2797, 2810, 2821, 2838, 5010,
]);

const SEVEN_CLASS_PRESET: Array<{ id: number; name: string }> = [
  { id: 100, name: 'Saber' },
  { id: 101, name: 'Archer' },
  { id: 102, name: 'Lancer' },
  { id: 103, name: 'Rider' },
  { id: 104, name: 'Caster' },
  { id: 105, name: 'Assassin' },
  { id: 106, name: 'Berserker' },
];

const EXTRA_CLASS_PRESET: Array<{ id: number; name: string }> = [
  { id: 107, name: 'Shielder' },
  { id: 108, name: 'Ruler' },
  { id: 109, name: 'AlterEgo' },
  { id: 110, name: 'Avenger' },
  { id: 115, name: 'MoonCancer' },
  { id: 117, name: 'Foreigner' },
  { id: 120, name: 'Pretender' },
  { id: 128, name: 'Beast' },
  { id: 133, name: 'UnBeast' },
];

type PickerCategory = 'common' | 'field' | 'class' | 'basic' | 'all';

function TraitPickerModal({
  catalog,
  onSelectTrait,
  onSelectPresetGroup,
  onClose,
}: {
  catalog: WikiTraitCatalogEntry[];
  onSelectTrait: (traitId: number, name: string, negated: boolean) => void;
  onSelectPresetGroup: (terms: Array<{ id: number; name: string }>, op: 'and' | 'or') => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<PickerCategory>('common');
  const [asNegated, setAsNegated] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (q) {
        return entry.name.toLowerCase().includes(q) || String(entry.id).includes(q);
      }
      switch (category) {
        case 'common':
          return COMMON_TRAIT_IDS.has(entry.id);
        case 'field':
          return entry.category === 'field';
        case 'class':
          return entry.category === 'class';
        case 'basic':
          return (
            entry.category === 'gender' ||
            entry.category === 'attribute' ||
            entry.category === 'alignment'
          );
        case 'all':
        default:
          return true;
      }
    });
  }, [catalog, query, category]);

  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t('wiki.traitFilter.addTraitAria', '添加特性条件')}
      backdropClassName="items-end sm:items-center p-0 sm:p-4 bg-black/55"
      panelClassName="rounded-t-2xl sm:rounded-2xl max-w-2xl max-h-[82vh] bg-bg-primary"
    >
      {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-text-primary">{t('wiki.traitFilter.pickTitle', '选择特性')}</h3>
            <button
              type="button"
              onClick={() => setAsNegated((v) => !v)}
              className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                asNegated
                  ? 'border-rose-500/60 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                  : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
              }`}
            >
              {asNegated
                ? t('wiki.traitFilter.negatedOn', '已启用：非（取反添加）')
                : t('wiki.traitFilter.addNegated', '按「非」添加')}
            </button>
          </div>
          <button
            type="button"
            aria-label={t('wiki.actions.close', '关闭')}
            onClick={onClose}
            className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <X size={16} />
          </button>
        </div>

        {/* Search & Category tabs */}
        <div className="shrink-0 space-y-2 border-b border-border/70 bg-bg-secondary/60 px-3.5 py-2.5">
          <div className="relative">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
            />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('wiki.traitFilter.searchPlaceholder', '搜索特性名称或 ID（如 神性、龙、魔性、2002）…')}
              className="w-full rounded-xl border border-border bg-bg-primary py-1.5 pl-8 pr-8 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            />
            {query && (
              <button
                type="button"
                aria-label={t('wiki.actions.clear', '清空')}
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ['common', t('wiki.traitFilter.catCommon', '常用特攻')],
                  ['field', t('wiki.traitFilter.catField', '场地')],
                  ['basic', t('wiki.traitFilter.catBasic', '性别·属性·阵营')],
                  ['class', t('wiki.traitFilter.catClass', '职阶')],
                  ['all', t('wiki.common.allWithCount', { defaultValue: '全部 ({{count}})', count: catalog.length })],
                ] as const
              ).map(([cat, lbl]) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => {
                    setCategory(cat);
                    setQuery('');
                  }}
                  className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                    !query && category === cat
                      ? 'border-accent accent-action'
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => onSelectPresetGroup(SEVEN_CLASS_PRESET, 'or')}
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
              >
                {t('wiki.traitFilter.presetSevenClasses', '+ (七职阶)')}
              </button>
              <button
                type="button"
                onClick={() => onSelectPresetGroup(EXTRA_CLASS_PRESET, 'or')}
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
              >
                {t('wiki.traitFilter.presetExtraClasses', '+ (Extra职阶)')}
              </button>
            </div>
          </div>
        </div>

        {/* Trait grid */}
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-text-muted">
              {t('wiki.traitFilter.noTraitMatched', '未找到匹配特性')}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {filtered.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => onSelectTrait(entry.id, entry.name, asNegated)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-bg-secondary px-2.5 py-1.5 text-left text-xs transition hover:border-accent hover:bg-accent/10 active:scale-[0.98]"
                >
                  {asNegated && (
                    <span className="rounded bg-rose-500/15 px-1 text-[10px] font-bold text-rose-600 dark:text-rose-300">
                      {t('wiki.traitExpr.notOp', '非')}
                    </span>
                  )}
                  <span className="font-medium text-text-primary">{entry.name}</span>
                  <span className="font-mono text-[10px] text-text-muted">
                    {entry.category === 'field'
                      ? t('wiki.traitFilter.servantCountShort', { defaultValue: '{{count}}骑', count: entry.servantCount })
                      : `${entry.servantCount}/${entry.enemyCount}`}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
    </ModalDialog>
  );
}

function ExprGroupBlock({
  group,
  path,
  depth,
  onToggleOp,
  onToggleNegate,
  onRemove,
  onAddTermRequest,
  onAddBracket,
  onWrapInBracket,
}: {
  group: TraitExprGroup;
  path: number[];
  depth: number;
  onToggleOp: (path: number[]) => void;
  onToggleNegate: (path: number[]) => void;
  onRemove: (path: number[]) => void;
  onAddTermRequest: (path: number[]) => void;
  onAddBracket: (path: number[]) => void;
  onWrapInBracket: (path: number[]) => void;
}) {
  const { t } = useTranslation('fgaa');
  const isRoot = path.length === 0;
  const isOr = group.op === 'or';
  const opBadgeCls = isOr
    ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300'
    : 'border-sky-500/50 bg-sky-500/15 text-sky-700 hover:bg-sky-500/25 dark:text-sky-300';
  const containerBorder = group.negated
    ? 'border-rose-500/45 bg-rose-500/5'
    : isRoot
      ? 'border-border/80 bg-bg-primary/65'
      : isOr
        ? 'border-amber-500/40 bg-amber-500/5'
        : 'border-sky-500/40 bg-sky-500/5';

  return (
    <div className={`rounded-xl border p-2 ${containerBorder}`}>
      {/* Group header controls */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {!isRoot && (
          <span className="font-mono text-sm font-bold leading-none text-text-muted">(</span>
        )}
        <button
          type="button"
          title={t('wiki.traitExpr.toggleOpTooltip', '点击切换该括号内的逻辑关系（且 / 或）')}
          onClick={() => onToggleOp(path)}
          className={`rounded-md border px-2 py-0.5 text-[11px] font-bold transition ${opBadgeCls}`}
        >
          {isOr ? t('wiki.traitExpr.orFull', '或 (OR)') : t('wiki.traitExpr.andFull', '且 (AND)')}
        </button>
        <button
          type="button"
          title={
            group.negated
              ? t('wiki.traitExpr.unnegateGroupTooltip', '点击取消对该括号整体的取反')
              : t('wiki.traitExpr.negateGroupTooltip', '点击对该括号整体取反（非）')
          }
          onClick={() => onToggleNegate(path)}
          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition ${
            group.negated
              ? 'border-rose-500/60 bg-rose-500/20 text-rose-700 dark:text-rose-300'
              : 'border-border bg-bg-secondary text-text-muted hover:text-text-primary'
          }`}
        >
          {group.negated ? t('wiki.traitExpr.notActive', '非 (已取反)') : t('wiki.traitExpr.notOp', '非')}
        </button>

        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => onAddTermRequest(path)}
            className="inline-flex items-center gap-0.5 rounded-md border border-accent/45 bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent hover:bg-accent/20"
          >
            <Plus size={11} />
            {t('wiki.traitExpr.addTrait', '特性')}
          </button>
          {depth < 3 && (
            <button
              type="button"
              onClick={() => onAddBracket(path)}
              className="inline-flex items-center gap-0.5 rounded-md border border-border bg-bg-secondary px-2 py-0.5 text-[10px] font-semibold text-text-secondary hover:bg-bg-hover hover:text-text-primary"
            >
              {t('wiki.traitExpr.addBracket', '+ (括号)')}
            </button>
          )}
          {!isRoot && (
            <button
              type="button"
              aria-label={t('wiki.traitExpr.removeGroup', '删除括号组')}
              onClick={() => onRemove(path)}
              className="rounded-md p-0.5 text-text-muted hover:bg-error/10 hover:text-error"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Children */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {group.children.length === 0 ? (
          <span className="text-[11px] text-text-muted">
            {t('wiki.traitExpr.emptyHint', '点击「+ 特性」添加筛选特性，或点击「+ (括号)」嵌套组合条件')}
          </span>
        ) : (
          group.children.map((child, idx) => {
            const childPath = [...path, idx];
            return (
              <div key={childPath.join('-')} className="contents">
                {idx > 0 && (
                  <button
                    type="button"
                    title={t('wiki.traitExpr.toggleShortTooltip', '点击切换 且 / 或')}
                    onClick={() => onToggleOp(path)}
                    className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold transition ${opBadgeCls}`}
                  >
                    {isOr ? t('wiki.traitExpr.orOp', '或') : t('wiki.traitExpr.andOp', '且')}
                  </button>
                )}
                {child.kind === 'term' ? (
                  <div
                    className={`inline-flex items-center gap-1 rounded-lg border px-1.5 py-1 text-xs ${
                      child.negated
                        ? 'border-rose-500/50 bg-rose-500/12 text-rose-800 dark:text-rose-200'
                        : 'border-accent/40 bg-bg-secondary text-text-primary'
                    }`}
                  >
                    <button
                      type="button"
                      title={
                        child.negated
                          ? t('wiki.traitExpr.unnegateTermTooltip', '点击取消取反')
                          : t('wiki.traitExpr.negateTermTooltip', '点击取反（非）')
                      }
                      onClick={() => onToggleNegate(childPath)}
                      className={`rounded px-1 py-0.2 text-[10px] font-bold transition ${
                        child.negated
                          ? 'bg-rose-500 text-white'
                          : 'bg-bg-primary text-text-muted hover:bg-rose-500/15 hover:text-rose-600'
                      }`}
                    >
                      {t('wiki.traitExpr.notOp', '非')}
                    </button>
                    <span className="font-semibold">{child.name}</span>
                    {depth < 3 && (
                      <button
                        type="button"
                        title={t('wiki.traitExpr.wrapBracketTooltip', '为该特性加上括号以便组合其他条件')}
                        onClick={() => onWrapInBracket(childPath)}
                        className="rounded px-1 font-mono text-[10px] text-text-muted hover:bg-bg-hover hover:text-text-primary"
                      >
                        ( )
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={t('wiki.traitExpr.removeTerm', { defaultValue: '移除 {{name}}', name: child.name })}
                      onClick={() => onRemove(childPath)}
                      className="rounded p-0.5 text-text-muted hover:bg-error/10 hover:text-error"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ) : (
                  <div className="w-full sm:w-auto sm:min-w-[220px]">
                    <ExprGroupBlock
                      group={child}
                      path={childPath}
                      depth={depth + 1}
                      onToggleOp={onToggleOp}
                      onToggleNegate={onToggleNegate}
                      onRemove={onRemove}
                      onAddTermRequest={onAddTermRequest}
                      onAddBracket={onAddBracket}
                      onWrapInBracket={onWrapInBracket}
                    />
                  </div>
                )}
              </div>
            );
          })
        )}
        {!isRoot && (
          <span className="font-mono text-sm font-bold leading-none text-text-muted">)</span>
        )}
      </div>
    </div>
  );
}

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
      ariaLabel={t('wiki.traitFilter.enemyTraitsAria', { defaultValue: '{{name}} 敌人特性', name: enemyDisplayName })}
      backdropClassName="items-end sm:items-center p-0 sm:p-4 bg-black/55"
      panelClassName="rounded-t-2xl sm:rounded-2xl max-w-lg bg-bg-primary"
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
            className="rounded-lg p-1 text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <X size={16} />
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-4">
          <div className="mb-2 text-xs font-bold text-text-secondary">
            {t('wiki.traitFilter.heldTraitsHint', '持有特性（点击可按该特性反查从者与敌人）')}
          </div>
          {resolvedTraits.length === 0 ? (
            <p className="text-xs text-text-muted">{t('wiki.traitFilter.noRecognizedTraits', '暂无可识别特性')}</p>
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
                  className="rounded-full border border-accent/40 bg-accent/8 px-2.5 py-1 text-xs font-medium text-accent underline decoration-dotted underline-offset-2 transition hover:bg-accent/18 active:scale-[0.98]"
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

export function WikiTraitFilterView({
  initialExpr,
  initialTitle,
  onOpenServant,
  onBack,
  showDesktopBack = true,
  onHeaderTitleChange,
}: {
  initialExpr?: TraitExprNode | null;
  initialTitle?: string;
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

  const [exprRoot, setExprRoot] = useState<TraitExprGroup>(() =>
    normalizeToRootGroup(initialExpr),
  );
  const [editorExpanded, setEditorExpanded] = useState<boolean>(
    () => !hasActiveTraitTerms(initialExpr),
  );
  const [pickerTargetPath, setPickerTargetPath] = useState<number[] | null>(null);
  const [resultTab, setResultTab] = useState<'servants' | 'enemies'>('servants');
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [fieldRole, setFieldRole] = useState<'all' | 'create' | 'effect'>('all');
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP);
  const [selectedEnemy, setSelectedEnemy] = useState<WikiEnemySummary | null>(null);

  // Sync when navigating into a new trait filter target
  useEffect(() => {
    setExprRoot(normalizeToRootGroup(initialExpr));
    setEditorExpanded(!hasActiveTraitTerms(initialExpr));
    setUserPickedTab(false);
    setFieldRole('all');
    setVisibleCount(PAGE_STEP);
  }, [initialExpr]);

  const formulaText = useMemo(() => formatTraitExprFormula(exprRoot, true), [exprRoot]);
  const termCount = useMemo(() => countExprTerms(exprRoot), [exprRoot]);
  const hasFilter = termCount > 0;

  // Update mobile topbar title cleanly
  useEffect(() => {
    if (!onHeaderTitleChange) return;
    if (formulaText) {
      const compact =
        initialTitle && exprRoot === normalizeToRootGroup(initialExpr)
          ? initialTitle
          : formulaText;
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
  }, [formulaText, initialTitle, initialExpr, exprRoot, onHeaderTitleChange, t]);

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

  const fieldTraitIdSet = useMemo(() => {
    const s = new Set<number>();
    for (const entry of traitCatalog) {
      if (entry.category === 'field') s.add(entry.id);
    }
    return s;
  }, [traitCatalog]);

  const referencedFieldIds = useMemo(
    () => collectExprTraitIds(exprRoot).filter((tid) => fieldTraitIdSet.has(tid)),
    [exprRoot, fieldTraitIdSet],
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
      return evaluateTraitExpr(exprRoot, set);
    },
    [exprRoot, hasFilter],
  );

  const playableServants = useMemo<WikiServantSummary[]>(() => {
    if (!wikiIndex) return [];
    return wikiIndex.servants.filter(
      (s) => s.collectionNo > 0 && s.svtType !== 'enemyCollectionDetail',
    );
  }, [wikiIndex]);

  const allEnemies = useMemo<WikiEnemySummary[]>(() => wikiIndex?.enemies ?? [], [wikiIndex]);
  const needsEnemySync =
    allEnemies.length <= 20 && status.phase !== 'downloading' && status.phase !== 'compiling';

  const fieldRoleCounts = useMemo(() => {
    if (!hasFieldFilter) return { all: 0, create: 0, effect: 0 };
    const q = search.trim().toLowerCase();
    let all = 0;
    let create = 0;
    let effect = 0;
    for (const s of playableServants) {
      if (
        q &&
        !(
          matchesLocalizedEntityQuery(s, q) ||
          String(s.collectionNo).includes(q)
        )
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
      return (
        matchesLocalizedEntityQuery(s, q) ||
        String(s.collectionNo).includes(q)
      );
    });
  }, [playableServants, hasFieldFilter, fieldRole, evalServantWithRole, search]);

  const matchedEnemies = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allEnemies.filter((e) => {
      if (hasFilter) {
        const set = new Set(e.traitIds ?? []);
        if (!evaluateTraitExpr(exprRoot, set)) return false;
      }
      if (!q) return true;
      return (
        matchesLocalizedEntityQuery(e, q) ||
        String(e.id).includes(q) ||
        classNameDisplay(e.className).toLowerCase().includes(q)
      );
    });
  }, [allEnemies, exprRoot, hasFilter, search]);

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
  }, [resultTab, exprRoot, fieldRole, search]);

  const handleSelectTraitFromPicker = useCallback(
    (traitId: number, name: string, negated: boolean) => {
      if (!pickerTargetPath) return;
      setExprRoot((prev) => addTermAtPath(prev, pickerTargetPath, traitId, name, negated));
      setPickerTargetPath(null);
    },
    [pickerTargetPath],
  );

  const handleSelectPresetFromPicker = useCallback(
    (terms: Array<{ id: number; name: string }>, op: 'and' | 'or') => {
      if (!pickerTargetPath) return;
      const children: TraitExprNode[] = terms.map((t) => ({
        kind: 'term',
        traitId: t.id,
        name: t.name,
        negated: false,
      }));
      setExprRoot((prev) => addBracketGroupAtPath(prev, pickerTargetPath, children, op));
      setPickerTargetPath(null);
    },
    [pickerTargetPath],
  );

  const handleResetExpr = useCallback(() => {
    setExprRoot({ kind: 'group', op: 'and', negated: false, children: [] });
    setEditorExpanded(true);
  }, []);

  const handleJumpSingleTrait = useCallback((traitId: number, name: string) => {
    setExprRoot({
      kind: 'group',
      op: 'and',
      negated: false,
      children: [{ kind: 'term', traitId, name, negated: false }],
    });
    setUserPickedTab(false);
  }, []);

  const activeListLen =
    resultTab === 'servants' ? matchedServants.length : matchedEnemies.length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-primary">
      {/* Desktop Top Header */}
      {showDesktopBack && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary/90 px-3 py-2.5 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 py-1.5 text-xs font-medium text-text-primary hover:bg-bg-hover"
              >
                <ArrowLeft size={14} />
                {t('wiki.actions.back', '返回')}
              </button>
            )}
            <div className="min-w-0">
              <h2 className="truncate text-sm font-bold text-text-primary">
                {t('wiki.traitFilter.desktopHeader', '特性筛选（从者 / 敌人）')}
              </h2>
              {formulaText && (
                <p className="truncate text-[11px] text-accent">{formulaText}</p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasFilter && (
              <button
                type="button"
                onClick={handleResetExpr}
                className="inline-flex items-center gap-1 rounded-xl border border-border bg-bg-primary px-2.5 py-1.5 text-xs font-medium text-error hover:bg-error/10"
              >
                <RotateCcw size={13} />
                {t('wiki.actions.clear', '清空')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Visual Logic Expression Bar & Editor */}
      <div className="shrink-0 border-b border-border bg-bg-secondary/70 px-3 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={editorExpanded}
            onClick={() => setEditorExpanded((v) => !v)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <Filter size={14} className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate text-xs font-semibold text-text-primary">
              {formulaText ? formulaText : t('wiki.traitFilter.noConditionShowAll', '未设置特性条件（显示全部）')}
            </span>
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-accent/40 bg-accent/10 px-2 py-0.5 text-[11px] font-semibold text-accent">
              {editorExpanded
                ? t('wiki.traitFilter.collapseEditor', '收起条件')
                : t('wiki.traitFilter.editCondition', '编辑条件')}
              {editorExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </span>
          </button>

          {hasFilter && !showDesktopBack && (
            <button
              type="button"
              onClick={handleResetExpr}
              className="shrink-0 rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-[11px] font-medium text-error hover:bg-error/10"
            >
              {t('wiki.actions.clear', '清空')}
            </button>
          )}
        </div>

        {editorExpanded && (
          <div className="mt-2.5 space-y-2">
            <ExprGroupBlock
              group={exprRoot}
              path={[]}
              depth={0}
              onToggleOp={(p) => setExprRoot((prev) => toggleGroupOpAtPath(prev, p))}
              onToggleNegate={(p) => setExprRoot((prev) => toggleNegateAtPath(prev, p))}
              onRemove={(p) => setExprRoot((prev) => removeNodeAtPath(prev, p))}
              onAddTermRequest={(p) => setPickerTargetPath(p)}
              onAddBracket={(p) => setExprRoot((prev) => addBracketGroupAtPath(prev, p))}
              onWrapInBracket={(p) => setExprRoot((prev) => wrapNodeInBracket(prev, p))}
            />
          </div>
        )}

        {/* Result Tabs + Search + View Toggle */}
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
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
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-semibold transition ${
                resultTab === 'servants'
                  ? 'accent-action shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <UserRound size={13} />
              {t('wiki.traitFilter.servantsTab', { defaultValue: '从者 ({{count}})', count: matchedServants.length })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={resultTab === 'enemies'}
              onClick={() => {
                setResultTab('enemies');
                setUserPickedTab(true);
              }}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-semibold transition ${
                resultTab === 'enemies'
                  ? 'accent-action shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <Swords size={13} />
              {t('wiki.traitFilter.enemiesTab', { defaultValue: '敌人 ({{count}})', count: matchedEnemies.length })}
            </button>
          </div>

          <div className="relative min-w-[140px] flex-1">
            <Search
              size={13}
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
              className="w-full rounded-xl border border-border bg-bg-primary py-1.5 pl-8 pr-7 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            />
            {search && (
              <button
                type="button"
                aria-label={t('wiki.actions.clear', '清空')}
                onClick={() => setSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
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
            className="inline-flex h-8 items-center justify-center rounded-xl border border-border bg-bg-primary px-2.5 text-text-primary hover:bg-bg-hover"
          >
            {viewMode === 'list' ? <Grid2x2 size={14} /> : <List size={14} />}
          </button>
        </div>

        {/* Field Role Sub-Filter when expression includes battle field trait(s) */}
        {hasFieldFilter && resultTab === 'servants' && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-text-muted">{t('wiki.traitFilter.fieldRoleLabel', '场地角色：')}</span>
            {(
              [
                ['all', t('wiki.common.allWithCount', { defaultValue: '全部 ({{count}})', count: fieldRoleCounts.all })],
                ['create', t('wiki.traitFilter.fieldCreateWithCount', { defaultValue: '可制造场地 ({{count}})', count: fieldRoleCounts.create })],
                ['effect', t('wiki.traitFilter.fieldEffectWithCount', { defaultValue: '场地特效 ({{count}})', count: fieldRoleCounts.effect })],
              ] as const
            ).map(([rk, lbl]) => (
              <button
                key={rk}
                type="button"
                onClick={() => setFieldRole(rk)}
                className={`rounded-full border px-2.5 py-0.5 font-semibold transition ${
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
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/8 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
            <span>
              {t(
                'wiki.traitFilter.enemySyncHint',
                '当前本地缓存仅含部分剧情 Boss，同步完整敌人数据库（约 154 KB）即可查询全部小怪与敌方单位。',
              )}
            </span>
            <button
              type="button"
              onClick={() => void syncData({ force: false })}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-95"
            >
              <CloudDownload size={12} />
              {t('wiki.traitFilter.syncNow', '立即同步')}
            </button>
          </div>
        )}
      </div>

      {/* Results Body */}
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
                          className={`rounded-md border px-1.5 py-0.2 text-[10px] font-bold ${npCm.bg} ${npCm.border} ${npCm.text}`}
                        >
                          {npCm.code}·{npTypeLabel(s.npType)}
                        </span>
                        <span className="truncate text-[10px] text-text-muted">
                          {classNameDisplay(s.className)} · {attributeLabel(s.attribute)}
                        </span>
                        {canCreateField && (
                          <span className="rounded-md border border-emerald-500/45 bg-emerald-500/12 px-1.5 py-0.2 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                            {t('wiki.traitFilter.fieldCreateTag', '可制造场地')}
                          </span>
                        )}
                        {hasFieldEffect && (
                          <span className="rounded-md border border-sky-500/45 bg-sky-500/12 px-1.5 py-0.2 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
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
                    <span className="absolute left-0.5 top-0.5 rounded bg-black/65 px-1 text-[9px] font-bold text-amber-300">
                      {s.rarity}★
                    </span>
                    {s.classIcon && (
                      <FgoAssetImage
                        src={s.classIcon}
                        alt=""
                        className="absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full bg-black/55 p-0.5"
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
                        <span className="shrink-0 rounded bg-rose-500/15 px-1.5 py-0.2 text-[10px] font-bold text-rose-600 dark:text-rose-300">
                          Boss
                        </span>
                      )}
                      {e.svtType === 'enemyCollection' && (
                        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.2 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                          {t('wiki.traitFilter.storyEnemyTag', '剧情敌')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-text-muted">
                      <span>{classNameDisplay(e.className) || t('wiki.traitFilter.unknownClass', '未知职阶')}</span>
                      {e.attribute && <span>· {attributeLabel(e.attribute)}</span>}
                      {e.gender && <span>· {genderLabel(e.gender)}</span>}
                    </div>
                    {previewTraits.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {previewTraits.map((tn, ti) => (
                          <span
                            key={`${e.id}-tr-${ti}`}
                            className="rounded bg-bg-primary px-1.5 py-0.2 text-[10px] text-text-secondary"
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
                      className="absolute bottom-0.5 right-0.5 h-4 w-4 rounded-full bg-black/55 p-0.5"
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
              className="rounded-xl border border-border bg-bg-secondary px-4 py-1.5 text-xs font-semibold text-accent hover:bg-bg-hover"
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

      {/* Trait Picker Modal */}
      {pickerTargetPath && (
        <TraitPickerModal
          catalog={traitCatalog}
          onSelectTrait={handleSelectTraitFromPicker}
          onSelectPresetGroup={handleSelectPresetFromPicker}
          onClose={() => setPickerTargetPath(null)}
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
