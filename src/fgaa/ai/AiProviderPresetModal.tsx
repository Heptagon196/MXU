import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Command } from 'cmdk';
import { ChevronRight, Globe, Home, Loader2, RefreshCw, Search, Sparkles, Wrench, X } from 'lucide-react';
import clsx from 'clsx';
import { ModalDialog } from '@/components/ui/Modal';
import { AiProviderBadgeIcon } from './AiBrandIcon';
import {
  useModelsDevCatalog,
  type AiPresetRegion,
  type AiProviderPreset,
} from './modelCatalog';
import { useBackgroundUpdateStore } from '../updates/backgroundUpdateStore';

type RegionFilter = 'all' | AiPresetRegion;

export function AiProviderPresetModal({
  open,
  mode,
  currentPresetId,
  onClose,
  onSelectPreset,
}: {
  open: boolean;
  mode: 'add' | 'switch';
  currentPresetId?: string | null;
  onClose: () => void;
  /** `null` means Custom OpenAI-Compatible provider */
  onSelectPreset: (preset: AiProviderPreset | null) => void;
}) {
  const { t } = useTranslation('fgaa');
  const catalog = useModelsDevCatalog();
  const presets = catalog.providers;
  const modelsDevItem = useBackgroundUpdateStore((state) => state.items.models_dev);
  const checkOneUpdate = useBackgroundUpdateStore((state) => state.checkOne);
  const openUpdateCenter = useBackgroundUpdateStore((state) => state.openModal);
  const [search, setSearch] = useState('');
  const [region, setRegion] = useState<RegionFilter>('all');
  const searchInputRef = useRef<HTMLInputElement>(null);

  const isCheckingCatalog =
    modelsDevItem.status === 'checking' || modelsDevItem.status === 'downloading';
  const hasCatalogUpdate =
    modelsDevItem.status === 'available' || modelsDevItem.status === 'awaiting_confirm';

  const handleCheckCatalogUpdate = () => {
    if (hasCatalogUpdate || modelsDevItem.status === 'error') {
      openUpdateCenter();
      return;
    }
    void checkOneUpdate('models_dev').then(() => {
      const nextStatus = useBackgroundUpdateStore.getState().items.models_dev.status;
      if (
        nextStatus === 'available' ||
        nextStatus === 'awaiting_confirm' ||
        nextStatus === 'error'
      ) {
        useBackgroundUpdateStore.getState().openModal();
      }
    });
  };

  const filteredPresets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return presets.filter((preset) => {
      if (region !== 'all' && preset.region !== region) return false;
      if (!q) return true;
      return (
        preset.name.toLowerCase().includes(q) ||
        preset.id.toLowerCase().includes(q) ||
        preset.baseUrl.toLowerCase().includes(q) ||
        preset.models.some((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
      );
    });
  }, [presets, region, search]);

  const regionTabs: Array<{ id: RegionFilter; label: string }> = [
    { id: 'all', label: t('ai.settings.presetFilterAll') },
    { id: 'cn', label: t('ai.settings.presetFilterCn') },
    { id: 'global', label: t('ai.settings.presetFilterGlobal') },
    { id: 'local', label: t('ai.settings.presetFilterLocal') },
  ];

  const handleClose = () => {
    setSearch('');
    setRegion('all');
    onClose();
  };

  const handlePick = (preset: AiProviderPreset | null) => {
    setSearch('');
    setRegion('all');
    onSelectPreset(preset);
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleClose}
      ariaLabel={
        mode === 'switch'
          ? t('ai.settings.switchPresetTitle')
          : t('ai.settings.addProviderPresetTitle')
      }
      initialFocusRef={searchInputRef}
      panelClassName="max-w-xl"
      data-testid="ai-provider-preset-modal"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-text-primary">
            {mode === 'switch'
              ? t('ai.settings.switchPresetTitle')
              : t('ai.settings.addProviderPresetTitle')}
          </h3>
          <p className="mt-0.5 truncate text-xs text-text-secondary">
            {t('ai.settings.modelsDevAttribution', {
              count: presets.length,
              date: catalog.generatedAt,
            })}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isCheckingCatalog}
            onClick={handleCheckCatalogUpdate}
            aria-label={t('updates.modelsDev.checkUpdateAria')}
            data-testid="ai-preset-check-update-btn"
            className={clsx(
              'inline-flex min-h-[40px] sm:min-h-[36px] shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60',
              hasCatalogUpdate
                ? 'border-accent/40 bg-accent/12 text-accent hover:bg-accent/18'
                : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            )}
          >
            {isCheckingCatalog ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
              {modelsDevItem.status === 'downloading'
                ? t('updates.modelsDev.updating')
                : modelsDevItem.status === 'checking'
                  ? t('updates.modelsDev.checking')
                  : hasCatalogUpdate
                    ? t('updates.modelsDev.updateAvailable')
                    : t('updates.modelsDev.checkUpdate')}
            </span>
          </button>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('translation:common.cancel')}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <Command shouldFilter={false} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Search & Region Filter */}
        <div className="shrink-0 space-y-2.5 border-b border-border bg-bg-secondary/60 px-4 py-3">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
              aria-hidden="true"
            />
            <Command.Input
              ref={searchInputRef}
              value={search}
              onValueChange={setSearch}
              placeholder={t('ai.settings.searchPresetPlaceholder')}
              className="w-full min-h-[40px] rounded-xl border border-border bg-bg-primary py-2 pl-9 pr-9 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label={t('ai.settings.clearSearch')}
                className="absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted hover:bg-bg-hover hover:text-text-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div
            role="tablist"
            aria-label={t('ai.settings.presetFilterAria')}
            className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            {regionTabs.map((tab) => {
              const active = region === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setRegion(tab.id)}
                  className={clsx(
                    'shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
                    active
                      ? 'accent-action'
                      : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Preset List */}
        <Command.List className="min-h-0 flex-1 overflow-y-auto p-2">
          {/* Always offer Custom OpenAI-Compatible */}
          <Command.Group>
            <Command.Item
              value="__custom__"
              onSelect={() => handlePick(null)}
              className="mb-1.5 flex min-h-[56px] cursor-pointer items-center gap-3 rounded-xl border border-dashed border-border bg-bg-primary/60 px-3 py-2.5 text-left transition-colors hover:border-accent/50 hover:bg-bg-hover data-[selected=true]:border-accent/50 data-[selected=true]:bg-bg-hover"
            >
              <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
                <Wrench className="h-[18px] w-[18px]" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-text-primary">
                    {t('ai.settings.customProviderTitle')}
                  </span>
                </div>
                <p className="mt-0.5 truncate text-xs text-text-secondary">
                  {t('ai.settings.customProviderDesc')}
                </p>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
            </Command.Item>
          </Command.Group>

          {filteredPresets.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs text-text-secondary">
              <Sparkles className="h-5 w-5 text-text-muted" />
              <p>{t('ai.settings.presetNoMatches')}</p>
            </div>
          ) : (
            <Command.Group className="space-y-1">
              {filteredPresets.map((preset) => {
                const isCurrent = currentPresetId === preset.id;
                return (
                  <Command.Item
                    key={preset.id}
                    value={`${preset.id} ${preset.name} ${preset.baseUrl}`}
                    onSelect={() => handlePick(preset)}
                    className={clsx(
                      'flex min-h-[58px] cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors',
                      isCurrent
                        ? 'border-accent/50 bg-accent/8'
                        : 'border-transparent hover:bg-bg-hover data-[selected=true]:bg-bg-hover',
                    )}
                  >
                    <AiProviderBadgeIcon iconKey={preset.icon} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-text-primary">
                          {preset.name}
                        </span>
                        {preset.region === 'local' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                            <Home className="h-3 w-3" />
                            <span>{t('ai.settings.localNoKeyTag')}</span>
                          </span>
                        )}
                        {preset.region === 'global' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                            <Globe className="h-3 w-3" />
                            <span>{t('ai.settings.presetFilterGlobal')}</span>
                          </span>
                        )}
                        {isCurrent && (
                          <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-medium text-accent">
                            {t('ai.settings.currentPresetTag')}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-text-muted">
                        {preset.baseUrl}
                      </p>
                    </div>
                    <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                      {t('ai.settings.presetModelCount', { count: preset.models.length })}
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
                  </Command.Item>
                );
              })}
            </Command.Group>
          )}
        </Command.List>
      </Command>
    </ModalDialog>
  );
}
