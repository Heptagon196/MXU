import { LauncherStepper } from './LauncherStepper';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { useFgaaSettingsStore } from '@/stores/fgaaSettingsStore';
import type { SelectedTask, OptionValue } from '@/types/interface';
import { useBattleStore } from './battleStore';
import { launcherDefaults, refillResources, taskOptionKey, taskServers } from './taskInterface';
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
  const server = String(value('server'));
  const selected = String(value('battle_config'));
  const configs = library.entries.filter(
    (entry) =>
      !entry.data.battle_config_server ||
      String(entry.data.battle_config_server).replace(' BFGO', '') === server.replace(' BFGO', ''),
  );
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
      <label className="fga-launch-server">
        {t('tasks.server')}
        <select value={server} onChange={(event) => select('server', event.target.value)}>
          {!taskServers.includes(server) && <option value={server}>{server}</option>}
          {taskServers.map((item) => (
            <option key={item} value={item}>
              {t(`settings.options.${item}`)}
            </option>
          ))}
        </select>
      </label>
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
              {configs.map((entry) => (
                <button
                  type="button"
                  key={entry.id}
                  aria-pressed={selected === entry.id}
                  onClick={() => select('battle_config', entry.id)}
                >
                  {String(entry.data.autoskill_name || entry.id)}
                </button>
              ))}
            </>
          )}
        </div>
        <div className="fga-launch-parameters">
          <label className="fga-launch-check">
            <input type="checkbox" checked={checked('navigate_quest')}
              onChange={(event) => toggle('navigate_quest', event.target.checked)} />
            {t('tasks.navigate_quest')}
          </label>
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
            <input
              type="checkbox"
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
                <input
                  type="checkbox"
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
