import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus, X } from 'lucide-react';

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/**
 * Segmented pill selector for non-numeric discrete choices (MLB, Grand Servant, etc.).
 */
export function FormationChoicePills<T extends string>({
  label,
  value,
  options,
  disabled = false,
  compact = false,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly ChoiceOption<T>[];
  disabled?: boolean;
  compact?: boolean;
  onChange(value: T): void;
}) {
  return (
    <div className={`formation-touch-field ${compact ? 'is-compact' : ''}`}>
      <span className="formation-touch-label">{label}</span>
      <div
        className="formation-pills-row"
        role="group"
        aria-label={label}
        data-value={value}
      >
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className="formation-choice-pill"
            disabled={disabled || opt.disabled}
            aria-pressed={value === opt.value}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Tactile zero-keyboard slider control.
 * - Uses native <input type="range"> so Android never pops the system IME.
 * - For larger numeric ranges (e.g. Servant Lv 1–120, CE Lv 1–100, Fou 0–2000),
 *   enable `showStepper` to flank the track with fine-tune − / + buttons.
 */
export function FormationSliderControl({
  label,
  value,
  min,
  max,
  step = 1,
  fineStep,
  nullable = true,
  disabled = false,
  showStepper = false,
  inline = false,
  compact = false,
  placeholder,
  valuePrefix = '',
  onChange,
}: {
  label: string;
  value: number | null | undefined;
  min: number;
  max: number;
  step?: number;
  fineStep?: number;
  nullable?: boolean;
  disabled?: boolean;
  showStepper?: boolean;
  inline?: boolean;
  compact?: boolean;
  placeholder?: string;
  valuePrefix?: string;
  onChange(value: number | null): void;
}) {
  const { t } = useTranslation('fgaa');
  const current = value ?? null;
  const emptyText = placeholder ?? '—';
  const nudgeStep = fineStep ?? step;
  const span = Math.max(1, max - min);
  const clamped = current === null ? min : Math.max(min, Math.min(max, current));
  const pct = current === null ? 0 : ((clamped - min) / span) * 100;

  const adjust = (delta: number) => {
    if (disabled) return;
    if (current === null) {
      onChange(delta > 0 ? Math.min(max, min === 0 ? nudgeStep : min) : max);
      return;
    }
    const next = current + delta;
    if (next < min) {
      onChange(nullable ? null : min);
      return;
    }
    onChange(Math.max(min, Math.min(max, next)));
  };

  return (
    <div
      className={`formation-slider-field ${inline ? 'is-inline' : ''} ${compact ? 'is-compact' : ''}`}
      data-empty={current === null}
      data-disabled={disabled || undefined}
    >
      <div className="formation-slider-head">
        <span className="formation-touch-label">{label}</span>
        <span className="formation-slider-readout" data-empty={current === null}>
          <span>{current === null ? emptyText : `${valuePrefix}${current}`}</span>
          {nullable && current !== null && !disabled && (
            <button
              type="button"
              className="formation-slider-clear"
              aria-label={`${label} ${t('formation.numpad.clear')}`}
              onClick={() => onChange(null)}
            >
              <X size={10} />
            </button>
          )}
        </span>
      </div>

      <div className="formation-slider-row">
        {showStepper && (
          <button
            type="button"
            className="formation-slider-step"
            disabled={disabled || (!nullable && current !== null && current <= min)}
            aria-label={`${label} ${t('formation.numpad.decrease')}`}
            onClick={() => adjust(-nudgeStep)}
          >
            <Minus size={12} />
          </button>
        )}

        <input
          type="range"
          className="formation-range"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          value={clamped}
          data-empty={current === null}
          style={{ '--slider-pct': `${pct}%` } as CSSProperties}
          onClick={(e) => {
            if (current === null && !disabled) {
              const n = Number(e.currentTarget.value);
              if (Number.isSafeInteger(n) && n >= min && n <= max) {
                onChange(n);
              }
            }
          }}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isSafeInteger(n) && n >= min && n <= max) {
              onChange(n);
            }
          }}
        />

        {showStepper && (
          <button
            type="button"
            className="formation-slider-step"
            disabled={disabled || (current !== null && current >= max)}
            aria-label={`${label} ${t('formation.numpad.increase')}`}
            onClick={() => adjust(nudgeStep)}
          >
            <Plus size={12} />
          </button>
        )}
      </div>
    </div>
  );
}
