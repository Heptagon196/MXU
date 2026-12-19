import { useEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfigSubpage } from './ConfigSubpage';
import { bounds, globalDefaults, type GlobalKey } from './globalSettings';
import { fineTuneSpecs } from './fineTune';

export function FineTuneField({
  name,
  initialValue,
  resetVersion,
  onEdited,
}: {
  name: GlobalKey;
  initialValue: number;
  resetVersion: number;
  onEdited(nextValue?: number): void;
}) {
  const { t } = useTranslation('fgaa');
  const [value, setValue] = useState(String(initialValue));
  const [info, setInfo] = useState(false);
  const lastReset = useRef(resetVersion);
  const [min, max, step, unit] = fineTuneSpecs[name]!;
  const defaultValue = Number(globalDefaults[name]);
  const label = t(`globals.fields.${name}`);
  const change = (next: string) => {
    setValue(next);
    const parsed = Number(next);
    onEdited(next !== '' && !Number.isNaN(parsed) ? parsed : undefined);
  };
  useEffect(() => {
    if (lastReset.current !== resetVersion) {
      lastReset.current = resetVersion;
      setValue(String(defaultValue));
    }
  }, [resetVersion, defaultValue]);
  const numeric = Number(value);
  const custom = value !== '' && (numeric < min || numeric > max || numeric % step !== 0);
  return (
    <div className="fga-tune-card">
      <div className="fga-tune-heading">
        <div>
          <label htmlFor={`tune-${name}`}>{label}</label>
          <p>{t('globals.defaultValue', { value: `${defaultValue}${unit}` })}</p>
        </div>
        <button
          type="button"
          aria-label={t('globals.fieldInfo', { name: label })}
          onClick={() => setInfo(true)}
        >
          <Info size={22} />
        </button>
      </div>
      <div className="fga-tune-slider">
        <input
          type="range"
          aria-label={t('globals.fieldSlider', { name: label })}
          className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full accent-accent"
          style={{
            background: `linear-gradient(to right, var(--color-accent) ${Math.min(100, Math.max(0, ((numeric - min) / (max - min)) * 100))}%, var(--color-border) 0)`,
          }}
          min={min}
          max={max}
          step={step}
          value={Math.min(max, Math.max(min, numeric || min))}
          onChange={(event) => change(event.target.value)}
        />
        <input
          id={`tune-${name}`}
          name={name}
          type="number"
          required
          step="1"
          min={bounds(name)[0]}
          max={bounds(name)[1]}
          value={value}
          onChange={(event) => change(event.target.value)}
        />
        <span>{unit}</span>
      </div>
      {custom && <p className="fga-tune-custom">{t('globals.customTuneValue')}</p>}
      {info && (
        <ConfigSubpage compact title={label} onClose={() => setInfo(false)}>
          <div className="fga-tune-info">
            <p>{t('globals.defaultValue', { value: `${defaultValue}${unit}` })}</p>
            <p>{t(`globals.tuneHints.${name}`)}</p>
            <p>{t('globals.sliderRange', { min, max, step, unit })}</p>
            <button
              type="button"
              onClick={() => {
                change(String(defaultValue));
                setInfo(false);
              }}
            >
              {t('globals.resetField')}
            </button>
          </div>
        </ConfigSubpage>
      )}
    </div>
  );
}
