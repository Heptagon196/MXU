import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Layers, Search, X } from 'lucide-react';
import { ModalDialog } from '@/components/ui/Modal';
import type { WikiTraitCatalogEntry } from './chaldeaDataStore';

const COMMON_TRAIT_IDS = new Set<number>([
  1, 2, 3,
  200, 201, 202, 203, 204,
  300, 301, 302, 303, 304, 305,
  1000, 1002, 1132, 1172, 1177, 2000, 2001, 2002, 2004, 2005, 2007, 2008, 2009, 2010,
  2011, 2012, 2018, 2019, 2037, 2040, 2076, 2113, 2114, 2466, 2631, 2632, 2654, 2666,
  2667, 2731, 2735, 2780, 2781, 2795, 2797, 2810, 2821, 2838, 5010,
]);

export const SEVEN_CLASS_PRESET: ReadonlyArray<{ id: number; name: string }> = [
  { id: 100, name: 'Saber' },
  { id: 101, name: 'Archer' },
  { id: 102, name: 'Lancer' },
  { id: 103, name: 'Rider' },
  { id: 104, name: 'Caster' },
  { id: 105, name: 'Assassin' },
  { id: 106, name: 'Berserker' },
];

export const EXTRA_CLASS_PRESET: ReadonlyArray<{ id: number; name: string }> = [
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

export function resolveTraitPreset(
  preset: ReadonlyArray<{ id: number; name: string }>,
  catalog: readonly WikiTraitCatalogEntry[],
): Array<{ id: number; name: string }> {
  const byId = new Map<number, string>();
  for (const entry of catalog) {
    byId.set(entry.id, entry.name);
  }
  return preset.map((item) => ({
    id: item.id,
    name: byId.get(item.id) ?? item.name,
  }));
}

type PickerCategory = 'common' | 'field' | 'class' | 'basic' | 'all';

export interface TraitPickerModalProps {
  catalog: WikiTraitCatalogEntry[];
  targetLabel?: string;
  existingTraitIds?: ReadonlySet<number>;
  allowPresetGroups?: boolean;
  onConfirmTraits: (items: Array<{ id: number; name: string }>) => void;
  onSelectPresetGroup?: (terms: Array<{ id: number; name: string }>, op: 'and' | 'or') => void;
  onClose: () => void;
}

export function TraitPickerModal({
  catalog,
  targetLabel,
  existingTraitIds,
  allowPresetGroups = false,
  onConfirmTraits,
  onSelectPresetGroup,
  onClose,
}: TraitPickerModalProps) {
  const { t } = useTranslation('fgaa');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<PickerCategory>('common');
  const [selectedItems, setSelectedItems] = useState<Array<{ id: number; name: string }>>([]);

  const selectedIdSet = useMemo(
    () => new Set(selectedItems.map((item) => item.id)),
    [selectedItems],
  );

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

  const toggleTrait = (entry: WikiTraitCatalogEntry) => {
    setSelectedItems((prev) => {
      if (prev.some((item) => item.id === entry.id)) {
        return prev.filter((item) => item.id !== entry.id);
      }
      return [...prev, { id: entry.id, name: entry.name }];
    });
  };

  const handleConfirm = () => {
    if (selectedItems.length === 0) return;
    onConfirmTraits(selectedItems);
    onClose();
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t('wiki.traitFilter.addTraitAria', '添加特性条件')}
      backdropClassName="items-end sm:items-center p-0 sm:p-4"
      panelClassName="rounded-t-2xl sm:rounded-2xl max-w-2xl max-h-[85vh] bg-bg-primary"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-text-primary">
            {t('wiki.traitFilter.pickTitle', '选择特性')}
          </h3>
          {targetLabel && (
            <span className="truncate rounded-full border border-accent/35 bg-accent/12 px-2.5 py-0.5 text-xs font-medium text-accent">
              {t('wiki.traitFilter.pickerTargetPrefix', {
                defaultValue: '添加到：{{target}}',
                target: targetLabel,
              })}
            </span>
          )}
        </div>
        <button
          type="button"
          aria-label={t('wiki.actions.close', '关闭')}
          onClick={onClose}
          className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-lg text-text-secondary transition hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8 sm:min-w-8"
        >
          <X size={16} />
        </button>
      </div>

      {/* Search, Category tabs & Optional Class Presets */}
      <div className="shrink-0 space-y-2.5 border-b border-border/80 bg-bg-secondary/60 px-4 py-3">
        <div className="relative">
          <Search
            size={15}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
          />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(
              'wiki.traitFilter.searchPlaceholder',
              '搜索特性名称或 ID（如 神性、龙、魔性、2002）…',
            )}
            className="min-h-10 w-full rounded-xl border border-border bg-bg-primary py-2 pl-9 pr-9 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-9"
          />
          {query && (
            <button
              type="button"
              aria-label={t('wiki.actions.clear', '清空')}
              onClick={() => setQuery('')}
              className="absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text-primary"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div
          role="tablist"
          className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          {(
            [
              ['common', t('wiki.traitFilter.catCommon', '常用特攻')],
              ['field', t('wiki.traitFilter.catField', '场地')],
              ['class', t('wiki.traitFilter.catClass', '职阶')],
              ['basic', t('wiki.traitFilter.catBasic', '性别·属性·阵营')],
              [
                'all',
                t('wiki.common.allWithCount', {
                  defaultValue: '全部 ({{count}})',
                  count: catalog.length,
                }),
              ],
            ] as const
          ).map(([cat, lbl]) => {
            const active = !query.trim() && category === cat;
            return (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setCategory(cat);
                  setQuery('');
                }}
                className={`min-h-9 shrink-0 rounded-lg border px-2.5 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-8 ${
                  active
                    ? 'border-accent accent-action'
                    : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                }`}
              >
                {lbl}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-text-muted">
            {t('wiki.traitFilter.pickerMatchCount', {
              defaultValue: '已匹配 {{shown}} 项（共 {{total}} 项）',
              shown: filtered.length,
              total: catalog.length,
            })}
          </span>

          {allowPresetGroups && onSelectPresetGroup && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-text-secondary">
                <Layers size={12} className="text-warning" />
                {t('wiki.traitFilter.pickerQuickPresets', '快捷职阶组')}
              </span>
              <button
                type="button"
                onClick={() => {
                  onSelectPresetGroup(resolveTraitPreset(SEVEN_CLASS_PRESET, catalog), 'or');
                  onClose();
                }}
                className="min-h-8 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-semibold text-warning transition hover:bg-warning/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-7"
              >
                {t('wiki.traitFilter.sevenClassPresetBtn', '七职阶 (7)')}
              </button>
              <button
                type="button"
                onClick={() => {
                  onSelectPresetGroup(resolveTraitPreset(EXTRA_CLASS_PRESET, catalog), 'or');
                  onClose();
                }}
                className="min-h-8 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-semibold text-warning transition hover:bg-warning/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-7"
              >
                {t('wiki.traitFilter.extraClassPresetBtn', 'Extra 职阶 (9)')}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Multi-select Trait Grid */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
        {filtered.length === 0 ? (
          <div className="py-12 text-center text-xs text-text-muted">
            {t('wiki.traitFilter.noTraitMatched', '未找到匹配特性')}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {filtered.map((entry) => {
              const isSelected = selectedIdSet.has(entry.id);
              const isExisting = Boolean(existingTraitIds?.has(entry.id));
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => toggleTrait(entry)}
                  className={`inline-flex min-h-10 items-center gap-1.5 rounded-xl border px-3 py-1.5 text-left text-xs transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-9 ${
                    isSelected
                      ? 'border-accent bg-accent/12 text-text-primary shadow-xs'
                      : 'border-border bg-bg-secondary text-text-primary hover:border-accent/50 hover:bg-bg-hover'
                  }`}
                >
                  <span
                    className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md border transition ${
                      isSelected
                        ? 'border-accent accent-action'
                        : 'border-border-strong bg-bg-primary text-transparent'
                    }`}
                  >
                    <Check size={11} />
                  </span>
                  <span className="font-medium text-text-primary">{entry.name}</span>
                  <span className="font-mono text-[11px] text-text-muted">
                    {entry.category === 'field'
                      ? t('wiki.traitFilter.servantCountShort', {
                          defaultValue: '{{count}}骑',
                          count: entry.servantCount,
                        })
                      : `${entry.servantCount}/${entry.enemyCount}`}
                  </span>
                  {isExisting && (
                    <span className="rounded-full border border-border bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-medium text-text-secondary">
                      {t('wiki.traitFilter.pickerAlreadyAdded', '已添加')}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Sticky Footer */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-secondary/95 px-4 py-3 backdrop-blur-xs">
        <div className="flex items-center gap-2.5 text-xs">
          <span className="font-semibold text-text-secondary">
            {t('wiki.traitFilter.pickerSelectedCount', {
              defaultValue: '已选 {{count}} 项',
              count: selectedItems.length,
            })}
          </span>
          {selectedItems.length > 0 && (
            <button
              type="button"
              onClick={() => setSelectedItems([])}
              className="rounded-md px-1.5 py-0.5 text-xs font-medium text-text-secondary underline underline-offset-2 transition hover:bg-bg-hover hover:text-text-primary"
            >
              {t('wiki.traitFilter.pickerClearSelection', '清空已选')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-10 items-center justify-center rounded-xl border border-border bg-bg-primary px-3.5 text-xs font-medium text-text-primary transition hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-9"
          >
            {t('wiki.actions.cancel', '取消')}
          </button>
          <button
            type="button"
            disabled={selectedItems.length === 0}
            onClick={handleConfirm}
            className="inline-flex min-h-10 items-center justify-center rounded-xl px-4 text-xs font-semibold accent-action transition disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-9"
          >
            {selectedItems.length > 0
              ? t('wiki.traitFilter.pickerConfirmAdd', {
                  defaultValue: '确认添加 ({{count}})',
                  count: selectedItems.length,
                })
              : t('wiki.traitFilter.pickerConfirmEmpty', '请先勾选特性')}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
