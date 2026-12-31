import { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { settingsInputClass } from '@/components/settings/SettingsPrimitives';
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
  const lastReset = useRef(resetVersion);
  const [min, max, step, unit] = fineTuneSpecs[name]!;
  const defaultValue = Number(globalDefaults[name]);
  const label = t(`globals.fields.${name}`);
  const hint = t(`globals.tuneHints.${name}`);

  const change = (next: string) => {
    setValue(next);
    const parsed = Number(next);
    onEdited(next !== '' && !Number.isNaN(parsed) ? parsed : undefined);
  };

  useEffect(() => {
    if (lastReset.current !== resetVersion) {
      lastReset.current = resetVersion;
      setValue(String(initialValue));
    }
  }, [resetVersion, initialValue]);

  const numeric = Number(value);
  const isDefault = value !== '' && !Number.isNaN(numeric) && numeric === defaultValue;
  const custom = value !== '' && (numeric < min || numeric > max || numeric % step !== 0);

  return (
    <div className="min-w-0 space-y-2.5" data-testid={`fine-tune-field-${name}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <label htmlFor={`tune-${name}`} className="text-sm font-medium text-text-primary">
              {label}
            </label>
            <span className="rounded-full bg-bg-tertiary px-2 py-0.5 font-mono text-[11px] text-text-secondary">
              {t('globals.defaultValue', { value: `${defaultValue}${unit}` })}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-text-secondary">{hint}</p>
        </div>
        <button
          type="button"
          disabled={isDefault}
          title={t('globals.resetField')}
          aria-label={t('globals.resetFieldNamed', { name: label })}
          data-testid={`fine-tune-reset-${name}`}
          onClick={() => change(String(defaultValue))}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg-primary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-4 w-4" />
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
    </div>
  );
}
