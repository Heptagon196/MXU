import { useTranslation } from 'react-i18next';
import { formInputClass } from '@/components/FormControls';

export function LauncherStepper({
  field,
  raw,
  min,
  max,
  disabled,
  onChange,
}: {
  field: string;
  raw: string;
  min: number;
  max: number;
  disabled: boolean;
  onChange(value: string): void;
}) {
  const { t } = useTranslation('fgaa');
  const numeric = Number(raw);
  const valid = /^\d+$/.test(raw) && numeric >= min && numeric <= max;
  return (
    <div className="fga-launch-stepper">
      <button
        type="button"
        disabled={disabled || !valid || numeric <= min}
        aria-label={t('tasks.decrease', { name: t(`tasks.${field}`) })}
        onClick={() => onChange(String(numeric - 1))}
      >
        −
      </button>
      <input
        type="number"
        className={formInputClass}
        min={min}
        max={max}
        step={1}
        value={raw}
        disabled={disabled}
        aria-label={t(`tasks.${field}`)}
        aria-invalid={!valid}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        type="button"
        disabled={disabled || !valid || numeric >= max}
        aria-label={t('tasks.increase', { name: t(`tasks.${field}`) })}
        onClick={() => onChange(String(numeric + 1))}
      >
        +
      </button>
      {!valid && <span role="alert">{t('tasks.invalidNumber')}</span>}
    </div>
  );
}
