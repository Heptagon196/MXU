import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Search, Sparkles, X } from 'lucide-react';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { SwitchButton } from '@/components/FormControls';
import type { TraitExprNode, WikiServantSummary } from './chaldeaDataStore';
import {
  MOONCELL_ATTRIBUTE_OPTIONS,
  MOONCELL_GENDER_OPTIONS,
  MOONCELL_OTHER_TRAIT_OPTIONS,
  MOONCELL_PERSONALITY_OPTIONS,
  MOONCELL_POLICY_OPTIONS,
  battleTraitOptionLabel,
  npTypeLabel,
  type BattleTraitOption,
} from './wikiHelpers';
import {
  EMPTY_SERVANT_PANEL_FILTERS,
  SERVANT_NP_TYPE_OPTIONS,
  arePanelFiltersEqual,
  buildAdvancedTraitTransfer,
  clonePanelFilters,
  countActivePanelFilters,
  filterServants,
  type OmittedAdvancedFilter,
  type ServantPanelFilters,
  type ServantQuickFilters,
} from './servantListLogic';

export interface ServantTraitAdvancedSnapshot {
  draft: ServantPanelFilters;
  traitSearch: string;
  scrollTop: number;
  expr: TraitExprNode | null;
  omitted: OmittedAdvancedFilter[];
  initialEditorExpanded: boolean;
}

export interface ServantTraitFilterModalProps {
  open: boolean;
  mobileVariant?: 'center' | 'sheet';
  appliedFilters: ServantPanelFilters;
  initialDraft?: ServantPanelFilters | null;
  initialTraitSearch?: string;
  initialScrollTop?: number;
  allServants: readonly WikiServantSummary[];
  search: string;
  quickFilters: ServantQuickFilters;
  communityNames?: Record<string, { nameCn?: string }>;
  onApply: (next: ServantPanelFilters, changed: boolean) => void;
  onClose: () => void;
  onOpenAdvanced: (snapshot: ServantTraitAdvancedSnapshot) => void;
}

