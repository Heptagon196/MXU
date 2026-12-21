import { useTranslation } from 'react-i18next';
import { CheckboxInput, SwitchInput } from '@/components/FormControls';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import { useAppStore } from '@/stores/appStore';
import type { SelectedTask, OptionValue } from '@/types/interface';
import { useOuterFgaServer } from './outerServer';
import {
  launcherDefaults,
  parameterBounds,
  startGameDefaultPackage,
  startGamePackagesByServer,
  taskOptionKey,
} from './taskInterface';
import { LauncherStepper } from './LauncherStepper';
import './battleLauncher.css';

export function OtherLauncher({
  instanceId,
  task,
  disabled,
}: {
  instanceId: string;
  task: SelectedTask;
  disabled: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const mode = task.taskName.slice('FGAA.'.length);
  const defaults = launcherDefaults[mode] ?? {};
  const server = useOuterFgaServer(instanceId);
  const setOption = useAppStore((s) => s.setTaskOptionValue);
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
    <>
      {['max_gold_ember_set_size', 'max_gold_ember_total_count'].map((field) => (
        <div className="fga-launch-row" key={field}>
          <span>{t(`tasks.${field}`)}</span>
          {stepper(field)}
        </div>
      ))}
    </>
  );
  const title = mode === 'StartGame' ? t('tasks.startGame') : t(`tasks.modes.${mode}`);
  const knownPackages = startGamePackagesByServer[server] ?? [];
  const defaultPkg = startGameDefaultPackage(server);
  const pkgValue = String(value('package') ?? '');
  return (
    <fieldset
      className="fga-launcher fga-other-launcher"
      disabled={disabled}
      aria-label={title}
    >
      <h3>{title}</h3>
      <hr />
      {mode === 'StartGame' && (
        <div className="space-y-2">
          <div className="fga-launch-row">
            <span>{t('tasks.server')}</span>
            <span className="text-xs font-medium text-text-secondary">
              {t(`settings.options.${server}`, { defaultValue: server })}
            </span>
          </div>
          <label className="fga-launch-server">
            {t('tasks.startGamePackage')}
            <select
              className={settingsSelectClass}
              value={knownPackages.includes(pkgValue) ? pkgValue : ''}
              onChange={(event) =>
                commit('package', { type: 'input', values: { value: event.target.value } })
              }
            >
              <option value="">
                {t('tasks.startGamePackageAuto', { pkg: defaultPkg })}
              </option>
              {knownPackages.map((pkg) => (
                <option key={pkg} value={pkg}>
                  {pkg}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {mode === 'FP' && (
        <>
          {toggle('should_fp_limit', true)}
          <div className="fga-launch-stepper-line">
            {stepper('fp_limit', !checked('should_fp_limit'))}
          </div>
        </>
      )}
      {mode === 'PresentBox' && giftBox}
      {mode === 'Lottery' && (
        <>
          {toggle('receive_embers_when_gift_box_full', true)}
          {checked('receive_embers_when_gift_box_full') && giftBox}
        </>
      )}
      {mode === 'CEBomb' && (
        <div role="radiogroup" aria-label={t('tasks.ce_bomb_target_rarity')}>
          {[1, 2].map((rarity) => (
            <label className="fga-launch-toggle" key={rarity}>
              <span>{t('tasks.ceRarity', { rarity })}</span>
              <input
                type="radio"
                name={`ce-rarity-${task.id}`}
                checked={String(value('ce_bomb_target_rarity')) === String(rarity)}
                onChange={() =>
                  commit('ce_bomb_target_rarity', {
                    type: 'input',
                    values: { value: String(rarity) },
                  })
                }
              />
            </label>
          ))}
        </div>
      )}
      {mode === 'ServantLevel' && (
        <>
          <p className="fga-launch-notice">{t('tasks.emberAutoSelect')}</p>
          <hr />
          <div className="fga-launch-ascension">
            {toggle('level_redirect_servant_ascension')}
            <div>
              {toggle('level_perform_servant_ascension')}
              <p>{t('tasks.duplicateAscension')}</p>
            </div>
          </div>
          <hr />
          <div className="fga-launch-ascension">
            {toggle('level_redirect_servant_grail')}
            <span />
          </div>
        </>
      )}
    </fieldset>
  );
}
