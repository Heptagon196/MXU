import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FgoAssetImage } from '../FgoAssetImage';
import type { WikiServantSummary } from './chaldeaDataStore';
import {
  attributeLabel,
  cardMeta,
  classNameDisplay,
  formatNumericStat,
  genderLabel,
  npCardShortLabel,
  npTypeLabel,
  obtainLabel,
  rarityFrameClass,
  rarityTextClass,
} from './wikiHelpers';
import { resolveServantDisplayMeta, type ServantSortKey } from './servantListLogic';

export type ServantTableTier = 'ultra' | 'wide' | 'standard' | 'compact' | 'narrow';

export function resolveServantTableTier(width: number): ServantTableTier {
  if (width >= 1220) return 'ultra';
  if (width >= 1080) return 'wide';
  if (width >= 800) return 'standard';
  if (width >= 600) return 'compact';
  return 'narrow';
}

const GRID_TEMPLATES: Record<Exclude<ServantTableTier, 'narrow'>, string> = {
  // 编号·从者 | 星级 | 职阶 | 宝具 | 配卡 | 属性 | ATK | HP | COST | 性别 | 获取方式
  ultra: 'minmax(0, 1fr) 58px 114px 98px 118px 52px 78px 78px 54px 72px 104px',
  // 编号·从者 | 星级 | 职阶 | 宝具 | 配卡 | 属性 | ATK | HP | COST | 性别
  wide: 'minmax(0, 1fr) 58px 114px 98px 118px 52px 78px 78px 54px 72px',
  // 编号·从者 | 星级 | 职阶 | 宝具 | 配卡 | 属性 | ATK | HP
  standard: 'minmax(0, 1fr) 58px 114px 98px 118px 52px 78px 78px',
  // 编号·星级·从者(+职阶角标) | 宝具 | 配卡 | 属性 | ATK | HP
  compact: 'minmax(0, 1fr) 92px 108px 48px 72px 72px',
};

export interface ServantDesktopTableProps {
  servants: readonly WikiServantSummary[];
  displayLang: string;
  communityEntries?: Record<string, { nameCn?: string; modules?: readonly unknown[] }>;
  sortKey: ServantSortKey;
  sortDesc: boolean;
  onSortColumn: (key: ServantSortKey) => void;
  onOpenServant: (id: number) => void;
  onPrewarmDetail?: () => void;
}

function SortableColumnHeader({
  columnKey,
  label,
  align = 'left',
  sortKey,
  sortDesc,
  onSortColumn,
}: {
  columnKey: ServantSortKey;
  label: string;
  align?: 'left' | 'center' | 'right';
  sortKey: ServantSortKey;
  sortDesc: boolean;
  onSortColumn: (key: ServantSortKey) => void;
}) {
  const { t } = useTranslation('fgaa');
  const isActive = sortKey === columnKey;
  const ariaSort: 'ascending' | 'descending' | 'none' = isActive
    ? sortDesc
      ? 'descending'
      : 'ascending'
    : 'none';

  const alignWrap =
    align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';
  const alignBtn =
    align === 'right'
      ? 'justify-end'
      : align === 'center'
        ? 'justify-center'
        : 'justify-start';

  return (
    <div role="columnheader" aria-sort={ariaSort} className={`min-w-0 ${alignWrap}`}>
      <button
        type="button"
        data-testid={`servant-table-sort-${columnKey}`}
        aria-label={t('wiki.table.sortByColumn', {
          defaultValue: '按{{column}}排序',
          column: label,
        })}
        onClick={() => onSortColumn(columnKey)}
        className={`inline-flex max-w-full items-center gap-0.5 rounded-md px-1 py-0.5 transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${alignBtn} ${
          isActive ? 'font-bold text-accent' : 'text-text-secondary'
        }`}
      >
        <span className="truncate">{label}</span>
        {isActive && (
          <span aria-hidden="true" className="shrink-0 font-mono text-[10px] leading-none">
            {sortDesc ? '↓' : '↑'}
          </span>
        )}
      </button>
    </div>
  );
}

function NpBadge({
  npCard,
  npType,
  displayLang,
}: {
  npCard: number;
  npType?: string | null;
  displayLang: string;
}) {
  const hasKnownCard = npCard === 1 || npCard === 2 || npCard === 3;
  const cardShort = npCardShortLabel(npCard, displayLang);
  const typeText = npTypeLabel(npType);

  if (!hasKnownCard) {
    return (
      <span className="inline-block truncate text-[10px] text-text-muted">
        {typeText === '—' ? '—' : `— · ${typeText}`}
      </span>
    );
  }

  const npCm = cardMeta(npCard);
  return (
    <span
      className={`inline-flex max-w-full items-center truncate rounded-lg border px-2 py-0.5 text-[10px] font-semibold leading-tight ${npCm.bg} ${npCm.border} ${npCm.text}`}
    >
      <span className="truncate">
        {cardShort} · {typeText}
      </span>
    </span>
  );
}

