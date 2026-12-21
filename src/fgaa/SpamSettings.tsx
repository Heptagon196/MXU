import { formInputClass, SwitchInput } from '@/components/FormControls';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  decodeSpam,
  updateSpam,
  spamModes,
  spamTargets,
  type SpamAction,
  type SpamSlot,
} from './spamPolicy';

function ActionSettings({
  title,
  value,
  skill,
  onChanged,
}: {
  title: string;
  value: SpamAction;
  skill: boolean;
  onChanged(changes: Partial<SpamAction>): void;
}) {
  const { t } = useTranslation('fgaa');
  const [newWave, setNewWave] = useState('4');
  const number = Number(newWave);
  const waves = [...new Set([1, 2, 3, ...value.waves])].sort((a, b) => a - b);
  const choice = (
    field: 'spam' | 'target',
    label: string,
    options: readonly string[],
    prefix: string,
  ) => (
    <label className="fga-config-select-row">
      <span>{label}</span>
      <span className="fga-config-selected-value" aria-hidden="true">
        {t(`${prefix}.${value[field] ?? 'None'}`)}
        <span>▾</span>
      </span>
      <select
        aria-label={label}
        value={value[field] ?? 'None'}
        onChange={(event) => onChanged({ [field]: event.target.value })}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {t(`${prefix}.${option}`)}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="fga-spam-action" role="group" aria-label={title}>
      <div className="fga-spam-action-row">
        <span>{title}</span>
        {choice('spam', t('spam.mode'), spamModes, 'spam.modes')}
        {skill &&
          value.spam !== 'None' &&
          choice('target', t('spam.target'), spamTargets, 'spam.targets')}
      </div>
      {value.spam !== 'None' && (
        <>
          <div className="fga-spam-waves">
            <span>{t('spam.waves')}</span>
            {waves.map((wave) => (
              <label key={wave}>
                <input
                  type="checkbox"
                  aria-label={t('skill.wave', { number: wave })}
                  checked={value.waves.includes(wave)}
                  onChange={(event) =>
                    onChanged({
                      waves: event.target.checked
                        ? [...new Set([...value.waves, wave])].sort((a, b) => a - b)
                        : value.waves.filter((item) => item !== wave),
                    })
                  }
                />
                <span>{wave}</span>
              </label>
            ))}
          </div>
          <details className="fga-spam-extra">
            <summary>{t('spam.extraWaves')}</summary>
            <div>
              <input
                type="number"
                className={formInputClass}
                min={1}
                max={2147483647}
                step={1}
                aria-label={t('spam.waveNumber')}
                value={newWave}
                onChange={(event) => setNewWave(event.target.value)}
              />
              <button
                type="button"
                disabled={
                  !Number.isInteger(number) ||
                  number < 1 ||
                  number > 2147483647 ||
                  value.waves.includes(number)
                }
                onClick={() => onChanged({ waves: [...value.waves, number].sort((a, b) => a - b) })}
              >
                {t('spam.addWave')}
              </button>
            </div>
          </details>
        </>
      )}
    </div>
  );
}

export function SpamSettings({
  source,
  onChanged,
  autoChooseTarget,
  onTargetChanged,
}: {
  source?: string;
  onChanged(value: string): void;
  autoChooseTarget: boolean;
  onTargetChanged(value: boolean): void;
}) {
  const { t } = useTranslation('fgaa');
  const [slot, setSlot] = useState(0);
  let values: SpamSlot[] | null = null;
  try {
    values = decodeSpam(source);
  } catch {
    /* Preserve unsupported imports until explicit reset. */
  }
  const current = values;
  const applyPreset = (mode: string) => {
    if (!current) return;
    onChanged(
      JSON.stringify(
        current.map((servant) => ({
          ...servant,
          np: { ...servant.np, spam: mode, waves: [1, 2, 3] },
          skills: servant.skills.map((skill) => ({
            ...skill,
            spam: mode,
            target: 'Self',
            waves: [1, 2, 3],
          })),
        })),
      ),
    );
  };
  return (
    <section className="fga-spam-page">
      <label className="fga-support-switch">
        <span>
          {t('settings.auto_choose_target')}
          <small>{t('spam.hint')}</small>
        </span>
        <SwitchInput
          aria-label={t('settings.auto_choose_target')}
          checked={autoChooseTarget}
          onChange={(event) => onTargetChanged(event.target.checked)}
        />
      </label>
      {!current ? (
        <>
          <p role="alert">{t('spam.unsupported')}</p>
          <button type="button" onClick={() => onChanged(JSON.stringify(decodeSpam()))}>{t('spam.reset')}</button>
        </>
      ) : (
        <>
          <div className="fga-spam-slots">
            <span>{t('spam.servant')}</span>
            {current.map((_, i) => (
              <button
                type="button"
                key={i}
                aria-label={t('cards.slot', { number: i + 1 })}
                aria-pressed={slot === i}
                onClick={() => setSlot(i)}
              >
                {i + 1}
              </button>
            ))}
          </div>
          <section className="fga-config-card">
            <ActionSettings
              key={`${slot}:np`}
              title={t('spam.np')}
              value={current[slot].np}
              skill={false}
              onChanged={(changes) => onChanged(updateSpam(current, slot, null, changes))}
            />
          </section>
          <section className="fga-config-card">
            {current[slot].skills.map((value, i) => (
              <ActionSettings
                key={`${slot}:${i}`}
                title={t('spam.skill', { number: i + 1 })}
                value={value}
                skill
                onChanged={(changes) => onChanged(updateSpam(current, slot, i, changes))}
              />
            ))}
          </section>
          <div className="fga-spam-presets">
            <h2>{t('spam.presets')}</h2>
            <div>
              {spamModes.map((mode) => (
                <button type="button" key={mode} onClick={() => applyPreset(mode)}>
                  {t(`spam.preset.${mode}`)}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
