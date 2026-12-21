import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FgaConfig } from './battleLibrary';
import './battlePreferences.css';

const conditions = ['None', 'NoEffective', 'NoNPMatching'];

export function ShuffleSettings({
  data,
  onChanged,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
}) {
  const { t } = useTranslation('fgaa');
  const condition = String(data.shuffle_cards ?? 'None');
  const wave = Number(data.shuffle_cards_wave ?? 3);
  return (
    <section className="fga-config-card fga-config-shuffle" aria-label={t('preferences.shuffle')}>
      <div className="fga-config-columns">
        <label className="fga-config-select-row">
          <span className="fga-config-label">{t('cards.shuffle')}</span>
          <select
            aria-label={t('cards.shuffle')}
            value={condition}
            onChange={(event) => onChanged({ shuffle_cards: event.target.value })}
          >
            {conditions.map((value) => (
              <option key={value} value={value}>
                {t(`cards.options.${value}`)}
              </option>
            ))}
            {!conditions.includes(condition) && <option value={condition}>{condition}</option>}
          </select>
          <span aria-hidden="true" className="fga-config-selected-value">
            <span>{conditions.includes(condition) ? t(`cards.options.${condition}`) : condition}</span>
            <ChevronDown size={16} className="shrink-0 text-text-muted" />
          </span>
        </label>
        {condition !== 'None' && (
          <div className="fga-config-stepper-row" role="group" aria-label={t('cards.shuffleWave')}>
            <span>{t('cards.shuffleWave')}</span>
            <div className="fga-config-stepper">
              <button
                type="button"
                aria-label={t('preferences.decreaseWave')}
                disabled={!Number.isFinite(wave) || wave <= 1}
                onClick={() =>
                  onChanged({ shuffle_cards_wave: Math.max(1, Math.min(3, wave - 1)) })
                }
              >
                −
              </button>
              <output aria-label={t('cards.shuffleWave')}>
                {String(data.shuffle_cards_wave ?? 3)}
              </output>
              <button
                type="button"
                aria-label={t('preferences.increaseWave')}
                disabled={!Number.isFinite(wave) || wave >= 3}
                onClick={() =>
                  onChanged({ shuffle_cards_wave: Math.max(1, Math.min(3, wave + 1)) })
                }
              >
                +
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
