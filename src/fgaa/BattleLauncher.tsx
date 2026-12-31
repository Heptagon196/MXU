import { useEffect, useState } from 'react';
import { LauncherStepper } from './LauncherStepper';
import { useTranslation } from 'react-i18next';
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Layers,
  Swords,
} from 'lucide-react';
import { CheckboxInput } from '@/components/FormControls';
import { useAppStore } from '@/stores/appStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import type { SelectedTask, OptionValue } from '@/types/interface';
import { useBattleStore } from './battleStore';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import { readChaldeaConfig } from './chaldeaConfig';
import { summarizeConditionalBattle } from './conditionalBattleSummary';
import { useOuterFgaServer } from './outerServer';
import { useShellNavigationStore } from './shellNavigationStore';
import {
  launcherDefaults,
  normalizeEffectiveRefillResource,
  refillResources,
  resolveRefillCountChange,
  resolveRefillResourceSelection,
  taskOptionKey,
} from './taskInterface';
import './battleLauncher.css';

const REFILL_COUNT_PRESETS = [1, 5, 10] as const;
const RUN_LIMIT_PRESETS = [3, 10, 30] as const;

export function BattleLauncher({
  instanceId,
  task,
  disabled,
  defaultMoreOptionsOpen = false,
}: {
  instanceId: string;
  task: SelectedTask;
  disabled: boolean;
  defaultMoreOptionsOpen?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const library = useBattleStore((s) => s.library);
  const unavailable = useBattleStore((s) => s.loading || s.blocked);
  const hideSQ = useFgaaSettingsStore((s) => s.values.hide_sq_in_ap_resources);
  const setOption = useAppStore((s) => s.setTaskOptionValue);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(defaultMoreOptionsOpen);
  const [questCatalogEntry, setQuestCatalogEntry] = useState<CatalogEntry | null>(null);
  const value = (field: string): string | boolean => {
    const option = task.optionValues[taskOptionKey('Battle', field)];
    if (option?.type === 'select') return option.caseName;
    if (option?.type === 'switch') return option.value;
    if (option?.type === 'input') return option.values.value;
    return field === 'server' ? 'Cn' : String(launcherDefaults.Battle[field] ?? '');
  };
  const checked = (field: string) => value(field) === true;
  const commit = (field: string, next: OptionValue) => {
    if (!disabled) setOption(instanceId, task.id, taskOptionKey('Battle', field), next);
  };
  const select = (field: string, next: string) => commit(field, { type: 'select', caseName: next });
  const toggle = (field: string, next: boolean) => commit(field, { type: 'switch', value: next });
  const number = (field: string, next: string) =>
    commit(field, { type: 'input', values: { value: next } });
  const server = useOuterFgaServer(instanceId);
  const selected = String(value('battle_config'));
  const configs = library.entries.filter(
    (entry) =>
      !entry.data.battle_config_server ||
      String(entry.data.battle_config_server).replace(' BFGO', '') === server.replace(' BFGO', ''),
  );
  const selectedEntry = library.entries.find((entry) => entry.id === selected) ?? null;
  const selectedChaldea = selectedEntry ? readChaldeaConfig(selectedEntry.data) : null;
  const selectedQuestRegion =
    selectedChaldea?.kind === 'ready' ? (selectedChaldea.value.region ?? null) : null;
  const selectedQuestId =
    selectedChaldea?.kind === 'ready' ? (selectedChaldea.value.quest?.id ?? null) : null;
  const selectedQuestPhase =
    selectedChaldea?.kind === 'ready' ? (selectedChaldea.value.quest?.phase ?? null) : null;
  const selectedQuestKey =
    selectedQuestRegion && selectedQuestId && selectedQuestPhase
      ? `${selectedQuestRegion.toUpperCase()}/${selectedQuestId}/${selectedQuestPhase}`
      : null;
  useEffect(() => {
    setQuestCatalogEntry(null);
    if (!selectedQuestId || !selectedQuestRegion) return;
    const controller = new AbortController();
    void queryChaldeaCatalog(
      { kind: 'quest', region: selectedQuestRegion, ids: [selectedQuestId], limit: 1 },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) {
          setQuestCatalogEntry(
            result.entries.find((item) => item.id === selectedQuestId) ?? null,
          );
        }
      })
      .catch(() => {
        // Fallback to localized quest number.
      });
    return () => controller.abort();
  }, [selectedQuestId, selectedQuestRegion]);
  const resolvedQuestName =
    questCatalogEntry?.name ||
    (selectedQuestId ? t('battleLauncher.questFallback', { id: selectedQuestId }) : '');
  const resolvedQuestDisplay =
    selectedQuestKey && selectedQuestPhase
      ? t('battleLauncher.questNameWithPhase', {
          name: resolvedQuestName,
          phase: selectedQuestPhase,
        })
      : resolvedQuestName;

  const rawResource = String(value('refill_resource'));
  const rawRefillCount = String(value('refill_count'));
  const resource = normalizeEffectiveRefillResource(rawResource, rawRefillCount);
  const displayedRefillCount =
    resource === 'none' && rawResource !== 'none' ? '0' : rawRefillCount;
  useEffect(() => {
    if (disabled) return;
    if (rawResource !== 'none' && resource === 'none') {
      setOption(instanceId, task.id, taskOptionKey('Battle', 'refill_count'), {
        type: 'input',
        values: { value: '0' },
      });
      setOption(instanceId, task.id, taskOptionKey('Battle', 'refill_resource'), {
        type: 'select',
        caseName: 'none',
      });
    }
  }, [disabled, instanceId, rawResource, resource, setOption, task.id]);
  const handleSelectRefillResource = (item: string) => {
    const target = item === 'none' ? 'none' : resource === item ? 'none' : item;
    const next = resolveRefillResourceSelection(
      resource,
      target,
      rawRefillCount,
      task.fgaaRefillCounts,
    );
    select('refill_resource', next.refill_resource);
    number('refill_count', next.refill_count);
  };
  const handleChangeRefillCount = (nextRaw: string) => {
    const next = resolveRefillCountChange(resource, nextRaw);
    number('refill_count', next.refill_count);
    if (next.resourceChanged) {
      select('refill_resource', next.refill_resource);
    }
  };
  const allLimitKinds = ['runs', 'mats', 'ces'] as const;
  const secondaryLimitKinds = ['mats', 'ces'] as const;
  const shouldLimitRuns = checked('should_limit_runs');
  const currentRunLimit = String(value('limit_runs'));
  const activeMoreCount =
    Number(checked('wait_for_ap_regeneration')) +
    Number(checked('should_limit_mats')) +
    Number(checked('should_limit_ces')) +
    Number(checked('navigate_quest'));
  const hasAnyLimits = allLimitKinds.some(
    (kind) => checked(`should_limit_${kind}`) || String(value(`limit_${kind}`)) !== '1',
  );
  const stepper = (field: string, inactive: boolean, min: number) => (
    <LauncherStepper
      field={field}
      raw={String(value(field))}
      min={min}
      max={999}
      disabled={inactive}
      onChange={(next) => number(field, next)}
    />
  );
  const visibleRefillResources = refillResources.filter(
    (item) => !hideSQ || item !== 'SQ' || resource === 'SQ',
  );
  const pillClass = (active: boolean) =>
    active
      ? 'accent-action inline-flex min-h-[36px] sm:min-h-[32px] items-center justify-center rounded-full px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
      : 'inline-flex min-h-[36px] sm:min-h-[32px] items-center justify-center rounded-full border border-border bg-bg-primary px-3 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

  return (
    <fieldset className="fga-launcher" disabled={disabled} aria-label={t('tasks.launcher')}>
      <div className="fga-launch-columns">
        <div className="fga-launch-configs" role="group" aria-label={t('tasks.battle_config')}>
          <p>{t('tasks.battle_config')}</p>
          {unavailable ? (
            <p>{t('tasks.configUnavailable')}</p>
          ) : (
            <>
              {!configs.length && (
                <div
                  data-testid="battle-launcher-empty-state"
                  className="space-y-2.5 rounded-xl border border-dashed border-border bg-bg-primary/70 p-3"
                >
                  <p className="mb-0 text-xs leading-relaxed text-text-secondary">
                    {t('battleLauncherEmpty.hint')}
                  </p>
                  <button
                    type="button"
                    data-testid="battle-launcher-go-to-library"
                    onClick={() => useShellNavigationStore.getState().setPage('battle')}
                    className="accent-action min-h-[40px] text-xs font-medium transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <Swords className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{t('battleLauncherEmpty.goToLibrary')}</span>
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  </button>
                </div>
              )}
              {selected && !configs.some((entry) => entry.id === selected) && (
                <p role="alert">
                  {t('tasks.configUnavailable')}:{' '}
                  {(library.entries.find((entry) => entry.id === selected)?.data
                    .autoskill_name as string) || selected}
                </p>
              )}
              {configs.map((entry) => {
                const cond = summarizeConditionalBattle(entry.data);
                const hasCondTurns = cond.state === 'ready' && cond.turnCount > 0;
                const CondBadgeIcon = !cond.hasFlowControl && cond.hasCardPick ? Layers : GitBranch;
                return (
                  <button
                    type="button"
                    key={entry.id}
                    aria-pressed={selected === entry.id}
                    onClick={() => select('battle_config', entry.id)}
                  >
                    <span className="fga-launch-config-name">
                      {String(entry.data.autoskill_name || entry.id)}
                    </span>
                    {hasCondTurns && (
                      <span className="fga-launch-cond-pill">
                        <CondBadgeIcon size={11} className="shrink-0" aria-hidden="true" />
                        <span>{t('conditionalBattle.badgeTurns', { count: cond.turnCount })}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </>
          )}
        </div>
        <div className="fga-launch-parameters space-y-3 min-w-0">
          {/* 1. Refill Resource First (including "None"), then Count + 1/5/10 presets when active */}
          <div className="space-y-2" data-testid="battle-refill-section">
            <div className="text-xs font-medium text-text-secondary">
              {t('tasks.refill_resource')}
            </div>
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label={t('tasks.refill_resource')}
            >
              {visibleRefillResources.map((item) => (
                <button
                  type="button"
                  key={item}
                  data-testid={`battle-refill-resource-${item}`}
                  aria-pressed={resource === item}
                  onClick={() => handleSelectRefillResource(item)}
                  className={pillClass(resource === item)}
                >
                  {t(`tasks.refill.${item}`)}
                </button>
              ))}
            </div>

            {resource !== 'none' && (
              <div
                data-testid="battle-refill-count-section"
                className="space-y-2 rounded-xl border border-border bg-bg-primary/70 px-3 py-2"
              >
                <div className="fga-launch-row min-h-[38px]!">
                  <span className="text-xs font-medium text-text-primary">
                    {t('tasks.refill_count')}
                  </span>
                  <LauncherStepper
                    field="refill_count"
                    raw={displayedRefillCount}
                    min={0}
                    max={999}
                    disabled={disabled}
                    onChange={handleChangeRefillCount}
                  />
                </div>
                <div
                  role="group"
                  aria-label={t('battleLauncher.refillPresetsAria')}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {REFILL_COUNT_PRESETS.map((preset) => {
                    const active = displayedRefillCount === String(preset);
                    return (
                      <button
                        key={preset}
                        type="button"
                        data-testid={`battle-refill-preset-${preset}`}
                        aria-pressed={active}
                        onClick={() => handleChangeRefillCount(String(preset))}
                        className={pillClass(active)}
                      >
                        <span className="font-mono tabular-nums">
                          {t('battleLauncher.refillPresetValue', { count: preset })}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <hr />

          {/* 2. Run Limit with quick presets: Unlimited / 3 / 10 / 30 */}
          <div className="space-y-2" data-testid="battle-runs-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="fga-launch-check min-h-[36px]!">
                <CheckboxInput
                  checked={shouldLimitRuns}
                  onChange={(event) => toggle('should_limit_runs', event.target.checked)}
                />
                <span className="text-xs font-medium text-text-primary">
                  {t('tasks.should_limit_runs')}
                </span>
              </label>
              {shouldLimitRuns && stepper('limit_runs', disabled, 1)}
            </div>
            <div
              role="group"
              aria-label={t('battleLauncher.runLimitPresetsAria')}
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                data-testid="battle-runs-preset-unlimited"
                aria-pressed={!shouldLimitRuns}
                onClick={() => toggle('should_limit_runs', false)}
                className={pillClass(!shouldLimitRuns)}
              >
                {t('battleLauncher.unlimitedRuns')}
              </button>
              {RUN_LIMIT_PRESETS.map((preset) => {
                const active = shouldLimitRuns && currentRunLimit === String(preset);
                return (
                  <button
                    key={preset}
                    type="button"
                    data-testid={`battle-runs-preset-${preset}`}
                    aria-pressed={active}
                    onClick={() => {
                      toggle('should_limit_runs', true);
                      number('limit_runs', String(preset));
                    }}
                    className={pillClass(active)}
                  >
                    <span className="font-mono tabular-nums">
                      {t('battleLauncher.runsPresetValue', { count: preset })}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <hr />

          {/* 3. Collapsible "More stop & navigation options" (collapsed by default with active badge) */}
          <div
            data-testid="battle-more-options-section"
            className="overflow-hidden rounded-xl border border-border bg-bg-secondary/60"
          >
            <button
              type="button"
              data-testid="battle-more-options-toggle"
              aria-expanded={moreOptionsOpen}
              onClick={() => setMoreOptionsOpen((prev) => !prev)}
              className="flex min-h-[40px] w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span className="truncate">{t('battleLauncher.moreOptionsTitle')}</span>
                {activeMoreCount > 0 && (
                  <span
                    data-testid="battle-more-options-badge"
                    className="inline-flex shrink-0 items-center rounded-full bg-accent/12 px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-accent"
                  >
                    {t('battleLauncher.moreOptionsActiveCount', { count: activeMoreCount })}
                  </span>
                )}
              </span>
              {moreOptionsOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
            </button>

            {moreOptionsOpen && (
              <div
                data-testid="battle-more-options-panel"
                className="space-y-2 border-t border-border px-3 py-2.5"
              >
                <label className="fga-launch-check min-h-[38px]!">
                  <CheckboxInput
                    checked={checked('wait_for_ap_regeneration')}
                    onChange={(event) => toggle('wait_for_ap_regeneration', event.target.checked)}
                  />
                  <span className="text-xs text-text-primary">
                    {t('tasks.wait_for_ap_regeneration')}
                  </span>
                </label>

                {secondaryLimitKinds.map((kind) => (
                  <div className="fga-launch-row min-h-[38px]!" key={kind}>
                    <label className="fga-launch-check min-h-[38px]!">
                      <CheckboxInput
                        checked={checked(`should_limit_${kind}`)}
                        onChange={(event) => toggle(`should_limit_${kind}`, event.target.checked)}
                      />
                      <span className="text-xs text-text-primary">
                        {t(`tasks.should_limit_${kind}`)}
                      </span>
                    </label>
                    {stepper(`limit_${kind}`, disabled || !checked(`should_limit_${kind}`), 1)}
                  </div>
                ))}

                <div className="space-y-1.5">
                  <label className="fga-launch-check min-h-[38px]!">
                    <CheckboxInput
                      checked={checked('navigate_quest')}
                      onChange={(event) => toggle('navigate_quest', event.target.checked)}
                    />
                    <span className="text-xs text-text-primary">{t('tasks.navigate_quest')}</span>
                  </label>
                  {selectedQuestKey && (
                    <div
                      data-testid="battle-launcher-nav-status"
                      className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-border bg-bg-primary px-2.5 py-1.5 text-[11px]"
                    >
                      <span
                        data-testid="battle-launcher-quest-label"
                        title={selectedQuestKey}
                        className="min-w-0 truncate font-medium text-text-primary"
                      >
                        {resolvedQuestDisplay}
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    className="fga-launch-reset text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                    disabled={disabled || !hasAnyLimits}
                    onClick={() =>
                      allLimitKinds.forEach((kind) => {
                        toggle(`should_limit_${kind}`, false);
                        number(`limit_${kind}`, '1');
                      })
                    }
                  >
                    {t('tasks.resetLimits')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </fieldset>
  );
}
