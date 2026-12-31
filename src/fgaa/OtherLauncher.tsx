import { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, ShieldCheck, UserSearch, X } from 'lucide-react';
import { CheckboxInput, SwitchInput } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAndroidServerStore } from '@/stores/androidServerStore';
import { useAppStore } from '@/stores/appStore';
import type { SelectedTask, OptionValue } from '@/types/interface';
import { chaldeaRegionForFga } from './chaldeaConfig';
import { queryChaldeaCatalog } from './chaldeaCatalog';
import { useOuterFgaServer } from './outerServer';
import {
  launcherDefaults,
  parameterBounds,
  resolveServantAscensionMode,
  resolveServantGrailMode,
  servantAscensionBooleans,
  servantAscensionModes,
  servantGrailBooleans,
  startGameDefaultPackage,
  startGamePackageLabelKey,
  startGamePackagesByServer,
  taskOptionKey,
  type ServantAscensionMode,
} from './taskInterface';
import { LauncherStepper } from './LauncherStepper';
import './battleLauncher.css';

const LazyCatalogPicker = lazy(() =>
  import('./CatalogPicker').then((m) => ({ default: m.CatalogPicker })),
);

const LEVEL_CAP_PRESETS = [90, 100, 120] as const;

export function OtherLauncher({
  instanceId,
  task,
  disabled,
  defaultChannelAdvancedOpen = false,
}: {
  instanceId: string;
  task: SelectedTask;
  disabled: boolean;
  defaultChannelAdvancedOpen?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const mode = task.taskName.slice('FGAA.'.length);
  const defaults = launcherDefaults[mode] ?? {};
  const server = useOuterFgaServer(instanceId);
  const chaldeaRegion = chaldeaRegionForFga(server) ?? 'cn';
  const setOption = useAppStore((s) => s.setTaskOptionValue);
  const androidSelectedPkg = useAndroidServerStore((s) => s.packageName);
  const [channelAdvancedOpen, setChannelAdvancedOpen] = useState(defaultChannelAdvancedOpen);
  const [servantPickerOpen, setServantPickerOpen] = useState(false);
  const isAndroid = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const value = (field: string) => {
    const option = task.optionValues[taskOptionKey(mode, field)];
    if (option?.type === 'select') return option.caseName;
    if (option?.type === 'switch') return option.value;
    if (option?.type === 'input') return option.values.value;
    return defaults[field] ?? '';
  };
  const commit = (field: string, next: OptionValue) => {
    if (!disabled) setOption(instanceId, task.id, taskOptionKey(mode, field), next);
  };
  const checked = (field: string) => value(field) === true;
  const toggle = (field: string, switchRole = false) => (
    <label className="fga-launch-toggle">
      <span>{t(`tasks.${field}`)}</span>
      {switchRole ? (
        <SwitchInput
          checked={checked(field)}
          onChange={(event) => commit(field, { type: 'switch', value: event.target.checked })}
        />
      ) : (
        <CheckboxInput
          checked={checked(field)}
          onChange={(event) => commit(field, { type: 'switch', value: event.target.checked })}
        />
      )}
    </label>
  );
  const stepper = (field: string, inactive = false) => {
    const [min, max] = parameterBounds(field);
    return (
      <LauncherStepper
        field={field}
        raw={String(value(field))}
        min={min}
        max={max}
        disabled={disabled || inactive}
        onChange={(next) => commit(field, { type: 'input', values: { value: next } })}
      />
    );
  };
  const giftBox = (
    <div className="space-y-2.5" data-testid="other-launcher-giftbox-embers">
      <div className="space-y-1">
        <div className="fga-launch-row">
          <span className="text-sm text-text-primary">
            {t('otherLauncher.maxGoldEmberSetSize')}
          </span>
          {stepper('max_gold_ember_set_size')}
        </div>
        <p
          data-testid="ember-set-size-hint"
          className="text-xs leading-relaxed text-text-secondary"
        >
          {t('otherLauncher.maxGoldEmberSetSizeHint')}
        </p>
      </div>
      <div className="fga-launch-row">
        <span className="text-sm text-text-primary">
          {t('otherLauncher.maxGoldEmberTotalCount')}
        </span>
        {stepper('max_gold_ember_total_count')}
      </div>
    </div>
  );
  const title = mode === 'StartGame' ? t('tasks.startGame') : t(`tasks.modes.${mode}`);
  const knownPackages = startGamePackagesByServer[server] ?? [];
  const defaultPkg = startGameDefaultPackage(server);
  const effectiveDefaultPkg =
    isAndroid && androidSelectedPkg && knownPackages.includes(androidSelectedPkg)
      ? androidSelectedPkg
      : defaultPkg;
  const pkgValue = String(value('package') ?? '');
  const hasCustomPkg = knownPackages.includes(pkgValue);
  const formatChannelLabel = (pkg: string) => {
    const key = startGamePackageLabelKey(pkg);
    if (!key) return pkg;
    const name = t(`otherLauncher.channels.${key}`, { defaultValue: pkg });
    return `${name} (${pkg})`;
  };

  // ServantLevel 3-way Ascension & Grail states
  const rawRedirectAscension = mode === 'ServantLevel' && checked('level_redirect_servant_ascension');
  const rawPerformAscension = mode === 'ServantLevel' && checked('level_perform_servant_ascension');
  const ascensionMode = resolveServantAscensionMode(rawRedirectAscension, rawPerformAscension);
  const rawRedirectGrail = mode === 'ServantLevel' && checked('level_redirect_servant_grail');
  const rawPerformGrail = mode === 'ServantLevel' && checked('level_perform_servant_grail');
  const grailMode = resolveServantGrailMode(rawRedirectGrail, rawPerformGrail);

  useEffect(() => {
    if (disabled || mode !== 'ServantLevel') return;
    if (!rawRedirectAscension && rawPerformAscension) {
      setOption(instanceId, task.id, taskOptionKey('ServantLevel', 'level_perform_servant_ascension'), {
        type: 'switch',
        value: false,
      });
    }
  }, [disabled, instanceId, mode, rawPerformAscension, rawRedirectAscension, setOption, task.id]);

  const handleSelectAscensionMode = (nextMode: ServantAscensionMode) => {
    const nextBooleans = servantAscensionBooleans(nextMode);
    commit('level_redirect_servant_ascension', {
      type: 'switch',
      value: nextBooleans.level_redirect_servant_ascension,
    });
    commit('level_perform_servant_ascension', {
      type: 'switch',
      value: nextBooleans.level_perform_servant_ascension,
    });
  };

  const handleSelectGrailMode = (nextMode: ServantAscensionMode) => {
    const nextBooleans = servantGrailBooleans(nextMode);
    commit('level_redirect_servant_grail', {
      type: 'switch',
      value: nextBooleans.level_redirect_servant_grail,
    });
    commit('level_perform_servant_grail', {
      type: 'switch',
      value: nextBooleans.level_perform_servant_grail,
    });
  };

  // Shared Chaldea Servant target helpers for FP linkage & ServantLevel
  const servantIdField = mode === 'FP' ? 'fp_target_servant_id' : 'level_target_servant_id';
  const servantNameField = mode === 'FP' ? 'fp_target_servant_name' : 'level_target_servant_name';
  const selectedServantId = Number(value(servantIdField) || 0);
  const selectedServantName = String(value(servantNameField) || '').trim();

  const handleApplyServantPick = async (ids: number[]) => {
    const nextId = ids[0] ?? 0;
    setServantPickerOpen(false);
    commit(servantIdField, { type: 'input', values: { value: String(nextId) } });
    if (nextId <= 0) {
      commit(servantNameField, { type: 'input', values: { value: '' } });
      return;
    }
    try {
      const res = await queryChaldeaCatalog({
        kind: 'servant',
        region: chaldeaRegion,
        ids: [nextId],
      });
      const entry = res.entries.find((e) => e.id === nextId);
      commit(servantNameField, {
        type: 'input',
        values: { value: entry?.name ?? `#${nextId}` },
      });
    } catch {
      commit(servantNameField, { type: 'input', values: { value: `#${nextId}` } });
    }
  };

  const handleClearServantPick = () => {
    commit(servantIdField, { type: 'input', values: { value: '0' } });
    commit(servantNameField, { type: 'input', values: { value: '' } });
  };

  const parseAutoBurnRarities = (field: string, maxStar: 3 | 4 = 3): number[] =>
    String(value(field) || '')
      .split(/[,，;\s]+/)
      .map((s) => Number(s.replace(/^★/, '').trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= maxStar)
      .filter((n, idx, arr) => arr.indexOf(n) === idx)
      .sort((a, b) => a - b);

  const toggleAutoBurnRarity = (field: string, star: number, maxStar: 3 | 4 = 3) => {
    const current = parseAutoBurnRarities(field, maxStar);
    const next = current.includes(star)
      ? current.filter((n) => n !== star)
      : [...current, star].sort((a, b) => a - b);
    commit(field, { type: 'input', values: { value: next.join(',') } });
  };

  const autoBurnCeStars = mode === 'FP' ? parseAutoBurnRarities('fp_auto_burn_ce_rarities', 3) : [];
  const autoBurnServantStars =
    mode === 'FP' ? parseAutoBurnRarities('fp_auto_burn_servant_rarities', 4) : [];
  const autoBurnExpStars =
    mode === 'FP' ? parseAutoBurnRarities('fp_auto_burn_exp_rarities', 4) : [];

  const renderAutoBurnRarityRow = (
    field: string,
    selectedStars: number[],
    stars: readonly number[],
  ) => (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs font-medium text-text-primary">{t(`tasks.${field}`)}</span>
      <div className="inline-flex items-center gap-1 rounded-xl border border-border bg-bg-tertiary p-1">
        {stars.map((star) => {
          const active = selectedStars.includes(star);
          const maxStar = (stars[stars.length - 1] ?? 3) as 3 | 4;
          return (
            <button
              key={star}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              data-testid={`${field}-star-${star}`}
              onClick={() => toggleAutoBurnRarity(field, star, maxStar)}
              className={
                active
                  ? 'accent-action min-h-[32px] rounded-lg px-2.5 py-1 text-xs font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                  : 'min-h-[32px] rounded-lg px-2.5 py-1 text-xs font-medium text-text-secondary tabular-nums transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
              }
            >
              ★{star}
            </button>
          );
        })}
      </div>
    </div>
  );

  const renderCeBombConfig = (rarityField: string, expField: string, lockField: string) => {
    const currentRarity = Number(value(rarityField) || 1);
    return (
      <div className="space-y-2.5">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-sm font-medium text-text-primary">
            {t('tasks.ce_bomb_target_rarity')}
          </span>
          <div
            role="radiogroup"
            aria-label={t('tasks.ce_bomb_target_rarity')}
            className="inline-flex items-center gap-1 rounded-xl border border-border bg-bg-tertiary p-1"
          >
            {[1, 2].map((rarity) => {
              const active = currentRarity === rarity;
              return (
                <button
                  key={rarity}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  onClick={() =>
                    commit(rarityField, {
                      type: 'input',
                      values: { value: String(rarity) },
                    })
                  }
                  className={
                    active
                      ? 'accent-action min-h-[38px] rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                      : 'min-h-[38px] rounded-lg px-3.5 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                  }
                >
                  {t('tasks.ceRarity', { rarity })}
                </button>
              );
            })}
          </div>
        </div>
        {toggle(expField, true)}
        {toggle(lockField, true)}
        <p className="flex items-start gap-1.5 text-xs leading-relaxed text-text-secondary">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span>{t('otherLauncher.ceBombSafetyHint')}</span>
        </p>
      </div>
    );
  };

  const renderTargetServantPickerRow = () => (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-text-primary">
          {t('otherLauncher.targetServantLabel')}
        </span>
        <div className="flex items-center gap-1.5">
          {selectedServantId > 0 && (
            <span className="inline-flex max-w-[200px] items-center gap-1 rounded-full bg-accent/12 px-2.5 py-1 text-xs font-semibold text-accent">
              <span className="truncate">
                {selectedServantName || `#${selectedServantId}`}
              </span>
              <button
                type="button"
                disabled={disabled}
                aria-label={t('otherLauncher.clearTargetServant')}
                onClick={handleClearServantPick}
                className="rounded-full p-0.5 hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          )}
          <button
            type="button"
            disabled={disabled}
            data-testid="pick-target-servant-button"
            onClick={() => setServantPickerOpen(true)}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-border bg-bg-primary px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:border-accent/50 hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
          >
            <UserSearch className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
            <span>
              {selectedServantId > 0
                ? t('otherLauncher.changeTargetServant')
                : t('otherLauncher.pickTargetServant')}
            </span>
          </button>
        </div>
      </div>
      <p className="text-xs leading-relaxed text-text-secondary">
        {selectedServantId > 0
          ? t('otherLauncher.targetServantSelectedHint', {
              name: selectedServantName || `#${selectedServantId}`,
              id: selectedServantId,
            })
          : t('otherLauncher.targetServantEmptyHint')}
      </p>
    </div>
  );

  const renderLevelAndGrailControls = (
    targetLevelField: string,
    activeAscMode: ServantAscensionMode,
    onAscChange: (next: ServantAscensionMode) => void,
    activeGrailMode: ServantAscensionMode,
    onGrailChange: (next: ServantAscensionMode) => void,
    maxGrailsField: string,
  ) => {
    const currentTargetLv = Number(value(targetLevelField) || 120);
    return (
      <div className="space-y-3">
        <div className="space-y-1.5">
          <div className="fga-launch-row">
            <span className="text-sm font-medium text-text-primary">
              {t('otherLauncher.targetLevelLabel')}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {LEVEL_CAP_PRESETS.map((lv) => {
                const active = currentTargetLv === lv;
                return (
                  <button
                    key={lv}
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      commit(targetLevelField, {
                        type: 'input',
                        values: { value: String(lv) },
                      })
                    }
                    className={
                      active
                        ? 'accent-action min-h-[34px] rounded-lg px-2.5 py-1 text-xs font-semibold tabular-nums transition-colors'
                        : 'min-h-[34px] rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-secondary tabular-nums transition-colors hover:bg-bg-hover hover:text-text-primary'
                    }
                  >
                    Lv.{lv}
                  </button>
                );
              })}
              {stepper(targetLevelField)}
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-sm font-medium text-text-primary">
              {t('servantAscension.label')}
            </span>
            <div
              role="radiogroup"
              aria-label={t('servantAscension.label')}
              className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-border bg-bg-tertiary p-1"
            >
              {servantAscensionModes.map((optionMode) => {
                const active = activeAscMode === optionMode;
                return (
                  <button
                    key={optionMode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled}
                    onClick={() => onAscChange(optionMode)}
                    className={
                      active
                        ? 'accent-action min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                        : 'min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                    }
                  >
                    {t(`servantAscension.modes.${optionMode}`)}
                  </button>
                );
              })}
            </div>
          </div>
          <p className="text-xs leading-relaxed text-text-secondary">
            {t(`servantAscension.hints.${activeAscMode}`)}
          </p>
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-sm font-medium text-text-primary">
              {t('servantGrail.label')}
            </span>
            <div
              role="radiogroup"
              aria-label={t('servantGrail.label')}
              className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-border bg-bg-tertiary p-1"
            >
              {servantAscensionModes.map((optionMode) => {
                const active = activeGrailMode === optionMode;
                return (
                  <button
                    key={optionMode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled}
                    onClick={() => onGrailChange(optionMode)}
                    className={
                      active
                        ? 'accent-action min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                        : 'min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                    }
                  >
                    {t(`servantGrail.modes.${optionMode}`)}
                  </button>
                );
              })}
            </div>
          </div>
          <p className="text-xs leading-relaxed text-text-secondary">
            {t(`servantGrail.hints.${activeGrailMode}`)}
          </p>
          {activeGrailMode === 'perform' && (
            <div className="fga-launch-row pt-1">
              <span className="text-xs font-medium text-text-primary">
                {t('otherLauncher.maxGrailsLabel')}
              </span>
              {stepper(maxGrailsField)}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <fieldset
      className="fga-launcher fga-other-launcher"
      disabled={disabled}
      aria-label={title}
    >
      <h3>{title}</h3>
      <hr />
      {mode === 'StartGame' && (
        <div className="space-y-3" data-testid="other-launcher-start-game">
          <div className="fga-launch-row">
            <span>{t('tasks.server')}</span>
            <span className="text-xs font-medium text-text-secondary">
              {t(`settings.options.${server}`, { defaultValue: server })}
            </span>
          </div>
          <p
            data-testid="start-game-channel-summary"
            className="text-xs leading-relaxed text-text-secondary"
          >
            {hasCustomPkg
              ? t('otherLauncher.startGameCustomActive', {
                  channel: formatChannelLabel(pkgValue),
                })
              : isAndroid
                ? t('otherLauncher.startGameAutoAndroid', {
                    channel: formatChannelLabel(effectiveDefaultPkg),
                  })
                : t('otherLauncher.startGameAutoDesktop', {
                    channel: formatChannelLabel(effectiveDefaultPkg),
                  })}
          </p>
          <div className="overflow-hidden rounded-xl border border-border bg-bg-secondary/60">
            <button
              type="button"
              data-testid="start-game-advanced-toggle"
              aria-expanded={channelAdvancedOpen}
              onClick={() => setChannelAdvancedOpen((prev) => !prev)}
              className="flex min-h-[40px] w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span className="truncate">{t('otherLauncher.startGameAdvancedToggle')}</span>
                {hasCustomPkg && (
                  <span className="inline-flex shrink-0 items-center rounded-full bg-accent/12 px-2 py-0.5 text-[11px] font-semibold text-accent">
                    {t('otherLauncher.startGameOverriddenBadge')}
                  </span>
                )}
              </span>
              {channelAdvancedOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
            </button>
            {channelAdvancedOpen && (
              <div
                data-testid="start-game-advanced-panel"
                className="border-t border-border px-3 py-2.5"
              >
                <label className="block space-y-1.5 text-xs text-text-secondary">
                  <span>{t('otherLauncher.startGameAdvancedToggle')}</span>
                  <select
                    data-testid="start-game-package-select"
                    aria-label={t('otherLauncher.startGameAdvancedToggle')}
                    className={`${settingsSelectClass} w-full`}
                    value={hasCustomPkg ? pkgValue : ''}
                    onChange={(event) =>
                      commit('package', { type: 'input', values: { value: event.target.value } })
                    }
                  >
                    <option value="">
                      {isAndroid
                        ? t('otherLauncher.startGameAutoAndroidOption', {
                            channel: formatChannelLabel(effectiveDefaultPkg),
                          })
                        : t('otherLauncher.startGameAutoOption', {
                            channel: formatChannelLabel(effectiveDefaultPkg),
                          })}
                    </option>
                    {knownPackages.map((pkg) => (
                      <option key={pkg} value={pkg}>
                        {formatChannelLabel(pkg)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </div>
        </div>
      )}
      {mode === 'ClaimMailbox' && (
        <div className="space-y-2.5" data-testid="other-launcher-claim-mailbox">
          <p className="text-xs leading-relaxed text-text-secondary">
            {t('otherLauncher.claimMailboxSummary')}
          </p>
          <div className="space-y-1.5 rounded-xl border border-border bg-bg-secondary/60 px-3 py-2.5">
            <label className="fga-launch-toggle">
              <span className="text-sm font-medium text-text-primary">
                {t('tasks.claim_exchange_tickets')}
              </span>
              <SwitchInput
                data-testid="claim-mailbox-exchange-tickets-switch"
                checked={checked('claim_exchange_tickets')}
                onChange={(event) =>
                  commit('claim_exchange_tickets', {
                    type: 'switch',
                    value: event.target.checked,
                  })
                }
              />
            </label>
            <p
              data-testid="claim-mailbox-tickets-hint"
              className="text-xs leading-relaxed text-text-secondary"
            >
              {checked('claim_exchange_tickets')
                ? t('otherLauncher.claimMailboxTicketsOnHint')
                : t('otherLauncher.claimMailboxTicketsOffHint')}
            </p>
          </div>
        </div>
      )}
      {mode === 'FP' && (
        <div className="space-y-3" data-testid="other-launcher-fp">
          {toggle('should_fp_limit', true)}
          <div className="fga-launch-stepper-line">
            {stepper('fp_limit', !checked('should_fp_limit'))}
          </div>

          <div className="space-y-2.5 rounded-xl border border-border bg-bg-secondary/60 px-3 py-2.5">
            <label className="fga-launch-toggle">
              <span className="text-sm font-medium text-text-primary">
                {t('tasks.fp_auto_ce_bomb')}
              </span>
              <SwitchInput
                data-testid="fp-auto-ce-bomb-switch"
                checked={checked('fp_auto_ce_bomb')}
                onChange={(event) => {
                  const nextOn = event.target.checked;
                  commit('fp_auto_ce_bomb', {
                    type: 'switch',
                    value: nextOn,
                  });
                  if (nextOn && !checked('fp_override_auto_burn')) {
                    commit('fp_override_auto_burn', {
                      type: 'switch',
                      value: true,
                    });
                  }
                }}
              />
            </label>
            {checked('fp_auto_ce_bomb') ? (
              <div className="border-t border-border/70 pt-2.5">
                {renderCeBombConfig(
                  'fp_ce_bomb_target_rarity',
                  'fp_ce_bomb_include_exp',
                  'fp_ce_bomb_auto_lock',
                )}
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-text-secondary">
                {t('otherLauncher.fpAutoCeBombHint')}
              </p>
            )}
          </div>

          <div className="space-y-2.5 rounded-xl border border-border bg-bg-secondary/60 px-3 py-2.5">
            <label className="fga-launch-toggle">
              <span className="text-sm font-medium text-text-primary">
                {t('tasks.fp_auto_servant_level')}
              </span>
              <SwitchInput
                data-testid="fp-auto-servant-level-switch"
                checked={checked('fp_auto_servant_level')}
                onChange={(event) => {
                  const nextOn = event.target.checked;
                  commit('fp_auto_servant_level', {
                    type: 'switch',
                    value: nextOn,
                  });
                  if (nextOn && !checked('fp_override_auto_burn')) {
                    commit('fp_override_auto_burn', {
                      type: 'switch',
                      value: true,
                    });
                  }
                }}
              />
            </label>
            {checked('fp_auto_servant_level') ? (
              <div className="space-y-3 border-t border-border/70 pt-2.5">
                {renderTargetServantPickerRow()}
                {renderLevelAndGrailControls(
                  'fp_servant_target_level',
                  (String(value('fp_servant_ascension_mode') || 'none') as ServantAscensionMode),
                  (next) => commit('fp_servant_ascension_mode', { type: 'select', caseName: next }),
                  (String(value('fp_servant_grail_mode') || 'none') as ServantAscensionMode),
                  (next) => commit('fp_servant_grail_mode', { type: 'select', caseName: next }),
                  'fp_servant_max_grails',
                )}
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-text-secondary">
                {t('otherLauncher.fpAutoServantLevelHint')}
              </p>
            )}
          </div>

          <div className="space-y-2.5 rounded-xl border border-border bg-bg-secondary/60 px-3 py-2.5">
            <label className="fga-launch-toggle">
              <span className="text-sm font-medium text-text-primary">
                {t('tasks.fp_override_auto_burn')}
              </span>
              <SwitchInput
                data-testid="fp-override-auto-burn-switch"
                checked={checked('fp_override_auto_burn')}
                onChange={(event) =>
                  commit('fp_override_auto_burn', {
                    type: 'switch',
                    value: event.target.checked,
                  })
                }
              />
            </label>
            {checked('fp_override_auto_burn') ? (
              <div
                data-testid="fp-auto-burn-override-panel"
                className="space-y-2.5 border-t border-border/70 pt-2.5"
              >
                {renderAutoBurnRarityRow('fp_auto_burn_ce_rarities', autoBurnCeStars, [1, 2, 3])}
                {renderAutoBurnRarityRow('fp_auto_burn_servant_rarities', autoBurnServantStars, [1, 2, 3, 4])}
                {renderAutoBurnRarityRow('fp_auto_burn_exp_rarities', autoBurnExpStars, [1, 2, 3, 4])}
                <p className="flex items-start gap-1.5 text-xs leading-relaxed text-text-secondary">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  <span>{t('otherLauncher.fpAutoBurnOverrideHint')}</span>
                </p>
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-text-secondary">
                {t('otherLauncher.fpAutoBurnOverrideOffHint')}
              </p>
            )}
          </div>
        </div>
      )}
      {mode === 'PresentBox' && (
        <div className="space-y-2.5">
          <p className="text-xs leading-relaxed text-text-secondary">
            {t('otherLauncher.presentBoxEmberOnlyHint')}
          </p>
          {giftBox}
        </div>
      )}
      {mode === 'Lottery' && (
        <>
          {toggle('receive_embers_when_gift_box_full', true)}
          {checked('receive_embers_when_gift_box_full') && giftBox}
        </>
      )}
      {mode === 'CEBomb' && (
        <div className="space-y-2.5" data-testid="other-launcher-ce-bomb">
          {renderCeBombConfig(
            'ce_bomb_target_rarity',
            'ce_bomb_include_exp',
            'ce_bomb_auto_lock',
          )}
        </div>
      )}
      {mode === 'ServantLevel' && (
        <div className="space-y-3" data-testid="other-launcher-servant-level">
          <p className="fga-launch-notice">{t('tasks.emberAutoSelect')}</p>
          <div className="rounded-xl border border-border bg-bg-secondary/60 px-3 py-2.5">
            {renderTargetServantPickerRow()}
          </div>
          {renderLevelAndGrailControls(
            'level_target_level',
            ascensionMode,
            handleSelectAscensionMode,
            grailMode,
            handleSelectGrailMode,
            'level_max_grails',
          )}
        </div>
      )}

      {servantPickerOpen && (
        <Suspense fallback={null}>
          <LazyCatalogPicker
            kind="servant"
            region={chaldeaRegion}
            selected={selectedServantId > 0 ? [selectedServantId] : []}
            multiple={false}
            onClose={() => setServantPickerOpen(false)}
            onApply={(ids) => {
              void handleApplyServantPick(ids);
            }}
          />
        </Suspense>
      )}
    </fieldset>
  );
}
