import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Command } from 'cmdk';
import {
  AlertCircle,
  Brain,
  Check,
  CheckCircle2,
  Eye,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Wrench,
  X,
} from 'lucide-react';
import clsx from 'clsx';
import { ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import {
  settingsInputClass,
  settingsPrimaryButtonClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
import { AiModelBadgeIcon, AiProviderBadgeIcon } from './AiBrandIcon';
import {
  formatContextWindow,
  getProviderEnabledModels,
  inferProviderIconKey,
  inferProviderPreset,
  lookupModelMetadata,
  useModelsDevCatalog,
  type AiPresetModel,
} from './modelCatalog';
import type { AiListModelsResult, AiProviderConfig } from './types';

type CapabilityFilter = 'all' | 'enabled' | 'vision' | 'reasoning' | 'tools';

interface MergedModelRow {
  id: string;
  name: string;
  source: 'remote' | 'preset' | 'custom';
  meta: AiPresetModel | null;
  ownedBy?: string | null;
}

/**
 * When a provider does not have a default model configured yet, checking the
 * first model should automatically promote it to the default model in one step
 * while preserving full multi-model toggling and manual default switching.
 */
export function shouldPromoteToggledModelToDefault(
  provider: Pick<AiProviderConfig, 'model' | 'models'>,
  modelId: string,
): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const enabled = getProviderEnabledModels(provider);
  if (enabled.includes(trimmed)) return false;
  return provider.model.trim().length === 0;
}

export function AiModelPickerModal({
  open,
  provider,
  remoteResult,
  fetchingRemote,
  onFetchRemote,
  onToggleModel,
  onSetDefaultModel,
  onAddCustomModel,
  onClose,
}: {
  open: boolean;
  provider: AiProviderConfig | null;
  remoteResult: AiListModelsResult | null;
  fetchingRemote: boolean;
  onFetchRemote: () => void;
  onToggleModel: (modelId: string) => void;
  onSetDefaultModel: (modelId: string) => void;
  onAddCustomModel: (modelId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('fgaa');
  const modelsDevCatalog = useModelsDevCatalog();
  const [search, setSearch] = useState('');
  const [capFilter, setCapFilter] = useState<CapabilityFilter>('all');
  const [customId, setCustomId] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);

  const preset = useMemo(
    () => (provider ? inferProviderPreset(provider) : null),
    [provider, modelsDevCatalog],
  );
  const providerIcon = useMemo(
    () => (provider ? inferProviderIconKey(provider) : 'custom'),
    [provider],
  );
  const enabledList = useMemo(
    () => (provider ? getProviderEnabledModels(provider) : []),
    [provider],
  );
  const enabledSet = useMemo(() => new Set(enabledList), [enabledList]);

  const groupedRows = useMemo(() => {
    if (!provider) {
      return { remote: [] as MergedModelRow[], preset: [] as MergedModelRow[], custom: [] as MergedModelRow[] };
    }
    const seen = new Set<string>();
    const remoteRows: MergedModelRow[] = [];
    const presetRows: MergedModelRow[] = [];
    const customRows: MergedModelRow[] = [];

    if (remoteResult?.ok && remoteResult.models.length > 0) {
      for (const item of remoteResult.models) {
        const key = item.id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const meta = lookupModelMetadata(item.id, preset?.id ?? provider.presetId);
        remoteRows.push({
          id: item.id,
          name: meta?.name ?? item.id,
          source: 'remote',
          meta,
          ownedBy: item.ownedBy,
        });
      }
    }

    if (preset) {
      for (const m of preset.models) {
        const key = m.id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        presetRows.push({
          id: m.id,
          name: m.name,
          source: 'preset',
          meta: m,
        });
      }
    }

    for (const id of enabledList) {
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const meta = lookupModelMetadata(id, preset?.id ?? provider.presetId);
      customRows.push({
        id,
        name: meta?.name ?? id,
        source: 'custom',
        meta,
      });
    }

    const q = search.trim().toLowerCase();
    const matchesFilters = (row: MergedModelRow): boolean => {
      if (capFilter === 'enabled' && !enabledSet.has(row.id)) return false;
      if (capFilter === 'vision' && !row.meta?.vision) return false;
      if (capFilter === 'reasoning' && !row.meta?.reasoning) return false;
      if (capFilter === 'tools' && !row.meta?.toolCall) return false;
      if (!q) return true;
      return (
        row.id.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q) ||
        (row.ownedBy?.toLowerCase().includes(q) ?? false)
      );
    };

    return {
      remote: remoteRows.filter(matchesFilters),
      preset: presetRows.filter(matchesFilters),
      custom: customRows.filter(matchesFilters),
    };
  }, [provider, preset, modelsDevCatalog, remoteResult, enabledList, enabledSet, search, capFilter]);

  const totalVisible =
    groupedRows.remote.length + groupedRows.preset.length + groupedRows.custom.length;

  const filterChips: Array<{ id: CapabilityFilter; label: string }> = [
    { id: 'all', label: t('ai.settings.modelFilterAll') },
    { id: 'enabled', label: t('ai.settings.modelFilterEnabled', { count: enabledList.length }) },
    { id: 'vision', label: t('ai.settings.capVision') },
    { id: 'reasoning', label: t('ai.settings.capReasoning') },
    { id: 'tools', label: t('ai.settings.capTools') },
  ];

  const handleAddCustom = () => {
    const trimmed = customId.trim();
    if (!trimmed) return;
    onAddCustomModel(trimmed);
    setCustomId('');
  };

  const handleSelectModelRow = (modelId: string) => {
    if (provider && shouldPromoteToggledModelToDefault(provider, modelId)) {
      onSetDefaultModel(modelId);
      return;
    }
    onToggleModel(modelId);
  };

  const renderModelRow = (row: MergedModelRow) => {
    if (!provider) return null;
    const isEnabled = enabledSet.has(row.id);
    const isDefault = provider.model.trim() === row.id;
    const ctxBadge = formatContextWindow(row.meta?.contextWindow);

    return (
      <Command.Item
        key={`${row.source}:${row.id}`}
        value={`${row.id} ${row.name}`}
        onSelect={() => handleSelectModelRow(row.id)}
        className={clsx(
          'flex min-h-[54px] cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors',
          isDefault
            ? 'border-accent/50 bg-accent/8'
            : isEnabled
              ? 'border-border/80 bg-bg-primary/70 hover:bg-bg-hover'
              : 'border-transparent hover:bg-bg-hover data-[selected=true]:bg-bg-hover',
        )}
      >
        {/* Selection checkmark */}
        <span
          aria-hidden="true"
          className={clsx(
            'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors',
            isEnabled
              ? 'border-transparent accent-action'
              : 'border-border-strong bg-bg-primary',
          )}
        >
          {isEnabled && <Check className="h-3.5 w-3.5" />}
        </span>

        {/* Brand icon */}
        <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-tertiary/70">
          <AiModelBadgeIcon modelId={row.id} fallbackIcon={providerIcon} size={16} />
        </span>

        {/* Name + ID + Badges */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium text-text-primary">{row.name}</span>
            {ctxBadge && (
              <span className="rounded-full bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                {ctxBadge}
              </span>
            )}
            {row.meta?.vision && (
              <span
                title={t('ai.settings.capVision')}
                className="inline-flex items-center gap-0.5 rounded-full bg-accent/12 px-1.5 py-0.5 text-[11px] font-medium text-accent"
              >
                <Eye className="h-3 w-3" />
                <span className="hidden sm:inline">{t('ai.settings.capVision')}</span>
              </span>
            )}
            {row.meta?.reasoning && (
              <span
                title={t('ai.settings.capReasoning')}
                className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              >
                <Brain className="h-3 w-3" />
                <span className="hidden sm:inline">{t('ai.settings.capReasoning')}</span>
              </span>
            )}
            {row.meta?.toolCall && (
              <span
                title={t('ai.settings.capTools')}
                className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
              >
                <Wrench className="h-3 w-3" />
                <span className="hidden sm:inline">{t('ai.settings.capTools')}</span>
              </span>
            )}
          </div>
          {row.name !== row.id && (
            <p className="mt-0.5 truncate font-mono text-[11px] text-text-muted">{row.id}</p>
          )}
        </div>

        {/* Set as Default action */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSetDefaultModel(row.id);
          }}
          aria-pressed={isDefault}
          aria-label={t('ai.settings.setAsDefaultModel')}
          className={clsx(
            'inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors',
            isDefault
              ? 'accent-action'
              : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
          )}
        >
          <Star className={clsx('h-3 w-3', isDefault && 'fill-current')} />
          <span>{isDefault ? t('ai.settings.defaultBadge') : t('ai.settings.setDefaultShort')}</span>
        </button>
      </Command.Item>
    );
  };

  return (
    <ModalDialog
      open={open && provider !== null}
      onClose={onClose}
      ariaLabel={t('ai.settings.manageModelsTitle')}
      mobileVariant="sheet"
      initialFocusRef={searchInputRef}
      panelClassName="max-w-2xl"
      data-testid="ai-model-picker-modal"
    >
      {provider && (
        <>
          {/* Header */}
          <ModalHeader
            icon={<AiProviderBadgeIcon provider={provider} size="sm" />}
            iconClassName="bg-transparent"
            title={t('ai.settings.manageModelsTitle')}
            subtitle={`${provider.name || t('ai.settings.unnamedProvider')} · ${t('ai.settings.enabledModelCount', { count: enabledList.length })}`}
            onClose={onClose}
            closeLabel={t('translation:common.cancel')}
          />

          <Command shouldFilter={false} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Search + Fetch Remote + Filter chips */}
            <div className="shrink-0 space-y-2.5 border-b border-border bg-bg-secondary/60 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
                    aria-hidden="true"
                  />
                  <Command.Input
                    ref={searchInputRef}
                    value={search}
                    onValueChange={setSearch}
                    placeholder={t('ai.settings.searchModelPlaceholder')}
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
                <button
                  type="button"
                  disabled={fetchingRemote}
                  onClick={onFetchRemote}
                  className={settingsSecondaryButtonClass}
                >
                  {fetchingRemote ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {fetchingRemote
                      ? t('ai.settings.fetchingModels')
                      : t('ai.settings.fetchModels')}
                  </span>
                </button>
              </div>

              {/* Remote fetch status */}
              {remoteResult && (
                <div
                  role={remoteResult.ok ? 'status' : 'alert'}
                  className={clsx(
                    'flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs',
                    remoteResult.ok
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                      : 'border-error/30 bg-error/10 text-error',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {remoteResult.ok ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                    ) : (
                      <AlertCircle className="h-4 w-4 shrink-0" />
                    )}
                    <span className="truncate">
                      {remoteResult.ok
                        ? t('ai.settings.fetchModelsSuccess', {
                            count: remoteResult.models.length,
                            ms: remoteResult.durationMs,
                          })
                        : remoteResult.message}
                    </span>
                  </div>
                  {!remoteResult.ok && (
                    <button
                      type="button"
                      disabled={fetchingRemote}
                      onClick={onFetchRemote}
                      className="shrink-0 rounded-lg border border-error/40 px-2 py-0.5 text-[11px] font-medium hover:bg-error/10"
                    >
                      {t('ai.settings.retryFetch')}
                    </button>
                  )}
                </div>
              )}

              {/* Capability Filter Pills */}
              <div
                role="tablist"
                aria-label={t('ai.settings.modelFilterAria')}
                className="fgaa-no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5"
              >
                {filterChips.map((chip) => {
                  const active = capFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setCapFilter(chip.id)}
                      className={clsx(
                        'shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
                        active
                          ? 'accent-action'
                          : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Model Groups */}
            <Command.List className="min-h-0 flex-1 overflow-y-auto p-3 space-y-3">
              {totalVisible === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs text-text-secondary">
                  <Sparkles className="h-5 w-5 text-text-muted" />
                  <p>{t('ai.settings.modelNoMatches')}</p>
                  {search.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        onAddCustomModel(search.trim());
                        setSearch('');
                      }}
                      className={settingsSecondaryButtonClass}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t('ai.settings.addSearchedAsCustom', { model: search.trim() })}</span>
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {groupedRows.remote.length > 0 && (
                    <Command.Group
                      heading={
                        <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                          {t('ai.settings.remoteModelsGroup', { count: groupedRows.remote.length })}
                        </div>
                      }
                      className="space-y-1"
                    >
                      {groupedRows.remote.map(renderModelRow)}
                    </Command.Group>
                  )}

                  {groupedRows.preset.length > 0 && (
                    <Command.Group
                      heading={
                        <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                          {t('ai.settings.presetModelsGroup', {
                            provider: preset?.name ?? t('ai.settings.builtinPresetFallback'),
                          })}
                        </div>
                      }
                      className="space-y-1"
                    >
                      {groupedRows.preset.map(renderModelRow)}
                    </Command.Group>
                  )}

                  {groupedRows.custom.length > 0 && (
                    <Command.Group
                      heading={
                        <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                          {t('ai.settings.customModelsGroup')}
                        </div>
                      }
                      className="space-y-1"
                    >
                      {groupedRows.custom.map(renderModelRow)}
                    </Command.Group>
                  )}
                </>
              )}
            </Command.List>
          </Command>

          {/* Footer: Add Custom Model ID + Done */}
          <ModalFooter className="flex-wrap">
            <input
              type="text"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddCustom();
                }
              }}
              placeholder={t('ai.settings.customModelPlaceholder')}
              aria-label={t('ai.settings.customModelPlaceholder')}
              className={`${settingsInputClass} min-w-[180px] flex-1 font-mono text-xs`}
            />
            <button
              type="button"
              disabled={!customId.trim()}
              onClick={handleAddCustom}
              className={settingsSecondaryButtonClass}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t('ai.settings.addCustomModel')}</span>
            </button>
            <button type="button" onClick={onClose} className={settingsPrimaryButtonClass}>
              <span>{t('ai.settings.done')}</span>
            </button>
          </ModalFooter>
        </>
      )}
    </ModalDialog>
  );
}