function CommandCardsCell({
  cards,
  compact = false,
}: {
  cards?: readonly number[] | null;
  compact?: boolean;
}) {
  if (!cards || cards.length === 0) {
    return <span className="text-[10px] text-text-muted">—</span>;
  }
  const sizeClass = compact ? 'h-[19px] w-[19px]' : 'h-[21px] w-[21px]';
  return (
    <div className="flex items-center gap-[3px]">
      {cards.map((c, idx) => {
        const cm = cardMeta(c);
        return (
          <span
            key={idx}
            className={`inline-flex ${sizeClass} shrink-0 items-center justify-center rounded-[5px] text-[9px] font-bold leading-none ${cm.bg} ${cm.text}`}
          >
            {cm.code}
          </span>
        );
      })}
    </div>
  );
}

function formatRarityStars(rarity: number | null | undefined): string {
  if (typeof rarity !== 'number' || !Number.isFinite(rarity)) return '—';
  return `${rarity}★`;
}

export function ServantDesktopTable({
  servants,
  displayLang,
  communityEntries,
  sortKey,
  sortDesc,
  onSortColumn,
  onOpenServant,
  onPrewarmDetail,
}: ServantDesktopTableProps) {
  const { t } = useTranslation('fgaa');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [tier, setTier] = useState<ServantTableTier>('standard');

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const applyWidth = (width: number) => {
      // Ignore 0-width measurements when hidden behind an active detail view.
      if (width <= 0) return;
      setTier((prev) => {
        const next = resolveServantTableTier(width);
        return prev === next ? prev : next;
      });
    };
    applyWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        applyWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  if (tier === 'narrow') {
    return (
      <div
        ref={containerRef}
        data-testid="servant-desktop-table"
        data-table-tier="narrow"
        className="min-w-0 overflow-hidden rounded-2xl border border-border/75 bg-bg-secondary/95 divide-y divide-border/50"
      >
        {servants.map((s) => {
          const { displayName, showCommunityBadge } = resolveServantDisplayMeta(
            s,
            displayLang,
            communityEntries,
          );
          const attrText = attributeLabel(s.attribute);
          return (
            <button
              key={s.id}
              type="button"
              data-wiki-item-key={`servant:${s.id}`}
              data-testid={`wiki-servant-row-${s.id}`}
              onPointerEnter={onPrewarmDetail}
              onClick={() => onOpenServant(s.id)}
              className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            >
              <div className="relative h-11 w-11 shrink-0">
                <FgoAssetImage
                  src={s.icon}
                  alt={displayName}
                  className={`h-11 w-11 rounded-xl border-2 object-cover ${rarityFrameClass(s.rarity)}`}
                  fallback={
                    <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-bg-primary text-xs font-bold">
                      {s.collectionNo}
                    </div>
                  }
                />
                {s.classIcon && (
                  <FgoAssetImage
                    src={s.classIcon}
                    alt={classNameDisplay(s.className)}
                    className="absolute -bottom-1 -right-1 h-4 w-4 rounded-full bg-bg-primary/95 p-0.5 shadow-xs"
                  />
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-text-muted">
                    No.{String(s.collectionNo).padStart(3, '0')}
                  </span>
                  <span
                    title={displayName}
                    className="min-w-0 truncate text-xs font-bold text-text-primary"
                  >
                    {displayName}
                  </span>
                  {showCommunityBadge && (
                    <span
                      data-testid={`wiki-servant-community-badge-${s.id}`}
                      title={t('wikiLoc.toolbar.communityBadgeTitle')}
                      className="shrink-0 rounded bg-accent/15 px-1 py-0.2 text-[10px] font-semibold text-accent"
                    >
                      {t('wikiLoc.toolbar.communityBadge')}
                    </span>
                  )}
                  <span className={`shrink-0 text-[10px] font-bold ${rarityTextClass(s.rarity)}`}>
                    {formatRarityStars(s.rarity)}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <NpBadge npCard={s.npCard} npType={s.npType} displayLang={displayLang} />
                  <CommandCardsCell cards={s.cards} compact />
                  <span className="text-[10px] text-text-muted">{attrText}</span>
                </div>
              </div>

              <div className="shrink-0 text-right font-mono tabular-nums">
                <div className="text-[11px] font-semibold text-text-primary">
                  {formatNumericStat(s.atkMax)}
                </div>
                <div className="text-[10px] text-text-secondary">
                  {formatNumericStat(s.hpMax)}
                </div>
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  const gridTemplateColumns = GRID_TEMPLATES[tier];
  const isCompact = tier === 'compact';
  const showWideCols = tier === 'wide' || tier === 'ultra';
  const showUltraCols = tier === 'ultra';
  const colGapClass = isCompact ? 'gap-1.5' : 'gap-2';

  return (
    <div
      ref={containerRef}
      role="table"
      aria-label={t('wiki.nav.servants', '从者图鉴')}
      data-testid="servant-desktop-table"
      data-table-tier={tier}
      className="min-w-0 overflow-clip rounded-2xl border border-border/80 bg-bg-secondary/95 shadow-xs"
    >
      {/* Unified Sticky Header aligned column-for-column with body rows */}
      <div
        role="rowgroup"
        className="sticky top-0 z-10 border-b border-border/80 bg-bg-tertiary/95 backdrop-blur-md"
      >
        <div
          role="row"
          data-testid="servant-desktop-table-header"
          style={{ gridTemplateColumns }}
          className={`grid items-center ${colGapClass} px-3.5 py-2 text-[10px] font-semibold text-text-secondary`}
        >
          <SortableColumnHeader
            columnKey="no"
            label={t('wiki.table.colServant', '编号 · 从者')}
            sortKey={sortKey}
            sortDesc={sortDesc}
            onSortColumn={onSortColumn}
          />
          {!isCompact && (
            <SortableColumnHeader
              columnKey="rarity"
              label={t('wiki.table.colRarity', '星级')}
              align="center"
              sortKey={sortKey}
              sortDesc={sortDesc}
              onSortColumn={onSortColumn}
            />
          )}
          {!isCompact && (
            <div role="columnheader" className="min-w-0 truncate">
              {t('wiki.table.colClass', '职阶')}
            </div>
          )}
          <div role="columnheader" className="min-w-0 truncate">
            {t('wiki.table.colNp', '宝具')}
          </div>
          <div role="columnheader" className="min-w-0 truncate">
            {t('wiki.table.colCards', '配卡')}
          </div>
          <div role="columnheader" className="min-w-0 truncate text-center">
            {t('wiki.table.colAttribute', '属性')}
          </div>
          <SortableColumnHeader
            columnKey="atk"
            label={t('wiki.table.colAtk', 'ATK')}
            align="right"
            sortKey={sortKey}
            sortDesc={sortDesc}
            onSortColumn={onSortColumn}
          />
          <SortableColumnHeader
            columnKey="hp"
            label={t('wiki.table.colHp', 'HP')}
            align="right"
            sortKey={sortKey}
            sortDesc={sortDesc}
            onSortColumn={onSortColumn}
          />
          {showWideCols && (
            <div role="columnheader" className="min-w-0 truncate text-right">
              {t('wiki.table.colCost', 'COST')}
            </div>
          )}
          {showWideCols && (
            <div role="columnheader" className="min-w-0 truncate">
              {t('wiki.table.colGender', '性别')}
            </div>
          )}
          {showUltraCols && (
            <div role="columnheader" className="min-w-0 truncate">
              {t('wiki.table.colObtain', '获取方式')}
            </div>
          )}
        </div>
      </div>

      {/* Unified Precision Table Rows */}
      <div role="rowgroup" className="divide-y divide-border/45">
        {servants.map((s) => {
          const { displayName, showCommunityBadge } = resolveServantDisplayMeta(
            s,
            displayLang,
            communityEntries,
          );
          const classDisplay = classNameDisplay(s.className) || '—';
          const attrText = attributeLabel(s.attribute);
          const hasAttr = attrText !== '—';
          const genderText = genderLabel(s.gender);
          const obtainText = obtainLabel(s.obtain);

          return (
            <div key={s.id} role="row" className="min-w-0">
              <div role="cell" className="min-w-0">
                <button
                  type="button"
                  data-wiki-item-key={`servant:${s.id}`}
                  data-testid={`wiki-servant-row-${s.id}`}
                  onPointerEnter={onPrewarmDetail}
                  onClick={() => onOpenServant(s.id)}
                  style={{ gridTemplateColumns }}
                  className={`group grid w-full min-w-0 items-center ${colGapClass} px-3.5 py-2 text-left transition-colors hover:bg-bg-hover/80 hover:shadow-[inset_3px_0_0_var(--color-accent)] focus-visible:bg-bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent`}
                >
                  {/* Col 1: Avatar + No. + Name (+ merged rarity & class badge in compact) */}
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="relative h-11 w-11 shrink-0">
                      <FgoAssetImage
                        src={s.icon}
                        alt={displayName}
                        className={`h-11 w-11 rounded-xl border-2 object-cover transition-transform duration-150 group-hover:scale-[1.03] ${rarityFrameClass(s.rarity)}`}
                        fallback={
                          <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-bg-primary text-[10px] font-bold">
                            {s.collectionNo}
                          </div>
                        }
                      />
                      {isCompact && s.classIcon && (
                        <FgoAssetImage
                          src={s.classIcon}
                          alt={classDisplay}
                          className="absolute -bottom-1 -right-1 h-4 w-4 rounded-full bg-bg-primary/95 p-0.5 shadow-xs"
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-text-muted">
                          No.{String(s.collectionNo).padStart(3, '0')}
                        </span>
                        {isCompact && (
                          <span
                            className={`shrink-0 text-[10px] font-bold ${rarityTextClass(s.rarity)}`}
                          >
                            {formatRarityStars(s.rarity)}
                          </span>
                        )}
                        {showCommunityBadge && (
                          <span
                            data-testid={`wiki-servant-community-badge-${s.id}`}
                            title={t('wikiLoc.toolbar.communityBadgeTitle')}
                            className="shrink-0 rounded bg-accent/15 px-1 py-0.2 text-[9px] font-semibold text-accent"
                          >
                            {t('wikiLoc.toolbar.communityBadge')}
                          </span>
                        )}
                      </div>
                      <div
                        title={displayName}
                        className="truncate text-xs font-bold leading-snug text-text-primary transition-colors group-hover:text-accent"
                      >
                        {displayName}
                      </div>
                    </div>
                  </div>

                  {/* Col 2: Rarity (hidden in compact) */}
                  {!isCompact && (
                    <div
                      className={`min-w-0 truncate text-center font-mono text-[11px] font-bold tabular-nums ${rarityTextClass(s.rarity)}`}
                    >
                      {formatRarityStars(s.rarity)}
                    </div>
                  )}

                  {/* Col 3: Class (hidden in compact) */}
                  {!isCompact && (
                    <div className="flex min-w-0 items-center gap-1.5">
                      {s.classIcon && (
                        <FgoAssetImage
                          src={s.classIcon}
                          alt={classDisplay}
                          className="h-4 w-4 shrink-0 object-contain"
                        />
                      )}
                      <span
                        title={classDisplay}
                        className="min-w-0 truncate text-[11px] font-medium text-text-secondary"
                      >
                        {classDisplay}
                      </span>
                    </div>
                  )}

                  {/* Col 4: NP */}
                  <div className="min-w-0">
                    <NpBadge npCard={s.npCard} npType={s.npType} displayLang={displayLang} />
                  </div>

                  {/* Col 5: Command Cards */}
                  <div className="min-w-0">
                    <CommandCardsCell cards={s.cards} compact={isCompact} />
                  </div>

                  {/* Col 6: Attribute */}
                  <div title={attrText} className="min-w-0 text-center">
                    {hasAttr ? (
                      <span className="inline-flex items-center justify-center rounded-md bg-bg-tertiary/75 px-1.5 py-0.5 text-[10px] font-semibold text-text-secondary">
                        {attrText}
                      </span>
                    ) : (
                      <span className="text-[10px] text-text-muted">—</span>
                    )}
                  </div>

                  {/* Col 7: ATK */}
                  <div className="min-w-0 truncate text-right font-mono text-[11px] font-semibold tabular-nums text-text-primary">
                    {formatNumericStat(s.atkMax)}
                  </div>

                  {/* Col 8: HP */}
                  <div className="min-w-0 truncate text-right font-mono text-[11px] tabular-nums text-text-secondary">
                    {formatNumericStat(s.hpMax)}
                  </div>

                  {/* Wide Col 9: COST */}
                  {showWideCols && (
                    <div className="min-w-0 truncate text-right font-mono text-[11px] tabular-nums text-text-secondary">
                      {formatNumericStat(s.cost)}
                    </div>
                  )}

                  {/* Wide Col 10: Gender */}
                  {showWideCols && (
                    <div
                      title={genderText}
                      className="min-w-0 truncate text-[11px] text-text-secondary"
                    >
                      {genderText}
                    </div>
                  )}

                  {/* Ultra Col 11: Obtain */}
                  {showUltraCols && (
                    <div
                      title={obtainText}
                      className="min-w-0 truncate text-[11px] text-text-muted"
                    >
                      {obtainText}
                    </div>
                  )}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
