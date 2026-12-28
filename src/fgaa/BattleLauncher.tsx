import { LauncherStepper } from './LauncherStepper';
import { useTranslation } from 'react-i18next';
import { GitBranch, Layers } from 'lucide-react';
import { CheckboxInput } from '@/components/FormControls';
import { useAppStore } from '@/stores/appStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import type { SelectedTask, OptionValue } from '@/types/interface';
import { useBattleStore } from './battleStore';
import { readChaldeaConfig } from './chaldeaConfig';
import { summarizeConditionalBattle } from './conditionalBattleSummary';
import { NavigationVerificationBadge } from './navigation/NavigationVerificationBadge';
import { useNavigationCatalogStore } from './navigation/navigationCatalogStore';
import { formatQuestKey, isEntryNavigable } from './navigation/types';
import { useOuterFgaServer } from './outerServer';
import { launcherDefaults, refillResources, taskOptionKey } from './taskInterface';
import './battleLauncher.css';

export function BattleLauncher({
  instanceId,
  task,
  disabled,
}: {
  instanceId: string;
  task: SelectedTask;
  disabled: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const library = useBattleStore((s) => s.library);
  const unavailable = useBattleStore((s) => s.loading || s.blocked);
  const hideSQ = useFgaaSettingsStore((s) => s.values.hide_sq_in_ap_resources);
  const setOption = useAppStore((s) => s.setTaskOptionValue);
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
  const navSnapshot = useNavigationCatalogStore((s) => s.snapshot);
  const configs = library.entries.filter(
    (entry) =>
      !entry.data.battle_config_server ||
      String(entry.data.battle_config_server).replace(' BFGO', '') === server.replace(' BFGO', ''),
  );
  const selectedEntry = library.entries.find((entry) => entry.id === selected) ?? null;
  const selectedChaldea = selectedEntry ? readChaldeaConfig(selectedEntry.data) : null;
  const selectedQuestKey =
    selectedChaldea?.kind === 'ready' &&
    selectedChaldea.value.region &&
    selectedChaldea.value.quest?.phase
      ? formatQuestKey(
          selectedChaldea.value.region,
          selectedChaldea.value.quest.id,
          selectedChaldea.value.quest.phase,
        )
      : null;
  const selectedNavEntry =
    selectedQuestKey && navSnapshot
      ? (navSnapshot.entries.find(
          (e) => e.questKey.toUpperCase() === selectedQuestKey.toUpperCase(),
        ) ?? null)
      : null;
  const selectedNavReady = isEntryNavigable(selectedNavEntry);
  const resource = String(value('refill_resource'));
  const limits = ['runs', 'mats', 'ces'];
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
  return (
    <fieldset className="fga-launcher" disabled={disabled} aria-label={t('tasks.launcher')}>
      <div className="fga-launch-columns">
        <div className="fga-launch-configs" role="group" aria-label={t('tasks.battle_config')}>
          <p>{t('tasks.battle_config')}</p>
          {unavailable ? (
            <p>{t('tasks.configUnavailable')}</p>
          ) : (
            <>
              {!configs.length && <p>{t('tasks.chooseBattle')}</p>}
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
        <div className="fga-launch-parameters">
          <label className="fga-launch-check">
            <CheckboxInput checked={checked('navigate_quest')}
              onChange={(event) => toggle('navigate_quest', event.target.checked)} />
            {t('tasks.navigate_quest')}
          </label>
          {selectedQuestKey && (
            <div
              data-testid="battle-launcher-nav-status"
              className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-border bg-bg-primary px-2.5 py-1.5 text-[11px]"
            >
              <span className="min-w-0 truncate font-mono text-text-secondary">
                {selectedQuestKey}
                {selectedNavEntry?.name ? ` · ${selectedNavEntry.name}` : ''}
              </span>
              <NavigationVerificationBadge entry={selectedNavEntry} compact />
              {checked('navigate_quest') && !selectedNavReady && (
                <span className="w-full text-[11px] text-amber-700 dark:text-amber-300">
                  {t('nav.party.launcherMissingHint')}
                </span>
              )}
            </div>
          )}
          <div className="fga-launch-row">
            <span>{t('tasks.refill_count')}</span>
            {stepper('refill_count', disabled || resource === 'none', 0)}
          </div>
          <div
            className="fga-launch-resources"
            role="group"
            aria-label={t('tasks.refill_resource')}
          >
            {refillResources
              .filter((item) => item !== 'none' && (!hideSQ || item !== 'SQ' || resource === 'SQ'))
              .map((item) => (
                <button
                  type="button"
                  key={item}
                  aria-pressed={resource === item}
                  onClick={() => select('refill_resource', resource === item ? 'none' : item)}
                >
                  {t(`tasks.refill.${item}`)}
                </button>
              ))}
          </div>
          <label className="fga-launch-check">
            <CheckboxInput
              checked={checked('wait_for_ap_regeneration')}
              onChange={(event) => toggle('wait_for_ap_regeneration', event.target.checked)}
            />
            {t('tasks.wait_for_ap_regeneration')}
          </label>
          <hr />
          <div className="fga-launch-row">
            <span>{t('tasks.limits')}</span>
            <button
              type="button"
              className="fga-launch-reset"
              disabled={
                disabled ||
                !limits.some(
                  (kind) =>
                    checked(`should_limit_${kind}`) || String(value(`limit_${kind}`)) !== '1',
                )
              }
              onClick={() =>
                limits.forEach((kind) => {
                  toggle(`should_limit_${kind}`, false);
                  number(`limit_${kind}`, '1');
                })
              }
            >
              {t('tasks.resetLimits')}
            </button>
          </div>
          {limits.map((kind) => (
            <div className="fga-launch-row" key={kind}>
              <label className="fga-launch-check">
                <CheckboxInput
                  checked={checked(`should_limit_${kind}`)}
                  onChange={(event) => toggle(`should_limit_${kind}`, event.target.checked)}
                />
                {t(`tasks.should_limit_${kind}`)}
              </label>
              {stepper(`limit_${kind}`, disabled || !checked(`should_limit_${kind}`), 1)}
            </div>
          ))}
        </div>
      </div>
    </fieldset>
  );
}