function toggleNumber(list: readonly number[], value: number): number[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function toggleString(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

const TOGGLE_PILL_BASE =
  'inline-flex min-h-[40px] sm:min-h-[32px] items-center justify-center rounded-xl border px-2.5 py-1.5 text-center text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

function togglePillClass(active: boolean): string {
  return active
    ? `${TOGGLE_PILL_BASE} border-accent accent-action shadow-xs`
    : `${TOGGLE_PILL_BASE} border-border bg-bg-secondary text-text-primary hover:bg-bg-hover`;
}

export function ServantTraitFilterModal({
  open,
  mobileVariant = 'sheet',
  appliedFilters,
  initialDraft,
  initialTraitSearch,
  initialScrollTop,
  allServants,
  search,
  quickFilters,
  communityNames,
  onApply,
  onClose,
  onOpenAdvanced,
}: ServantTraitFilterModalProps) {
  const { t } = useTranslation('fgaa');
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const prevOpenRef = useRef(false);
  const pendingScrollTopRef = useRef<number | null>(null);

  const [draft, setDraft] = useState<ServantPanelFilters>(() =>
    clonePanelFilters(initialDraft ?? appliedFilters),
  );
  const [traitSearch, setTraitSearch] = useState<string>(initialTraitSearch ?? '');
  const [openSeq, setOpenSeq] = useState(0);

  // Re-initialize draft and schedule scroll restore whenever the modal opens.
  useLayoutEffect(() => {
    if (open && !prevOpenRef.current) {
      setDraft(clonePanelFilters(initialDraft ?? appliedFilters));
      setTraitSearch(initialTraitSearch ?? '');
      pendingScrollTopRef.current = initialScrollTop ?? 0;
      setOpenSeq((seq) => seq + 1);
    }
    prevOpenRef.current = open;
  }, [open, initialDraft, appliedFilters, initialTraitSearch, initialScrollTop]);

  // Restore scrollTop after draft and search state commit their final layout height.
  useLayoutEffect(() => {
    if (!open || openSeq === 0 || pendingScrollTopRef.current === null) return;
    const bodyEl = panelRef.current?.querySelector<HTMLElement>('[data-modal-body="true"]');
    if (bodyEl) {
      bodyEl.scrollTop = pendingScrollTopRef.current;
    }
    pendingScrollTopRef.current = null;
  }, [open, openSeq]);

  const matchedCount = useMemo(() => {
    if (!open) return 0;
    return filterServants(allServants, {
      search,
      quick: quickFilters,
      panel: draft,
      communityNames,
    }).length;
  }, [open, allServants, search, quickFilters, draft, communityNames]);

  const filteredOtherTraits = useMemo<BattleTraitOption[]>(() => {
    const q = traitSearch.trim().toLowerCase();
    if (!q) return MOONCELL_OTHER_TRAIT_OPTIONS;
    return MOONCELL_OTHER_TRAIT_OPTIONS.filter((opt) => {
      const localized = battleTraitOptionLabel(opt).toLowerCase();
      return (
        localized.includes(q) ||
        opt.label.toLowerCase().includes(q) ||
        opt.key.toLowerCase().includes(q) ||
        String(opt.traitId).includes(q) ||
        String(Math.abs(opt.traitId)).includes(q)
      );
    });
  }, [traitSearch]);

  const selectedOtherTraitChips = useMemo(() => {
    return draft.otherTraits.map((tid) => {
      const opt = MOONCELL_OTHER_TRAIT_OPTIONS.find((o) => o.traitId === tid);
      return {
        traitId: tid,
        label: opt ? battleTraitOptionLabel(opt) : String(tid),
      };
    });
  }, [draft.otherTraits]);

  const hasDraftState =
    countActivePanelFilters(draft) > 0 || draft.traitMatchAll || draft.traitInvert;

  const handleResetDraft = () => {
    setDraft(clonePanelFilters(EMPTY_SERVANT_PANEL_FILTERS));
  };

  const handleApply = () => {
    const next = clonePanelFilters(draft);
    const changed = !arePanelFiltersEqual(next, appliedFilters);
    onApply(next, changed);
  };

  const handleOpenAdvanced = () => {
    const bodyEl = panelRef.current?.querySelector<HTMLElement>('[data-modal-body="true"]');
    const scrollTop = bodyEl?.scrollTop ?? 0;
    const { expr, omitted } = buildAdvancedTraitTransfer({
      search,
      quick: quickFilters,
      panel: draft,
      t,
    });
    onOpenAdvanced({
      draft: clonePanelFilters(draft),
      traitSearch,
      scrollTop,
      expr,
      omitted,
      initialEditorExpanded: true,
    });
  };

  const toggleOtherTrait = (traitId: number) => {
    setDraft((prev) => ({
      ...prev,
      otherTraits: toggleNumber(prev.otherTraits, traitId),
    }));
  };

  const modalContent = (
    <>
      <ModalHeader
        title={t('wiki.traitModal.title', '战斗特性筛选')}
        titleId={titleId}
        onClose={onClose}
        closeLabel={t('wiki.actions.close', '关闭')}
        closeTestId="servant-trait-modal-close-btn"
      />

      <ModalBody className="space-y-4 pb-6">
        {/* 1. NP Scope */}
        <section className="space-y-2" aria-label={t('wiki.traitModal.npScope', '宝具范围')}>
          <div className="text-xs font-semibold text-text-secondary">
            {t('wiki.traitModal.npScope', '宝具范围')}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {SERVANT_NP_TYPE_OPTIONS.map((npType) => {
              const active = draft.npTypes.includes(npType);
              return (
                <button
                  key={npType}
                  type="button"
                  aria-pressed={active}
                  data-testid={`servant-trait-np-${npType}`}
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      npTypes: toggleString(prev.npTypes, npType),
                    }))
                  }
                  className={togglePillClass(active)}
                >
                  {npTypeLabel(npType)}
                </button>
              );
            })}
          </div>
        </section>

        {/* 2. Gender */}
        <section className="space-y-2" aria-label={t('wiki.traitModal.gender', '性别')}>
          <div className="text-xs font-semibold text-text-secondary">
            {t('wiki.traitModal.gender', '性别')}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {MOONCELL_GENDER_OPTIONS.map((opt) => {
              const active = draft.genders.includes(opt.traitId);
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  data-testid={`servant-trait-gender-${opt.key}`}
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      genders: toggleNumber(prev.genders, opt.traitId),
                    }))
                  }
                  className={togglePillClass(active)}
                >
                  {battleTraitOptionLabel(opt)}
                </button>
              );
            })}
          </div>
        </section>

        {/* 3. Policy */}
        <section className="space-y-2" aria-label={t('wiki.traitModal.policy', '阵营')}>
          <div className="text-xs font-semibold text-text-secondary">
            {t('wiki.traitModal.policy', '阵营')}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {MOONCELL_POLICY_OPTIONS.map((opt) => {
              const active = draft.policies.includes(opt.traitId);
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  data-testid={`servant-trait-policy-${opt.key}`}
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      policies: toggleNumber(prev.policies, opt.traitId),
                    }))
                  }
                  className={togglePillClass(active)}
                >
                  {battleTraitOptionLabel(opt)}
                </button>
              );
            })}
          </div>
        </section>

        {/* 4. Personality */}
        <section className="space-y-2" aria-label={t('wiki.traitModal.personality', '善恶')}>
          <div className="text-xs font-semibold text-text-secondary">
            {t('wiki.traitModal.personality', '善恶')}
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            {MOONCELL_PERSONALITY_OPTIONS.map((opt) => {
              const active = draft.personalities.includes(opt.traitId);
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  data-testid={`servant-trait-personality-${opt.key}`}
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      personalities: toggleNumber(prev.personalities, opt.traitId),
                    }))
                  }
                  className={togglePillClass(active)}
                >
                  {battleTraitOptionLabel(opt)}
                </button>
              );
            })}
          </div>
        </section>

        {/* 5. Attribute */}
        <section className="space-y-2" aria-label={t('wiki.traitModal.attribute', '属性')}>
          <div className="text-xs font-semibold text-text-secondary">
            {t('wiki.traitModal.attribute', '属性')}
          </div>
          <div className="grid grid-cols-5 gap-1.5">
            {MOONCELL_ATTRIBUTE_OPTIONS.map((opt) => {
              const active = draft.attributes.includes(opt.traitId);
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  data-testid={`servant-trait-attribute-${opt.key}`}
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      attributes: toggleNumber(prev.attributes, opt.traitId),
                    }))
                  }
                  className={togglePillClass(active)}
                >
                  {battleTraitOptionLabel(opt)}
                </button>
              );
            })}
          </div>
        </section>

        {/* 6. Other Traits */}
        <section
          className="space-y-3 border-t border-border/70 pt-3.5"
          aria-label={t('wiki.traitModal.otherTraits', '其他特性')}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-text-secondary">
                {t('wiki.traitModal.otherTraits', '其他特性')}
              </span>
              {draft.otherTraits.length > 0 && (
                <span
                  data-testid="servant-trait-other-selected-count"
                  className="rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-semibold text-accent"
                >
                  {t('wiki.traitModal.selectedCount', {
                    defaultValue: '已选 {{count}}',
                    count: draft.otherTraits.length,
                  })}
                </span>
              )}
            </div>
            {draft.otherTraits.length > 0 && (
              <button
                type="button"
                data-testid="servant-trait-clear-other-btn"
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    otherTraits: [],
                    traitMatchAll: false,
                    traitInvert: false,
                  }))
                }
                className="min-h-[32px] rounded-lg px-2 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {t('wiki.traitModal.clearGroup', '清除本组')}
              </button>
            )}
          </div>

          {/* Search selectable traits */}
          <div className="relative">
            <Search
              size={15}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
            />
            <input
              type="text"
              inputMode="search"
              data-testid="servant-trait-search-input"
              value={traitSearch}
              onChange={(e) => setTraitSearch(e.target.value)}
              placeholder={t('wiki.traitModal.searchTraitsPlaceholder', '搜索特性名称')}
              aria-label={t('wiki.traitModal.searchTraitsPlaceholder', '搜索特性名称')}
              className="min-h-[40px] w-full rounded-xl border border-border bg-bg-secondary py-2 pl-9 pr-9 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-[36px]"
            />
            {traitSearch && (
              <button
                type="button"
                data-testid="servant-trait-search-clear-btn"
                aria-label={t('wiki.actions.clearSearch', '清空搜索')}
                onClick={() => setTraitSearch('')}
                className="absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Match mode & Invert controls */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 rounded-xl border border-border/70 bg-bg-secondary/70 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-text-secondary">
                {t('wiki.traitModal.matchMode', '匹配方式')}
              </span>
              <div
                role="group"
                aria-label={t('wiki.traitModal.matchMode', '匹配方式')}
                className="inline-flex rounded-lg border border-border bg-bg-primary p-0.5"
              >
                <button
                  type="button"
                  data-testid="servant-trait-match-any-btn"
                  aria-pressed={!draft.traitMatchAll}
                  onClick={() => setDraft((prev) => ({ ...prev, traitMatchAll: false }))}
                  className={`min-h-[32px] rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-[28px] ${
                    !draft.traitMatchAll
                      ? 'accent-action shadow-xs'
                      : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                  }`}
                >
                  {t('wiki.traitModal.matchAny', '任一')}
                </button>
                <button
                  type="button"
                  data-testid="servant-trait-match-all-btn"
                  aria-pressed={draft.traitMatchAll}
                  onClick={() => setDraft((prev) => ({ ...prev, traitMatchAll: true }))}
                  className={`min-h-[32px] rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-[28px] ${
                    draft.traitMatchAll
                      ? 'accent-action shadow-xs'
                      : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                  }`}
                >
                  {t('wiki.traitModal.matchAll', '同时满足')}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-text-secondary">
                {t('wiki.traitModal.invert', '反向筛选')}
              </span>
              <SwitchButton
                value={draft.traitInvert}
                onChange={(nextVal) => setDraft((prev) => ({ ...prev, traitInvert: nextVal }))}
                aria-label={t('wiki.traitModal.invert', '反向筛选')}
              />
              <span
                data-testid="servant-trait-invert-status"
                className={`min-w-[1.5rem] text-xs font-medium ${
                  draft.traitInvert ? 'text-accent' : 'text-text-muted'
                }`}
              >
                {draft.traitInvert
                  ? t('wiki.traitModal.invertOn', '开')
                  : t('wiki.traitModal.invertOff', '关')}
              </span>
            </div>
          </div>

          {/* Always-visible selected other traits */}
          {selectedOtherTraitChips.length > 0 && (
            <div
              data-testid="servant-trait-selected-list"
              className="flex flex-wrap items-center gap-1.5"
            >
              <span className="mr-0.5 text-xs font-medium text-text-secondary">
                {t('wiki.traitModal.selectedLabel', '已选')}
              </span>
              {selectedOtherTraitChips.map((chip) => (
                <button
                  key={chip.traitId}
                  type="button"
                  data-testid={`servant-trait-selected-chip-${chip.traitId}`}
                  aria-label={t('wiki.actions.removeFilter', {
                    defaultValue: '移除 {{label}}',
                    label: chip.label,
                  })}
                  onClick={() => toggleOtherTrait(chip.traitId)}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded-full border border-accent/40 bg-accent/12 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span>{chip.label}</span>
                  <X size={12} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}

          {/* Option grid filtered by search */}
          {filteredOtherTraits.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-bg-secondary/40 px-3 py-5 text-center text-xs text-text-muted">
              {t('wiki.traitModal.noTraitsFound', '未找到匹配的特性')}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {filteredOtherTraits.map((opt) => {
                const active = draft.otherTraits.includes(opt.traitId);
                const label = battleTraitOptionLabel(opt);
                return (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={active}
                    title={label}
                    data-testid={`servant-trait-other-${opt.key}`}
                    onClick={() => toggleOtherTrait(opt.traitId)}
                    className={`${togglePillClass(active)} min-w-0`}
                  >
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* 7. Advanced Trait Expression entry */}
        <div className="border-t border-border/70 pt-3">
          <button
            type="button"
            data-testid="servant-trait-open-advanced-btn"
            onClick={handleOpenAdvanced}
            className="flex min-h-[48px] w-full items-center justify-between gap-3 rounded-xl border border-border bg-bg-secondary px-3.5 py-2.5 text-left transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/12 text-accent">
                <Sparkles size={15} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-text-primary">
                  {t('wiki.traitModal.advancedCombo', '高级条件组合')}
                </div>
                <div className="truncate text-[11px] text-text-secondary">
                  {t(
                    'wiki.traitModal.advancedComboDesc',
                    '使用与 / 或 / 非和括号组合多特性及敌人反查',
                  )}
                </div>
              </div>
            </div>
            <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
          </button>
        </div>
      </ModalBody>

      <ModalFooter align="between" surface="secondary" className="gap-2.5">
        <button
          type="button"
          data-testid="servant-trait-reset-draft-btn"
          disabled={!hasDraftState}
          onClick={handleResetDraft}
          className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-border bg-bg-primary px-3.5 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('wiki.traitModal.resetPanel', '重置面板条件')}
        </button>

        <button
          type="button"
          data-testid="servant-trait-apply-btn"
          onClick={handleApply}
          className="inline-flex min-h-[40px] items-center justify-center rounded-xl accent-action px-4 py-2 text-xs font-semibold transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary"
        >
          {t('wiki.traitModal.viewServants', {
            defaultValue: '查看 {{count}} 名从者',
            count: matchedCount,
          })}
        </button>
      </ModalFooter>
    </>
  );

  const sharedDialogProps = {
    open,
    onClose,
    ariaLabelledBy: titleId,
    surface: 'primary' as const,
    size: '2xl' as const,
    panelRef,
    'data-testid': 'servant-trait-filter-modal',
  };

  if (mobileVariant === 'center') {
    return (
      <ModalDialog {...sharedDialogProps} mobileVariant="center">
        {modalContent}
      </ModalDialog>
    );
  }

  return (
    <ModalDialog {...sharedDialogProps} mobileVariant="sheet">
      {modalContent}
    </ModalDialog>
  );
}
