import { useEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  settingsInputClass,
  settingsSecondaryButtonClass,
} from '@/components/settings/SettingsPrimitives';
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
    <div className="min-w-0 space-y-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <label htmlFor={`tune-${name}`} className="block text-sm font-medium text-text-primary">
            {label}
          </label>
          <p className="mt-0.5 text-xs text-text-secondary">
            {t('globals.defaultValue', { value: `${defaultValue}${unit}` })}
          </p>
        </div>
        <button
          type="button"
          aria-label={t('globals.fieldInfo', { name: label })}
          onClick={() => setInfo(true)}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <Info className="h-4 w-4" />
        </button>
      </div>

      <div className="flex min-w-0 items-center gap-3">
        <input
          type="range"
          aria-label={t('globals.fieldSlider', { name: label })}
          className="h-1.5 min-w-0 flex-1 cursor-pointer appearance-none rounded-full accent-accent"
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
          className={`${settingsInputClass} !w-24 shrink-0 text-right font-mono`}
        />
        {unit && <span className="shrink-0 text-xs text-text-secondary">{unit}</span>}
      </div>

      {custom && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          {t('globals.customTuneValue')}
        </p>
      )}

      {info && (
        <ConfigSubpage compact title={label} onClose={() => setInfo(false)}>
          <div className="space-y-3 p-1 text-sm text-text-primary">
            <p className="text-xs text-text-secondary">
              {t('globals.defaultValue', { value: `${defaultValue}${unit}` })}
            </p>
            <p className="leading-relaxed">{t(`globals.tuneHints.${name}`)}</p>
            <p className="text-xs text-text-secondary">
              {t('globals.sliderRange', { min, max, step, unit })}
            </p>
            <button
              type="button"
              className={settingsSecondaryButtonClass}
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
