import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Maximize2, Package, X } from 'lucide-react';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { FgoAssetImage } from '../FgoAssetImage';
import { useChaldeaDataStore } from '../chaldea/chaldeaDataStore';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  resolveAndSortMaterialsByRarity,
  type MaterialRarityTier,
  type MaterialStripInput,
  type ResolvedMaterialStripItem,
} from './materialStripCore';

function rarityTileBorderClass(tier: MaterialRarityTier): string {
  switch (tier) {
    case 'gold':
      return 'border-amber-500/60 bg-amber-500/12';
    case 'silver':
      return 'border-border-strong bg-bg-tertiary';
    case 'bronze':
      return 'border-orange-600/55 bg-orange-600/12 dark:border-orange-400/45';
    default:
      return 'border-border bg-bg-tertiary';
  }
}

function rarityBadgeClass(tier: MaterialRarityTier): string {
  switch (tier) {
    case 'gold':
      return 'border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300';
    case 'silver':
      return 'border-border-strong bg-bg-tertiary text-text-secondary';
    case 'bronze':
      return 'border-orange-600/35 bg-orange-600/12 text-orange-700 dark:text-orange-300';
    default:
      return 'border-border bg-bg-tertiary text-text-muted';
  }
}

export function MaterialListModal({
  open,
  onClose,
  title,
  items,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  items: readonly ResolvedMaterialStripItem[];
}) {
  const { t } = useTranslation('fgaa');
  const navigateToWikiTarget = useShellNavigationStore((s) => s.navigateToWikiTarget);
  const containerRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useModalFocusTrap({
    active: open,
    containerRef,
    initialFocusRef: closeBtnRef,
    onEscape: onClose,
  });

  if (!open) return null;

  const heading = title?.trim() || t('ai.materialStrip.modalTitle');

  const handleOpenInApp = (item: ResolvedMaterialStripItem) => {
    onClose();
    if (item.itemId !== null) {
      navigateToWikiTarget({
        route: 'items',
        detail: { kind: 'item', id: item.itemId },
      });
    } else {
      navigateToWikiTarget({
        route: 'items',
        search: item.name,
      });
    }
  };

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px] sm:items-center sm:p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          ref={containerRef}
          role="dialog"
          aria-modal="true"
          aria-label={heading}
          data-testid="ai-material-list-modal"
          className="mxu-overlay-surface flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-border bg-bg-secondary shadow-2xl sm:rounded-2xl"
        >
          <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-tertiary/40 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                <Package className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h2 className="m-0 truncate text-sm font-semibold text-text-primary">{heading}</h2>
                <p className="m-0 text-[11px] text-text-secondary">
                  {t('ai.materialStrip.sortedByRarityHint', { count: items.length })}
                </p>
              </div>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label={t('ai.materialStrip.closeModal')}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <div className="space-y-1.5">
              {items.map((item) => {
                const hasQty = item.required !== undefined;
                const isSufficient = hasQty && (item.deficit ?? 0) <= 0;
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid={`ai-material-modal-item-${item.itemId ?? item.name}`}
                    onClick={() => handleOpenInApp(item)}
                    aria-label={t('ai.materialStrip.jumpToWikiAria', { name: item.name })}
                    className="group flex min-h-[54px] w-full items-center gap-3 rounded-xl border border-border/80 bg-bg-primary/85 px-3 py-2 text-left transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <div
                      className={`flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border ${rarityTileBorderClass(item.rarityTier)}`}
                    >
                      <FgoAssetImage
                        src={item.icon}
                        alt=""
                        className="h-full w-full object-cover"
                        fallback={<Package className="h-4 w-4 text-accent" aria-hidden="true" />}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-text-primary group-hover:text-accent">
                          {item.name}
                        </span>
                        <span
                          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${rarityBadgeClass(item.rarityTier)}`}
                        >
                          {t(`ai.materialStrip.rarity.${item.rarityTier}`)}
                        </span>
                      </div>
                      {(item.sourceHint || hasQty) && (
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                          {hasQty && (
                            <span className="font-mono text-[11px] tabular-nums">
                              {item.owned !== undefined
                                ? `${item.owned} / ${item.required}`
                                : t('ai.widgets.materials.requiredOnly', { required: item.required })}
                            </span>
                          )}
                          {hasQty && (
                            <span
                              className={`rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${
                                isSufficient
                                  ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                                  : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {isSufficient
                                ? t('ai.widgets.materials.sufficient')
                                : t('ai.widgets.materials.deficitCount', { count: item.deficit ?? 0 })}
                            </span>
                          )}
                          {item.sourceHint && (
                            <span className="truncate text-[11px] text-text-muted">
                              {item.sourceHint}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-text-muted group-hover:text-accent">
                      <span className="hidden sm:inline">{t('ai.materialStrip.openWiki')}</span>
                      <ChevronRight className="h-4 w-4" aria-hidden="true" />
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

/**
 * Compact single-line rarity-sorted (Gold -> Silver -> Bronze) material strip.
 * Clicking opens `MaterialListModal` showing the full list where every item jumps straight to the in-app Wiki page.
 */
export function CompactMaterialRow({
  items,
  title,
  maxPreview = 8,
  inline = false,
}: {
  items: readonly MaterialStripInput[];
  title?: string;
  maxPreview?: number;
  inline?: boolean;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const wikiIndex = useChaldeaDataStore((s) => s.wikiIndex);
  const chaldeaStatusReady = useChaldeaDataStore((s) => s.status.ready);
  const loadedSections = useChaldeaDataStore((s) => s.loadedSections);
  const ensureSection = useChaldeaDataStore((s) => s.ensureSection);
  const refreshIndex = useChaldeaDataStore((s) => s.refreshIndex);
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    if (!wikiIndex) {
      if (chaldeaStatusReady) {
        void refreshIndex().catch(() => {});
      }
      return;
    }
    if (!loadedSections.items) {
      void ensureSection('items').catch(() => {});
    }
  }, [wikiIndex, chaldeaStatusReady, loadedSections.items, ensureSection, refreshIndex]);

  const sortedItems = useMemo(
    () => resolveAndSortMaterialsByRarity(items, wikiIndex?.items, i18n.language),
    [items, wikiIndex?.items, i18n.language],
  );

  if (sortedItems.length === 0) return null;

  const previewItems = sortedItems.slice(0, maxPreview);
  const hiddenCount = Math.max(0, sortedItems.length - previewItems.length);

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        data-testid="ai-compact-material-strip"
        aria-label={t('ai.materialStrip.expandAria', { count: sortedItems.length })}
        className={`group flex min-h-[44px] max-w-full items-center gap-2 rounded-xl border border-border bg-bg-secondary/95 px-2.5 py-1.5 text-left transition-colors hover:border-accent/55 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          inline ? 'my-1.5 inline-flex align-middle' : 'my-2 w-full'
        }`}
      >
        <div className="fgaa-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
          {previewItems.map((item) => (
            <span
              key={item.key}
              data-rarity-tier={item.rarityTier}
              title={`${item.name} (${t(`ai.materialStrip.rarity.${item.rarityTier}`)})`}
              className={`relative flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border ${rarityTileBorderClass(item.rarityTier)}`}
            >
              <FgoAssetImage
                src={item.icon}
                alt={item.name}
                className="h-full w-full object-cover"
                fallback={
                  <span className="truncate px-0.5 text-[10px] font-semibold text-text-secondary">
                    {item.name.slice(0, 2)}
                  </span>
                }
              />
              {item.required !== undefined && (
                <span className="absolute right-0 bottom-0 rounded-tl bg-bg-primary/90 px-1 font-mono text-[9px] font-semibold leading-tight text-text-primary">
                  {item.required}
                </span>
              )}
            </span>
          ))}
          {hiddenCount > 0 && (
            <span className="inline-flex h-8 shrink-0 items-center justify-center rounded-lg border border-border bg-bg-tertiary px-2 font-mono text-[11px] font-semibold text-text-secondary">
              +{hiddenCount}
            </span>
          )}
        </div>

        <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent/10 px-2 py-1 text-[11px] font-semibold text-accent group-hover:bg-accent/15">
          <Maximize2 className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="whitespace-nowrap">
            {t('ai.materialStrip.viewAll', { count: sortedItems.length })}
          </span>
        </span>
      </button>

      <MaterialListModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={title}
        items={sortedItems}
      />
    </>
  );
}
